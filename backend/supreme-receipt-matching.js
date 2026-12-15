'use strict';

const { expectedWebhookItems, parseSupremeWebhookCheckoutAt, tokenScore, norm } = require('./retailer-reconciliation');
const lower = value => String(value || '').trim().toLowerCase();
const refNumber = value => /^\d{6,20}$/.test(String(value || '').trim()) ? String(value).trim() : '';

function matchItems(expected, actual) {
  if (!expected.length || expected.length !== actual.length || expected.length > 12) return 0;
  // An unknown price/color/size can be compared using the other evidence, but a
  // known conflicting variant is not a match. Every line must map one-to-one.
  const candidates = expected.map(item => actual.map((row,index) => {
    const similarity = tokenScore(item.product_name,row.product_name);
    if (similarity < .9 || Number(item.quantity || 1) !== Number(row.quantity || 1)) return null;
    const variants = ['size','style'].filter(key => norm(item[key]) && norm(row[key]));
    if (variants.some(key => norm(item[key]) !== norm(row[key]))) return null;
    if (Number(item.price) > 0 && Number(row.price) > 0 && Math.abs(Number(item.price)-Number(row.price)) > .02) return null;
    return { index, points:similarity*70 + 6*variants.length };
  }).filter(Boolean));
  if (candidates.some(choices => choices.length !== 1)) return 0;
  if (new Set(candidates.map(([choice]) => choice.index)).size !== expected.length) return 0;
  return candidates.reduce((total,[choice]) => total + choice.points, 0) / expected.length;
}

function selectSupremeReceiptCheckout(orders, trackedRows, receipt, account) {
  const ref = refNumber(receipt.order_number);
  const checkoutAt = Date.parse(receipt.retailer_checkout_at);
  const mailbox = lower(account.email);
  if (!account.user_id || !ref || !Number.isFinite(checkoutAt) || !mailbox.includes('@')) return null;
  const tracker = new Map(trackedRows.map(row => [String(row.source_order_id),row]));
  const candidates = [];
  for (const order of orders) {
    if (String(order.user_id) !== String(account.user_id)) continue;
    const tracked = tracker.get(String(order.id));
    const recordedMailbox = lower(order.metadata?.checkout_account_email ||
      (tracked?.source_email === 'waiting-for-imap@local' ? '' : tracked?.source_email));
    if (recordedMailbox && recordedMailbox !== mailbox) continue;
    if ([tracked?.order_number,order.external_order_id,order.metadata?.order_number,order.metadata?.purchase_id]
      .some(value => refNumber(value) && refNumber(value) !== ref)) continue;
    const storedTime = Date.parse(parseSupremeWebhookCheckoutAt(order) || order.created_at);
    if (!Number.isFinite(storedTime)) continue;
    const deltaMinutes = Math.abs(storedTime - checkoutAt)/60000;
    if (deltaMinutes > 7) continue;
    const overlap = matchItems(expectedWebhookItems(order),receipt.items || []);
    if (!overlap) continue;
    const score = overlap + Math.max(0,42-deltaMinutes*6) + (recordedMailbox === mailbox ? 15 : 0);
    candidates.push({ order,score });
  }
  candidates.sort((a,b) => b.score-a.score);
  if (!candidates.length || candidates[0].score < 85 ||
      (candidates.length > 1 && candidates[0].score-candidates[1].score < 12)) return null;
  return candidates[0].order;
}

module.exports = { selectSupremeReceiptCheckout };
