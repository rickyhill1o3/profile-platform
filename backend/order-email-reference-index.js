const RETAILERS = Object.freeze({
  amazon: { domains:['amazon.com','amazon.ca','amazon.co.uk'], ref:/^\d{17}$/ },
  target: { domains:['target.com'], ref:/^\d{10,20}$/ },
  walmart: { domains:['walmart.com'], ref:/^\d{15}$/ },
  costco: { domains:['costco.com','costco.ca'], ref:/^\d{8,20}$/ },
  pokemoncenter: { domains:['pokemoncenter.com'], ref:/^P\d{8,12}$/, stores:['pokemoncenter','pokemon'] }
});
const LIFECYCLE = new Set(['confirmed','processing','shipped','delivered','canceled','refunded']);
const normalizeReference = value => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g,'');
const normalizeMailbox = value => String(value || '').trim().toLowerCase();

function retailerSender(from, store) {
  const raw = String(from || '').trim();
  // Use the actual mailbox part, never a display name containing "target.com".
  const match = raw.match(/<([^<>\s]+)>\s*$/) || raw.match(/^([^<>\s]+)$/);
  if (!match || !/^[^\s@]+@[^\s@]+$/.test(match[1])) return false;
  const domain = match[1].split('@').pop().toLowerCase();
  return Boolean(RETAILERS[store]?.domains.some(official => domain === official || domain.endsWith('.' + official)));
}

function exactArchiveKeys({ store, status, from, subject = '', text = '', html = '', parsedNumbers = [] }) {
  const retailer = RETAILERS[store];
  if (!retailer || !LIFECYCLE.has(status) || !retailerSender(from,store)) return [];
  const hay = `${subject}\n${text}`;
  let numbers;
  if (store === 'amazon') {
    numbers = [...parsedNumbers, ...hay.matchAll(/\b(\d{3}-\d{7}-\d{7})\b/g)].map(x => typeof x === 'string' ? x : x[1]);
  } else if (store === 'pokemoncenter') {
    numbers = [...`${hay}\n${html}`.matchAll(/\b(P\d{8,12})\b/gi)].map(x => x[1]);
  } else {
    // For numeric retailers require a labelled number or a retailer order-details URL.
    // Bare long digit strings can be phone numbers, tracking numbers or SKUs.
    numbers = [...hay.matchAll(/\border(?:\s*(?:number|no\.?|id))?\s*(?:[:#]\s*|\s+)(\d(?:[\d-]{6,24}\d))\b/gi)].map(x => x[1]);
    if (store === 'target') {
      for (const hit of html.matchAll(/https:\/\/(?:[a-z0-9-]+\.)*target\.com\/(?:[^"'\s<>]{0,160})[?&](?:amp;)?order(?:Id|Number)=(\d{10,20})\b/gi)) numbers.push(hit[1]);
    }
    // A stored parsed number alone isn't enough evidence when the full archive is present.
    // Metadata-only message imports can still be found in the user's legacy view.
  }
  return [...new Set(numbers.map(normalizeReference).filter(ref => retailer.ref.test(ref)))].slice(0,20)
    .map(ref => `${store}:${ref}`);
}

function keyForOrder(order) {
  const rawStore = String(order?.store || '').toLowerCase();
  const store = rawStore === 'pokemon' ? 'pokemoncenter' : rawStore;
  const ref = normalizeReference(order?.order_number);
  return RETAILERS[store]?.ref.test(ref) ? `${store}:${ref}` : '';
}

function selectExactArchiveTarget(orders, email, key) {
  const store = key.split(':',1)[0];
  const candidates = orders.filter(order => keyForOrder(order) === key);
  const mailbox = normalizeMailbox(email.mailbox_email);
  // A retailer's exact Pokémon Center P-number is the existing cross-inbox exception. For
  // others use the receiving mailbox and checkout's recorded mailbox, not current assignment.
  const proven = store === 'pokemoncenter' ? candidates : candidates.filter(order =>
    mailbox && mailbox.includes('@') && mailbox === normalizeMailbox(order.checkout_mailbox || order.source_email) &&
      // For a shared Target account, the checkout's stored account evidence is mandatory.
      (store !== 'target' || String(order.user_id) === String(email.user_id) || Boolean(order.checkout_mailbox)));
  return proven.length === 1 && proven[0].source_order_id ? proven[0] : null;
}

async function lookupExactArchiveTargets(supabase, email, onlyOrderId) {
  const hits = [];
  let unsafe = false;
  const keys = [...new Set(email.order_ref_keys || [])].slice(0,20);
  for (const key of keys) {
    const [store, ref, extra] = key.split(':');
    if (extra || !RETAILERS[store]?.ref.test(ref || '') || !retailerSender(email.from_text,store)) continue;
    const response = await supabase.from('tracked_orders')
      .select('id,source_order_id,user_id,source_email,store,order_number')
      .eq('retailer_ref_normalized',ref).in('store',RETAILERS[store].stores || [store]).limit(21);
    if (response.error) throw response.error;
    let rows = response.data || [];
    if (store === 'target' && rows.length && rows.length <= 20) {
      const ids = [...new Set(rows.map(row => row.source_order_id).filter(Boolean))];
      const results = ids.length ? await supabase.from('orders')
        .select('id,user_id,checkout_mailbox:metadata->>checkout_account_email')
        .in('id',ids) : { data:[] };
      if (results.error) throw results.error;
      const source = new Map((results.data || []).map(row => [String(row.id),row]));
      rows = rows.filter(row => String(source.get(String(row.source_order_id))?.user_id) === String(row.user_id))
        .map(row => ({ ...row, checkout_mailbox:source.get(String(row.source_order_id))?.checkout_mailbox }));
    }
    const match = rows.length > 20 ? null : selectExactArchiveTarget(rows,email,key);
    if (!match && response.data?.length) unsafe = true;
    if (match) hits.push(store === 'amazon' ? { ...match, order_number:`${ref.slice(0,3)}-${ref.slice(3,10)}-${ref.slice(10)}` } : match);
  }
  // Do not share the full email with multiple user accounts. A message mentioning an
  // additional unresolved order cannot be attached across archive owners either.
  const owners = new Set(hits.map(hit => String(hit.user_id)));
  if (owners.size > 1 || (keys.length > hits.length && hits.some(hit => String(hit.user_id) !== String(email.user_id)))) {
    return { hits:[], unsafe:true };
  }
  return {
    hits:[...new Map(hits.filter(hit => !onlyOrderId || String(hit.id) === String(onlyOrderId)).map(hit => [hit.id,hit])).values()],
    unsafe
  };
}

module.exports = { exactArchiveKeys, keyForOrder, retailerSender, selectExactArchiveTarget, lookupExactArchiveTargets, RETAILERS };
