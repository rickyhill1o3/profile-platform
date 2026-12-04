-- Install before deploying the staged overnight worker. No orders or credits are changed on install.
begin;
alter table public.email_messages
  add column if not exists overnight_link_user_id uuid,
  add column if not exists overnight_link_after timestamptz;

create index if not exists email_messages_overnight_link_queue_idx
  on public.email_messages(overnight_link_after, received_at, id)
  where overnight_link_user_id is not null;
create unique index if not exists orders_astral_activity_once_idx
  on public.orders((metadata->>'astral_activity_id')) where metadata ? 'astral_activity_id';

create or replace function public.confirm_astral_amazon_checkout(
  p_order_id uuid, p_owner_id uuid, p_retailer_ref text, p_message_id text,
  p_event_at timestamptz, p_credits integer, p_email_total numeric,
  p_email_quantity integer, p_catalog_product_id text
) returns jsonb language plpgsql set search_path = public, pg_temp as $$
declare
  checkout public.orders%rowtype;
  final_status text;
  amount integer;
  rule_cost numeric;
  next_balance bigint;
begin
  if p_retailer_ref is null or p_retailer_ref !~ '^\d{3}-\d{7}-\d{7}$'
      or nullif(trim(p_message_id), '') is null or p_event_at is null or p_credits is null or p_credits < 0 then
    return jsonb_build_object('reason','invalid_receipt');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('amazon-receipt:' || p_retailer_ref, 0));
  perform pg_advisory_xact_lock(hashtextextended('amazon-message:' || p_message_id, 0));
  select * into checkout from public.orders
    where id = p_order_id and user_id = p_owner_id and lower(site) = 'amazon'
      and metadata ? 'astral_activity_id' for update;
  if not found then return jsonb_build_object('reason','not_an_owned_astral_order'); end if;
  if not exists(select 1 from public.users where id = p_owner_id and revoked is not true) then
    return jsonb_build_object('reason','owner_not_active');
  end if;
  if checkout.metadata ? 'email_verified_at' then
    if checkout.external_order_id = p_retailer_ref then
      return jsonb_build_object('changed',false,'order',to_jsonb(checkout));
    end if;
    return jsonb_build_object('reason','already_verified_by_another_receipt');
  end if;
  if checkout.status not in ('pending_email_verification','shipped','delivered','canceled','refunded')
      or coalesce(checkout.credits_charged,0) <> 0
      or checkout.metadata ? 'bulk_checkout_credits_refunded_at' then
    return jsonb_build_object('reason','checkout_not_pending');
  end if;
  if exists(select 1 from public.orders o where o.id <> p_order_id and lower(o.site) = 'amazon'
      and (o.external_order_id in (p_retailer_ref, '#' || p_retailer_ref)
        or o.metadata->>'amazon_order_number' = p_retailer_ref
        or o.metadata->>'matched_email_message_id' = p_message_id)) then
    return jsonb_build_object('reason','receipt_already_claimed');
  end if;
  select c.credit_cost into rule_cost from public.catalog_products c
    where c.id::text = p_catalog_product_id and c.site = 'amazon' and upper(c.sku) = upper(checkout.sku);
  if not found or rule_cost is null or greatest(0,trunc(rule_cost)) <> p_credits then
    return jsonb_build_object('reason','exact_asin_credit_rule_changed');
  end if;
  final_status := case when checkout.status in ('shipped','delivered','canceled','refunded') then checkout.status else 'confirmed' end;
  amount := case when final_status in ('canceled','refunded') then 0 else p_credits end;
  if amount > 0 then
    update public.user_credit_balances
      set balance = balance - amount, lifetime_credits_spent = coalesce(lifetime_credits_spent,0) + amount, updated_at = now()
      where user_id = p_owner_id returning balance into strict next_balance;
    insert into public.credit_transactions (user_id,amount_delta,reason,note,order_id,balance_after,metadata)
      values (p_owner_id,-amount,'amazon_email_verified_checkout','Astral checkout confirmed by Amazon receipt',
        p_order_id,next_balance,jsonb_build_object('amazon_order_number',p_retailer_ref,'matched_email_message_id',p_message_id,'verified_catalog_sku',checkout.sku));
  end if;
  update public.orders
    set status = final_status, external_order_id = p_retailer_ref, credits_charged = amount,
      metadata = metadata || jsonb_build_object(
        'confirmation_status',final_status,'email_verification_required',false,'email_verified_at',p_event_at,
        'matched_email_message_id',p_message_id,'amazon_order_number',p_retailer_ref,'order_number',p_retailer_ref,
        'amazon_webhook_reference',checkout.external_order_id,'email_total',p_email_total,'email_quantity',p_email_quantity,
        'pending_credits_to_charge',0,'verified_catalog_credits',p_credits,'verified_catalog_sku',checkout.sku,
        'verified_catalog_product_id',p_catalog_product_id,'verified_credit_rule_source','exact_astral_asin_at_email_verification')
    where id = p_order_id returning * into checkout;
  return jsonb_build_object('changed',true,'order',to_jsonb(checkout),'balance_after',next_balance);
end;
$$;
revoke all on function public.confirm_astral_amazon_checkout(uuid,uuid,text,text,timestamptz,integer,numeric,integer,text) from public, anon, authenticated;
grant execute on function public.confirm_astral_amazon_checkout(uuid,uuid,text,text,timestamptz,integer,numeric,integer,text) to service_role;
commit;
