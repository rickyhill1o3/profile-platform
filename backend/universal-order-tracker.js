const { keyForOrder, lookupExactArchiveTargets } = require('./order-email-reference-index');
const PAGE_SIZE = 40;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const STATUSES = new Set(['waiting_confirmation','pending_email_verification','confirmed','processing','shipped','delivered','canceled','refunded']);
const ORDER_COLUMNS = 'id,user_id,source_order_id,source_email,store,order_number,order_date,status,last_status_at,last_message_id,product_summary';
const EMAIL_COLUMNS = 'id,user_id,mailbox_email,from_text,subject,received_at,email_type,linked_order_id';

function superAdmin(req, res, next) {
  if (req.role !== 'super_admin' || req.currentUser?.revoked === true) return res.status(403).json({ error:'Super admin only.' });
  res.set('Cache-Control','private, no-store');
  return next();
}

function registerUniversalOrderTracker({ app, supabase, auth }) {
  const fail = (res,error) => {
    console.error('[UNIVERSAL ORDER TRACKER]', error.message || error);
    return res.status(500).json({ error:'This tracker view could not be loaded. Check the backend logs.' });
  };
  app.get('/orders/universal/users', auth, superAdmin, async (req,res) => {
    try {
      const result = await supabase.from('users').select('id,email,discord_display_name')
        .order('email').order('id').limit(500);
      if (result.error) throw result.error;
      return res.json({ users:result.data || [] });
    } catch (error) { return fail(res,error); }
  });

  app.get('/orders/universal', auth, superAdmin, async (req,res) => {
    try {
      const userId = String(req.query.user_id || '');
      const search = String(req.query.order_number || '').trim();
      const status = String(req.query.status || '');
      const page = Number(req.query.page || 1);
      if ((userId && !UUID.test(userId)) || !Number.isInteger(page) || page < 1 || page > 5000 ||
          (status && !STATUSES.has(status)) || (search && !/^[#\w -]{1,90}$/.test(search))) {
        return res.status(400).json({ error:'Invalid filter. Enter a full order number or pick a user or status.' });
      }
      const from = (page - 1) * PAGE_SIZE;
      let q = supabase.from('tracked_orders').select(ORDER_COLUMNS)
        .order('order_date',{ ascending:false, nullsFirst:false }).order('id',{ ascending:false }).range(from,from + PAGE_SIZE);
      if (userId) q = q.eq('user_id',userId);
      if (status) q = q.eq('status',status);
      if (search) q = q.eq('retailer_ref_normalized',search.toUpperCase().replace(/[^A-Z0-9]/g,''));
      if (String(req.query.missing || '') === '1') q = q.is('last_message_id',null);
      const response = await q;
      if (response.error) throw response.error;
      const orders = (response.data || []).slice(0,PAGE_SIZE);
      const ids = [...new Set(orders.map(order => order.user_id))];
      const users = ids.length ? await supabase.from('users').select('id,email,discord_display_name').in('id',ids) : { data:[] };
      if (users.error) throw users.error;
      const byId = new Map((users.data || []).map(user => [user.id,user]));
      return res.json({ orders:orders.map(order => ({ ...order, owner:byId.get(order.user_id) || null })), page,
        has_more:(response.data || []).length > PAGE_SIZE });
    } catch (error) { return fail(res,error); }
  });

  app.get('/orders/universal/:id/email-evidence', auth, superAdmin, async (req,res) => {
    if (!UUID.test(req.params.id)) return res.status(400).json({ error:'Invalid order ID.' });
    try {
      const result = await supabase.from('tracked_orders').select(ORDER_COLUMNS).eq('id',req.params.id).maybeSingle();
      if (result.error) throw result.error;
      const order = result.data;
      if (!order) return res.status(404).json({ error:'Order not found.' });
      const key = keyForOrder(order);
      const [linked, firstLink, matches] = await Promise.all([
        supabase.from('tracked_order_emails').select(`event_type,email_messages(${EMAIL_COLUMNS})`)
          .eq('order_id',order.id).order('event_at',{ ascending:false }).limit(75),
        supabase.from('email_messages').select(EMAIL_COLUMNS).eq('linked_order_id',order.id)
          .order('received_at',{ ascending:false }).limit(75),
        key ? supabase.from('email_messages').select(`${EMAIL_COLUMNS},order_ref_keys`)
          .contains('order_ref_keys',[key]).order('received_at',{ ascending:false }).limit(25) : { data:[] }
      ]);
      if (firstLink.error) throw firstLink.error;
      if (matches.error) throw matches.error;
      const merge = new Map();
      const add = (email,state,type) => {
        if (!email?.id || merge.has(email.id)) return;
        merge.set(email.id,{ subject:email.subject, mailbox:email.mailbox_email, received_at:email.received_at,
          type:type || email.email_type, state });
      };
      for (const row of linked.data || []) add(row.email_messages,'linked',row.event_type);
      for (const row of firstLink.data || []) add(row,'linked');
      for (const row of matches.data || []) {
        if (merge.has(row.id)) continue;
        const exact = await lookupExactArchiveTargets(supabase,row,order.id);
        if (exact.hits.length) add(row,'archived_not_linked');
      }
      return res.json({ emails:[...merge.values()].sort((a,b)=>Date.parse(b.received_at)-Date.parse(a.received_at)),
        exact_reference_ready:Boolean(key),
        truncated:[linked,firstLink,matches].some((value,i)=>(value.data || []).length >= (i === 2 ? 25 : 75)) });
    } catch (error) { return fail(res,error); }
  });
}

module.exports = { registerUniversalOrderTracker, superAdmin };
