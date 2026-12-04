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
  if p_amount < 0 and p_order_id is not null and exists (
    select 1 from public.orders o where o.id = p_order_id
      and public.target_shikari_raffle_evidence(o.raw_payload) is not null
  ) then
    raise exception 'A Shikari Target raffle entry cannot debit checkout credits';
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

-- Mirror the homepage's exact Shikari Target classification and entry key.
-- The normalized account is only used inside the database to match records.
create or replace function public.target_shikari_raffle_evidence(p_payload jsonb)
returns jsonb
language sql
immutable
set search_path = pg_catalog
as $evidence$
  with embed as (
    select p_payload #> '{embeds,0}' as value
  ), fields as (
    select lower(btrim(regexp_replace(coalesce(f.value->>'name',''), '(\*\*|\|\|)', '', 'g'), E' \t\r\n')) as name,
           f.value->>'value' as value, f.n
    from embed e
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(e.value->'fields') = 'array' then e.value->'fields' else '[]'::jsonb end
    ) with ordinality as f(value,n)
  ), pieces as (
    select lower(btrim(regexp_replace(coalesce(e.value->>'title',''), '(\*\*|\|\|)', '', 'g'), E' \t\r\n')) as entry_title,
           coalesce(
             (regexp_match(e.value->>'description', '\mTCIN:[[:space:]]*([0-9]{7,12})\M', 'i'))[1],
             (regexp_match(e.value->>'description', 'target\.com/[^[:space:])]+?/A-([0-9]{7,12})\M', 'i'))[1],
             (regexp_match((select value from fields where name = 'sku' order by n desc limit 1), '^[[:space:]]*([0-9]{7,12})[[:space:]]*$'))[1]
           ) as sku,
           lower((regexp_match((select value from fields where name = 'account' order by n desc limit 1),
             '[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}', 'i'))[1]) as login_email,
           coalesce(
             nullif(btrim((regexp_match(e.value->>'description', E'\\mDrawing on ([^\\r\\n]{1,150})', 'i'))[1], E' \t\r\n'), ''),
             nullif(btrim(e.value->>'timestamp', E' \t\r\n'), '')
           ) as drawing_key
    from embed e
    where lower(btrim(regexp_replace(coalesce(e.value->>'title',''), '(\*\*|\|\|)', '', 'g'), E' \t\r\n')) in ('joined drawing','entered future drawing')
      and (
        lower(btrim(regexp_replace(coalesce(e.value#>>'{author,name}',''), '(\*\*|\|\|)', '', 'g'), E' \t\r\n')) = 'shikari'
        or lower(btrim(regexp_replace(coalesce(e.value#>>'{footer,text}',''), '(\*\*|\|\|)', '', 'g'), E' \t\r\n')) = '@shikaritech'
      )
      and (
        select lower(btrim(regexp_replace(coalesce(value,''), '(\*\*|\|\|)', '', 'g'), E' \t\r\n'))
        from fields where name = 'site' order by n desc limit 1
      ) = 'target'
  )
  select jsonb_build_object('sku', sku, 'entry_title', entry_title, 'key', case
    when sku is not null and login_email is not null and drawing_key is not null
    then jsonb_build_array(sku, login_email, drawing_key) end)
  from pieces;
$evidence$;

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
  incident_only boolean := p_scope in ('shikari_raffle_entries','shikari_future_drawing_entries');
  future_incident boolean := p_scope = 'shikari_future_drawing_entries';
  incident_sku text := case when future_incident then '95173527' else '1012850573' end;
  incident_title text := case when future_incident then 'entered future drawing' else 'joined drawing' end;
  audit_available boolean := false;
begin
  if p_start is null or p_end is null or p_start >= p_end or p_end > now() + interval '1 minute'
     or p_scope is null or p_scope not in ('all_checkouts', 'shikari_raffle_entries','shikari_future_drawing_entries')
     or (not incident_only and p_end - p_start > interval '24 hours')
     or (p_scope = 'shikari_raffle_entries' and p_start <> '2026-12-01 21:00:00-05'::timestamptz)
     or (future_incident and
       (p_start <> '2026-12-04 00:00:00-05'::timestamptz or p_end > '2026-12-05 00:00:00-05'::timestamptz))
     or (apply_correction and p_actor is null) then
    raise exception 'Invalid bulk credit refund scope, date range, or administrator.';
  end if;

  if apply_correction then
    perform set_config('lock_timeout', '5s', true);
    lock table public.orders, public.credit_transactions, public.user_credit_balances in share row exclusive mode;
  end if;

  create temp table shikari_raffle_correction_events (
    webhook_id text primary key, entry_key jsonb not null, event_status text not null
  ) on commit drop;

  -- Like the homepage, count incoming webhook entries even if no order was created.
  -- With no complete key, the homepage leaves the event as its own entry.
  if incident_only and to_regclass('public.webhook_events') is not null then
    audit_available := true;
    insert into shikari_raffle_correction_events
    select w.id::text, coalesce(nullif(e.value->'key', 'null'::jsonb), jsonb_build_array('webhook',w.id::text)),
           lower(trim(coalesce(w.status,'')))
    from public.webhook_events w
    cross join lateral (select public.target_shikari_raffle_evidence(w.payload::jsonb) as value) e
    where w.created_at >= p_start and w.created_at < p_end
      and lower(trim(coalesce(w.status,''))) <> 'duplicate_skipped'
      and e.value->>'sku' = incident_sku and e.value->>'entry_title' = incident_title;
  end if;

  create temp table shikari_raffle_correction_candidates on commit drop as
  select o.id, o.user_id, o.credits_charged, o.created_at, o.sku,
         case when incident_only then coalesce(
           nullif(kind.entry->'key','null'::jsonb),
           event.entry_key
         ) end as entry_key,
         coalesce(o.metadata->>case when incident_only then 'shikari_raffle_entry_corrected_at' else 'bulk_checkout_credits_refunded_at' end,'') <> '' as corrected
  from public.orders o
  cross join lateral (select public.target_shikari_raffle_evidence(o.raw_payload) as entry) kind
  left join shikari_raffle_correction_events event
    on incident_only and event.webhook_id = o.metadata->>'source_webhook_log_id'
  where o.created_at >= p_start and o.created_at < p_end
    -- Never treat a linked webhook alone as proof an order is a raffle. The order
    -- itself must have the raw drawing event; a real order could be mislinked.
    and (case when incident_only then kind.entry->>'entry_title' = incident_title
              and coalesce(kind.entry->>'sku',trim(o.sku)) = incident_sku
              else kind.entry is null end)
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
  join shikari_raffle_correction_candidates c on c.id = t.order_id and (incident_only or not c.corrected)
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

  create temp table shikari_raffle_correction_entry_coverage on commit drop as
  with distinct_entries as (
    select entry_key, bool_and(event_status in ('received','processing')) as pending
    from shikari_raffle_correction_events
    group by entry_key
  ), order_states as (
    select c.entry_key,
      bool_or(exists (select 1 from shikari_raffle_correction_refunds f where f.order_id = c.id)) as outstanding,
      bool_or(r.reason is not null or (c.corrected and exists (
        select 1 from shikari_raffle_correction_ledger l
        where l.order_id = c.id and (l.debits <> l.refunds or l.unexpected_activity)
      ))) as needs_review,
      bool_or(exists (select 1 from shikari_raffle_correction_ledger l where l.order_id = c.id and l.refunds > 0)) as was_refunded
    from shikari_raffle_correction_candidates c
    left join shikari_raffle_correction_review r on r.id = c.id
    where c.entry_key is not null
    group by c.entry_key
  )
  select e.entry_key, case
    when o.needs_review then 'manual_review'
    when o.outstanding then 'refund_due'
    when o.was_refunded then 'already_refunded'
    when o.entry_key is not null then 'no_debit'
    when e.pending then 'pending_no_order'
    else 'no_linked_order'
  end as outcome
  from distinct_entries e left join order_states o using (entry_key);

  -- Bind approval to the time window and exact writes: which orders will be
  -- corrected and which user will get how many credits for each order. Webhook
  -- coverage is reporting only; an unlinked entry can finish processing without
  -- changing any refund. The epoch values also make the hash timezone-independent.
  select md5(jsonb_build_object('scope',p_scope,'start',extract(epoch from p_start),'end',extract(epoch from p_end),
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
    'raffle_entry_audit', case when incident_only and audit_available then jsonb_build_object(
      'tcin', incident_sku,
      'entry_title', incident_title,
      'entries_checked', (select count(*) from shikari_raffle_correction_entry_coverage),
      'refund_due', (select count(*) from shikari_raffle_correction_entry_coverage where outcome = 'refund_due'),
      'already_refunded', (select count(*) from shikari_raffle_correction_entry_coverage where outcome = 'already_refunded'),
      'no_debit', (select count(*) from shikari_raffle_correction_entry_coverage where outcome = 'no_debit'),
      'no_linked_order', (select count(*) from shikari_raffle_correction_entry_coverage where outcome = 'no_linked_order'),
      'pending_no_order', (select count(*) from shikari_raffle_correction_entry_coverage where outcome = 'pending_no_order'),
      'manual_review', (select count(*) from shikari_raffle_correction_entry_coverage where outcome = 'manual_review'),
      'orders_without_matching_webhook', (
        select count(*) from shikari_raffle_correction_candidates o
        where not exists (select 1 from shikari_raffle_correction_entry_coverage c where c.entry_key = o.entry_key)
      )
    ) end,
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
revoke all on function public.target_shikari_raffle_evidence(jsonb) from public, anon, authenticated;
revoke all on function public.admin_bulk_refund_checkout_credits(timestamptz,timestamptz,text,text,uuid) from public, anon, authenticated;
grant execute on function public.apply_site_credit_delta(uuid,integer,text,text,jsonb,uuid,uuid) to service_role;
grant execute on function public.target_shikari_raffle_evidence(jsonb) to service_role;
grant execute on function public.admin_bulk_refund_checkout_credits(timestamptz,timestamptz,text,text,uuid) to service_role;

-- Protect old webhook workers too. Installing this guard never touches existing orders.
create or replace function public.block_shikari_raffle_entry_order()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $guard$
begin
  if public.target_shikari_raffle_evidence(new.raw_payload) is not null then
    raise exception using errcode = 'check_violation',
      message = 'Shikari Target raffle entry is not a checkout; no order can be created.';
  end if;
  return new;
end;
$guard$;
revoke all on function public.block_shikari_raffle_entry_order() from public, anon, authenticated;

set local lock_timeout = '5s';
create or replace trigger block_shikari_raffle_entry_order
before insert on public.orders
for each row execute function public.block_shikari_raffle_entry_order();
commit;
