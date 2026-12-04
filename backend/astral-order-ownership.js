'use strict';

const { fetchAllSupabaseRows } = require('./supabase-pagination');
const KEY = 'astral_amazon_product_groups_v1';

function groupKey(value) {
  const group = String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  return group && group.length <= 100 && !/[\u0000-\u001f\u007f]/.test(group) ? group : '';
}

function astralMailbox(value) {
  const email = String(value ?? '').replace(/[\\`|]/g, '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._%+*-]*@[a-z0-9][a-z0-9.*-]*\.[a-z]{2,}$/i.test(email) ? email : '';
}

function mailboxMatches(mask, address) {
  const email = astralMailbox(address);
  const expected = astralMailbox(mask);
  if (!email || email.includes('*') || !expected) return false;
  const pattern = expected.split(/\*+/).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^@]*');
  return new RegExp(`^${pattern}$`, 'i').test(email);
}

function amazonReceiptIdentity({ from, body, orderNumber, amounts, quantity, eventMs, mailbox, windowMs }) {
  const address = String(from || '').match(/<([^<>]+)>\s*$/)?.[1] || String(from || '').trim();
  if (!/^[^@\s<>]+@(?:[a-z0-9-]+\.)*amazon\.com$/i.test(address) || !/^\d{3}-\d{7}-\d{7}$/.test(orderNumber)) return null;
  const asins = new Set(Array.from(String(body || '').matchAll(
    /(?:\bASIN\s*[:#]?\s*|(?:https?:\/\/(?:[\w-]+\.)?amazon\.com[^\s<>"]*?)?(?:\/|%2F)(?:dp|gp(?:\/|%2F)product)(?:\/|%2F))([A-Z0-9]{10})(?![A-Z0-9])/gi
  ), m => m[1].toUpperCase()));
  return { orderNumber, asins, amounts, quantity, eventMs, mailbox, windowMs };
}

function astralReceiptEvidence(order, receipt) {
  if (!receipt || !order.metadata?.astral_activity_id) return 0;
  const meta = order.metadata;
  if (meta.astral_account_mask && !mailboxMatches(meta.astral_account_mask, receipt.mailbox)) return 0;
  if (meta.astral_retailer_order_number) return meta.astral_retailer_order_number === receipt.orderNumber ? 3 : 0;
  if (!mailboxMatches(meta.astral_account_mask, receipt.mailbox)) return 0;
  const delay = receipt.eventMs - Date.parse(order.created_at);
  if (!Number.isFinite(delay) || delay < -5 * 60000 || delay > receipt.windowMs) return 0;
  if (receipt.asins.size) return receipt.asins.has(String(order.sku || '').toUpperCase()) ? 2 : 0;
  // Generic titles carry no identity. Require an explicit matching quantity and merchandise
  // subtotal (or exact total if the template has no subtotal), plus mailbox and time.
  const expected = Math.round(Number(meta.astral_checkout_total) * 100);
  const { subtotal, total, tax, shipping } = receipt.amounts || {};
  const merchandise = subtotal ?? (total == null ? null : (Number(total) - Number(tax || 0) - Number(shipping || 0)));
  const actual = Math.round(Number(merchandise) * 100);
  return expected > 0 && expected === actual && receipt.quantity > 0 && receipt.quantity === Number(meta.quantity) ? 1 : 0;
}

async function loadAstralMappings(supabase) {
  const result = await supabase.from('app_settings').select('value_json').eq('key', KEY).maybeSingle();
  if (result.error) throw result.error;
  const saved = result.data?.value_json || {};
  return { groups:new Map((Array.isArray(saved.groups) ? saved.groups : []).map(row => [groupKey(row.group), row])), sender_id:saved.sender_id || '' };
}

function registerAstralMappings({ app, supabase, auth }) {
  async function users() {
    const [members, active] = await Promise.all([
      fetchAllSupabaseRows(() => supabase.from('users').select('id,email,role,revoked').order('id'), 500),
      fetchAllSupabaseRows(() => supabase.from('user_store_run_status').select('user_id').eq('site','amazon').eq('is_enabled',true).order('user_id'), 500)
    ]);
    if (members.error) throw members.error;
    if (active.error) throw active.error;
    const ids = new Set((active.data || []).map(row => String(row.user_id)));
    return (members.data || []).filter(row => !row.revoked && (ids.has(String(row.id)) || row.role === 'super_admin'));
  }

  app.get('/admin/astral-product-groups', auth, async (req,res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error:'Super admin only.' });
    try {
      const [mapping, choices] = await Promise.all([loadAstralMappings(supabase), users()]);
      res.json({ groups:[...mapping.groups.values()], users:choices, sender_id:mapping.sender_id });
    } catch (error) { res.status(500).json({ error:error.message || String(error) }); }
  });
  app.post('/admin/astral-product-groups', auth, async (req,res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error:'Super admin only.' });
    try {
      const input = req.body?.groups;
      const senderId = String(req.body?.sender_id || '').trim();
      if (!Array.isArray(input) || input.length > 100 || (senderId && !/^\d{16,22}$/.test(senderId))) {
        return res.status(400).json({ error:'Enter valid product group mappings and, optionally, an Astral Discord sender ID.' });
      }
      const allowed = new Set((await users()).map(row => String(row.id)));
      const previous = await loadAstralMappings(supabase);
      const groups = new Map();
      for (const row of input) {
        const name = String(row?.group || '').trim();
        const key = groupKey(name);
        const userId = String(row?.user_id || '');
        if (!key || groups.has(key) || (!allowed.has(userId) && previous.groups.get(key)?.user_id !== userId)) {
          return res.status(400).json({ error:'Each group must be unique and link to an eligible user.' });
        }
        groups.set(key, { group:name, user_id:userId });
      }
      const value = { groups:[...groups.values()], sender_id:senderId };
      const result = await supabase.from('app_settings').upsert({ key:KEY, value_json:value, updated_at:new Date().toISOString() }, { onConflict:'key' });
      if (result.error) throw result.error;
      res.json(value);
    } catch (error) { res.status(500).json({ error:error.message || String(error) }); }
  });
}

module.exports = { groupKey, astralMailbox, mailboxMatches, amazonReceiptIdentity, astralReceiptEvidence, loadAstralMappings, registerAstralMappings };
