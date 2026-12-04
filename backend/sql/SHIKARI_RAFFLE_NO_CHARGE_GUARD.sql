-- Optional defense in depth: an older worker must not be able to save a retailer
-- drawing entry as an order. It saves the order BEFORE debiting checkout credits.
-- This is independent of BULK_CHECKOUT_CREDIT_REFUNDS.sql. There are no refunds,
-- deletions, cancellations, or changes to existing order/ledger rows in this file.
begin;
set local lock_timeout = '5s';

create or replace function public.block_shikari_raffle_entry_order()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $guard$
declare
  entry jsonb := new.raw_payload #> '{embeds,0}';
begin
  -- Match the app's two exact Shikari Target entry titles.
  -- Do not match by zero price or TCIN alone: a genuine checkout can use the same TCIN.
  if lower(btrim(regexp_replace(coalesce(entry->>'title', ''), '(\*\*|\|\|)', '', 'g'), E' \t\r\n')) in ('joined drawing','entered future drawing')
    and (
      lower(trim(regexp_replace(coalesce(entry#>>'{author,name}', ''), '(\*\*|\|\|)', '', 'g'))) = 'shikari'
      or lower(trim(regexp_replace(coalesce(entry#>>'{footer,text}', ''), '(\*\*|\|\|)', '', 'g'))) = '@shikaritech'
    )
    and (
      select lower(trim(regexp_replace(coalesce(f.value->>'value', ''), '(\*\*|\|\|)', '', 'g')))
      from jsonb_array_elements(
        case when jsonb_typeof(entry->'fields') = 'array'
             then entry->'fields' else '[]'::jsonb end
      ) with ordinality as f(value, n)
      where lower(trim(regexp_replace(coalesce(f.value->>'name', ''), '(\*\*|\|\|)', '', 'g'))) = 'site'
      order by f.n desc
      limit 1
    ) = 'target'
  then
    raise exception using errcode = 'check_violation',
      message = 'Shikari Target raffle entry is not a checkout; no order can be created.';
  end if;
  return new;
end;
$guard$;

create or replace trigger block_shikari_raffle_entry_order
before insert on public.orders
for each row execute function public.block_shikari_raffle_entry_order();
commit;
