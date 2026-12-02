-- Install in the Supabase SQL Editor before connecting the new super-admin controls.
-- Installing these functions does not refund credits. Neither function touches Stripe.
begin;

-- Ordinary checkout debits and refunds must write their balances and ledger rows in
-- one transaction so they can safely coexist with the bulk refund below.
create or replace function public.apply_site_credit_delta(
  p_user_id uuid, p_amount integer, p_reason text, p_note text,
  p_metadata jsonb, p_created_by uuid, p_order_id uuid
)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $delta$
declare
  new_balance bigint;
  refund boolean := p_amount > 0 and lower(coalesce(p_reason,'')) like '%refund%';
begin
  if p_amount is null or p_amount = 0 then raise exception 'A non-zero credit adjustment is required'; end if;
  -- Same lock order as the bulk RPC, before touching any rows.
  lock table public.credit_transactions, public.user_credit_balances in row exclusive mode;
  if p_order_id is not null and exists (
    select 1 from public.orders o where o.id = p_order_id
      and (o.metadata ? 'bulk_checkout_credits_refunded_at' or o.metadata ? 'shikari_raffle_entry_corrected_at')
  ) then
    raise exception 'This order has already been corrected by a bulk refund';
  end if;
  update public.user_credit_balances
  set balance = balance + p_amount,
      lifetime_credits_granted = coalesce(lifetime_credits_granted, 0) + case when p_amount > 0 and not refund then p_amount else 0 end,
      lifetime_credits_spent = greatest(0, coalesce(lifetime_credits_spent, 0) + greatest(-p_amount, 0) - case when refund then p_amount else 0 end),
      updated_at = now()
  where user_id = p_user_id
  returning balance into strict new_balance;
  insert into public.credit_transactions (user_id, amount_delta, reason, note, order_id, created_by, balance_after, metadata)
  values (p_user_id, p_amount, p_reason, p_note, p_order_id, p_created_by, new_balance, coalesce(p_metadata, '{}'::jsonb));
  return jsonb_build_object('previous_balance', new_balance - p_amount, 'next_balance', new_balance);
end;
$delta$;

create or replace function public.admin_bulk_refund_checkout_credits(
  p_start timestamptz,
  p_end timestamptz,
  p_scope text,
  p_preview_digest text,
  p_actor uuid
)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $correction$
declare
  result jsonb;
  digest text;
  apply_correction boolean := p_preview_digest is not null;
  incident_only boolean := p_scope = 'shikari_raffle_entries';
