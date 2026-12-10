-- Run in Supabase before deploying the exact-order archive matcher.
-- Does not link emails, move orders, or change credits.
begin;
alter table public.email_messages
  add column if not exists order_ref_keys text[] not null default '{}'::text[],
  add column if not exists order_refs_indexed_at timestamptz;

create index if not exists email_messages_order_ref_keys_idx
  on public.email_messages using gin (order_ref_keys);
create index if not exists email_messages_order_refs_backfill_idx
  on public.email_messages(received_at desc, id)
  where order_refs_indexed_at is null;

alter table public.tracked_orders
  add column if not exists retailer_ref_normalized text generated always as (
    regexp_replace(upper(coalesce(order_number::text, '') collate "C"), '[^A-Z0-9]', '', 'g')
  ) stored;
create index if not exists tracked_orders_retailer_ref_normalized_idx
  on public.tracked_orders(retailer_ref_normalized, store);
create index if not exists tracked_orders_universal_date_idx
  on public.tracked_orders(order_date desc nulls last, id desc);

-- Read only: find recent checkouts whose Order Tracker card never got created.
create or replace function public.order_tracker_missing_source_orders()
returns setof public.orders
language sql stable set search_path = public, pg_temp
as $missing$
  select o.* from public.orders o
  where o.created_at >= now() - interval '30 days'
    and o.user_id is not null
    and lower(coalesce(o.site::text,'')) in ('target','amazon','walmart','costco','pokemoncenter','pokemon')
    and lower(coalesce(o.metadata->>'order_tracker_deleted','')) <> 'true'
    and nullif(o.metadata->>'order_tracker_deleted_at','') is null
    and nullif(o.metadata->>'shikari_raffle_entry_corrected_at','') is null
    and coalesce(o.status::text,'') not in ('raffle_entered','raffle_entry')
    and not exists (select 1 from public.tracked_orders t where t.source_order_id = o.id)
  order by o.created_at desc,o.id
  limit 60;
$missing$;
revoke all on function public.order_tracker_missing_source_orders() from public,anon,authenticated;
grant execute on function public.order_tracker_missing_source_orders() to service_role;
commit;