begin
  if p_start is null or p_end is null or p_start >= p_end or p_end > now() + interval '1 minute'
     or p_scope is null or p_scope not in ('all_checkouts', 'shikari_raffle_entries')
     or (not incident_only and p_end - p_start > interval '24 hours')
     or (incident_only and p_start <> '2026-12-01 21:00:00-05'::timestamptz)
     or (apply_correction and p_actor is null) then
    raise exception 'Invalid bulk credit refund scope, date range, or administrator.';
  end if;

  if apply_correction then
    perform set_config('lock_timeout', '5s', true);
    lock table public.orders, public.credit_transactions, public.user_credit_balances in share row exclusive mode;
  end if;

  create temp table shikari_raffle_correction_candidates on commit drop as
  select o.id, o.user_id, o.credits_charged, o.created_at, o.sku,
         coalesce(o.metadata->>case when incident_only then 'shikari_raffle_entry_corrected_at' else 'bulk_checkout_credits_refunded_at' end,'') <> '' as corrected
  from public.orders o
  cross join lateral (select (
    lower(trim(o.site)) = 'target'
    and lower(trim(o.source)) = 'shikari'
    and lower(trim(regexp_replace(coalesce(o.raw_payload#>>'{embeds,0,title}',''), '(\*\*|\|\|)', '', 'g'))) = 'joined drawing'
    and (
      lower(trim(coalesce(o.raw_payload#>>'{embeds,0,author,name}',''))) = 'shikari'
      or lower(trim(coalesce(o.raw_payload#>>'{embeds,0,footer,text}',''))) = '@shikaritech'
    )
    and exists (
      select 1 from jsonb_array_elements(
        case when jsonb_typeof(o.raw_payload#>'{embeds,0,fields}') = 'array'
             then o.raw_payload#>'{embeds,0,fields}' else '[]'::jsonb end
      ) field
      where lower(trim(field->>'name')) = 'site' and lower(trim(field->>'value')) = 'target'
    )
  ) is_entry) kind
  where o.created_at >= p_start and o.created_at < p_end
    and (case when incident_only then coalesce(kind.is_entry,false) else not coalesce(kind.is_entry,false) end)
    and (incident_only or coalesce(o.credits_charged,0) > 0
      or exists (select 1 from public.credit_transactions t
        where t.order_id = o.id and t.amount_delta < 0 and t.reason in (
          'successful_checkout', 'successful_checkout_credit_recheck', 'webhook_account_reassignment_charge',
          'amazon_email_verified_checkout'
        )));

  create temp table shikari_raffle_correction_ledger on commit drop as
  select t.order_id, t.user_id,
    sum(case when t.amount_delta < 0 and t.reason in (
      'successful_checkout', 'successful_checkout_credit_recheck', 'webhook_account_reassignment_charge',
      'amazon_email_verified_checkout'
    ) then -t.amount_delta else 0 end)::bigint as debits,
    sum(case when t.amount_delta > 0 and lower(coalesce(t.reason,'')) like '%refund%'
             then t.amount_delta else 0 end)::bigint as refunds,
    bool_or(case
      when t.amount_delta < 0 then coalesce(t.reason,'') not in (
        'successful_checkout', 'successful_checkout_credit_recheck', 'webhook_account_reassignment_charge',
        'amazon_email_verified_checkout'
      )
      when t.amount_delta > 0 then lower(coalesce(t.reason,'')) not like '%refund%'
      else false end) as unexpected_activity
  from public.credit_transactions t
  join shikari_raffle_correction_candidates c on c.id = t.order_id and not c.corrected
  group by t.order_id, t.user_id;

  create temp table shikari_raffle_correction_review on commit drop as
  select c.id, c.sku, c.created_at, c.credits_charged,
    case
      when coalesce(bool_or(l.unexpected_activity), false) then 'Unrecognized credit transaction'
      when coalesce(bool_or(l.refunds > l.debits), false) then 'Refunds exceed recorded debits for a user'
      when coalesce(bool_or(l.debits > l.refunds and b.user_id is null), false) then 'Credit balance row missing'
      when coalesce(sum(l.debits), 0) < coalesce(c.credits_charged, 0) then 'Some recorded charges have no matching ledger debit'
      when coalesce(sum(l.debits - l.refunds), 0) <> coalesce(c.credits_charged, 0)
        then 'Net ledger debit differs from order charge'
    end as reason
  from shikari_raffle_correction_candidates c
  left join shikari_raffle_correction_ledger l on l.order_id = c.id
  left join public.user_credit_balances b on b.user_id = l.user_id
  where not c.corrected
  group by c.id, c.sku, c.created_at, c.credits_charged;

  create temp table shikari_raffle_correction_refunds on commit drop as
  select l.order_id, l.user_id, (l.debits - l.refunds)::bigint as amount
  from shikari_raffle_correction_ledger l
  join shikari_raffle_correction_review r on r.id = l.order_id and r.reason is null
  where l.debits > l.refunds;

  select md5(jsonb_build_object('scope',p_scope,'start',p_start,'end',p_end,
    'orders', (select jsonb_agg(r.id order by r.id) from shikari_raffle_correction_review r where r.reason is null),
    'refunds', (select jsonb_agg(to_jsonb(x) order by x.order_id,x.user_id) from shikari_raffle_correction_refunds x)
  )::text) into digest;

  select jsonb_build_object(
    'mode', case when not apply_correction then 'preview' when p_preview_digest = digest then 'applied' else 'stale_preview' end,
    'preview_digest', digest,
    'scope', p_scope,
    'start_at', p_start,
    'end_at', p_end,
    'matching_orders', (select count(*) from shikari_raffle_correction_candidates),
    'previously_corrected', (select count(*) from shikari_raffle_correction_candidates where corrected),
    'orders_to_correct', (select count(*) from shikari_raffle_correction_review where reason is null),
    'orders_with_refund', (select count(distinct order_id) from shikari_raffle_correction_refunds),
    'credits_to_refund', (select coalesce(sum(amount), 0) from shikari_raffle_correction_refunds),
    'by_user', coalesce((select jsonb_agg(to_jsonb(u)) from
      (select user_id, sum(amount) as credits, count(*) as entries
       from shikari_raffle_correction_refunds group by user_id order by user_id) u), '[]'::jsonb),
    'needs_manual_review', coalesce((select jsonb_agg(to_jsonb(r) order by r.created_at)
      from shikari_raffle_correction_review r where r.reason is not null), '[]'::jsonb)
  ) into result;

  if not apply_correction or p_preview_digest <> digest then return result; end if;

  with refund_totals as (
    select user_id, sum(amount)::bigint as total from shikari_raffle_correction_refunds group by user_id
  ), balances as (
    update public.user_credit_balances b
    set balance = b.balance + t.total,
        lifetime_credits_spent = greatest(0, coalesce(b.lifetime_credits_spent, 0) - t.total),
        updated_at = now()
    from refund_totals t
    where b.user_id = t.user_id
    returning b.user_id, b.balance - t.total as starting_balance
  ), ledger_rows as (
    select r.*,
      b.starting_balance + sum(r.amount) over (partition by r.user_id order by r.order_id) as balance_after,
      row_number() over (order by r.user_id, r.order_id) as event_sequence
    from shikari_raffle_correction_refunds r join balances b using (user_id)
  )
  insert into public.credit_transactions (user_id, order_id, amount_delta, balance_after, reason, note, metadata, created_at, created_by)
  select user_id, order_id, amount, balance_after,
    case when incident_only then 'shikari_raffle_entry_refund' else 'bulk_checkout_credit_refund' end,
    case when incident_only then 'Refund of credit charges from a Shikari Target drawing entry (no checkout)' else 'Super-admin bulk refund of checkout credits' end,
    jsonb_build_object('order_id', order_id, 'refund_amount', amount, 'scope', p_scope, 'window_start', p_start, 'window_end', p_end),
    clock_timestamp() + event_sequence * interval '1 microsecond', p_actor
  from ledger_rows;

  update public.orders o
  set credits_charged = 0,
      metadata = coalesce(o.metadata,'{}'::jsonb) || case when incident_only then jsonb_build_object(
        'shikari_raffle_entry_corrected_at', now(),
        'shikari_raffle_entry_previous_credits_charged', o.credits_charged,
        'order_tracker_deleted', true,
        'order_tracker_deleted_at', now()
      ) else jsonb_build_object(
        'bulk_checkout_credits_refunded_at', now(),
        'bulk_checkout_previous_credits_charged', o.credits_charged
      ) end
  from shikari_raffle_correction_review r
  where o.id = r.id and r.reason is null and (incident_only or exists (
    select 1 from shikari_raffle_correction_refunds f where f.order_id = o.id
  ));

  update public.tracked_orders t
  set credits_spent = 0, updated_at = now()
  from shikari_raffle_correction_review r
  where t.source_order_id = r.id and r.reason is null and (incident_only or exists (
    select 1 from shikari_raffle_correction_refunds f where f.order_id = t.source_order_id
  ));

  return result;
end;
$correction$;

revoke all on function public.apply_site_credit_delta(uuid,integer,text,text,jsonb,uuid,uuid) from public, anon, authenticated;
revoke all on function public.admin_bulk_refund_checkout_credits(timestamptz,timestamptz,text,text,uuid) from public, anon, authenticated;
grant execute on function public.apply_site_credit_delta(uuid,integer,text,text,jsonb,uuid,uuid) to service_role;
grant execute on function public.admin_bulk_refund_checkout_credits(timestamptz,timestamptz,text,text,uuid) to service_role;
commit;
