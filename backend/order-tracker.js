const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { PDFParse } = require('pdf-parse');
const crypto = require('crypto');
const cheerio = require('cheerio');
const zlib = require('zlib');
const { encrypt, decrypt } = require('./encryption');
const { parseRetailEmail, expectedWebhookItems, matchScore, mainItemMatch, targetCancellationItemMatches, targetSingleLineDeliveryAlias, deriveOverallStatus, parseSupremeWebhookCheckoutAt, norm: reconcileNorm } = require('./retailer-reconciliation');
const { registerDiscordHistoryImport } = require('./discord-history-import');
const { registerDiscordCheckoutRecovery } = require('./discord-checkout-recovery');
const { amazonReceiptIdentity, astralReceiptEvidence, mailboxMatches } = require('./astral-order-ownership');
const { fetchNightlyMessages, parseNightlyMessage, NIGHTLY_MESSAGE_PAUSE_MS } = require('./overnight-imap');
const { exactArchiveKeys, lookupExactArchiveTargets, retailerSender, retailerOrderNumbers, RETAILERS } = require('./order-email-reference-index');
const { selectSupremeReceiptCheckout } = require('./supreme-receipt-matching');
const { registerUniversalOrderTracker } = require('./universal-order-tracker');
const runtimeWorkload = (() => {
  try { return require('./runtime-workload'); }
  catch (_) { return {}; }
})();
const beginEmailHeavyWork = runtimeWorkload.beginEmailHeavyWork || (() => () => {});
const isTargetCatalogWorkActive = runtimeWorkload.isTargetCatalogWorkActive || (() => false);
const setEmailResumeHandler = runtimeWorkload.setEmailResumeHandler || (() => {});


function createGuardedImapFlow(options = {}, label = 'IMAP') {
  const client = new ImapFlow(options);
  // ImapFlow can emit an `error` event after a socket reset or failed logout. Without a listener,
  // Node treats that event as uncaught and terminates the whole Render process. Keep the failure
  // local to the mailbox scan so reconciliation can continue with the remaining accounts.
  client.on('error', err => {
    const message = err?.message || String(err || 'Unknown IMAP error');
    console.warn(`[${label}] client error: ${message}`);
  });
  return client;
}

async function disposeImapClient(client) {
  if (!client) return;
  try { await client.logout(); }
  catch (_) { try { client.close(); } catch (_) {} }
  try { client.close(); } catch (_) {}
}

const SCAN_INTERVAL_MS = Math.max(60 * 1000, Number(process.env.IMAP_SCAN_INTERVAL_MS || 5 * 60 * 1000));
const RETAILER_EMAIL_PARSER_REVISION_AT = '2026-12-15T18:00:00.000Z';
const SUPREME_EMAIL_PARSER_REVISION_AT = '2026-12-15T18:30:00.000Z';
const COSTCO_RECEIPT_REVISION_AT = '2026-12-22T01:50:00.000Z';
const pauseBetweenNightlyMessages = () => waitMs(NIGHTLY_MESSAGE_PAUSE_MS);
const INITIAL_LOOKBACK_DAYS = Math.max(7, Number(process.env.IMAP_INITIAL_LOOKBACK_DAYS || 365));
const INITIAL_SCAN_START = process.env.IMAP_INITIAL_SCAN_START || '2026-01-01T00:00:00.000Z';
const MAX_MESSAGES_PER_SCAN = Math.max(25, Number(process.env.IMAP_MAX_MESSAGES_PER_SCAN || 75));
const MAX_ACCOUNTS_PER_CYCLE = Math.max(1, Number(process.env.IMAP_MAX_ACCOUNTS_PER_CYCLE || 50));
const MIN_RESCAN_INTERVAL_MS = Math.max(0, Number(process.env.IMAP_MIN_RESCAN_INTERVAL_MS || 2 * 60 * 1000));
const AMAZON_GHOST_GRACE_MS = Math.max(10 * 60 * 1000, Number(process.env.AMAZON_GHOST_GRACE_MS || 20 * 60 * 1000));
// Amazon Fast/webhook IDs are not always the final Amazon order number. A recovery search therefore
// also inspects genuine Amazon confirmation mail close to the webhook timestamp and assigns each
// message to the nearest unused checkout for that exact mailbox. Keep the window bounded so two
// unrelated drops on the same account cannot be joined merely because they happened on the same day.
const AMAZON_EMAIL_MATCH_WINDOW_MS = Math.max(
  30 * 60 * 1000,
  Math.min(24 * 60 * 60 * 1000, Number(process.env.AMAZON_EMAIL_MATCH_WINDOW_MS || 6 * 60 * 60 * 1000))
);
// Amazon can deliver the confirmation well after the checkout webhook. A normal UID-based scan
// cannot see that older time window again once another message advances the checkpoint, so a small
// durable pending-order sweep replays only the exact affected mailbox. This is deliberately bounded
// to recent Amazon orders and one mailbox at a time; it never starts a site-wide reconciliation.
const AMAZON_PENDING_RECHECK_LOOKBACK_MS = Math.max(
  6 * 60 * 60 * 1000,
  Math.min(7 * 24 * 60 * 60 * 1000, Number(process.env.AMAZON_PENDING_RECHECK_LOOKBACK_MS || 36 * 60 * 60 * 1000))
);
const AMAZON_PENDING_RECHECK_COOLDOWN_MS = Math.max(
  5 * 60 * 1000,
  Math.min(6 * 60 * 60 * 1000, Number(process.env.AMAZON_PENDING_RECHECK_COOLDOWN_MS || 15 * 60 * 1000))
);
const AMAZON_PENDING_RECHECK_MAX_ORDERS = Math.max(
  1,
  Math.min(100, Number(process.env.AMAZON_PENDING_RECHECK_MAX_ORDERS || 25))
);
const MACYS_EMAIL_MATCH_WINDOW_MS = Math.max(
  30 * 60 * 1000,
  Math.min(24 * 60 * 60 * 1000, Number(process.env.MACYS_EMAIL_MATCH_WINDOW_MS || 6 * 60 * 60 * 1000))
);
const ORDER_REPAIR_FALLBACK_MAX_MESSAGES = Math.max(50, Math.min(5000, Number(process.env.ORDER_REPAIR_FALLBACK_MAX_MESSAGES || 1000)));
const RECONCILE_IMAP_CONCURRENCY = Math.max(1, Math.min(4, Number(process.env.RECONCILE_IMAP_CONCURRENCY || 2)));
// Keep full-account scans inside Render's memory budget. Retailer messages can contain very large
// HTML/MIME bodies, so concurrent parsers can restart the service before the browser sees a
// completed job. The small Render worker defaults to one mailbox at a time; larger instances can
// opt in to more concurrency through the environment variable.
const FULL_EMAIL_SCAN_CONCURRENCY = Math.max(1, Math.min(6, Number(process.env.FULL_EMAIL_SCAN_CONCURRENCY || 1)));
const IMAP_ACCOUNT_SCAN_DEADLINE_MS = Math.max(30000, Math.min(10 * 60 * 1000, Number(process.env.IMAP_ACCOUNT_SCAN_DEADLINE_MS || 120000)));
// Manual reconcile is an incremental catch-up pass, not a request to hydrate years of mail into
// one process. Every connected mailbox is visited, while at most this many new messages are parsed
// from each mailbox per click. Checkpoints preserve progress and the next click resumes the backlog.
const RECONCILE_MAX_MESSAGES_PER_MAILBOX = Math.max(25, Math.min(500, Number(process.env.RECONCILE_MAX_MESSAGES_PER_MAILBOX || 100)));
// A complete super-admin pass can touch 600+ inboxes. Keep each worker pool short-lived so
// ImapFlow/mailparser objects from earlier mailboxes become collectible before the next group.
// With --expose-gc (see package.json), the explicit collection prevents a long scan from slowly
// filling a small Render instance even when most inboxes contain only one new message.
const RECONCILE_MEMORY_BATCH_SIZE = Math.max(
  5,
  Math.min(100, Number(process.env.RECONCILE_MEMORY_BATCH_SIZE || 20))
);
// Target exact-order repair deliberately advances one physical mailbox at a time. A mailbox may
// contain several Target orders, but only one MIME/IMAP connection is allowed in a repair batch so
// the durable checkpoint can move after every account and Render's small heap can be reclaimed.
const TARGET_REPAIR_MAILBOX_BATCH_SIZE = Math.max(
  1,
  Math.min(3, Number(process.env.TARGET_REPAIR_MAILBOX_BATCH_SIZE || 1))
);
const TARGET_CANCELLATION_REPAIR_MAX_ORDERS = Math.max(
  10,
  Math.min(500, Number(process.env.TARGET_CANCELLATION_REPAIR_MAX_ORDERS || 200))
);
const MICROSOFT_RATE_LIMIT_BACKOFF_MS = Math.max(
  5 * 60 * 1000,
  Math.min(2 * 60 * 60 * 1000, Number(process.env.MICROSOFT_RATE_LIMIT_BACKOFF_MS || 20 * 60 * 1000))
);
// Render can restart a long reconciliation while hundreds of mailboxes are being scanned. Keep
// the mailbox-completion cursor in the existing durable app_settings table so a new process (or a
// later button click) resumes the same run instead of presenting mailbox 1 again. A checkpoint is
// intentionally short-lived: after twelve hours a new run should revisit every mailbox for mail
// that may have arrived since the abandoned job.
const RECONCILE_RESUME_TTL_MS = Math.max(
  60 * 60 * 1000,
  Math.min(7 * 24 * 60 * 60 * 1000, Number(process.env.RECONCILE_RESUME_TTL_MS || 12 * 60 * 60 * 1000))
);
// These retailers were found in the full saved-email export or are explicitly supported by the
// checkout webhooks. Reconciliation pages lightweight metadata for the complete archive, then
// hydrates only lifecycle-looking messages for these stores. This lets a newly improved parser
// repair old `unknown` rows without loading tens of thousands of large marketing-email bodies.
const ARCHIVE_RETAILER_REPLAY_STORES = new Set([
  'amazon','macys','samsclub','boxlunch','booksamillion','crunchyroll',
  'shopifyhazbinhotel','shopifytaylorswift','bestbuy','hottopic','fivebelow','costco',
  'barnesnoble','homedepot','gamestop','premiumbandai','tcgplayer','usmint','temu',
  'lego','fye','autozone','whatnot'
]);
let backgroundAccountCursor = 0;
const userScanJobs = new Map();
const retailerReconcileJobs = new Map();
let checkoutScanRuntime = null;
const checkoutScanTimers = new Map();
const amazonPendingRecheckJobs = new Map();
let amazonPendingRecheckRunning = false;
let amazonManualRecheckPriority = null;
let historicalRepairRunning = false;
let historicalRepairCandidateCursor = 0;
const orderEmailRepairJobs = new Map();
let emailHeavyWorkLease = null;
const microsoftBackoffUntilByMailbox = new Map();

const waitMs = ms => new Promise(resolve => setTimeout(resolve, ms));

function amazonManualRecheckPriorityActive() {
  if (!amazonManualRecheckPriority) return false;
  if (Date.now() - Number(amazonManualRecheckPriority.requested_at || 0) > 30 * 60 * 1000) {
    amazonManualRecheckPriority = null;
    return false;
  }
  return true;
}

function isMicrosoftMailbox(account = {}) {
  const provider = lower(account.provider?.name || account.provider || '');
  const email = lower(account.email || '');
  return /microsoft|outlook|hotmail|office365|live/.test(provider) || /@(outlook|hotmail|live|msn)\./.test(email);
}

function isMicrosoftRateLimitError(error) {
  const message = lower(describeImapError(error));
  return /aadsts90055|excessive request rate|too many requests|rate.?limit|temporarily throttled/.test(message);
}

function microsoftBackoffRemainingMs(account = {}) {
  if (!isMicrosoftMailbox(account)) return 0;
  const key = lower(account.email);
  let until = Number(microsoftBackoffUntilByMailbox.get(key) || 0);
  const lastError = clean(account.last_error || '');
  const lastAttempt = new Date(account.last_scan_at || account.updated_at || 0).getTime();
  if (lastError && /aadsts90055|excessive request rate|too many requests|rate.?limit|temporarily throttled/i.test(lastError) && Number.isFinite(lastAttempt)) {
    until = Math.max(until, lastAttempt + MICROSOFT_RATE_LIMIT_BACKOFF_MS);
  }
  if (until <= Date.now()) {
    microsoftBackoffUntilByMailbox.delete(key);
    return 0;
  }
  return until - Date.now();
}

async function recordMicrosoftRateLimit(supabase, account, error) {
  if (!isMicrosoftMailbox(account) || !isMicrosoftRateLimitError(error)) return false;
  const now = new Date().toISOString();
  const message = `Microsoft rate limit; retry after ${Math.ceil(MICROSOFT_RATE_LIMIT_BACKOFF_MS / 60000)} minutes. ${describeImapError(error)}`.slice(0, 1000);
  microsoftBackoffUntilByMailbox.set(lower(account.email), Date.now() + MICROSOFT_RATE_LIMIT_BACKOFF_MS);
  try {
    await upsertScanState(supabase, account, { last_scan_at:now, last_error:message, is_enabled:true });
  } catch (_) {}
  return true;
}

// Full mailbox scans and exact historical repairs share one process-wide lease. A caller that
// already owns the lease passes its token into nested scan/repair helpers; every scheduled job is
// non-blocking and simply defers when a manual reconciliation owns the worker.
async function acquireEmailHeavyWork(owner, options = {}) {
  const inheritedToken = clean(options.token || '');
  if (emailHeavyWorkLease && inheritedToken && emailHeavyWorkLease.token === inheritedToken) {
    return { token:inheritedToken, release:() => {}, inherited:true };
  }
  const shouldWait = options.wait === true;
  const timeoutMs = Math.max(1000, Number(options.timeoutMs || 30 * 60 * 1000));
  const startedAt = Date.now();
  while (emailHeavyWorkLease || isTargetCatalogWorkActive()) {
    if (!shouldWait || Date.now() - startedAt >= timeoutMs) return null;
    if (typeof options.onWait === 'function') {
      try { options.onWait({ owner:emailHeavyWorkLease?.owner || 'target-catalog', waitedMs:Date.now() - startedAt }); } catch (_) {}
    }
    await waitMs(1000);
  }
  const token = crypto.randomUUID();
  emailHeavyWorkLease = { token, owner:clean(owner || 'email-work'), started_at:new Date().toISOString() };
  const releaseRuntimeWork = beginEmailHeavyWork();
  let released = false;
  return {
    token,
    inherited:false,
    release() {
      if (released) return;
      released = true;
      if (emailHeavyWorkLease?.token === token) emailHeavyWorkLease = null;
      releaseRuntimeWork();
    }
  };
}

function updateRetailerReconcileJob(job, stage, percent, message, details = {}) {
  if (!job) return;
  Object.assign(job, details, {
    stage:clean(stage || job.stage || 'running'),
    percent:Math.max(0, Math.min(100, Number(percent ?? job.percent ?? 0))),
    message:clean(message || job.message || 'Reconciling retailer emails…'),
    heartbeat_at:new Date().toISOString()
  });
}

function retailerReconcileJobView(job) {
  if (!job) return { status:'idle' };
  return {
    id:job.id,
    status:job.status,
    stage:job.stage || 'running',
    percent:Number(job.percent || 0),
    message:job.message || '',
    started_at:job.started_at,
    heartbeat_at:job.heartbeat_at || job.started_at,
    finished_at:job.finished_at,
    error:job.error,
    stage_errors:Array.isArray(job.stage_errors) ? job.stage_errors : [],
    resumed_from_checkpoint:Boolean(job.resumed_from_checkpoint),
    resumed_target_mailboxes:Number(job.target_checkpoint?.completed_count || 0),
    total_target_mailboxes:Number(job.target_checkpoint?.total_mailboxes || 0),
    resumed_mailboxes:Number(job.scan_checkpoint?.completed_count || 0),
    total_mailboxes:Number(job.scan_checkpoint?.total_accounts || 0),
    result:job.status === 'complete' ? job.result : null
  };
}

function retailerReconcileSettingKey(userId) {
  return `order_tracker_reconcile_job:${String(userId || '')}`;
}

function mailboxCheckpointKey(account = {}) {
  // Use the effective website owner rather than the importer/archive owner. An imported mailbox
  // can later become directly attached to the same user profile; the physical mailbox should
  // still map to the same resume cursor across that representation change.
  return `${String(account.user_id || account.archive_user_id || '')}:${lower(account.email)}`;
}

function targetRepairMailboxKey(order = {}) {
  const owner = String(order.user_id || '');
  const email = lower(order.source_email || '');
  if (email && email.includes('@')) return `${owner}:${email}`;
  return `${owner}:profile:${String(order.profile_id || order.id || 'unmapped')}`;
}

function serializableRetailerReconcileJob(job = {}) {
  return {
    id:job.id,
    status:job.status,
    stage:job.stage,
    percent:Number(job.percent || 0),
    message:job.message || '',
    started_at:job.started_at,
    heartbeat_at:job.heartbeat_at,
    finished_at:job.finished_at || null,
    error:job.error || null,
    stage_errors:Array.isArray(job.stage_errors) ? job.stage_errors.slice(-100) : [],
    resumed_from_checkpoint:Boolean(job.resumed_from_checkpoint),
    target_checkpoint:job.target_checkpoint || null,
    scan_checkpoint:job.scan_checkpoint || null,
    result:job.status === 'complete' ? (job.result || null) : null
  };
}

async function loadDurableRetailerReconcileJob(supabase, userId) {
  const response = await supabase.from('app_settings')
    .select('value_json')
    .eq('key', retailerReconcileSettingKey(userId))
    .maybeSingle();
  if (response.error) throw response.error;
  return response.data?.value_json || null;
}

async function persistRetailerReconcileJob(supabase, userId, job) {
  const payload = {
    key:retailerReconcileSettingKey(userId),
    value_json:serializableRetailerReconcileJob(job),
    updated_at:new Date().toISOString()
  };
  const response = await supabase.from('app_settings').upsert(payload, { onConflict:'key' });
  if (response.error) throw response.error;
  return payload.value_json;
}

function durableRetailerJobCanResume(job) {
  if (!job?.id || job.status === 'complete') return false;
  const heartbeat = new Date(job.heartbeat_at || job.started_at || 0).getTime();
  return Number.isFinite(heartbeat) && heartbeat > 0 && Date.now() - heartbeat <= RECONCILE_RESUME_TTL_MS;
}

const yieldReconcileTurn = () => new Promise(resolve => setImmediate(resolve));

function notifyCheckoutForOrderTracker(userId, orderId) {
  if (!userId || !orderId || !checkoutScanRuntime) return;
  const key = String(userId);
  const existing = checkoutScanTimers.get(key);
  if (existing) {
    existing.orderIds.add(String(orderId));
    return;
  }
  const orderIds = new Set([String(orderId)]);
  const timer = setTimeout(() => {
    checkoutScanTimers.delete(key);
    Promise.resolve(checkoutScanRuntime(key, [...orderIds])).catch(err => console.error('Checkout-triggered Order Tracker refresh failed:', err.message || err));
  }, 5000);
  timer.unref?.();
  checkoutScanTimers.set(key, { orderIds });
}

function clean(v) { return String(v || '').trim(); }
function lower(v) { return clean(v).toLowerCase(); }
function normalizeUsPostalCode(value) {
  const match = clean(value).match(/(?:^|\D)(\d{5})(?:-\d{4})?(?:\D|$)/);
  return match ? match[1] : '';
}

async function parseMailboxMessage(source) {
  const parsed = await simpleParser(source);
  // The tracker never stores attachment bytes. simpleParser does, however, materialize every
  // attachment as a Buffer. Drop those buffers immediately while retaining the attachment count
  // used by Email Center metadata. The original RFC822 source is also released by each caller
  // before the database work starts.
  const attachments = Array.isArray(parsed.attachments) ? parsed.attachments : [];
  parsed._attachmentCount = attachments.length;
  for (const attachment of attachments) {
    if (attachment && typeof attachment === 'object') attachment.content = null;
  }
  parsed.attachments = [];
  return parsed;
}

async function releaseMailboxBatchMemory() {
  await yieldReconcileTurn();
  if (typeof global.gc !== 'function') return false;
  try {
    global.gc();
    return true;
  } catch (_) {
    return false;
  }
}
function walmartOrderNumberVariants(value) {
  const raw = clean(value).replace(/^#+/, '').replace(/[.,)\]]+$/, '');
  const compact = normalizeOrderRef(raw);
  const variants = new Set([raw]);
  if (/^\d{15}$/.test(compact)) {
    variants.add(compact);
    variants.add(`${compact.slice(0, 7)}-${compact.slice(7)}`);
  }
  return [...variants].filter(Boolean);
}

function orderNumberSearchVariants(store, value) {
  const raw = clean(value);
  if (!raw) return [];
  return normalizeStoreKey(store) === 'walmart' ? walmartOrderNumberVariants(raw) : [raw];
}

function rawMessageContainsOrderNumber(orderNumber, envelope = {}, source = null, store = '') {
  const variants = orderNumberSearchVariants(store, orderNumber).map(lower).filter(Boolean);
  if (!variants.length) return false;
  const subject = lower(envelope?.subject || '');
  const raw = Buffer.isBuffer(source) ? source.toString('utf8') : String(source || '');
  const haystacks = [subject, raw.toLowerCase()];
  if (variants.some(needle => haystacks.some(haystack => haystack.includes(needle)))) return true;

  // Historical Discord embeds store Walmart references without punctuation, while Walmart mail
  // renders the same 15 digits as 7 digits + a dash + 8 digits. Compare only complete Walmart
  // reference-shaped tokens so unrelated phone, payment, and tracking digits cannot match.
  if (normalizeStoreKey(store) === 'walmart') {
    const expected = normalizeOrderRef(orderNumber);
    for (const haystack of haystacks) {
      for (const match of haystack.matchAll(/\b(\d{7}(?:-|=2d)?\d{8})\b/gi)) {
        if (normalizeOrderRef(String(match[1]).replace(/=2d/gi, '-')) === expected) return true;
      }
    }
  }
  return false;
}

function rawMessageLooksLikeAmazonConfirmation(envelope = {}, source = null) {
  const addresses = [];
  for (const field of ['from','sender','replyTo']) {
    const values = Array.isArray(envelope?.[field]) ? envelope[field] : [];
    for (const value of values) addresses.push(`${value?.name || ''} ${value?.address || ''}`);
  }
  const subject = lower(envelope?.subject || '');
  const raw = Buffer.isBuffer(source) ? source.toString('utf8') : String(source || '');
  const header = lower(raw.slice(0, 40000));
  const amazonIdentity = /(?:^|[.@\s-])amazon(?:\.com)?\b/.test(lower(addresses.join(' '))) ||
    /(?:from|sender):[^\r\n]*@(?:[^\s>]+\.)?amazon\.(?:com|ca|co\.uk)\b/i.test(raw.slice(0, 20000));
  // Amazon's current receipt subject can be "Ordered 3 items: Toys & Games" instead of
  // the older "Ordered: Product" form. Both are real confirmation messages.
  const confirmationSubject = /\bordered(?::|\s+\d+\s+items?\b)|order confirmation|your amazon(?:\.com)? order|thanks for your order|thank you for your order/.test(subject);
  const confirmationBody = /\b(?:order|amazon order)\s*(?:number|#)|view or manage (?:your )?order|order total/.test(header);
  return amazonIdentity && (confirmationSubject || confirmationBody);
}

function rawMessageLooksLikeMacysConfirmation(envelope = {}, source = null) {
  const addresses = [];
  for (const field of ['from','sender','replyTo']) {
    const values = Array.isArray(envelope?.[field]) ? envelope[field] : [];
    for (const value of values) addresses.push(`${value?.name || ''} ${value?.address || ''}`);
  }
  const subject = lower(envelope?.subject || '');
  const raw = Buffer.isBuffer(source) ? source.toString('utf8') : String(source || '');
  const macysIdentity = /macy'?s|@[^\s>]*macys\.com\b/i.test(`${addresses.join(' ')} ${raw.slice(0,20000)}`);
  const confirmation = /order confirmation|thanks for your order|thank you for your order|we(?:'|’)ve received your order|order received/.test(subject);
  return macysIdentity && confirmation;
}
function normalizeMailboxPassword(v, providerName = '') {
  const value = clean(v);
  // Google displays 16-character app passwords in four groups. IMAP expects the same password without spaces.
  if (providerName === 'gmail') return value.replace(/\s+/g, '');
  return value;
}
function money(v) {
  const n = Number(String(v || '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}
function htmlEscape(v) {
  return String(v || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function sanitizeReceiptHtml(value) {
  return String(value || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<(?:iframe|object|embed|form)\b[^>]*>[\s\S]*?<\/(?:iframe|object|embed|form)>/gi, '')
    .replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
}

function htmlToReadableEmailText(value) {
  const html = String(value || '');
  if (!html) return '';
  try {
    const $ = cheerio.load(html, { decodeEntities: true });
    $('script,style,head,title,meta,link,noscript,svg').remove();
    // Retailers such as Target deliberately inject thousands of invisible preheader glyphs.
    // They are harmless in an email client but poison plain-text parsing and our email viewer.
    $('[aria-hidden="true"], [hidden]').remove();
    $('*').each((_, el) => {
      const style = lower($(el).attr('style') || '').replace(/\s+/g, '');
      // Do not remove a whole element merely because it has font-size:0. Walmart's current
      // MJML templates use font-size:0 on nearly every layout table/cell to suppress inline-block
      // whitespace, then restore a visible font size on descendants. Removing the wrapper erases
      // the order number, total, products, tracking, and delivery text from HTML-only messages.
      if (/display:none|visibility:hidden|mso-hide:all|max-height:0(?:px)?/.test(style)) $(el).remove();
    });
    $('br').replaceWith('\n');
    $('p,div,tr,li,h1,h2,h3,h4,h5,h6,section,article,table').each((_, el) => $(el).append('\n'));
    return String($.root().text() || '')
      .replace(/[\u00ad\u034f\u2007\u200b-\u200f\u2060\ufeff]/g, ' ')
      .replace(/&#(?:8199|847);/gi, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } catch (_) { return ''; }
}

function readableEmailText(parsed = {}, store = '') {
  const plain = clean(parsed.text || '').replace(/\u0000/g, '');
  if (store === 'costco' || retailerSender(parsed.from?.text || parsed.from, 'costco')) {
    const rendered = htmlToReadableEmailText(parsed.html || '');
    const cleaned = costcoContainsMarkup(plain) ? htmlToReadableEmailText(plain) : plain;
    // Costco's purported text/plain part can be a large Outlook layout table.
    // Prefer the complete order summary from the readable HTML, not the longer MIME part.
    return (rendered && (extractCostcoOrderAmounts(rendered,'confirmed').total != null ||
      costcoContainsMarkup(plain) || !cleaned)) ? rendered : (cleaned || rendered);
  }
  const htmlText = htmlToReadableEmailText(parsed.html || '');
  if (!htmlText) return plain;
  if (!plain) return htmlText;
  // Prefer HTML-derived text when the text/plain alternative is mostly Target preheader noise,
  // or when HTML contains materially more useful retailer content.
  const plainNoise = (plain.match(/&#(?:8199|847);/gi) || []).length + (plain.match(/[\u034f\u2007\u00ad]/g) || []).length;
  const usefulPlain = plain.replace(/&#(?:8199|847);/gi, '').replace(/[\u034f\u2007\u00ad\s]/g, '').length;
  const usefulHtml = htmlText.replace(/\s/g, '').length;
  if (plainNoise >= 20 || usefulHtml > Math.max(250, usefulPlain * 1.25)) return htmlText;
  return plain;
}


function archivedTargetBodyNeedsRepair(value = {}) {
  const bodyText = clean(value.body_text || value.text || value.snippet || '');
  const bodyHtml = clean(value.body_html || value.html || '');
  const combined = `${bodyText}
${bodyHtml}`;
  const noiseCount = (combined.match(/&#(?:8199|847);/gi) || []).length + (combined.match(/[\u034f\u2007\u00ad]/g) || []).length;
  const usefulText = bodyText
    .replace(/&#(?:8199|847);/gi, ' ')
    .replace(/[\u034f\u2007\u00ad]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const htmlReadable = bodyHtml ? htmlToReadableEmailText(bodyHtml) : '';
  return noiseCount >= 20 || (!htmlReadable && usefulText.length < 80);
}

async function backfillDamagedTargetArchiveCopies(supabase, account, archivedRow, row) {
  if (!archivedRow?.id || lower(row.store) !== 'target' || archivedTargetBodyNeedsRepair(row)) return 0;
  if (!clean(row.order_number) || !clean(row.email_type) || !clean(row.subject)) return 0;
  try {
    const q = await supabase.from('email_messages')
      .select('id,body_text,body_html,snippet')
      .eq('user_id', row.user_id)
      .eq('mailbox_email', row.mailbox_email)
      .eq('order_number', row.order_number)
      .eq('email_type', row.email_type)
      .eq('subject', row.subject)
      .limit(25);
    if (q.error) return 0;
    let repaired = 0;
    for (const old of q.data || []) {
      if (String(old.id) === String(archivedRow.id) || !archivedTargetBodyNeedsRepair(old)) continue;
      const patch = {
        body_text: row.body_text,
        body_html: row.body_html,
        snippet: row.snippet,
        updated_at: new Date().toISOString()
      };
      const r = await supabase.from('email_messages').update(patch).eq('id', old.id);
      if (!r.error) repaired++;
    }
    return repaired;
  } catch (_) { return 0; }
}

function providerForEmail(email) {
  const domain = lower(email).split('@')[1] || '';
  if (domain === 'gmail.com' || domain === 'googlemail.com') return { name: 'gmail', host: 'imap.gmail.com', port: 993, secure: true };
  if (['outlook.com','hotmail.com','live.com','msn.com'].includes(domain)) return { name: 'outlook', host: 'outlook.office365.com', port: 993, secure: true };
  if (['yahoo.com','ymail.com','rocketmail.com'].includes(domain)) return { name: 'yahoo', host: 'imap.mail.yahoo.com', port: 993, secure: true };
  if (['icloud.com','me.com','mac.com'].includes(domain)) return { name: 'icloud', host: 'imap.mail.me.com', port: 993, secure: true };
  return null;
}

function providerFromImportedRow(row = {}) {
  const emailProvider = providerForEmail(row.email);
  const rawProvider = lower(row.provider || row.provider_name || '');
  const host = clean(row.imap_host || row.host || emailProvider?.host);
  const port = Number(row.imap_port || row.port || emailProvider?.port || 993);
  const secure = row.imap_secure == null ? (emailProvider?.secure !== false) : !!row.imap_secure;
  let name = emailProvider?.name || rawProvider.replace(/[^a-z0-9]/g, '') || 'imap';
  if (/outlook|hotmail|microsoft|live/.test(rawProvider)) name = 'outlook';
  if (/gmail|google/.test(rawProvider)) name = 'gmail';
  if (/yahoo/.test(rawProvider)) name = 'yahoo';
  if (/icloud|apple/.test(rawProvider)) name = 'icloud';
  if (!host) return null;
  return { name, host, port, secure };
}

function decryptQuiet(value) {
  try { return value ? decrypt(value) : ''; } catch (_) { return ''; }
}

function parseCsvRecords(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  const input = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else {
      if (ch === '"') quoted = true;
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
      else field += ch;
    }
  }
  if (field.length || row.length) { row.push(field.replace(/\r$/, '')); rows.push(row); }
  if (!rows.length) return [];
  const headers = rows.shift().map(h => clean(h));
  return rows.filter(r => r.some(v => clean(v))).map(values => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = values[i] == null ? '' : values[i]; });
    return obj;
  });
}

async function fetchAllSupabaseRows(queryFactory, pageSize = 1000) {
  const out = [];
  for (let from = 0; ; from += pageSize) {
    const r = await queryFactory().range(from, from + pageSize - 1);
    if (r.error) throw r.error;
    const batch = r.data || [];
    out.push(...batch);
    if (batch.length < pageSize) break;
  }
  return out;
}

async function fetchEmailArchiveRowsByIds(supabase, userId, ids = [], columns = '*', chunkSize = 75) {
  const out = [];
  const uniqueIds = [...new Set((ids || []).filter(Boolean).map(String))];
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    let query = supabase.from('email_messages').select(columns).in('id', chunk);
    // A null scope is used only by the super-admin Pokemon Center repair. Pokemon Center is the
    // one retailer whose queue can send several users' confirmations to the first profile's inbox.
    // Every other caller continues supplying a user id and remains user-scoped.
    if (userId) query = query.eq('user_id', userId);
    const r = await query;
    if (r.error) throw r.error;
    out.push(...(r.data || []));
  }
  return out;
}

async function fetchRecentEmailArchiveByStore(supabase, userId, store, columns, limit = 1000) {
  // Do not ask PostgREST/Postgres to sort and return hundreds/thousands of large MIME/HTML
  // bodies in one statement. First fetch only primary keys through the indexed user/date path,
  // then hydrate those rows in small PK batches. This keeps each DB statement comfortably below
  // hosted statement_timeout even when some retailer emails contain very large HTML bodies.
  const meta = await supabase.from('email_messages').select('id,received_at')
    .eq('user_id', userId).eq('store', store)
    .order('received_at', { ascending:false }).limit(limit);
  if (meta.error) throw meta.error;
  const ids = (meta.data || []).map(x => x.id).filter(Boolean);
  const rows = await fetchEmailArchiveRowsByIds(supabase, userId, ids, columns, 60);
  const rank = new Map((meta.data || []).map((x,i)=>[String(x.id),i]));
  rows.sort((a,b)=>(rank.get(String(a.id)) ?? Number.MAX_SAFE_INTEGER)-(rank.get(String(b.id)) ?? Number.MAX_SAFE_INTEGER));
  return rows;
}

function archiveRetailerReplayClassification(row = {}) {
  const subject = clean(row.subject || '');
  const preview = clean(row.snippet || '');
  const storedStore = normalizeStoreKey(row.store || '');
  const inferredStore = normalizeStoreKey(detectStore(row.from_text || '', subject, preview));
  const store = ARCHIVE_RETAILER_REPLAY_STORES.has(storedStore) ? storedStore : inferredStore;
  if (!ARCHIVE_RETAILER_REPLAY_STORES.has(store)) return null;
  const status = detectRetailerEmailStatus(store, subject, preview);
  if (!['confirmed','processing','shipped','delivered','canceled','refunded','payment_needed'].includes(status)) return null;
  return { store, status };
}

async function fetchGeneralRetailerArchiveCandidates(supabase, userId, columns) {
  // The saved-email export proved that valid Macy's, Costco, Barnes & Noble, Home Depot, and other
  // retailer messages were already in the database as store=unknown. Scan the complete lightweight
  // metadata index so age and inbox volume cannot push those rows outside a newest-N window. Only
  // hydrate messages whose sender/subject/snippet looks like an actual lifecycle event.
  const metadata = await fetchAllSupabaseRows(() => {
    let query = supabase.from('email_messages')
      .select('id,user_id,received_at,subject,from_text,mailbox_email,store,email_type,order_number,snippet,is_order_related')
      .order('received_at', { ascending:false });
    if (userId) query = query.eq('user_id', userId);
    return query;
  }, 750);
  const relevant = metadata.filter(row => row?.id && archiveRetailerReplayClassification(row));
  const rows = await fetchEmailArchiveRowsByIds(supabase, userId, relevant.map(row => row.id), columns, 50);
  rows.sort((a,b) => new Date(a.received_at || 0) - new Date(b.received_at || 0));
  return { rows, metadata_scanned:metadata.length, candidates_found:relevant.length };
}

async function fetchTargetDeliveredArchiveForStuckOrders(supabase, userId, columns, limit = 250) {
  // A Target delivery can already be linked while the order card remains confirmed/shipped when
  // Target substituted an internal fulfillment title. Fetch those exact linked delivery messages
  // independently of the newest-N archive window so manual reconciliation can repair old orders.
  const stuck = await fetchAllSupabaseRows(() => supabase.from('tracked_orders')
    .select('id')
    .eq('user_id', userId)
    .eq('store', 'target')
    .in('status', ['waiting_confirmation','confirmed','processing','shipped'])
    .order('order_date', { ascending:false }), 500);
  const orderIds = (stuck || []).map(row => row.id).filter(Boolean).slice(0, 1000);
  if (!orderIds.length) return [];

  const emailIds = new Set();
  const messageIds = new Set();
  for (let i = 0; i < orderIds.length; i += 100) {
    const chunk = orderIds.slice(i, i + 100);
    try {
      const links = await supabase.from('tracked_order_emails').select('email_id')
        .in('order_id', chunk).eq('event_type', 'delivered');
      if (!links.error) for (const row of links.data || []) if (row.email_id) emailIds.add(String(row.email_id));
    } catch (_) {}
    try {
      const events = await supabase.from('tracked_order_events').select('message_id')
        .eq('user_id', userId).in('order_id', chunk).eq('status', 'delivered');
      if (!events.error) for (const row of events.data || []) if (row.message_id) messageIds.add(String(row.message_id));
    } catch (_) {}
  }

  const merged = new Map();
  const byId = await fetchEmailArchiveRowsByIds(supabase, userId, [...emailIds].slice(0, limit), columns, 50);
  for (const row of byId) merged.set(String(row.id || row.message_id), row);
  const messageList = [...messageIds].slice(0, limit);
  for (let i = 0; i < messageList.length; i += 50) {
    const result = await supabase.from('email_messages').select(columns)
      .eq('user_id', userId).in('message_id', messageList.slice(i, i + 50));
    if (result.error) throw result.error;
    for (const row of result.data || []) merged.set(String(row.id || row.message_id), row);
  }
  return [...merged.values()].filter(row => {
    if (lower(row.store) !== 'target') return false;
    return lower(row.email_type) === 'delivered' || detectStatus(row.subject || '', archivedRetailerReadableText(row)) === 'delivered';
  }).slice(0, limit);
}

async function fetchLinkedRetailerArchiveForOrders(supabase, userId, orderIds = [], store, columns, limit = 600) {
  // Rehydrate the exact messages already attached to damaged historical orders, even when those
  // messages were archived as `unknown` by an older classifier and have fallen outside the newest-N
  // archive window. Replaying them upgrades type, total, tracking, and final status idempotently.
  const ids = [...new Set((orderIds || []).filter(Boolean).map(String))].slice(0, 1000);
  if (!ids.length) return [];
  const emailIds = new Set();
  const messageIds = new Set();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    try {
      const links = await supabase.from('tracked_order_emails').select('email_id').in('order_id', chunk);
      if (!links.error) for (const row of links.data || []) if (row.email_id) emailIds.add(String(row.email_id));
    } catch (_) {}
    try {
      const events = await supabase.from('tracked_order_events').select('message_id')
        .eq('user_id', userId).in('order_id', chunk);
      if (!events.error) for (const row of events.data || []) if (row.message_id) messageIds.add(String(row.message_id));
    } catch (_) {}
    try {
      const legacy = await supabase.from('email_messages').select('id,message_id')
        .eq('user_id', userId).in('linked_order_id', chunk);
      if (!legacy.error) for (const row of legacy.data || []) {
        if (row.id) emailIds.add(String(row.id));
        if (row.message_id) messageIds.add(String(row.message_id));
      }
    } catch (_) {}
  }

  const merged = new Map();
  const byId = await fetchEmailArchiveRowsByIds(supabase, userId, [...emailIds].slice(0, limit), columns, 50);
  for (const row of byId) merged.set(String(row.id || row.message_id), row);
  const remaining = Math.max(0, limit - merged.size);
  const messages = remaining > 0 ? [...messageIds].slice(0, remaining) : [];
  for (let i = 0; i < messages.length; i += 50) {
    const result = await supabase.from('email_messages').select(columns)
      .eq('user_id', userId).in('message_id', messages.slice(i, i + 50));
    if (result.error) throw result.error;
    for (const row of result.data || []) merged.set(String(row.id || row.message_id), row);
  }
  const wantedStore = normalizeStoreKey(store);
  return [...merged.values()].filter(row => {
    const archivedText = archivedRetailerReadableText(row);
    const storedStore = normalizeStoreKey(row.store || '');
    const detectedStore = normalizeStoreKey(detectStore(row.from_text || '', row.subject || '', archivedText));
    return storedStore === wantedStore || detectedStore === wantedStore;
  }).slice(0, limit);
}

function walmartArchiveRowMatchesTrackedOrder(row = {}, order = {}) {
  if (normalizeStoreKey(order.store || '') !== 'walmart') return false;
  if (lower(row.mailbox_email) !== lower(order.source_email)) return false;
  const expected = normalizeOrderRef(order.order_number);
  if (!/^\d{15}$/.test(expected)) return false;
  if (normalizeOrderRef(row.order_number) === expected) return true;
  const source = `${row.body_text || ''}\n${row.body_html || ''}\n${row.snippet || ''}`;
  return rawMessageContainsOrderNumber(order.order_number, { subject:row.subject || '' }, source, 'walmart');
}

async function fetchWalmartArchiveCandidatesForOrders(supabase, userId, trackedRows = [], columns = '*', limit = 1500) {
  // Historical Discord orders are created after the original mailbox scan. Their Walmart email
  // may therefore already exist in email_messages but have no tracked_order_emails row yet. A
  // newest-N archive replay cannot recover that case, so locate candidates by the exact Walmart
  // reference and expected receiving mailbox across the complete relevant date span.
  const targets = (trackedRows || []).filter(order =>
    normalizeStoreKey(order.store || '') === 'walmart' &&
    lower(order.source_email).includes('@') &&
    /^\d{15}$/.test(normalizeOrderRef(order.order_number))
  );
  if (!targets.length) return { rows:[], metadata_scanned:0, candidates_found:0 };

  const targetRefs = new Set(targets.map(order => normalizeOrderRef(order.order_number)));
  const targetMailboxes = new Set(targets.map(order => lower(order.source_email)));
  const dates = targets.map(order => new Date(order.order_date || 0).getTime()).filter(Number.isFinite).filter(ms => ms > 0);
  const sinceIso = new Date(Math.max(0, (dates.length ? Math.min(...dates) : Date.now() - 365 * 86400000) - 7 * 86400000)).toISOString();
  const metadata = new Map();
  const metadataColumns = 'id,received_at,subject,from_text,email_type,order_number,mailbox_email,store';

  // Exact stored-order-number lookup is cheap and remains valid even when fulfillment happened
  // months after checkout. Query both compact and display-dash forms used by Walmart.
  const storedVariants = [...new Set(targets.flatMap(order => walmartOrderNumberVariants(order.order_number)))];
  for (let i = 0; i < storedVariants.length; i += 75) {
    const result = await supabase.from('email_messages').select(metadataColumns)
      .eq('user_id', userId).in('order_number', storedVariants.slice(i, i + 75));
    if (result.error) throw result.error;
    for (const row of result.data || []) if (row.id) metadata.set(String(row.id), row);
  }

  // Older archive rows can have store=walmart but no stored order_number because they were parsed
  // before Walmart's 7+8 dash format was supported. Page lightweight metadata, then hydrate only
  // plausible lifecycle mail in the expected mailboxes and verify the full 15-digit reference.
  let from = 0;
  const pageSize = 1000;
  while (from < 25000) {
    const result = await supabase.from('email_messages').select(metadataColumns)
      .eq('user_id', userId).eq('store', 'walmart').gte('received_at', sinceIso)
      .order('received_at', { ascending:false }).range(from, from + pageSize - 1);
    if (result.error) throw result.error;
    for (const row of result.data || []) if (row.id) metadata.set(String(row.id), row);
    if (!result.data || result.data.length < pageSize) break;
    from += pageSize;
  }

  const plausible = [...metadata.values()].filter(row => {
    if (!targetMailboxes.has(lower(row.mailbox_email))) return false;
    if (targetRefs.has(normalizeOrderRef(row.order_number))) return true;
    const status = lower(row.email_type || detectStatus(row.subject || '', ''));
    return ['confirmed','processing','shipped','delivered','canceled','refunded'].includes(status) ||
      /order|delivery|shipped|arrived|cancel|refund/i.test(clean(row.subject));
  }).slice(0, Math.max(1, Math.min(3000, Number(limit || 1500))));

  const hydrated = await fetchEmailArchiveRowsByIds(supabase, userId, plausible.map(row => row.id), columns, 50);
  const exact = hydrated.filter(row => targets.some(order => walmartArchiveRowMatchesTrackedOrder(row, order)));
  exact.sort((a,b) => new Date(a.received_at || 0) - new Date(b.received_at || 0));
  return { rows:exact, metadata_scanned:metadata.size, candidates_found:exact.length, since:sinceIso };
}


function isPokemonCenterOrderEmailMetadata(row = {}) {
  const subject = clean(row.subject || '');
  const type = lower(row.email_type || '');
  const orderNo = clean(row.order_number || '');
  if (/^P\d{6,}$/i.test(orderNo)) return true;
  if (['confirmed','processing','shipped','delivered','canceled','refunded'].includes(type)) return true;
  return /thank you for shopping at pokemoncenter\.com|pokemon center order is on its way|package will arrive soon|package has been delivered|running a little behind|pokemon center.*(?:cancel|refund)|(?:cancel|refund).*pokemon center/i.test(subject);
}

async function fetchPokemonCenterArchiveCandidates(supabase, userId, columns, trackedRows = []) {
  // Pokemon Center mailboxes can contain a huge amount of marketing mail. A newest-N query is
  // therefore unsafe: legitimate July confirmations can fall outside the first 1,000 rows even
  // though the tracked P-orders are still visible. Scan lightweight metadata for the full tracked
  // order date span, keep only order lifecycle subjects/order numbers, then hydrate those rows.
  const dates = (trackedRows || []).map(r => new Date(r.order_date || r.created_at || 0).getTime()).filter(Number.isFinite).filter(ms => ms > 0);
  const earliest = dates.length ? Math.min(...dates) : Date.now() - 180 * 86400000;
  const sinceIso = new Date(Math.max(0, earliest - 14 * 86400000)).toISOString();
  const metaRows = [];
  const pageSize = 1000;
  for (const store of ['pokemoncenter','pokemon']) {
    let from = 0;
    while (true) {
      let query = supabase.from('email_messages')
        .select('id,received_at,subject,email_type,order_number,mailbox_email,store')
        .eq('store', store)
        .gte('received_at', sinceIso)
        .order('received_at', { ascending:false })
        .range(from, from + pageSize - 1);
      // Super-admin reconciliation passes null to search the complete website archive. This is
      // intentionally Pokemon Center-only; Stellar may reuse the first queue entry's email while
      // the exact P-number and webhook Profile still identify a different checkout owner.
      if (userId) query = query.eq('user_id', userId);
      const r = await query;
      if (r.error) throw r.error;
      metaRows.push(...(r.data || []));
      if (!r.data || r.data.length < pageSize) break;
      from += pageSize;
      // Safety valve: metadata is tiny, but do not allow a malformed archive to create an
      // unbounded interactive job. 25k rows is far beyond the expected Pokemon Center volume.
      if (from >= 25000) break;
    }
  }
  const seen = new Set();
  const relevantMeta = metaRows.filter(row => {
    if (!row?.id || seen.has(String(row.id))) return false;
    seen.add(String(row.id));
    return isPokemonCenterOrderEmailMetadata(row);
  });
  const ids = relevantMeta.map(x => x.id);
  const rows = await fetchEmailArchiveRowsByIds(supabase, userId, ids, columns, 50);
  const rank = new Map(relevantMeta.map((x,i)=>[String(x.id),i]));
  rows.sort((a,b)=>(rank.get(String(a.id)) ?? Number.MAX_SAFE_INTEGER)-(rank.get(String(b.id)) ?? Number.MAX_SAFE_INTEGER));
  return { rows, metadata_scanned: metaRows.length, candidates_found: relevantMeta.length, since: sinceIso };
}

async function fetchEmailArchiveWindow(supabase, userId, startIso, endIso, columns, limit = 1000) {
  const meta = await supabase.from('email_messages').select('id,received_at')
    .eq('user_id', userId)
    .gte('received_at', startIso).lte('received_at', endIso)
    .order('received_at', { ascending:false }).limit(limit);
  if (meta.error) throw meta.error;
  const ids = (meta.data || []).map(x => x.id).filter(Boolean);
  return fetchEmailArchiveRowsByIds(supabase, userId, ids, columns, 60);
}


async function loadOwnedProfileBuilderGmailAccounts(supabase, userId) {
  // STRICT PRIVACY BOUNDARY: only mailboxes attached to profiles owned by the
  // authenticated Order Tracker user are eligible here. Never walk owner_admin_id,
  // downstream users, admins, or AYCD-imported accounts for Supreme reconciliation.
  const { data: profiles, error: pe } = await supabase
    .from('profiles')
    .select('id,user_id,profile_name')
    .eq('user_id', userId);
  if (pe) throw pe;

  const ownedProfiles = profiles || [];
  const ownedProfileIds = ownedProfiles.map(p => p.id).filter(Boolean);
  const profileMap = new Map(ownedProfiles.map(p => [String(p.id), p]));
  const byEmail = new Map();
  let credentialRows = 0;
  const debug = [];
  debug.push(`Owned Profile Builder profiles: ${ownedProfiles.length}`);

  const addCredential = row => {
    if (!row?.profile_id || !profileMap.has(String(row.profile_id))) { debug.push(`Credential skipped: profile not owned/known (${row?.profile_id || 'no profile id'})`); return; }
    const email = lower(row.login_email || row.email);
    const provider = providerForEmail(email);
    if (!email) { debug.push(`Credential skipped for profile ${row.profile_id}: no login email`); return; }
    if (provider?.name !== 'gmail') { debug.push(`Credential skipped: ${email} provider=${provider?.name || 'unknown'} (not Gmail)`); return; }
    const password = normalizeMailboxPassword(row.gmail_app_password || row.password, 'gmail');
    if (!password) { debug.push(`Credential skipped: ${email} has no Gmail app password in this credential row`); return; }
    debug.push(`Gmail credential accepted: ${email} (profile ${row.profile_id})`);
    // One Gmail mailbox may be reused by several of THIS user's profiles. Scan it once.
    if (!byEmail.has(email)) {
      byEmail.set(email, {
        user_id: userId,
        archive_user_id: userId,
        profile_id: row.profile_id,
        email,
        password,
        provider,
        ingestion_source: 'profile_builder_direct_imap'
      });
    }
  };

  // Read both credential stores used by the Profile Editor. The profile ownership
  // check above is authoritative, so a credential row can never escape this user.
  for (let i = 0; i < ownedProfileIds.length; i += 75) {
    const ids = ownedProfileIds.slice(i, i + 75);
    try {
      const r = await supabase.from('profile_store_credentials')
        .select('profile_id,login_email,gmail_app_password')
        .in('profile_id', ids);
      if (r.error) throw r.error;
      credentialRows += (r.data || []).length;
      for (const row of r.data || []) addCredential(row);
    } catch (e) {
      console.warn('[SUPREME OWNED PROFILE CREDENTIALS]', e.message || e);
    }
    try {
      const r = await supabase.from('accounts')
        .select('profile_id,login_email,gmail_app_password')
        .in('profile_id', ids);
      if (r.error) throw r.error;
      credentialRows += (r.data || []).length;
      for (const row of r.data || []) addCredential(row);
    } catch (e) {
      console.warn('[SUPREME OWNED LEGACY ACCOUNTS]', e.message || e);
    }
  }

  // A mailbox that was successfully tested in Profile Builder can also be recovered
  // from imap_scan_accounts, but only when BOTH the scan-state user_id and profile_id
  // resolve back to this same user's owned profile set.
  try {
    const r = await supabase.from('imap_scan_accounts')
      .select('user_id,profile_id,email')
      .eq('user_id', userId);
    if (!r.error) {
      for (const state of r.data || []) {
        const email = lower(state.email);
        if (!state.profile_id || !profileMap.has(String(state.profile_id)) || byEmail.has(email)) continue;
        const provider = providerForEmail(email);
        if (provider?.name !== 'gmail') continue;
        let credential = null;
        try {
          const c = await supabase.from('profile_store_credentials')
            .select('profile_id,login_email,gmail_app_password')
            .eq('profile_id', state.profile_id)
            .not('gmail_app_password', 'is', null)
            .limit(1);
          credential = c.data?.[0] || null;
        } catch (_) {}
        if (!credential) {
          try {
            const c = await supabase.from('accounts')
              .select('profile_id,login_email,gmail_app_password')
              .eq('profile_id', state.profile_id)
              .not('gmail_app_password', 'is', null)
              .limit(1);
            credential = c.data?.[0] || null;
          } catch (_) {}
        }
        addCredential(credential ? { ...credential, email } : null);
      }
    }
  } catch (_) {}

  return {
    accounts: [...byEmail.values()],
    owned_profiles: ownedProfiles.length,
    credential_rows: credentialRows,
    debug
  };
}

async function discoverSupremeFromProfileBuilderMailboxes(supabase, userId, serviceOrders = [], adjustCredits = null, confirmPendingAmazonCheckout = null, options = {}) {
  // Supreme receipts live in the same Profile Builder IMAP mailboxes already used by the normal
  // Order Tracker scanner. Use that proven loader as the PRIMARY source instead of a second,
  // narrower credential query that can return/throw before any mailbox is scanned on legacy data.
  // loadScanAccounts(userId) is already scoped to the authenticated user's profiles / verified
  // scan-state rows. Imported AYCD rows are explicitly excluded below so this remains Profile
  // Builder / direct-IMAP only and can never walk another user's mailboxes.
  const supremeOrders = (serviceOrders || []).filter(order =>
    normalizeStoreKey(order.site || order.metadata?.site || extractNamedPayloadValue(order.raw_payload || {}, ['site','store'])) === 'supreme'
  );
  const debug = [`Supreme service/webhook orders recognized: ${supremeOrders.length}`];

  const stamps=[];
  for (const order of supremeOrders) {
    let webhookCheckout='';
    try { webhookCheckout=parseSupremeWebhookCheckoutAt(order)||''; }
    catch (e) { debug.push(`Supreme order ${order.id||'-'}: checkout-time parser ignored error: ${e.message||e}`); }
    for (const value of [order.created_at, webhookCheckout]) {
      try {
        const ms=new Date(value||0).getTime();
        const minSane=Date.UTC(2000,0,1), maxSane=Date.now()+7*86400000;
        if(Number.isFinite(ms) && ms>=minSane && ms<=maxSane) stamps.push(ms);
        else if(value) debug.push(`Supreme order ${order.id||'-'}: ignored invalid timestamp value=${String(value).slice(0,120)}`);
      } catch (e) { debug.push(`Supreme order ${order.id||'-'}: ignored timestamp conversion error: ${e.message||e}`); }
    }
  }
  // Never let malformed/legacy timestamps abort Supreme discovery before mailbox loading.
  // Some historical service-order timestamps can parse to an out-of-range Date even though
  // getTime() looked numeric upstream. Clamp the live-search floor to a sane epoch range and
  // fall back to one year if anything is unusable.
  const fallbackSinceMs = Date.now() - 365 * 86400000;
  let sinceMs = (stamps.length ? Math.min(...stamps) : fallbackSinceMs) - 2 * 86400000;
  const minSaneMs = Date.UTC(2000, 0, 1);
  const maxSaneMs = Date.now() + 2 * 86400000;
  if (!Number.isFinite(sinceMs) || sinceMs < minSaneMs || sinceMs > maxSaneMs) sinceMs = fallbackSinceMs;
  let since = new Date(sinceMs);
  if (!Number.isFinite(since.getTime())) since = new Date(fallbackSinceMs);
  debug.push(`Live Supreme mailbox search since: ${since.toISOString()}`);

  let normalScanAccounts = [];
  try {
    normalScanAccounts = await loadScanAccounts(supabase, userId);
    debug.push(`Normal Order Tracker loader returned ${normalScanAccounts.length} mailbox account(s) for this user.`);
  } catch (e) {
    debug.push(`FATAL: normal Order Tracker mailbox loader failed: ${e.message || e}`);
    return { profile_mailboxes:0, owned_profiles:0, credential_rows:0, mailboxes_checked:0, messages_found:0, messages_saved:0, failures:1, debug };
  }

  // Search the authenticated user's COMPLETE mailbox pool rather than trusting the purchase email
  // guessed from a Supreme webhook/profile. Regular users/admins get only the direct IMAP mailboxes
  // they configured in Profile Builder. The super admin may additionally search the AYCD/OAuth2
  // mailboxes imported into that same super-admin account. No mailbox owned by another website user
  // is eligible, even when an email address or bot profile name happens to match.
  const includeImported = !!options.includeImported;
  const merged = new Map();
  for (const a of normalScanAccounts) {
    const email = lower(a.email);
    const belongsToUser = String(a.user_id || '') === String(userId) || String(a.archive_user_id || '') === String(userId);
    const isImported = !!a.imported_account_id || /^aycd/i.test(String(a.ingestion_source || ''));
    const isDirectProfile = !!a.profile_id && !isImported;
    if (!belongsToUser || !email || (!isDirectProfile && !(includeImported && isImported))) continue;
    const provider = a.provider || providerForEmail(email);
    if (!provider?.host) continue;
    if (!merged.has(email)) merged.set(email, {
      ...a,
      user_id:userId,
      archive_user_id:a.archive_user_id || userId,
      provider,
      ingestion_source:isImported ? (a.ingestion_source || 'aycd_import') : 'profile_builder_direct_imap'
    });
  }

  // Secondary diagnostic-only loader. It is no longer allowed to prevent the scan. If it finds
  // an additional owned Gmail credential, merge it; if its schema query fails, record that fact.
  let ownedProfiles = 0, credentialRows = 0;
  try {
    const ownedMailboxLoad = await loadOwnedProfileBuilderGmailAccounts(supabase, userId);
    ownedProfiles = ownedMailboxLoad.owned_profiles || 0;
    credentialRows = ownedMailboxLoad.credential_rows || 0;
    debug.push(...(ownedMailboxLoad.debug || []));
    for (const a of ownedMailboxLoad.accounts || []) {
      const email = lower(a.email);
      if (email && !merged.has(email)) merged.set(email, a);
    }
  } catch (e) {
    debug.push(`Narrow Profile Builder credential loader failed (non-fatal): ${e.message || e}`);
  }

  const accounts = [...merged.values()];
  const directCount = accounts.filter(a => !a.imported_account_id && !/^aycd/i.test(String(a.ingestion_source || ''))).length;
  const importedCount = accounts.length - directCount;
  debug.push(`Unique user-owned mailboxes ready to scan: ${accounts.length} (Profile Builder direct: ${directCount}, AYCD/imported: ${importedCount}, includeImported=${includeImported})`);
  for (const a of accounts) debug.push(`Mailbox queued: ${a.email} (profile ${a.profile_id || '-'})`);

  let mailboxesChecked=0, messagesFound=0, messagesSaved=0, failures=0;
  const worker = async account => {
    let auth;
    try {
      auth = await imapAuthForAccount(supabase,account);
    } catch (e) {
      failures++; debug.push(`${account.email}: IMAP AUTH BUILD FAILURE: ${e.message || e}`); return;
    }
    const client=createGuardedImapFlow({host:account.provider.host,port:account.provider.port,secure:account.provider.secure,
      auth,logger:false,connectionTimeout:30000,greetingTimeout:30000,socketTimeout:90000});
    try {
      await client.connect();
      let boxes=[]; try{boxes=await client.list();}catch(_){ }
      // Gmail's All Mail can be localized or unavailable through IMAP. Prefer \All, then INBOX.
      const mailboxName=boxes.find(b=>b.specialUse==='\\All')?.path || 'INBOX';
      const lock=await client.getMailboxLock(mailboxName);
      try {
        mailboxesChecked++;
        debug.push(`Connected: ${account.email}; searching mailbox ${mailboxName}`);
        const uidSet = new Set();
        const searches = [
          { since, from:'support@supremenewyork.com' },
          { since, from:'supremenewyork.com' },
          { since, subject:'online shop order' },
          { since, subject:'online shop order has been shipped' }
        ];
        for (const criteria of searches) {
          try {
            const hits = await client.search(criteria,{uid:true}) || [];
            debug.push(`${account.email}: SEARCH ${JSON.stringify(criteria)} -> ${hits.length} UID(s)`);
            for (const uid of hits) { const n=Number(uid); if(n) uidSet.add(n); }
          } catch (e) {
            debug.push(`${account.email}: SEARCH ${JSON.stringify(criteria)} FAILED: ${e.message || e}`);
          }
        }

        // If Gmail accepted every metadata SEARCH but returned zero, inspect a bounded recent UID
        // tail. This is diagnostic and catches provider SEARCH quirks without downloading the inbox.
        if (!uidSet.size && client.mailbox?.uidNext) {
          const endUid = Math.max(1, Number(client.mailbox.uidNext) - 1);
          const startUid = Math.max(1, endUid - 750);
          debug.push(`${account.email}: metadata search returned 0; inspecting recent UID tail ${startUid}:${endUid}`);
          try {
            for await (const msg of client.fetch(`${startUid}:${endUid}`,{uid:true,envelope:true},{uid:true})) {
              const from = lower((msg.envelope?.from || []).map(x=>`${x.name||''} <${x.address||''}>`).join(' '));
              const subject = clean(msg.envelope?.subject || '');
              if (from.includes('supremenewyork.com') || /^online shop order(?: has been shipped)?$/i.test(subject)) uidSet.add(Number(msg.uid));
            }
          } catch (e) { debug.push(`${account.email}: recent UID metadata tail FAILED: ${e.message || e}`); }
        }

        let uids=[...uidSet].filter(Boolean).sort((a,b)=>a-b).slice(-1000);
        messagesFound += uids.length;
        debug.push(`${account.email}: Supreme metadata search matched ${uids.length} UID(s)`);
        const range=imapUidSet(uids); if(!range) return;
        for await (const msg of client.fetch(range,{uid:true,source:true,envelope:true},{uid:true})) {
          try {
            const parsed=await simpleParser(msg.source);
            const sender=lower(parsed.from?.text||''); const subject=clean(parsed.subject||'');
            debug.push(`${account.email} UID ${msg.uid}: from=${sender || '-'} | subject=${subject || '-'}`);
            const isSupreme = sender.includes('supremenewyork.com') ||
              /^online shop order(?: has been shipped)?$/i.test(subject) || /supreme/i.test(subject);
            if(!isSupreme) { debug.push(`${account.email} UID ${msg.uid}: rejected by Supreme metadata filter`); continue; }
            const result=await saveParsedMessage(supabase,account,parsed,msg.uid,adjustCredits,confirmPendingAmazonCheckout);
            // saveParsedMessage can legitimately return ignored/not-saved when the same Message-ID
            // is already archived. That still means discovery succeeded, so log it distinctly.
            if(result?.saved) { messagesSaved++; debug.push(`${account.email} UID ${msg.uid}: SAVED as Supreme email`); }
            else debug.push(`${account.email} UID ${msg.uid}: Supreme message parsed; archive result=${JSON.stringify(result || {})}`);
          } catch(e) { failures++; debug.push(`${account.email} UID ${msg.uid}: MIME/PARSE FAILURE: ${e.message || e}`); }
        }
      } finally { lock.release(); }
    } catch(e) { failures++; debug.push(`${account.email}: IMAP FAILURE: ${e.message || e}`); console.warn('[SUPREME PROFILE IMAP]',account.email,e.message||e); }
    finally { try{await client.logout();}catch(_){} }
  };

  for(let i=0;i<accounts.length;i+=RECONCILE_IMAP_CONCURRENCY) {
    await Promise.all(accounts.slice(i,i+RECONCILE_IMAP_CONCURRENCY).map(worker));
  }
  return { profile_mailboxes:accounts.length, owned_profiles:ownedProfiles, credential_rows:credentialRows, mailboxes_checked:mailboxesChecked, messages_found:messagesFound, messages_saved:messagesSaved, failures, debug };
}

async function fetchSupremeArchiveCandidatesForOrders(supabase, userId, serviceOrders = [], columns = '*') {
  // Supreme mail is easy to identify from lightweight RFC822 metadata: the sender is
  // support@supremenewyork.com and the subjects are "online shop order" / "online shop order
  // has been shipped".  Do NOT hydrate the first N arbitrary messages in a date window; users
  // with hundreds of connected mailboxes can have >1,000 unrelated messages in the same day,
  // which previously pushed the actual Supreme receipts outside the LIMIT before filtering.
  const supremeOrders = (serviceOrders || []).filter(order =>
    normalizeStoreKey(order.site || order.metadata?.site || extractNamedPayloadValue(order.raw_payload || {}, ['site','store'])) === 'supreme'
  );
  if (!supremeOrders.length) return { rows: [], metadata_scanned: 0, candidates_found: 0, windows: 0 };

  const spans = [];
  for (const order of supremeOrders) {
    const stamps = [new Date(order.created_at || 0).getTime(), new Date(parseSupremeWebhookCheckoutAt(order) || 0).getTime()]
      .filter(Number.isFinite).filter(ms => ms > 0);
    if (!stamps.length) continue;
    const anchor = Math.min(...stamps);
    // Confirmation arrives immediately; split-shipment emails can arrive days/weeks later.
    spans.push({ start: anchor - 2 * 24 * 60 * 60 * 1000, end: anchor + 120 * 24 * 60 * 60 * 1000 });
  }
  spans.sort((a,b)=>a.start-b.start);
  const windows = [];
  for (const span of spans) {
    const last = windows[windows.length - 1];
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else windows.push({ ...span });
  }

  const candidateMeta = new Map();
  let metadataScanned = 0;
  for (const window of windows.slice(-80)) {
    const rows = await fetchAllSupabaseRows(() => supabase.from('email_messages')
      .select('id,received_at,store,subject,from_text,mailbox_email,message_id')
      .eq('user_id', userId)
      .gte('received_at', new Date(window.start).toISOString())
      .lte('received_at', new Date(window.end).toISOString())
      .order('received_at', { ascending: true }), 750);
    metadataScanned += rows.length;
    for (const row of rows) {
      const sender = lower(row.from_text || '');
      const subject = clean(row.subject || '');
      const looksSupreme = lower(row.store) === 'supreme' ||
        /(?:^|@|\.)supremenewyork\.com\b|support@supremenewyork\.com/i.test(sender) ||
        /^online shop order(?: has been shipped)?$/i.test(subject);
      if (looksSupreme && row.id) candidateMeta.set(String(row.id), row);
    }
  }

  const ids = [...candidateMeta.keys()];
  const hydrated = await fetchEmailArchiveRowsByIds(supabase, userId, ids, columns, 50);
  hydrated.sort((a,b)=>new Date(a.received_at||0)-new Date(b.received_at||0));
  return { rows: hydrated, metadata_scanned: metadataScanned, candidates_found: ids.length, windows: windows.length };
}

async function buildMailboxOwnerMap(supabase) {
  const profiles = await fetchAllSupabaseRows(() => supabase.from('profiles').select('id,user_id'));
  const pmap = new Map(profiles.map(p => [String(p.id), p]));
  const emailMap = new Map();
  const add = (profileId, value) => {
    const email = lower(value);
    const profile = pmap.get(String(profileId));
    if (!email || !profile) return;
    const current = emailMap.get(email) || { profileIds: new Set(), userIds: new Set() };
    current.profileIds.add(String(profile.id)); current.userIds.add(String(profile.user_id));
    emailMap.set(email, current);
  };
  try {
    const rows = await fetchAllSupabaseRows(() => supabase.from('profile_store_credentials').select('profile_id,login_email'));
    for (const row of rows) add(row.profile_id, row.login_email);
  } catch (_) {}
  try {
    const rows = await fetchAllSupabaseRows(() => supabase.from('accounts').select('profile_id,login_email'));
    for (const row of rows) add(row.profile_id, row.login_email);
  } catch (_) {}
  const out = new Map();
  for (const [email, value] of emailMap.entries()) {
    const userIds = [...value.userIds], profileIds = [...value.profileIds];
    out.set(email, userIds.length === 1
      ? { match_status: 'matched', matched_user_id: userIds[0], matched_profile_id: profileIds.length === 1 ? profileIds[0] : null }
      : { match_status: userIds.length > 1 ? 'ambiguous' : 'unmatched', matched_user_id: null, matched_profile_id: null });
  }
  return out;
}

async function refreshImportedMailboxMatches(supabase, importedByUserId = null) {
  const ownerMap = await buildMailboxOwnerMap(supabase);
  let q = supabase.from('imported_mail_accounts').select('id,email,imported_by_user_id');
  if (importedByUserId) q = q.eq('imported_by_user_id', importedByUserId);
  const { data, error } = await q;
  if (error) throw error;
  let matched = 0, ambiguous = 0, unmatched = 0;
  for (const row of data || []) {
    const match = ownerMap.get(lower(row.email)) || { match_status: 'unmatched', matched_user_id: null, matched_profile_id: null };
    if (match.match_status === 'matched') matched++; else if (match.match_status === 'ambiguous') ambiguous++; else unmatched++;
    await supabase.from('imported_mail_accounts').update({ ...match, updated_at: new Date().toISOString() }).eq('id', row.id);
  }
  return { matched, ambiguous, unmatched, total: (data || []).length };
}

async function refreshImportedAccessToken(supabase, account) {
  const refreshToken = decryptQuiet(account.refresh_token_enc);
  const clientId = decryptQuiet(account.client_id_enc);
  const clientSecret = decryptQuiet(account.client_secret_enc);
  if (!refreshToken || !clientId) throw new Error('OAuth refresh token or client ID is missing.');
  const provider = lower(account.provider?.name);
  let url = '', params = null;
  if (provider === 'outlook') {
    url = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
    params = new URLSearchParams({
      client_id: clientId,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      scope: 'https://outlook.office.com/IMAP.AccessAsUser.All offline_access'
    });
    if (clientSecret) params.set('client_secret', clientSecret);
  } else if (provider === 'gmail') {
    url = 'https://oauth2.googleapis.com/token';
    params = new URLSearchParams({ client_id: clientId, grant_type: 'refresh_token', refresh_token: refreshToken });
    if (clientSecret) params.set('client_secret', clientSecret);
  } else {
    throw new Error(`OAuth refresh is not supported yet for ${provider || 'this provider'}.`);
  }
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params,
    signal: AbortSignal.timeout(20000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) throw new Error(clean(payload.error_description || payload.error || `OAuth refresh failed (${response.status})`));
  const patch = {
    status: 'connected', last_error: null, last_test_at: new Date().toISOString(), updated_at: new Date().toISOString()
  };
  if (payload.refresh_token && payload.refresh_token !== refreshToken) patch.refresh_token_enc = encrypt(payload.refresh_token);
  if (account.imported_account_id) await supabase.from('imported_mail_accounts').update(patch).eq('id', account.imported_account_id);
  return payload.access_token;
}

async function imapAuthForAccount(supabase, account) {
  if (account.imported_account_id && account.auth_method === 'oauth2') {
    const accessToken = await refreshImportedAccessToken(supabase, account);
    return { user: account.email, accessToken };
  }
  const pass = account.password || decryptQuiet(account.app_password_enc) || decryptQuiet(account.password_enc);
  if (!pass) throw new Error('No usable mailbox credential is available.');
  return { user: account.email, pass: normalizeMailboxPassword(pass, account.provider?.name) };
}

async function loadImportedScanAccounts(supabase, onlyUserId = null) {
  let data = [];
  try {
    // The website-wide Pokemon Center repair can include more imported mailboxes than
    // PostgREST's single-response row limit. Page deterministically so a mailbox owned by a
    // later-created website user cannot silently disappear from the global search.
    data = await fetchAllSupabaseRows(() => {
      let q = supabase.from('imported_mail_accounts').select('*')
        .eq('is_enabled', true).eq('is_placeholder', false);
      if (onlyUserId) q = q.or(`imported_by_user_id.eq.${onlyUserId},matched_user_id.eq.${onlyUserId}`);
      return q.order('id', { ascending: true });
    }, 500);
  } catch (error) {
    if (/imported_mail_accounts|relation .* does not exist|schema cache/i.test(String(error.message || ''))) return [];
    throw error;
  }
  const out = [];
  for (const row of data) {
    const provider = providerFromImportedRow(row);
    if (!provider) continue;
    const effectiveUserId = row.matched_user_id || row.imported_by_user_id;
    out.push({
      user_id: effectiveUserId,
      archive_user_id: row.imported_by_user_id,
      profile_id: row.matched_profile_id || null,
      email: lower(row.email),
      provider,
      ingestion_source: 'aycd_import',
      imported_account_id: row.id,
      auth_method: lower(row.auth_method),
      refresh_token_enc: row.refresh_token_enc,
      client_id_enc: row.client_id_enc,
      client_secret_enc: row.client_secret_enc,
      app_password_enc: row.app_password_enc,
      password_enc: row.password_enc,
      folders: row.folders,
      folder_state: row.folder_state || {},
      last_error: row.last_error || null,
      last_scan_at: row.last_scan_at || null,
      updated_at: row.updated_at || null
    });
  }
  return out;
}

function detectStore(from, subject, text) {
  const senderStore = Object.keys(RETAILERS).find(retailer => retailerSender(from,retailer));
  if (senderStore) return senderStore;
  const hay = `${from} ${subject} ${text.slice(0, 3000)}`.toLowerCase();
  if (/target\.com|target order|thanks for shopping at target/.test(hay)) return 'target';
  if (/walmart\.com|walmart order/.test(hay)) return 'walmart';
  if (/samsclub\.com|sam'?s club order/.test(hay)) return 'samsclub';
  if (/amazon\.com|amazon order|amazon\.com/.test(hay)) return 'amazon';
  if (/macys\.com|macy'?s(?: order| customer service| online)/.test(hay)) return 'macys';
  if (/pokemoncenter\.com|pok[eé]mon center/.test(hay)) return 'pokemoncenter';
  if (/crunchyroll/.test(hay)) return 'crunchyroll';
  if (/supremenewyork\.com|us\.supreme\.com|\bsupreme\b/.test(hay)) return 'supreme';
  if (/books\s*-?\s*a\s*-?\s*million|booksamillion(?:\.com)?|\bbam!?(?:\s|$)/i.test(hay)) return 'booksamillion';
  if (/boxlunch(?:\.com)?|box lunch/.test(hay)) return 'boxlunch';
  if (/(?:^|[.@\s])bestbuy\.com\b|\bbest buy (?:order|purchase|shipment|delivery|pickup|receipt)/.test(hay)) return 'bestbuy';
  if (/(?:^|[.@\s])hottopic\.com\b|\bhot topic (?:order|purchase|shipment|delivery|receipt)/.test(hay)) return 'hottopic';
  if (/(?:^|[.@\s])fivebelow\.com\b|\bfive below (?:order|purchase|shipment|delivery|receipt)/.test(hay)) return 'fivebelow';
  if (/(?:^|[.@\s])costco\.com\b|\bcostco(?:\.com)? order\b/.test(hay)) return 'costco';
  if (/(?:^|[.@\s])barnesandnoble\.com\b|\bbarnes\s*(?:&|and)\s*noble (?:order|shipping|package)/.test(hay)) return 'barnesnoble';
  if (/(?:^|[.@\s])homedepot\.com\b|\bhome depot (?:order|purchase|shipment|delivery|receipt)/.test(hay)) return 'homedepot';
  if (/(?:^|[.@\s])gamestop\.com\b|\bgamestop (?:order|purchase|shipment|delivery|receipt)/.test(hay)) return 'gamestop';
  if (/(?:^|[.@\s])p-bandai\.com\b|\bpremium bandai\b/.test(hay)) return 'premiumbandai';
  if (/(?:^|[.@\s])tcgplayer\.com\b|\btcgplayer(?:\.com)? order\b/.test(hay)) return 'tcgplayer';
  if (/(?:^|[.@\s])email\.usmint\.gov\b|\bu\.?s\.? mint order\b/.test(hay)) return 'usmint';
  if (/(?:^|[.@\s])(?:transaction\.)?temu\.com\b|\btemu order\b/.test(hay)) return 'temu';
  if (/(?:^|[.@\s])(?:m\.|t\.crm\.)?lego\.com\b|\blego(?:®)? order\b/.test(hay)) return 'lego';
  if (/(?:^|[.@\s])fye\.com\b|\bfye order\b/.test(hay)) return 'fye';
  if (/(?:^|[.@\s])(?:em\.)?autozone\.com\b|\bautozone order\b/.test(hay)) return 'autozone';
  if (/(?:^|[.@\s])whatnot\.com\b|\bwhatnot order\b/.test(hay)) return 'whatnot';
  if (/hazbinhotel\.com|hazbin hotel(?: official)? store/.test(hay)) return 'shopifyhazbinhotel';
  if (/store\.taylorswift\.com|taylorswift\.com|taylor swift(?: official)? store/.test(hay)) return 'shopifytaylorswift';
  return '';
}

function detectStatus(subject, text) {
  // Classification intentionally favors explicit subject/status phrases. Retailer HTML often
  // contains generic words such as "delivery" or "delivered" in navigation/footer copy,
  // which previously caused order-confirmation emails (notably Books-A-Million) to be marked
  // delivered before they had even shipped.
  const subj = clean(subject).toLowerCase();
  const body = clean(text).slice(0, 12000).toLowerCase();
  const hay = `${subj} ${body}`;

  // Pokemon Center's preorder reauthorization warning has no order number. Treat it as a
  // first-class action event before lifecycle classification so future-tense cancellation copy
  // ("your preorder will be cancelled") cannot turn it into a canceled order email.
  if (/action required.*preorder.*update your payment information/.test(subj) ||
      (/unable to (?:authorize|reauthorize) your credit card for your preorder/.test(body) &&
       /update your payment information/.test(body))) return 'payment_needed';

  // Target places an order on hold when its saved card cannot be charged. This must be
  // classified before cancellation because the email also warns that the order will be
  // auto-canceled in the future if the customer misses the payment-update deadline.
  if (/please update your payment soon/.test(subj) ||
      (/order is temporarily on hold/.test(body) &&
       /update (?:the )?payment method/.test(body) &&
       /auto-cancel(?:ed|led)/.test(body))) return 'payment_needed';

  if (/^cancellation confirmation$|(?:order|delivery|item|purchase|shipment|preorder).{0,80}cancel(?:led|ed|ation)|cancel(?:led|ed|ation).{0,80}(?:order|delivery|item|purchase|shipment|preorder)|unable to fulfill|we had to cancel/.test(subj) ||
      /(?:your|this|the) order (?:has been|was|is) cancel(?:led|ed)|we had to cancel (?:your )?order|unable to fulfill (?:your )?order/.test(body)) return 'canceled';
  if (/(?:order|item|purchase).{0,80}refund(?:ed)?|refund(?:ed)?.{0,80}(?:order|item|purchase)|refund issued/.test(subj) || /refund (?:has been|was|is) issued|we(?:'|’)ve refunded|your refund/.test(body)) return 'refunded';

  // A retailer confirmation/summary subject is authoritative. This prevents phrases such as
  // "we will email you as soon as your order has shipped" from being mistaken for a shipment.
  // Pokemon Center confirmation mail uses the subject "Thank you for shopping at PokemonCenter.com!".
  // It does not contain the generic "thanks for your order" wording used by other retailers,
  // so classify it explicitly before falling through to the generic rules.
  if (/thank you for shopping at pokemoncenter\.com/i.test(subj)) return 'confirmed';

  if (/order confirmation|order confirmed|order (?:is )?confirmed|\border #?[a-z0-9-]{6,30} (?:is confirmed|received)\b|ordered(?::|\s+\d+\s+items?\b)|thanks for your (?:delivery )?order|thanks for your (?:best buy|hot topic|five below|costco|macy'?s|gamestop|fye|whatnot) order|thank you for your order|thanks for shopping with us|order received|order placed|order summary|we(?:'|’)ve (?:received|got) your .* order|billing summary for your recent .* order|receipt for #|^online shop order$/.test(subj)) return 'confirmed';

  if (/\bdelivered\b|delivery complete|items? (?:has|have) arrived|^arrived:|knock,? knock: your order is here|thank you for your pickup order/.test(subj) ||
      /(?:your|the|this) (?:package|order|shipment) (?:has been|was|is) delivered|your package arrived|delivery (?:is )?complete|items? (?:has|have) arrived from order/.test(body)) return 'delivered';

  if (/\bshipped\b|has shipped|on (?:the|its) way|package will arrive soon|package .*arrive soon|about to ship|getting ready to ship|arrives today|out for delivery|tomorrow is the day/.test(subj) ||
      /(?:your|the|this) (?:package|order|shipment) (?:has|have) shipped|we(?:'|’)ve shipped|was shipped|tracking number\s*[:#]|about to ship|getting ready to ship|shipping label has been created|arrives today|out for delivery/.test(body)) return 'shipped';

  if (/processing|preparing your order|getting your order ready|running a little behind|order (?:is )?delayed|order(?:'s| is) ready|ready for pickup|scheduled: it(?:'|’)ll be out for delivery/.test(subj)) return 'processing';

  if (/order confirmation|thanks for your order|thanks for shopping with us|here(?:'|’)s your order|we(?:'|’)ve got your order|order placed/.test(body)) return 'confirmed';

  if (/we(?:'|’)re processing your order|preparing your order|getting your order ready|running a little behind|order (?:is )?delayed/.test(body)) return 'processing';
  return 'unknown';
}

function detectRetailerEmailStatus(store, subject, text) {
  if (store === 'costco') {
    const label = clean(subject).toLowerCase();
    if (/^cancellation notification\b|^your costco(?:\.com)? order \d+ (?:was|is) cancel(?:led|ed)\b/.test(label)) return 'canceled';
    if (/^your costco(?:\.com)? order \d+ is confirmed\b/.test(label)) return 'confirmed';
    if (/^your costco(?:\.com)? order \d+ (?:was|is) delivered\b/.test(label)) return 'delivered';
    if (/^(?:update:\s*)?your costco shipment is (?:on its way|out for delivery)\b|^your costco(?:\.com)? order \d+ has shipped\b/.test(label)) return 'shipped';
  }
  return detectStatus(subject, text);
}

function isPokemonCenterPaymentAlert(store, subject, text) {
  return normalizeStoreKey(store) === 'pokemoncenter' && detectStatus(subject, text) === 'payment_needed';
}

function isTargetPaymentAlert(store, subject, text) {
  return normalizeStoreKey(store) === 'target' && detectStatus(subject, text) === 'payment_needed';
}

function isRetailerPaymentAlert(store, subject, text) {
  return isPokemonCenterPaymentAlert(store, subject, text) || isTargetPaymentAlert(store, subject, text);
}

function safePokemonPaymentUrl(value) {
  const raw = clean(value);
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    const host = lower(parsed.hostname);
    if (parsed.protocol !== 'https:') return '';
    if (host === 'click.em.pokemon.com' || host === 'pokemoncenter.com' || host.endsWith('.pokemoncenter.com')) return parsed.toString();
  } catch (_) {}
  return '';
}

function safeTargetPaymentUrl(value) {
  const raw = clean(value);
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    const host = lower(parsed.hostname);
    if (parsed.protocol !== 'https:') return '';
    if (host === 'target.com' || host.endsWith('.target.com')) return parsed.toString();
  } catch (_) {}
  return '';
}

function safeRetailerPaymentUrl(value, store) {
  return normalizeStoreKey(store) === 'target'
    ? safeTargetPaymentUrl(value)
    : safePokemonPaymentUrl(value);
}

function extractPokemonPaymentActionUrl(html) {
  if (!clean(html)) return '';
  try {
    const $ = cheerio.load(String(html));
    let found = '';
    $('a[href]').each((_, anchor) => {
      if (found) return;
      const label = clean($(anchor).text()).replace(/\s+/g, ' ').toLowerCase();
      if (!label.includes('update your payment information')) return;
      found = safePokemonPaymentUrl($(anchor).attr('href'));
    });
    return found;
  } catch (_) { return ''; }
}

function extractPokemonPaymentActionUrlFromText(text) {
  const flat = clean(text).replace(/\s+/g, ' ');
  const match = flat.match(/update your payment information\s+\[(https:\/\/[^\]\s]+)\]/i);
  return safePokemonPaymentUrl(match?.[1] || '');
}

function parsePokemonCenterPaymentAlert(subject, text, html = '') {
  const readable = clean(text).replace(/\r/g, '');
  const flat = readable.replace(/\s+/g, ' ').trim();
  let productHint = '';
  const productMatch = flat.match(/upcoming shipment of your preorder\s+(.{5,240}?)\s*\.\s*(?:however|we ran into|if you have)/i);
  if (productMatch?.[1]) productHint = clean(productMatch[1]).replace(/\s+/g, ' ');
  if (!productHint) {
    const lines = readable.split('\n').map(line => clean(line).replace(/\s+/g, ' ')).filter(Boolean);
    const marker = lines.findIndex(line => /upcoming shipment of your preorder\s*$/i.test(line));
    if (marker >= 0) productHint = clean(lines[marker + 1]);
  }
  if (!productHint) productHint = 'Pokémon Center preorder (open the payment link to identify the order)';

  let deadlineText = '';
  // Do not use the first period as a delimiter: the time is written as "11:59 p.m. PT."
  // in the live template. Stop at the next sentence's stable wording instead.
  // mailparser may render the anchor as "update your payment information [https://…]".
  const deadlineMatch = flat.match(/update your payment information(?:\s+\[[^\]]+\])?\s+before\s+(.{5,160}?)(?=\s+If\s+we cannot charge)/i);
  if (deadlineMatch?.[1]) deadlineText = clean(deadlineMatch[1]).replace(/\s+/g, ' ').replace(/[.\s]+$/, '');

  return {
    alert_type:'payment_needed',
    severity:'urgent',
    subject:clean(subject),
    product_hint:productHint.slice(0,500),
    deadline_text:deadlineText.slice(0,250),
    action_url:extractPokemonPaymentActionUrl(html) || extractPokemonPaymentActionUrlFromText(readable),
    body_excerpt:flat.slice(0,1200)
  };
}

function extractTargetPaymentActionUrl(html) {
  if (!clean(html)) return '';
  try {
    const $ = cheerio.load(String(html));
    let found = '';
    $('a[href]').each((_, anchor) => {
      if (found) return;
      const label = clean($(anchor).text()).replace(/\s+/g, ' ').toLowerCase();
      if (label !== 'update payment' && !label.includes('update payment method')) return;
      found = safeTargetPaymentUrl($(anchor).attr('href'));
    });
    return found;
  } catch (_) { return ''; }
}

function extractTargetPaymentActionUrlFromText(text) {
  const flat = clean(text).replace(/\s+/g, ' ');
  const afterLabel = flat.match(/update payment(?: method)?\s+\[(https:\/\/[^\]\s]+)\]/i);
  if (afterLabel?.[1]) return safeTargetPaymentUrl(afterLabel[1]);
  const beforeLabel = flat.match(/(https:\/\/[^\s]+)\s+update payment(?: method)?\b/i);
  return safeTargetPaymentUrl(clean(beforeLabel?.[1] || '').replace(/[\])>"']+$/, ''));
}

function parseTargetPaymentAlert(subject, text, html = '') {
  const readable = clean(text).replace(/\r/g, '');
  const flat = readable.replace(/\s+/g, ' ').trim();
  const orderNumber = extractOrderNumber('target', subject, flat);
  const deadlineMatch = flat.match(/auto-cancel(?:ed|led)\s+on\s+([A-Za-z]{3,9},?\s+[A-Za-z]{3,9}\s+\d{1,2},\s+\d{4})/i);
  const deadlineText = clean(deadlineMatch?.[1] || '').replace(/\s+/g, ' ');
  return {
    alert_type:'payment_needed',
    severity:'urgent',
    subject:clean(subject),
    order_number:orderNumber || null,
    product_hint:orderNumber ? `Target order #${orderNumber}` : 'Target order payment needs attention',
    deadline_text:deadlineText.slice(0,250),
    action_url:extractTargetPaymentActionUrl(html) || extractTargetPaymentActionUrlFromText(readable),
    body_excerpt:flat.slice(0,1200)
  };
}

function parseRetailerPaymentAlert(store, subject, text, html = '') {
  return normalizeStoreKey(store) === 'target'
    ? parseTargetPaymentAlert(subject, text, html)
    : parsePokemonCenterPaymentAlert(subject, text, html);
}

function pokemonPaymentAlertDedupeKey(mailboxEmail, productHint) {
  const normalizedProduct = lower(productHint).replace(/[^a-z0-9]+/g, ' ').trim();
  return crypto.createHash('sha256').update(`${lower(mailboxEmail)}|${normalizedProduct}`).digest('hex');
}

function retailerPaymentAlertDedupeKey(store, mailboxEmail, details = {}) {
  if (normalizeStoreKey(store) === 'target') {
    const orderKey = normalizeOrderRef(details.order_number || '') || lower(details.product_hint);
    return crypto.createHash('sha256').update(`target|${lower(mailboxEmail)}|${orderKey}`).digest('hex');
  }
  return pokemonPaymentAlertDedupeKey(mailboxEmail, details.product_hint);
}

function hasLegacyConfirmationReceipt(order = {}) {
  if (!order.receipt_html && !order.receipt_text) return false;
  if (normalizeStoreKey(order.store || '') === 'costco' &&
      detectRetailerEmailStatus('costco',order.raw_subject || '', '') === 'confirmed') return true;
  if (/thank you for shopping at pokemoncenter\.com/i.test(clean(order.raw_subject || ''))) return true;
  const receiptText = clean(order.receipt_text || '') || htmlToReadableEmailText(order.receipt_html || '');
  // Older rows can have a later shipment subject in raw_subject even though receipt_* still holds
  // the genuine confirmation. These phrases are specific to Pokemon Center's confirmation body
  // and avoid the future-tense "once your order has shipped" misclassification.
  if (/review your order confirmation details|thank you for placing an order with us/i.test(receiptText)) return true;
  return detectStatus('', receiptText) === 'confirmed';
}

function extractOrderNumber(store, subject, text) {
  if (store === 'costco' || store === 'supreme') return retailerOrderNumbers(store,subject,text)[0] || '';
  const hay = `${subject}\n${text}`;
  const patterns = {
    amazon: [/\b(?:order(?: number| #)?\s*[:#]?\s*)(\d{3}-\d{7}-\d{7})\b/i, /\b(\d{3}-\d{7}-\d{7})\b/],
    macys: [
      /\b(?:order(?: number| no\.?| #)?\s*[:#]?\s*)([A-Z0-9-]{6,30})\b/i,
      /\b(?:order|confirmation)\s*#\s*([A-Z0-9-]{6,30})\b/i,
      /\bthank you for your order!\s*#\s*([A-Z0-9-]{6,30})\b/i,
      /\bMacy'?s\s+order\s+([A-Z0-9-]{6,30})\b/i
    ],
    target: [/\b(?:order(?: number| #)?\s*[:#]?\s*)([A-Z0-9-]{8,30})\b/i, /\b(\d{10,20})\b/],
    walmart: [/\b(?:order(?: number| #)?\s*[:#]?\s*)([A-Z0-9-]{8,30})\b/i, /\b(\d{7,8}-\d{6,8})\b/],
    samsclub: [/\b(?:order(?: number| #)?\s*[:#]?\s*)([A-Z0-9-]{8,30})\b/i],
    // Pokemon Center order references are always P-prefixed. Keep this strict: the old generic
    // pattern could read "Order Details" as order number "Details" before reaching the real
    // "Order Number: P003..." line in the receipt body.
    pokemoncenter: [
      /\bOrder\s+(?:Number|No\.?|#)\s*[:#-]?\s*(P\d{8,12})\b/i,
      /\b(P\d{8,12})\b/i
    ],
    crunchyroll: [/\b(?:order(?: number| #)?\s*[:#]?\s*)([A-Z0-9-]{6,30})\b/i],
    supreme: [/\bOrder\s+(\d{6,20})\b/i, /\border\s*#?\s*(\d{6,20})\b/i],
    boxlunch: [
      /\b(?:order(?: number| no\.?| id| #)?\s*[:#-]?\s*)(DL[A-Z0-9-]{5,30})\b/i,
      /\b(DL[A-Z0-9-]{5,30})\b/i,
      /\b(?:order(?: number| no\.?| id| #)?\s*[:#-]?\s*)([A-Z0-9-]{6,30})\b/i
    ],
    shopifyhazbinhotel: [
      /\b(?:order(?: number| no\.?| id| #)?\s*[:#-]?\s*)#?([A-Z0-9-]{4,30})\b/i,
      /\border\s+#([A-Z0-9-]{4,30})\b/i
    ],
    shopifytaylorswift: [
      /\b(?:order(?: number| no\.?| id| #)?\s*[:#-]?\s*)#?([A-Z0-9-]{4,30})\b/i,
      /\border\s+#([A-Z0-9-]{4,30})\b/i
    ],
    booksamillion: [
      /\b(?:order\s*(?:number|no\.?|#)?\s*[:#-]?\s*)(\d{8,20})\b/i,
      /\b(?:delivery\s+orders?\s*)?(?:order\s*)?#\s*[:#-]?\s*(\d{8,20})\b/i,
      /\b(\d{12,16})\b/
    ],
    bestbuy: [
      /\b(BBY[A-Z0-9-]{6,30})\b/i,
      /\b(?:order|purchase)\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ],
    hottopic: [
      /\b(?:order|purchase)\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ],
    fivebelow: [
      /\b(?:order|purchase)\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ],
    barnesnoble: [
      /\b(?:order|shipping)\s+confirmation\s*#\s*([A-Z0-9-]{6,30})\b/i,
      /\border\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ],
    homedepot: [
      /\border\s*#?\s*([A-Z]{1,4}\d{6,20})\b/i,
      /\border\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ],
    gamestop: [
      /\border\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ],
    premiumbandai: [
      /\border\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ],
    tcgplayer: [
      /\border\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ],
    usmint: [
      /\b(?:order\s*)#?\s*(USM\d{6,20})\b/i,
      /\border\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ],
    temu: [
      /\b(PO-\d{3}-\d{10,20})\b/i,
      /\border\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ],
    lego: [
      /\border\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ],
    fye: [
      /\border\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ],
    autozone: [
      /\border\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ],
    whatnot: [
      /\border\s*(?:number|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9-]{6,30})\b/i
    ]
  };
  for (const re of patterns[store] || patterns.target) {
    const m = hay.match(re);
    if (m?.[1]) return m[1].replace(/[.,]$/, '');
  }
  // Some retailers omit the order number from the subject and only place it in the
  // rendered receipt body. Keep this label-based fallback strict so SKU, tracking,
  // phone, and payment numbers are not mistaken for order references.
  const generic = hay.match(/\b(?:order|confirmation|purchase)\s*(?:number|no\.?|id|#)?\s*[:#-]\s*([A-Z0-9][A-Z0-9-]{5,29})\b/i);
  return generic?.[1]?.replace(/[.,]$/, '') || '';
}


function extractOrderNumbers(store, subject, text) {
  if (['costco','pokemoncenter','supreme'].includes(store)) return retailerOrderNumbers(store, subject, text);
  const hay = `${subject}\n${text}`;
  const found = [];
  const add = value => {
    const v = clean(value).replace(/[.,)\]]+$/, '');
    if (v && !found.includes(v)) found.push(v);
  };
  if (store === 'amazon') {
    for (const m of hay.matchAll(/\b(?:order(?: number| #)?\s*[:#]?\s*)?(\d{3}-\d{7}-\d{7})\b/gi)) add(m[1]);
    for (const m of hay.matchAll(/\b(\d{3})%2d(\d{7})%2d(\d{7})\b/gi)) add(`${m[1]}-${m[2]}-${m[3]}`);
  } else if (store === 'booksamillion') {
    for (const m of hay.matchAll(/\b(?:order\s*(?:number|no\.?|#)?\s*[:#-]?\s*)(\d{8,20})\b/gi)) add(m[1]);
  }
  if (!found.length) add(extractOrderNumber(store, subject, text));
  return found;
}

function extractAmazonItemQuantity(subject, text, fallback = 1) {
  const hay = `${subject}\n${text}`;
  const patterns = [
    /\b(?:ordered:\s*)?(\d+)\s+(?:toy\s+)?items?\b/i,
    /\bquantity\s*[:#]?\s*(\d+)\b/i,
    /\bqty\s*[:#]?\s*(\d+)\b/i
  ];
  for (const re of patterns) {
    const m = hay.match(re);
    if (m?.[1]) return Math.max(1, Number(m[1]) || 1);
  }
  return fallback;
}

function findEmailValues(value, out = new Set(), depth = 0) {
  if (depth > 7 || value == null) return out;
  if (Array.isArray(value)) { value.forEach(v => findEmailValues(v, out, depth + 1)); return out; }
  if (typeof value === 'object') { Object.values(value).forEach(v => findEmailValues(v, out, depth + 1)); return out; }
  const matches = String(value).match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
  matches.forEach(email => out.add(lower(email)));
  return out;
}

function findNamedPayloadValue(value, names, depth = 0) {
  if (depth > 8 || value == null) return null;
  if (Array.isArray(value)) {
    for (const item of value) { const found = findNamedPayloadValue(item, names, depth + 1); if (found != null) return found; }
    return null;
  }
  if (typeof value !== 'object') return null;
  for (const [key, child] of Object.entries(value)) {
    const normalizedKey = lower(key).replace(/[^a-z0-9]/g, '');
    if (names.includes(normalizedKey) && child != null && typeof child !== 'object') return child;
    if (normalizedKey === 'name' && names.includes(lower(value.name).replace(/[^a-z0-9]/g, '')) && value.value != null) return value.value;
  }
  for (const child of Object.values(value)) { const found = findNamedPayloadValue(child, names, depth + 1); if (found != null) return found; }
  return null;
}

async function matchPendingAmazonOrder(supabase, account, parsed, orderNumber, amounts, messageId, astralReceipt = null) {
  const eventMs = new Date(parsed.date || Date.now()).getTime();
  const emailQuantity = extractAmazonItemQuantity(clean(parsed.subject), clean(parsed.text || parsed.html || ''));

  // Amazon Fast can report the task/configured quantity rather than the final
  // quantity Amazon accepted. Therefore quantity is evidence for display only;
  // it must never reject or multiply-confirm a checkout.
  //
  // One Amazon confirmation email consumes exactly one pending webhook. When a
  // burst contains many indistinguishable ghost successes, the closest unused
  // webhook for the same mailbox is selected and all others remain pending.
  const { data, error } = await supabase
    .from('orders')
    .select('*')
    .eq('user_id', account.user_id)
    .order('created_at', { ascending: false })
    .limit(1000);
  if (error) throw error;

  let allOrders = data || [];
  const messageAlreadyUsed = allOrders.some(order => {
    const meta = order.metadata || {};
    return clean(meta.matched_email_message_id) === clean(messageId);
  });
  if (messageAlreadyUsed) return null;

  if (astralReceipt) {
    const nearby = await fetchAllSupabaseRows(() => supabase.from('orders').select('*')
      .eq('user_id',account.user_id).eq('site','amazon').eq('status','pending_email_verification')
      .gte('created_at',new Date(eventMs - AMAZON_EMAIL_MATCH_WINDOW_MS).toISOString())
      .lte('created_at',new Date(eventMs + AMAZON_EMAIL_MATCH_WINDOW_MS).toISOString())
      .order('created_at').order('id'), 500);
    allOrders = [...new Map([...allOrders,...nearby].map(order => [order.id,order])).values()];
  }
  const astralNearby = allOrders.filter(order => {
    const delay = eventMs - Date.parse(order.created_at);
    return order.metadata?.astral_activity_id && !isOrderTrackerDeleted(order) &&
      pendingAmazonVerification(order) && !order.metadata.matched_email_message_id &&
      delay >= -5 * 60000 && delay <= AMAZON_EMAIL_MATCH_WINDOW_MS &&
      mailboxMatches(order.metadata.astral_account_mask, account.email) &&
      (!order.metadata.astral_retailer_order_number || order.metadata.astral_retailer_order_number === orderNumber);
  });
  const provenAstral = astralNearby.map(order => ({ order, strength:astralReceiptEvidence(order, astralReceipt) }))
    .filter(hit => hit.strength > 0).sort((a,b) => b.strength - a.strength);
  if (provenAstral.length && provenAstral[0].strength === provenAstral[1]?.strength) return null;

  const candidates = allOrders.filter(order => {
    const meta = order.metadata || {};
    if (meta.astral_activity_id || isOrderTrackerDeleted(order)) return false;
    if (!String(order.site || meta.site || '').toLowerCase().includes('amazon')) return false;
    if (!(order.status === 'pending_email_verification' || meta.email_verification_required === true)) return false;
    if (meta.matched_email_message_id || meta.email_verified_at || Number(order.credits_charged || 0) > 0) return false;

    const emails = findEmailValues(order.raw_payload || {});
    if (emails.size && !emails.has(lower(account.email))) return false;

    const createdMs = new Date(order.created_at || meta.waiting_for_confirmation_since || 0).getTime();
    // Permit delayed Amazon/AYCD delivery while keeping the match inside the
    // same checkout burst. The nearest unused webhook wins.
    return Number.isFinite(createdMs) && Math.abs(eventMs - createdMs) <= AMAZON_EMAIL_MATCH_WINDOW_MS;
  }).map(order => {
    const createdMs = new Date(order.created_at || order.metadata?.waiting_for_confirmation_since || 0).getTime();
    const unitPrice = money(order.metadata?.purchase_price || findNamedPayloadValue(order.raw_payload || {}, ['price','unitprice'])) || 0;

    // Total is only a tie-breaker. Amazon emails include tax and the webhook
    // quantity may be wrong, so do not require an exact quantity or total.
    let totalTieBreak = Number.MAX_SAFE_INTEGER;
    if (amounts.total != null && unitPrice > 0) {
      const inferredUnits = Math.max(1, Math.round(amounts.total / unitPrice));
      const merchandiseEstimate = unitPrice * inferredUnits;
      totalTieBreak = Math.abs(amounts.total - merchandiseEstimate);
    }
    return { order, timeDiff: Math.abs(eventMs - createdMs), totalTieBreak };
  }).sort((a, b) => (a.timeDiff - b.timeDiff) || (a.totalTieBreak - b.totalTieBreak) || String(a.order.id).localeCompare(String(b.order.id)));

  if (astralNearby.length) {
    // If the same receiving mailbox has both plausible bots, weak evidence must not select one.
    if (!provenAstral.length || (provenAstral[0].strength === 1 && candidates.length)) return null;
    return { serviceOrder:provenAstral[0].order, emailQuantity, match_method:'astral_receipt_evidence' };
  }
  return candidates[0] ? { serviceOrder: candidates[0].order, emailQuantity } : null;
}

function matchServiceOrderByMailboxTime(serviceOrders, account, store, parsed, messageId, windowMs) {
  const wantedStore = normalizeStoreKey(store);
  const eventMs = new Date(parsed?.date || Date.now()).getTime();
  if (!wantedStore || !Number.isFinite(eventMs)) return null;
  const alreadyUsed = (serviceOrders || []).some(order => clean(order.metadata?.imap_last_message_id) === clean(messageId));
  if (alreadyUsed) return null;
  const candidates = (serviceOrders || []).filter(order => {
    const metadata = order.metadata || {};
    if (normalizeStoreKey(order.site || metadata.site || extractNamedPayloadValue(order.raw_payload || {}, ['site','store'])) !== wantedStore) return false;
    if (metadata.confirmed_by_email_at || metadata.matched_email_message_id) return false;
    const emails = findEmailValues(order.raw_payload || {});
    if (emails.size && !emails.has(lower(account.email))) return false;
    const createdMs = new Date(order.created_at || metadata.waiting_for_confirmation_since || 0).getTime();
    return Number.isFinite(createdMs) && Math.abs(eventMs - createdMs) <= windowMs;
  }).map(order => ({
    order,
    timeDiff:Math.abs(eventMs - new Date(order.created_at || order.metadata?.waiting_for_confirmation_since || 0).getTime())
  })).sort((a,b) => a.timeDiff - b.timeDiff || String(a.order.id).localeCompare(String(b.order.id)));
  return candidates[0]?.order || null;
}

function costcoContainsMarkup(value) {
  return /<\/?(?:table|tbody|tr|td|div|span|a)\b[^>]*>|<!--|<!\[endif\]/i.test(String(value || ''));
}

function extractCostcoOrderAmounts(text, status) {
  const empty = { subtotal:null,tax:null,shipping:null,total:null };
  if (status !== 'confirmed') return empty;
  const lines = String(text || '').replace(/[\u00ad\u200b\u2060]/g,'').replace(/\u00a0/g,' ').split(/\r?\n/);
  const picks = (labels) => {
    const amount = '\\$[ \\t]*([\\d,]+\\.\\d{2})';
    const pattern = new RegExp(`^(?:${labels})[ \\t]*:?[ \\t]*(?:${amount})?$`,'i');
    const amountLine = new RegExp(`^${amount}$`);
    const values = new Set();
    for (let i=0;i<lines.length;i++) {
      const label = lines[i].trim().match(pattern);
      if (!label) continue;
      const next = lines.slice(i+1,i+4).map(line=>line.trim()).find(Boolean) || '';
      const numeric = label[1] || next.match(amountLine)?.[1];
      if (numeric) values.add(money(numeric));
    }
    return values.size === 1 ? [...values][0] : null;
  };
  return {
    subtotal:picks('subtotal|merchandise subtotal'),
    tax:picks('estimated(?: sales)? tax|(?:sales )?tax'),
    shipping:picks('shipping[ \\t]*(?:&|and)[ \\t]*handling|shipping'),
    total:picks('(?:order |grand )?total|total charged')
  };
}

function costcoReceiptProductSummary(existing, serviceOrder, text, ref) {
  const usable = value => {
    const title = clean(value);
    return title && !costcoContainsMarkup(title) && !/^costco order\b/i.test(title) ? title.slice(0,500) : '';
  };
  const webhook = usable(serviceOrder.product_name || serviceOrder.metadata?.product_name);
  if (webhook) return webhook;
  const lines = String(text || '').replace(/\u00ad/g,'').split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  const names = new Set();
  for(let i=1;i<lines.length;i++) {
    if (/^Item(?:\s*(?:#|number)?\s*:?\s*\d{5,})?$/i.test(lines[i]) &&
        (lines[i].length > 4 || /^\d{5,}$/.test(lines[i+1] || ''))) {
      const name = usable(lines[i-1]);
      if (name && !/^(?:price|order|shipping|quantity|delivered|return|merchandise)\b/i.test(name)) names.add(name);
    }
  }
  return [...names].slice(0,3).join(' • ').slice(0,500) || usable(existing.product_summary) || `Costco order ${ref}`;
}

function costcoFinancialPatch(existing, amounts) {
  // A shipment total can represent just one package. Only an order confirmation
  // authoritatively sets the order's amounts, and missing fields never erase a value.
  return Object.fromEntries(['subtotal','tax','shipping','total'].map(key=>[key,amounts[key] ?? existing[key] ?? null]));
}

function extractAmounts(text) {
  const find = (labels) => {
    for (const label of labels) {
      // Keep the fallback label "total" from matching the tail of "subtotal". A shipment
      // summary can contain merchandise subtotal but no tax-inclusive order total.
      const re = new RegExp(`(?:^|\\b)${label}\\b\\s*[:]?\\s*\\$?([0-9,]+(?:\\.[0-9]{2})?)`, 'i');
      const m = text.match(re); if (m) return money(m[1]);
    }
    return null;
  };
  const directTotal = find(['order total','grand total','total charged','total']);
  // Walmart's confirmation template puts an explanatory sentence between the label and amount:
  // "Order total / Includes all fees, taxes and discounts / $320.25". Keep the fallback bounded
  // to the nearby block so an item price farther down the receipt is never mistaken for the total.
  const walmartBlock = directTotal == null
    ? String(text || '').match(/\border total\b[\s\S]{0,220}?\$\s*([0-9,]+(?:\.[0-9]{2})?)/i)
    : null;
  return {
    subtotal: find(['subtotal','items subtotal']),
    tax: find(['estimated tax','sales tax','tax']),
    shipping: find(['shipping(?: & handling)?','delivery fee']),
    total: directTotal ?? (walmartBlock ? money(walmartBlock[1]) : null)
  };
}

function parsePokemonCenterReceiptPdfText(rawText) {
  const text = String(rawText || '').replace(/\r/g, '');
  if (!/Order Details\s*\|\s*Pok[eé]mon Center Official Site|Pok[eé]mon Center[\s\S]{0,500}\bOrder Details\b/i.test(text)) {
    throw new Error('This PDF does not look like a Pokemon Center order-details receipt.');
  }

  const orderNumber = clean(text.match(/\bOrder\s*#\s*:\s*(P\d{8,12})\b/i)?.[1]).toUpperCase();
  if (!orderNumber) throw new Error('The Pokemon Center P-order number could not be read from this PDF.');

  const dateText = clean(text.match(/(?:^|\n)Date\s*:\s*([^\n]+)/i)?.[1]);
  const statusText = clean(text.match(/(?:^|\n)Status\s*:\s*([^\n]+)/i)?.[1]);
  if (/cancel|refund/i.test(statusText)) {
    throw new Error(`This PDF shows the retailer status as ${statusText}; it cannot be used as a confirmation receipt.`);
  }

  const lines = text.split('\n').map(line => clean(line));
  const nextValue = (start, maxOffset = 6) => {
    if (!Number.isInteger(start) || start < 0) return '';
    for (let offset = 1; offset <= maxOffset; offset++) {
      const value = clean(lines[start + offset]);
      if (value) return value;
    }
    return '';
  };
  const boundary = value => !value || /^(?:--\s*\d+\s+of\s+\d+\s*--|https?:\/\/|Order Details|Shipping Information|Billing Information|Payment Method|Qty|Price|Subtotal|Tax|Total)$/i.test(value) || /Order Details\s*\|\s*Pok[eé]mon Center/i.test(value);
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const skuMatch = lines[i].match(/^SKU\s*:\s*([A-Z0-9-]{5,40})$/i);
    if (!skuMatch) continue;

    const nameParts = [];
    for (let j = i - 1; j >= 0 && i - j <= 6; j--) {
      const value = lines[j];
      if (boundary(value)) {
        if (nameParts.length) break;
        continue;
      }
      if (/^\d{1,2}\/\d{1,2}\/\d{2,4},|^The official Pok[eé]mon store/i.test(value)) break;
      nameParts.unshift(value);
    }

    const fieldIndex = label => {
      for (let j = i + 1; j < Math.min(lines.length, i + 24); j++) {
        if (new RegExp(`^${label}$`, 'i').test(lines[j])) return j;
        if (j > i + 1 && /^SKU\s*:/i.test(lines[j])) break;
      }
      return -1;
    };
    const qtyIndex = fieldIndex('Qty');
    const priceIndex = fieldIndex('Price');
    const subtotalIndex = fieldIndex('Subtotal');
    const quantity = Math.max(1, Number(nextValue(qtyIndex)) || 1);
    const priceValue = nextValue(priceIndex);
    const subtotalValue = nextValue(subtotalIndex);
    const price = priceValue ? money(priceValue) : null;
    const itemSubtotal = subtotalValue ? money(subtotalValue) : null;
    items.push({
      product_name: clean(nameParts.join(' ')) || `Pokemon Center item ${skuMatch[1]}`,
      sku: skuMatch[1].toUpperCase(),
      quantity,
      price,
      subtotal: itemSubtotal ?? (price == null ? null : Math.round(price * quantity * 100) / 100)
    });
  }
  if (!items.length) throw new Error('No Pokemon Center product lines could be read from this PDF.');

  // Chrome's printed Pokemon Center page extracts the summary headings first, followed by their
  // four values. Parse that stable block instead of letting an item-level "Subtotal" win.
  const summary = text.match(/(?:^|\n)Subtotal\s*\n\s*Shipping\s*\n\s*Tax\s*\n\s*Total\s*\n\s*\$?([0-9,]+(?:\.\d{2})?)\s*\n\s*\$?([0-9,]+(?:\.\d{2})?)\s*\n\s*\$?([0-9,]+(?:\.\d{2})?)\s*\n\s*\$?([0-9,]+(?:\.\d{2})?)/i);
  const itemSubtotal = Math.round(items.reduce((sum, item) => sum + Number(item.subtotal || 0), 0) * 100) / 100;
  const subtotal = summary ? money(summary[1]) : itemSubtotal;
  const shipping = summary ? money(summary[2]) : null;
  const tax = summary ? money(summary[3]) : null;
  const amountMatch = text.match(/(?:^|\n)Amount\s*:\s*\$?([0-9,]+(?:\.\d{2})?)/i);
  const amountTotal = amountMatch?.[1] ? money(amountMatch[1]) : null;
  const total = summary ? money(summary[4]) : amountTotal;
  if (total == null) throw new Error('The order total could not be read from this PDF.');

  let orderDate = null;
  if (dateText) {
    const parsedDate = new Date(dateText.replace(/\s+at\s+/i, ' '));
    if (!Number.isNaN(parsedDate.getTime())) orderDate = parsedDate.toISOString();
  }
  return {
    order_number:orderNumber,
    order_date:orderDate,
    order_date_text:dateText,
    retailer_status:statusText,
    items,
    subtotal,
    shipping,
    tax,
    total,
    text:text.slice(0, 250000)
  };
}

function pokemonCenterManualReceiptHtml(receipt, filename = '') {
  const rows = (receipt.items || []).map(item => `<tr><td>${htmlEscape(item.product_name)}</td><td>${htmlEscape(item.sku)}</td><td>${Number(item.quantity || 1)}</td><td>$${Number(item.price || 0).toFixed(2)}</td><td>$${Number(item.subtotal || 0).toFixed(2)}</td></tr>`).join('');
  return `<section><h2>Pokemon Center order confirmation</h2><p><b>Order:</b> ${htmlEscape(receipt.order_number)}<br><b>Retailer status:</b> ${htmlEscape(receipt.retailer_status || 'Received')}<br><b>Order date:</b> ${htmlEscape(receipt.order_date_text || receipt.order_date || '')}</p><table style="width:100%;border-collapse:collapse"><thead><tr><th style="text-align:left">Product</th><th style="text-align:left">SKU</th><th>Qty</th><th>Price</th><th>Subtotal</th></tr></thead><tbody>${rows}</tbody></table><div style="margin-top:18px;line-height:1.7"><div><b>Subtotal:</b> $${Number(receipt.subtotal || 0).toFixed(2)}</div><div><b>Shipping:</b> $${Number(receipt.shipping || 0).toFixed(2)}</div><div><b>Tax:</b> $${Number(receipt.tax || 0).toFixed(2)}</div><div><b>Total:</b> $${Number(receipt.total || 0).toFixed(2)}</div></div><p style="margin-top:18px;color:#475569">Confirmation source: manually uploaded Pokemon Center order-details PDF${filename ? ` (${htmlEscape(filename)})` : ''}.</p></section>`;
}

function extractTracking(text) {
  const patterns = [
    /tracking_numbers?=([A-Z0-9% -]{8,60})/ig,
    /(?:tracking(?: number| #)?|tracking #)\s*(?:is\s*)?[:#-]?\s*([A-Z0-9][A-Z0-9 -]{7,40})/ig,
    /\b(1Z[A-Z0-9]{16})\b/ig,
    /(?:FedEx|USPS|UPS|United Parcel Service)[^\n]{0,80}?(\d{10,22})/ig
  ];
  for (const pattern of patterns) {
    for (const match of String(text || '').matchAll(pattern)) {
      let raw = String(match[1] || '');
      try { raw = decodeURIComponent(raw.replace(/%(?![0-9A-F]{2})/gi, '%25')); } catch (_) {}
      const candidate = normalizeTrackingNumber(raw);
      if (candidate) return candidate;
    }
  }
  return null;
}

function normalizeTrackingNumber(value) {
  const code = clean(value).replace(/[^A-Z0-9]/gi, '').toUpperCase();
  if (!code || /^(?:INFORMATION|AVAILABLE|BELOW|NUMBER|DETAILS|STATUS|PACKAGE|TRACKING)$/i.test(code)) return '';
  if (!/\d/.test(code) || /^P\d{8,12}$/.test(code)) return '';
  if (/^1Z[A-Z0-9]{16}$/.test(code)) return code;
  if (/^\d{10,22}$/.test(code)) return code;
  return /^[A-Z0-9]{10,34}$/.test(code) && (code.match(/\d/g) || []).length >= 6 ? code : '';
}

function detectCarrierFromTracking(trackingNumber, hint = '') {
  const code = normalizeTrackingNumber(trackingNumber);
  if (!code) return '';
  const h = lower(hint);
  if (/fedex/.test(h)) return 'fedex';
  if (/\bups\b/.test(h)) return 'ups';
  if (/usps|postal service/.test(h)) return 'usps';
  if (/^1Z[0-9A-Z]{16}$/.test(code)) return 'ups';
  if (/^(94|93|92|95)\d{18,20}$/.test(code) || /^\d{20,22}$/.test(code)) return 'usps';
  if (/^\d{12}$/.test(code) || /^\d{15}$/.test(code) || /^\d{20}$/.test(code)) return 'fedex';
  return '';
}

function carrierTrackingUrl(carrier, trackingNumber) {
  const normalized = normalizeTrackingNumber(trackingNumber);
  const code = encodeURIComponent(normalized);
  if (!code) return '';
  if (carrier === 'ups') return `https://www.ups.com/track?tracknum=${code}`;
  if (carrier === 'usps') return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${code}`;
  if (carrier === 'fedex') return `https://www.fedex.com/fedextrack/?trknbr=${code}`;
  return '';
}

async function checkEasyPostDelivered(supabase, userId = null) {
  const key = clean(process.env.EASYPOST_API_KEY);
  if (!key) return { checked: 0, delivered_shipments: 0, delivered_orders: 0, disabled: true };
  const auth = `Basic ${Buffer.from(`${key}:`).toString('base64')}`;

  let q = supabase.from('tracked_orders')
    .select('id,user_id,tracking_number,carrier,status')
    .eq('status','shipped')
    .limit(200);
  if (userId) q = q.eq('user_id', userId);
  const { data: orders, error } = await q;
  if (error) throw error;
  if (!(orders || []).length) return { checked:0, delivered_shipments:0, delivered_orders:0, disabled:false };

  const orderIds=(orders||[]).map(o=>o.id).filter(Boolean);
  const shipmentsByOrder=new Map(orderIds.map(id=>[String(id),[]]));
  try {
    for(let i=0;i<orderIds.length;i+=100){
      const r=await supabase.from('tracked_order_shipments')
        .select('id,order_id,tracking_number,carrier,status,delivered_at')
        .in('order_id',orderIds.slice(i,i+100));
      if(r.error) throw r.error;
      for(const row of r.data||[]) (shipmentsByOrder.get(String(row.order_id))||[]).push(row);
    }
  } catch (err) {
    console.warn('[TRACKING] Shipment row lookup failed; falling back to order-level tracking:', err.message || err);
  }

  let checked = 0, deliveredShipments = 0, deliveredOrders = 0;

  async function lookupTracker(code, carrierHint='') {
    let tracker = null;
    const lookup = await fetch(`https://api.easypost.com/v2/trackers?tracking_code=${encodeURIComponent(code)}`, { headers: { Authorization: auth } });
    if (lookup.ok) {
      const payload = await lookup.json().catch(()=>({}));
      tracker = (payload.trackers || []).find(t => clean(t.tracking_code).toUpperCase() === code.toUpperCase()) || null;
    }
    if (!tracker) {
      const body = new URLSearchParams();
      body.set('tracker[tracking_code]', code);
      if (carrierHint) body.set('tracker[carrier]', carrierHint);
      const created = await fetch('https://api.easypost.com/v2/trackers', { method:'POST', headers:{ Authorization:auth, 'content-type':'application/x-www-form-urlencoded' }, body });
      if (created.ok) tracker = await created.json().catch(()=>null);
    }
    return tracker;
  }

  for (const order of orders || []) {
    const shipmentRows = shipmentsByOrder.get(String(order.id)) || [];
    const candidates = shipmentRows.length
      ? shipmentRows.filter(s => clean(s.tracking_number)).map(s => ({ shipment:s, code:clean(s.tracking_number), carrier:clean(s.carrier || detectCarrierFromTracking(s.tracking_number || '')) }))
      : (clean(order.tracking_number) ? [{ shipment:null, code:clean(order.tracking_number), carrier:clean(order.carrier || detectCarrierFromTracking(order.tracking_number || '')) }] : []);
    if (!candidates.length) continue;

    for (const item of candidates) {
      // Already-delivered package rows do not need another paid API lookup.
      if (item.shipment && lower(item.shipment.status) === 'delivered') continue;
      try {
        const tracker = await lookupTracker(item.code, item.carrier);
        checked++;
        if (!tracker) continue;
        const trackerStatus=lower(tracker.status);
        const carrier=lower(tracker.carrier || item.carrier || order.carrier) || null;
        if (item.shipment) {
          const patch={ updated_at:new Date().toISOString() };
          if(carrier) patch.carrier=carrier;
          if(trackerStatus) patch.status=trackerStatus;
          if(trackerStatus==='delivered') patch.delivered_at=tracker.est_delivery_date || tracker.updated_at || new Date().toISOString();
          await supabase.from('tracked_order_shipments').update(patch).eq('id',item.shipment.id);
          if(trackerStatus==='delivered') deliveredShipments++;
        } else if (carrier && !order.carrier) {
          await supabase.from('tracked_orders').update({carrier,updated_at:new Date().toISOString()}).eq('id',order.id);
        }
      } catch (err) {
        console.warn(`[TRACKING] ${item.code}: ${err.message || err}`);
      }
    }

    // Re-read package statuses after this order's checks. For split Supreme shipments, the order
    // becomes delivered only after every known package has been delivered.
    let allDelivered=false;
    if (shipmentRows.length) {
      const r=await supabase.from('tracked_order_shipments').select('status').eq('order_id',order.id);
      if(!r.error && (r.data||[]).length) allDelivered=(r.data||[]).every(x=>lower(x.status)==='delivered');
    } else {
      try {
        const tracker=await lookupTracker(clean(order.tracking_number), clean(order.carrier || detectCarrierFromTracking(order.tracking_number || '')));
        checked++;
        allDelivered=lower(tracker?.status)==='delivered';
      } catch(_) {}
    }
    if(allDelivered){
      const now=new Date().toISOString();
      const upd=await supabase.from('tracked_orders').update({status:'delivered',last_status_at:now,updated_at:now}).eq('id',order.id).eq('status','shipped').select('id');
      if(!upd.error && (upd.data||[]).length) deliveredOrders++;
    }
  }
  if (checked) console.log(`[TRACKING] EasyPost checked ${checked} package lookup(s); ${deliveredShipments} shipment(s) and ${deliveredOrders} order(s) marked delivered.`);
  return { checked, delivered_shipments:deliveredShipments, delivered_orders:deliveredOrders, disabled:false };
}

function extractProductSummary(subject, text, store) {
  const lines = text.split(/\r?\n/).map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const ignore = /^(order|subtotal|tax|shipping|total|payment|delivery|track|hello|hi |thank|view order|manage order|quantity|qty|price)/i;
  const candidates = lines.filter(x => x.length >= 8 && x.length <= 180 && !ignore.test(x) && !/https?:\/\//i.test(x));
  return candidates.slice(0, 5).join(' • ') || `${store} order ${subject}`.slice(0, 500);
}

function statusRank(s) {
  return ({unknown:0,waiting_confirmation:0.5,confirmed:1,processing:2,shipped:3,delivered:4,canceled:5,refunded:6})[s] || 0;
}

function olderEmailAdvancesFulfillment(store, newStatus, currentStatus) {
  return ['target','costco','pokemoncenter','supreme'].includes(store) && ['shipped','delivered'].includes(newStatus) &&
    statusRank(newStatus) > statusRank(currentStatus);
}

function keepTargetItemStatus(item, nextStatus, eventAt) {
  const prior = lower(item?.status);
  return Boolean(item?.id && (
    (prior !== 'missing' && statusRank(prior) > statusRank(nextStatus)) ||
    (['canceled','refunded'].includes(nextStatus) && Date.parse(item.last_event_at) > Date.parse(eventAt))
  ));
}

function normalizeOrderRef(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function collectOrderRefs(order = {}) {
  const refs = new Set();
  const add = (value) => {
    const raw = clean(value);
    const normalized = normalizeOrderRef(raw);
    if (raw && normalized.length >= 6) refs.add(normalized);
  };
  add(order.external_order_id);
  const walk = (value, key = '', depth = 0) => {
    if (depth > 5 || value == null) return;
    if (Array.isArray(value)) return value.forEach(v => walk(v, key, depth + 1));
    if (typeof value === 'object') return Object.entries(value).forEach(([k,v]) => walk(v, k, depth + 1));
    if (/(order|purchase|confirmation).*(id|number|no|#)|^(order_id|order_number|purchase_id)$/i.test(key)) add(value);
  };
  walk(order.metadata || {});
  walk(order.raw_payload || {});
  return [...refs];
}

function serviceOrderNumber(order = {}) {
  const direct = [
    order.metadata?.purchase_id, order.metadata?.purchaseId,
    order.metadata?.order_number, order.metadata?.order_id,
    order.raw_payload?.purchase_id, order.raw_payload?.purchaseId, order.raw_payload?.purchaseID,
    order.raw_payload?.order_number, order.raw_payload?.order_id,
    order.external_order_id
  ].map(clean).find(v => normalizeOrderRef(v).length >= 6);
  if (direct) return direct;
  const refs = collectOrderRefs(order);
  return refs[0] || clean(order.external_order_id || order.id);
}

function isOrderTrackerDeleted(order = {}) {
  const metadata = order?.metadata && typeof order.metadata === 'object' && !Array.isArray(order.metadata)
    ? order.metadata
    : {};
  return metadata.order_tracker_deleted === true || Boolean(clean(metadata.order_tracker_deleted_at));
}

async function loadServiceOrders(supabase, userId) {
  const { data, error } = await supabase.from('orders').select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(2000);
  if (error) throw error;
  const merged = new Map((data || []).map(order => [String(order.id), order]));

  // The ordinary window stays bounded for fast live scans, but pre-website Discord imports can be
  // older than thousands of newer checkouts. Merge every historical Discord row so exact retailer
  // IDs and Supreme batch matching continue to work no matter how large the current order history is.
  let offset = 0;
  while (true) {
    const historical = await supabase.from('orders').select('*')
      .eq('user_id', userId).eq('source', 'discord_history')
      .order('created_at', { ascending:false }).range(offset, offset + 499);
    if (historical.error) throw historical.error;
    for (const order of historical.data || []) merged.set(String(order.id), order);
    if ((historical.data || []).length < 500) break;
    offset += 500;
  }
  return [...merged.values()]
    .filter(order => !isOrderTrackerDeleted(order))
    .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
}

// During the serial archive pass, retain only exact-reference candidates from each page for
// stores that do not need the Supreme/Macy's fuzzy candidate set. The ordinary manual paths
// keep their existing matcher. Check both the latest-order window and historical imports.
async function loadNightlyExactServiceOrders(supabase, userId, orderNumbers, shouldContinue) {
  const wanted = new Set(orderNumbers.map(normalizeOrderRef).filter(Boolean));
  if (!wanted.size || shouldContinue?.() === false) return [];
  const ids = [...new Set(orderNumbers.flatMap(number => [clean(number), normalizeOrderRef(number)]).filter(Boolean))].slice(0,40);
  // Most new webhooks already use the exact retailer ID. Probe it first rather
  // than paging hundreds of unrelated orders whenever the tracker card isn't ready.
  const direct = await supabase.from('orders').select('*').eq('user_id',userId).in('external_order_id',ids);
  if (direct.error) throw direct.error;
  const byReference = (direct.data || []).filter(order => !isOrderTrackerDeleted(order) &&
    collectOrderRefs(order).some(ref => wanted.has(ref)));
  if (byReference.length && wanted.size === 1) return byReference;
  const candidates = new Map();
  for (const historical of [false, true]) {
    for (let offset = 0; historical || offset < 2000; offset += 50) {
      if (shouldContinue?.() === false) return null;
      let query = supabase.from('orders').select('*').eq('user_id', userId);
      if (historical) query = query.eq('source','discord_history');
      const page = await query.order('created_at',{ ascending:false }).order('id').range(offset, offset + 49);
      if (page.error) throw page.error;
      for (const order of page.data || []) {
        if (!isOrderTrackerDeleted(order) && collectOrderRefs(order).some(ref => wanted.has(ref))) {
          candidates.set(String(order.id), order);
        }
      }
      if ((page.data || []).length < 50) break;
    }
  }
  return [...candidates.values()].sort((a,b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0));
}

async function resolveArchivedSupremeCheckout(supabase, account, retail, status, shouldContinue) {
  const ref = clean(retail.order_number);
  const mailbox = lower(account.email);
  if (!/^\d{6,20}$/.test(ref) || !account.user_id || !mailbox.includes('@') || shouldContinue?.() === false) return null;
  const mailboxMatches = row => {
    const stored = lower(row.metadata?.checkout_account_email);
    return !stored || stored === mailbox;
  };
  const exact = await supabase.from('orders').select('*').eq('user_id',account.user_id).ilike('site','%supreme%')
    .or(`external_order_id.eq.${ref},metadata->>order_number.eq.${ref},metadata->>purchase_id.eq.${ref}`).limit(10);
  if (exact.error) throw exact.error;
  const direct = (exact.data || []).filter(row => !isOrderTrackerDeleted(row));
  if (direct.length) return direct.length === 1 && mailboxMatches(direct[0]) ? direct[0] : null;
  // Shipments require an established number. Only a confirmation may assign a new
  // reference, within a small checkout-time window under the verified inbox owner.
  const at = Date.parse(retail.retailer_checkout_at);
  if (status !== 'confirmed' || !Number.isFinite(at) || shouldContinue?.() === false) return null;
  const margin = 15*60000;
  const candidates = await supabase.from('orders').select('*').eq('user_id',account.user_id).ilike('site','%supreme%')
    .gte('created_at',new Date(at-margin).toISOString()).lte('created_at',new Date(at+margin).toISOString()).limit(81);
  if (candidates.error) throw candidates.error;
  if (!candidates.data?.length || candidates.data.length > 80 || shouldContinue?.() === false) return null;
  const eligible = candidates.data.filter(row => !isOrderTrackerDeleted(row) && mailboxMatches(row));
  if (!eligible.length) return null;
  const trackers = await supabase.from('tracked_orders').select('source_order_id,order_number,source_email')
    .eq('user_id',account.user_id).eq('store','supreme').in('source_order_id',eligible.map(row => row.id));
  if (trackers.error) throw trackers.error;
  return selectSupremeReceiptCheckout(eligible,trackers.data || [],retail,account);
}

async function requeueSupremeArchiveFulfillment(supabase, archive, account, orderNumber, eventAt, shouldContinue) {
  if (!archive?.user_id || !/^\d{6,20}$/.test(orderNumber) || shouldContinue?.() === false) return;
  const result = await supabase.from('email_messages').select('id')
    .eq('user_id',archive.user_id).eq('mailbox_email',lower(account.email)).eq('store','supreme')
    .in('email_type',['shipped','delivered']).contains('order_ref_keys',[`supreme:${orderNumber}`])
    .is('linked_order_id',null).order('received_at').limit(20);
  if (result.error) throw result.error;
  if (!result.data?.length || shouldContinue?.() === false) return;
  const update = await supabase.from('email_messages').update({
    overnight_link_user_id:account.user_id, overnight_link_after:eventAt
  }).in('id',result.data.map(row => row.id)).is('linked_order_id',null);
  if (update.error) throw update.error;
}

async function findWalmartServiceOrderViaExactTracker(supabase, account, orderNumbers = [], serviceOrders = []) {
  // A historical Discord checkout already has a tracked_orders row before its old retailer email
  // is replayed. In rare imports the source `orders` payload lost the retailer reference even
  // though the tracker retained it, so collectOrderRefs() cannot prove that the fetched Walmart
  // message belongs to the platform. Use the existing tracker as a narrowly scoped bridge only
  // when the complete 15-digit Walmart reference, website user, and receiving mailbox all agree.
  const incomingRefs = new Set((orderNumbers || []).map(normalizeOrderRef).filter(ref => /^\d{15}$/.test(ref)));
  const mailbox = lower(account?.email);
  const userId = clean(account?.user_id);
  if (!incomingRefs.size || !mailbox || !userId) return null;

  const variants = [...new Set((orderNumbers || []).flatMap(walmartOrderNumberVariants))];
  if (!variants.length) return null;
  const trackedResult = await supabase.from('tracked_orders')
    .select('id,user_id,source_order_id,source_email,store,order_number')
    .eq('user_id', userId)
    .eq('store', 'walmart')
    .in('order_number', variants)
    .limit(Math.max(10, variants.length));
  if (trackedResult.error) throw trackedResult.error;

  const sourceIds = [...new Set((trackedResult.data || [])
    .filter(row => incomingRefs.has(normalizeOrderRef(row.order_number)))
    .filter(row => lower(row.source_email) === mailbox)
    .map(row => clean(row.source_order_id))
    .filter(Boolean))];
  // Refuse to guess if corrupted data maps the same retailer reference/mailbox to multiple source
  // checkouts. The normal reconciliation diagnostics will then leave the order for manual review.
  if (sourceIds.length !== 1) return null;

  const sourceId = sourceIds[0];
  let serviceOrder = (serviceOrders || []).find(order => String(order.id) === sourceId);
  // loadServiceOrders intentionally uses a bounded recent window plus the discord_history set.
  // If a legacy source row predates those conventions, load only the exact tracker-owned row.
  if (!serviceOrder) {
    const sourceResult = await supabase.from('orders').select('*')
      .eq('id', sourceId).eq('user_id', userId).maybeSingle();
    if (sourceResult.error) throw sourceResult.error;
    serviceOrder = sourceResult.data || null;
  }
  if (!serviceOrder || String(serviceOrder.user_id) !== userId || isOrderTrackerDeleted(serviceOrder)) return null;
  const serviceStore = normalizeStoreKey(serviceOrder.site || serviceOrder.metadata?.site ||
    extractNamedPayloadValue(serviceOrder.raw_payload || {}, ['site','store']));
  return serviceStore === 'walmart' ? serviceOrder : null;
}

async function findPokemonCenterServiceOrderGlobally(supabase, orderNumber, { allowRecentScan = true } = {}) {
  const ref = clean(orderNumber).toUpperCase();
  if (!/^P\d{8,12}$/.test(ref)) return null;

  // Pokemon Center is the one retailer where confirmation mail can intentionally land in a
  // different website user's mailbox because Stellar reuses the first queue entry's email for
  // subsequent profile checkouts. The webhook order number remains exact, so use it globally.
  const { data, error } = await supabase
    .from('orders')
    .select('*')
    .eq('external_order_id', ref)
    .order('created_at', { ascending: false })
    .limit(10);
  if (error) throw error;

  const matches = (data || []).filter(order =>
    !isOrderTrackerDeleted(order) &&
    normalizeStoreKey(order.site || order.metadata?.site || extractNamedPayloadValue(order.raw_payload || {}, ['site','store'])) === 'pokemoncenter' &&
    collectOrderRefs(order).includes(normalizeOrderRef(ref))
  );
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    console.warn(`[POKEMON CENTER] Refusing ambiguous global order-number match for ${ref}: ${matches.length} service orders`);
    return null;
  }

  // Existing tracker rows are another durable exact index. Older Pokemon Center webhook rows may
  // still have a generated external_order_id even though Order Tracker already learned/displayed
  // the real P-number. Resolve the service order through that source_order_id before falling back
  // to a broad recent-orders scan. This also avoids an arbitrary global 5000-row cutoff.
  try {
    const tracked = await supabase.from('tracked_orders')
      .select('source_order_id,store,order_number')
      .eq('order_number', ref)
      .limit(10);
    if (!tracked.error) {
      const sourceIds = [...new Set((tracked.data || [])
        .filter(row => ['pokemon','pokemoncenter'].includes(lower(row.store || '').replace(/[^a-z0-9]/g,'')))
        .map(row => row.source_order_id).filter(Boolean))];
      if (sourceIds.length === 1) {
        const source = await supabase.from('orders').select('*').eq('id', sourceIds[0]).maybeSingle();
        if (!source.error && source.data && !isOrderTrackerDeleted(source.data) && normalizeStoreKey(source.data.site || source.data.metadata?.site || extractNamedPayloadValue(source.data.raw_payload || {}, ['site','store'])) === 'pokemoncenter') return source.data;
      } else if (sourceIds.length > 1) {
        console.warn(`[POKEMON CENTER] Refusing ambiguous tracked-order match for ${ref}: ${sourceIds.length} source orders`);
        return null;
      }
    }
  } catch (_) {}

  if (!allowRecentScan) {
    // A missed receipt should not force a recent-orders scan for every archived message.
    const exact = await supabase.from('orders').select('*').in('site',['pokemon','pokemoncenter'])
      .or(`metadata->>order_number.eq.${ref},metadata->>purchase_id.eq.${ref},metadata->>retailer_order_number.eq.${ref}`).limit(10);
    if (exact.error) throw exact.error;
    const matches = (exact.data || []).filter(order => !isOrderTrackerDeleted(order));
    return matches.length === 1 ? matches[0] : null;
  }

  // Legacy rows may have a generated external_order_id while the real P-number survives only in
  // metadata/raw_payload. Search recent Pokemon Center orders globally as a compatibility fallback.
  const recent = await supabase.from('orders').select('*').order('created_at', { ascending:false }).limit(5000);
  if (recent.error) throw recent.error;
  const legacyMatches = (recent.data || []).filter(order =>
    !isOrderTrackerDeleted(order) &&
    normalizeStoreKey(order.site || order.metadata?.site || extractNamedPayloadValue(order.raw_payload || {}, ['site','store'])) === 'pokemoncenter' &&
    collectOrderRefs(order).includes(normalizeOrderRef(ref))
  );
  return legacyMatches.length === 1 ? legacyMatches[0] : null;
}

async function mirrorPokemonCenterEmailToOrderOwner(supabase, archivedEmail, ownerUserId, trackedOrderId) {
  if (!archivedEmail?.id || !ownerUserId) return archivedEmail;
  if (String(archivedEmail.user_id || '') === String(ownerUserId)) return archivedEmail;
  const copy = { ...archivedEmail, user_id: ownerUserId, linked_order_id: trackedOrderId || archivedEmail.linked_order_id || null, updated_at:new Date().toISOString() };
  delete copy.id;
  delete copy.created_at;
  const { data, error } = await supabase.from('email_messages').upsert(copy, { onConflict:'user_id,message_id' }).select().single();
  if (error) {
    console.warn('[POKEMON CENTER] Could not mirror shared-mailbox email to checkout owner:', error.message || error);
    return archivedEmail;
  }
  return data || archivedEmail;
}

async function enforcePokemonCenterExactEmailOwnership(supabase, archivedEmail, trackedOrderId, orderNumber) {
  // A historical parser could attach a Pokemon Center confirmation to the website user who owned
  // the physical inbox. Exact P-number ownership is stronger: the webhook/service order owns the
  // tracker row, while mailbox_email merely records where Pokemon Center delivered the message.
  if (!archivedEmail?.id || !trackedOrderId || !/^P\d{8,12}$/i.test(clean(orderNumber || ''))) return archivedEmail;
  const messageId = clean(archivedEmail.message_id || '');
  const emailRows = [];
  try {
    if (messageId) {
      const siblings = await supabase.from('email_messages')
        .select('id,linked_order_id,user_id,message_id,order_number')
        .eq('message_id', messageId);
      if (!siblings.error) emailRows.push(...(siblings.data || []));
    }
  } catch (_) {}
  if (!emailRows.some(row => String(row.id) === String(archivedEmail.id))) emailRows.push(archivedEmail);
  const emailIds = [...new Set(emailRows.map(row => row.id).filter(Boolean))];
  const wrongOrderIds = new Set(emailRows.map(row => row.linked_order_id).filter(id => id && String(id) !== String(trackedOrderId)).map(String));

  if (emailIds.length) {
    try {
      const links = await supabase.from('tracked_order_emails').select('id,order_id,email_id').in('email_id', emailIds);
      if (!links.error) {
        const staleLinks = (links.data || []).filter(link => String(link.order_id || '') !== String(trackedOrderId));
        for (const link of staleLinks) if (link.order_id) wrongOrderIds.add(String(link.order_id));
        const staleIds = staleLinks.map(link => link.id).filter(Boolean);
        if (staleIds.length) await supabase.from('tracked_order_emails').delete().in('id', staleIds);
      }
    } catch (_) {}
    try {
      await supabase.from('email_messages').update({
        linked_order_id:trackedOrderId,
        order_number:clean(orderNumber).toUpperCase(),
        store:'pokemoncenter',
        is_order_related:true,
        keep_forever:true,
        updated_at:new Date().toISOString()
      }).in('id', emailIds);
    } catch (_) {}
  }

  // Event rows are also used as a display fallback. Remove the historical wrong-user event or the
  // old account would continue showing this confirmation even after its email junction was fixed.
  if (messageId) {
    try {
      const events = await supabase.from('tracked_order_events').select('id,order_id').eq('message_id', messageId);
      if (!events.error) {
        const staleEvents = (events.data || []).filter(event => String(event.order_id || '') !== String(trackedOrderId));
        for (const event of staleEvents) if (event.order_id) wrongOrderIds.add(String(event.order_id));
        const staleIds = staleEvents.map(event => event.id).filter(Boolean);
        if (staleIds.length) await supabase.from('tracked_order_events').delete().in('id', staleIds);
      }
    } catch (_) {}
  }

  // Clear a copied receipt from an unrelated order only when its stored body contains this exact
  // P-number. Do not touch a row merely because it once shared a mailbox or event link.
  for (const wrongOrderId of wrongOrderIds) {
    try {
      const result = await supabase.from('tracked_orders')
        .select('id,store,order_number,status,receipt_html,receipt_text,last_message_id')
        .eq('id', wrongOrderId).maybeSingle();
      const wrong = result.data;
      if (result.error || !wrong || normalizeStoreKey(wrong.store || '') !== 'pokemoncenter') continue;
      if (normalizeOrderRef(wrong.order_number) === normalizeOrderRef(orderNumber)) continue;
      const receiptRefs = extractOrderNumbers('pokemoncenter', '', `${clean(wrong.receipt_text)}\n${String(wrong.receipt_html || '')}`)
        .map(normalizeOrderRef);
      if (!receiptRefs.includes(normalizeOrderRef(orderNumber))) continue;
      const patch = {
        receipt_html:null, receipt_text:null,
        subtotal:null, tax:null, shipping:null, total:null,
        updated_at:new Date().toISOString()
      };
      if (lower(wrong.status) === 'confirmed') patch.status = 'waiting_confirmation';
      if (messageId && clean(wrong.last_message_id) === messageId) patch.last_message_id = null;
      await supabase.from('tracked_orders').update(patch).eq('id', wrongOrderId);
    } catch (_) {}
  }

  return { ...archivedEmail, linked_order_id:trackedOrderId, order_number:clean(orderNumber).toUpperCase(), store:'pokemoncenter' };
}


function normalizeStoreKey(value) {
  const raw = lower(value);
  const compact = raw.replace(/[^a-z0-9]/g, '');
  // Webhook `Site` values are not consistent: Stellar Supreme uses `us.supreme.com`
  // while our service/tracker rows use `supreme`. Canonicalize known retailer domains
  // before any exact store comparison so reconciliation does not incorrectly conclude
  // that there are zero Supreme webhook orders.
  if (compact.includes('supreme')) return 'supreme';
  if (compact.includes('target')) return 'target';
  if (compact.includes('amazon')) return 'amazon';
  if (compact.includes('macys') || compact === 'macy') return 'macys';
  if (compact.includes('pokemoncenter') || compact === 'pokemon' || compact === 'pokmon' || compact === 'pokecenter' || compact === 'pc') return 'pokemoncenter';
  if (compact.includes('walmart')) return 'walmart';
  if (compact.includes('samsclub') || compact === 'sams') return 'samsclub';
  if (compact.includes('boxlunch')) return 'boxlunch';
  if (compact.includes('bestbuy')) return 'bestbuy';
  if (compact.includes('hottopic')) return 'hottopic';
  if (compact.includes('fivebelow')) return 'fivebelow';
  if (compact.includes('costco')) return 'costco';
  if (compact.includes('barnesandnoble') || compact === 'bn') return 'barnesnoble';
  if (compact.includes('homedepot')) return 'homedepot';
  if (compact.includes('gamestop')) return 'gamestop';
  if (compact.includes('premiumbandai') || compact.includes('pbandai')) return 'premiumbandai';
  if (compact.includes('tcgplayer')) return 'tcgplayer';
  if (compact.includes('usmint') || compact.includes('unitedstatesmint')) return 'usmint';
  if (compact.includes('temu')) return 'temu';
  if (compact === 'lego' || compact.includes('legoshop')) return 'lego';
  if (compact === 'fye') return 'fye';
  if (compact.includes('autozone')) return 'autozone';
  if (compact.includes('whatnot')) return 'whatnot';
  if (compact.includes('hazbinhotel')) return 'shopifyhazbinhotel';
  if (compact.includes('taylorswift')) return 'shopifytaylorswift';
  return compact;
}

function normalizePayloadKey(value) {
  return lower(value).replace(/[^a-z0-9]/g, '');
}

function unwrapDiscordValue(value) {
  return clean(value).replace(/^\|\|/, '').replace(/\|\|$/, '').trim();
}

function extractNamedPayloadValue(payload, names = []) {
  const wanted = new Set(names.map(normalizePayloadKey));
  const found = [];
  const visit = (value, key = '', depth = 0) => {
    if (depth > 10 || value == null) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      const fieldName = normalizePayloadKey(value.name || '');
      if (fieldName && wanted.has(fieldName) && value.value != null) {
        const candidate = unwrapDiscordValue(value.value);
        if (candidate) found.push(candidate);
      }
      for (const [childKey, childValue] of Object.entries(value)) visit(childValue, childKey, depth + 1);
      return;
    }
    if (wanted.has(normalizePayloadKey(key))) {
      const candidate = unwrapDiscordValue(value);
      if (candidate) found.push(candidate);
    }
  };
  visit(payload);
  return found.find(Boolean) || '';
}

function serviceOrderProfileName(source = {}) {
  return clean(
    source.metadata?.profile_name || source.metadata?.profile ||
    extractNamedPayloadValue(source.raw_payload || {}, ['profile_name','profileName','profile'])
  );
}

async function buildProfileMailboxIndex(supabase, userId = null) {
  const list = await fetchAllSupabaseRows(() => {
    let pq = supabase.from('profiles').select('id,user_id,profile_name,account_type');
    if (userId) pq = pq.eq('user_id', userId);
    return pq.order('id');
  });
  const ids = list.map(p => p.id).filter(Boolean);
  const credentials = new Map();
  const addCredential = (row = {}, storeValue = '') => {
    const profileId = String(row.profile_id || '');
    const email = lower(row.login_email);
    if (!profileId || !email || !email.includes('@')) return;
    const current = credentials.get(profileId) || [];
    current.push({ email, store: normalizeStoreKey(storeValue) });
    credentials.set(profileId, current);
  };
  for (let i = 0; i < ids.length; i += 75) {
    const chunk = ids.slice(i, i + 75);
    try {
      const r = await supabase.from('profile_store_credentials').select('profile_id,store,login_email').in('profile_id', chunk);
      if (!r.error) for (const row of r.data || []) addCredential(row, row.store);
    } catch (_) {}
    try {
      const r = await supabase.from('accounts').select('profile_id,provider,login_email').in('profile_id', chunk);
      if (!r.error) for (const row of r.data || []) addCredential(row, row.provider);
    } catch (_) {}
  }
  return { profiles: list, credentials };
}

function resolveExactProfileMailbox(source = {}, index = {}) {
  const userId = String(source.user_id || '');
  const store = normalizeStoreKey(source.site || source.metadata?.site || extractNamedPayloadValue(source.raw_payload || {}, ['site','store']));
  if (store === 'pokemoncenter' && Object.hasOwn(source.metadata || {}, 'pokemon_checkout_profile_id')) {
    const profile = (index.profiles || []).find(p =>
      String(p.user_id || '') === userId && String(p.id) === String(source.metadata.pokemon_checkout_profile_id || ''));
    const email = lower(source.metadata.pokemon_checkout_profile_email || '');
    return profile ? { profile_id: profile.id, profile_name: profile.profile_name, email } : null;
  }
  const profileName = serviceOrderProfileName(source);
  if (!profileName) return null;
  let matches = (index.profiles || []).filter(p =>
    String(p.user_id || '') === userId && lower(p.profile_name) === lower(profileName)
  );
  if (!matches.length) return null;
  if (store) {
    const byStore = matches.filter(p => normalizeStoreKey(p.account_type) === store ||
      (index.credentials.get(String(p.id)) || []).some(c => !c.store || c.store === store));
    if (byStore.length) matches = byStore;
  }
  const candidates = [];
  for (const profile of matches) {
    let creds = index.credentials.get(String(profile.id)) || [];
    if (store) {
      const storeCreds = creds.filter(c => !c.store || c.store === store);
      if (storeCreds.length) creds = storeCreds;
    }
    for (const cred of creds) candidates.push({ profile_id: profile.id, email: cred.email, profile_name: profile.profile_name });
  }
  const uniqueEmails = [...new Set(candidates.map(c => c.email).filter(Boolean))];
  if (uniqueEmails.length !== 1) return null;
  const exact = candidates.find(c => c.email === uniqueEmails[0]);
  return exact || null;
}

function historicalDiscordCheckoutEmail(source = {}) {
  const isDiscordHistory = lower(source.source) === 'discord_history' || source.metadata?.discord_history_import === true;
  if (!isDiscordHistory) return '';
  const email = lower(source.metadata?.checkout_account_email || source.metadata?.account_email || '');
  return email.includes('@') ? email : '';
}

function resolveHistoricalDiscordMailboxIdentity(source = {}, index = {}) {
  const email = historicalDiscordCheckoutEmail(source);
  if (!email) return null;
  const userId = String(source.user_id || '');
  const store = normalizeStoreKey(source.site || source.metadata?.site || extractNamedPayloadValue(source.raw_payload || {}, ['site','store']));
  const matches = [];
  for (const profile of index.profiles || []) {
    if (String(profile.user_id || '') !== userId) continue;
    const credentials = index.credentials?.get(String(profile.id)) || [];
    if (!credentials.some(credential => credential.email === email && (!store || !credential.store || credential.store === store))) continue;
    matches.push(profile);
  }
  const profileIds = [...new Set(matches.map(profile => String(profile.id || '')).filter(Boolean))];
  return {
    email,
    profile_id: profileIds.length === 1 ? profileIds[0] : null,
    profile_name: profileIds.length === 1 ? matches.find(profile => String(profile.id) === profileIds[0])?.profile_name || null : null,
    evidence: 'discord_checkout_account'
  };
}

async function removeMismatchedOrderEmailLinks(supabase, trackedOrderId, authoritativeEmail) {
  const orderId = clean(trackedOrderId);
  const email = lower(authoritativeEmail);
  if (!orderId || !email) return 0;
  let removed = 0;
  try {
    const links = await supabase.from('tracked_order_emails').select('id,email_id').eq('order_id', orderId);
    if (!links.error && links.data?.length) {
      const emailIds = links.data.map(r => r.email_id).filter(Boolean);
      if (emailIds.length) {
        const messages = await supabase.from('email_messages').select('id,mailbox_email').in('id', emailIds);
        if (!messages.error) {
          const mailboxById = new Map((messages.data || []).map(m => [String(m.id), lower(m.mailbox_email)]));
          const badIds = links.data.filter(link => mailboxById.get(String(link.email_id)) && mailboxById.get(String(link.email_id)) !== email).map(link => link.id);
          if (badIds.length) {
            const del = await supabase.from('tracked_order_emails').delete().in('id', badIds);
            if (!del.error) removed += badIds.length;
          }
        }
      }
    }
  } catch (_) {}
  try {
    const legacy = await supabase.from('email_messages').select('id,mailbox_email').eq('linked_order_id', orderId);
    if (!legacy.error) {
      const bad = (legacy.data || []).filter(m => lower(m.mailbox_email) && lower(m.mailbox_email) !== email).map(m => m.id);
      if (bad.length) {
        const upd = await supabase.from('email_messages').update({ linked_order_id: null, updated_at: new Date().toISOString() }).in('id', bad);
        if (!upd.error) removed += bad.length;
      }
    }
  } catch (_) {}
  // Remove status events that came from a different mailbox too. Otherwise an old
  // wrong-mailbox confirmation can keep an order blue/green even after its email link
  // has been detached from the corrected profile.
  try {
    const events = await supabase.from('tracked_order_events').select('id,source_email').eq('order_id', orderId);
    if (!events.error) {
      const badEventIds = (events.data || []).filter(e => lower(e.source_email) && lower(e.source_email) !== email).map(e => e.id);
      if (badEventIds.length) {
        const del = await supabase.from('tracked_order_events').delete().in('id', badEventIds);
        if (!del.error) removed += badEventIds.length;
      }
    }
  } catch (_) {}
  return removed;
}

function trackedOrderActualCost(tracked = {}, serviceOrder = {}) {
  // Investment Value should represent what the retailer actually charged, not the
  // bot/webhook item-price estimate. Once a retailer confirmation is linked, the
  // tracked order contains the receipt total (merchandise + tax + shipping/fees).
  const receiptTotal = Number(tracked.total);
  if (Number.isFinite(receiptTotal) && receiptTotal > 0) return Math.round(receiptTotal * 100) / 100;

  // Some retailers expose the components without a labeled grand total. In that
  // case reconstruct the actual charge from the receipt components.
  const parts = [tracked.subtotal, tracked.tax, tracked.shipping]
    .map(Number)
    .filter(Number.isFinite);
  if (parts.length && parts.some(v => v > 0)) {
    return Math.round(parts.reduce((sum, value) => sum + value, 0) * 100) / 100;
  }

  // Before a retailer email is available keep the existing webhook fallback. This
  // value is automatically replaced as soon as a confirmed receipt is processed.
  const fallback = Number(serviceOrder.metadata?.purchase_price || serviceOrder.raw_payload?.price || 0);
  return Number.isFinite(fallback) && fallback > 0 ? Math.round(fallback * 100) / 100 : 0;
}

async function ensureInvestmentRow(supabase, tracked, serviceOrder, active = true) {
  const { data: existing } = await supabase.from('investment_products').select('id').eq('user_id', tracked.user_id).eq('source_order_id', serviceOrder.id).maybeSingle();
  const payload = {
    user_id: tracked.user_id, order_id: tracked.id, source_order_id: serviceOrder.id,
    store: tracked.store, order_number: tracked.order_number,
    product_name: clean(serviceOrder.product_name || tracked.product_summary || 'Tracked product').slice(0, 500),
    sku: clean(serviceOrder.sku), quantity: Number(serviceOrder.metadata?.quantity || serviceOrder.raw_payload?.quantity || 1) || 1,
    // purchase_price is intentionally the TOTAL retailer spend for this tracked
    // order. The Investment page already sums this field once per order row.
    purchase_price: trackedOrderActualCost(tracked, serviceOrder),
    credits_value: Number(serviceOrder.credits_charged || 0) || 0,
    is_active: active, canceled_at: active ? null : new Date().toISOString(), updated_at: new Date().toISOString()
  };
  if (existing?.id) await supabase.from('investment_products').update(payload).eq('id', existing.id);
  else await supabase.from('investment_products').insert(payload);
}


async function syncPokemonCenterWebhookItems(supabase, trackedOrder, serviceOrder) {
  if (!trackedOrder?.id || !serviceOrder) return null;
  const store = lower(trackedOrder.store || serviceOrder.site || serviceOrder.metadata?.site || serviceOrder.raw_payload?.site || '').replace(/[^a-z0-9]/g, '');
  if (!['pokemon','pokemoncenter'].includes(store)) return null;
  const expected = expectedWebhookItems(serviceOrder);
  if (!expected.length) return null;

  const statusRaw = lower(trackedOrder.status || 'waiting_confirmation');
  const itemStatus = ['confirmed','processing','shipped','delivered','canceled','refunded'].includes(statusRaw)
    ? statusRaw
    : 'waiting_confirmation';

  try {
    const existing = await supabase.from('tracked_order_items').select('id').eq('order_id', trackedOrder.id);
    if (existing.error) throw existing.error;
    const ids = (existing.data || []).map(row => row.id).filter(Boolean);
    if (ids.length) {
      const deleted = await supabase.from('tracked_order_items').delete().in('id', ids);
      if (deleted.error) throw deleted.error;
    }
    const now = new Date().toISOString();
    const rows = expected.map((item) => ({
      order_id: trackedOrder.id,
      retailer_order_number: trackedOrder.order_number || serviceOrderNumber(serviceOrder) || null,
      product_name: clean(item.product_name || item.sku || 'Pokemon Center item').slice(0, 500),
      sku: clean(item.sku) || null,
      size: clean(item.size) || null,
      quantity: Math.max(1, Number(item.quantity || 1) || 1),
      price: item.price == null ? null : Number(item.price),
      role: 'normal',
      status: itemStatus,
      last_event_at: trackedOrder.last_status_at || serviceOrder.created_at || now,
      updated_at: now
    }));
    const inserted = await supabase.from('tracked_order_items').insert(rows).select('*');
    if (inserted.error) throw inserted.error;
    return inserted.data || [];
  } catch (error) {
    if (/tracked_order_items|relation .* does not exist|schema cache/i.test(String(error?.message || ''))) return null;
    throw error;
  }
}

async function replacePokemonCenterItemsFromManualReceipt(supabase, trackedOrder, receipt) {
  if (!trackedOrder?.id || !Array.isArray(receipt?.items) || !receipt.items.length) return [];
  try {
    const existing = await supabase.from('tracked_order_items').select('id').eq('order_id', trackedOrder.id);
    if (existing.error) throw existing.error;
    const ids = (existing.data || []).map(row => row.id).filter(Boolean);
    if (ids.length) {
      const deleted = await supabase.from('tracked_order_items').delete().in('id', ids);
      if (deleted.error) throw deleted.error;
    }
    const now = new Date().toISOString();
    const rows = receipt.items.map(item => ({
      order_id:trackedOrder.id,
      retailer_order_number:receipt.order_number,
      product_name:clean(item.product_name || item.sku || 'Pokemon Center item').slice(0, 500),
      sku:clean(item.sku) || null,
      quantity:Math.max(1, Number(item.quantity || 1) || 1),
      price:item.price == null ? null : Number(item.price),
      role:'normal',
      status:'confirmed',
      last_event_at:now,
      updated_at:now
    }));
    const inserted = await supabase.from('tracked_order_items').insert(rows).select('*');
    if (inserted.error) throw inserted.error;
    return inserted.data || [];
  } catch (error) {
    if (/tracked_order_items|relation .* does not exist|schema cache/i.test(String(error?.message || ''))) return [];
    throw error;
  }
}

function pokemonCenterWebhookSummary(serviceOrder = {}) {
  const items = expectedWebhookItems(serviceOrder);
  if (!items.length) return clean(serviceOrder.product_name || serviceOrder.sku || 'Checkout').slice(0, 500);
  if (items.length === 1) return clean(items[0].product_name || serviceOrder.product_name || 'Checkout').slice(0, 500);
  return `${clean(items[0].product_name || 'Item')} + ${items.length - 1} more`.slice(0, 500);
}

async function syncServiceOrders(supabase, userId, accounts = [], options = {}) {
  // Historical Discord imports can be much older than the normal 2,000-row service-order window.
  // When explicit rows are supplied, sync exactly those rows so an old checkout cannot be skipped
  // merely because the super-admin has accumulated thousands of newer website orders.
  const serviceOrders = (Array.isArray(options.serviceOrders) ? options.serviceOrders : await loadServiceOrders(supabase, userId))
    .filter(source => !isOrderTrackerDeleted(source));
  const profileMailboxIndex = await buildProfileMailboxIndex(supabase, userId);
  const defaultEmail = accounts[0]?.email || 'waiting-for-imap@local';
  for (const source of serviceOrders) {
    if (options.shouldContinue?.() === false) break;
    const store = normalizeStoreKey(source.site || source.metadata?.site || source.raw_payload?.site || 'unknown') || 'unknown';
    const orderNumber = serviceOrderNumber(source);
    if (!orderNumber) continue;
    const { data: prior } = await supabase.from('tracked_orders').select('*').eq('source_order_id', source.id).maybeSingle();
    // A delete can happen while a background sync is already holding an older in-memory copy of
    // the source order. Before recreating a missing tracker row, re-read the durable source marker
    // so that race cannot resurrect a permanently deleted card.
    if (!prior?.id) {
      const current = await supabase.from('orders').select('metadata').eq('id', source.id).eq('user_id', userId).maybeSingle();
      if (!current.error && current.data && isOrderTrackerDeleted(current.data)) continue;
    }
    const sourceEmails = findEmailValues(source.raw_payload || {});
    const metadataEmail = lower(
      source.metadata?.checkout_account_email ||
      source.metadata?.account_email ||
      source.metadata?.purchase_email ||
      source.metadata?.login_email ||
      source.metadata?.email ||
      source.email || ''
    );
    const isDiscordHistory = lower(source.source) === 'discord_history' || source.metadata?.discord_history_import === true;
    // Historical webhook payloads can contain several addresses (website user, bot
    // account, notification address). Prefer the address that is actually one of
    // this user's configured retailer mailboxes. This repairs old rows that were
    // previously labeled waiting-for-imap@local.
    const exactProfileIdentity = resolveExactProfileMailbox(source, profileMailboxIndex);
    const discordMailboxIdentity = resolveHistoricalDiscordMailboxIdentity(source, profileMailboxIndex);
    const matchingAccount = accounts.find(account => sourceEmails.has(lower(account.email)))
      || accounts.find(account => lower(account.email) === metadataEmail);
    // The Account/Email captured in an old Discord checkout is historical evidence. A profile may
    // have been renamed or changed to a new retailer login since then, so never replace that old
    // checkout mailbox with the profile's current credential during import.
    const orderEmail = lower(discordMailboxIdentity?.email
      ? discordMailboxIdentity.email
      : (exactProfileIdentity?.email || matchingAccount?.email || metadataEmail || [...sourceEmails][0] || ''));
    const priorEmail = lower(prior?.source_email || '');
    const priorIsPlaceholder = !priorEmail || priorEmail === 'waiting-for-imap@local';
    // An exact profile-name match inside THIS website user is authoritative for legacy
    // Astral/bot webhooks that did not include the account email. This is what separates
    // profiles such as "Carnival" and "red card 8032 stickydelivery" even when the old
    // checkout webhook only stored the profile name.
    const retailerReconciled = ['matched','probable'].includes(lower(prior?.reconciliation_status));
    // On Target the checkout account can be a borrowed pool account. Its actual login is
    // recorded on the webhook order and must not be replaced by the template profile's login.
    const targetCheckoutMailbox = store === 'target' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(lower(source.metadata?.checkout_account_email))
      ? lower(source.metadata.checkout_account_email) : '';
    const resolvedEmail = lower(targetCheckoutMailbox || discordMailboxIdentity?.email || (retailerReconciled && !priorIsPlaceholder
      ? priorEmail
      : (isDiscordHistory && orderEmail ? orderEmail : (exactProfileIdentity?.email || orderEmail || (priorIsPlaceholder ? defaultEmail : priorEmail)))));
    const payload = {
      user_id: userId, source_order_id: source.id, service_order_external_id: source.external_order_id || null,
      profile_id: discordMailboxIdentity?.profile_id || (isDiscordHistory ? matchingAccount?.profile_id : exactProfileIdentity?.profile_id) || matchingAccount?.profile_id || prior?.profile_id || accounts[0]?.profile_id || null,
      source_email: resolvedEmail,
      store, order_number: prior?.order_number || orderNumber,
      status: prior?.status || (['confirmed','processing','shipped','delivered','canceled','refunded'].includes(lower(source.status)) ? lower(source.status) : 'waiting_confirmation'),
      order_date: prior?.order_date || source.created_at || new Date().toISOString(),
      last_status_at: prior?.last_status_at || source.created_at || new Date().toISOString(),
      credits_spent: Number(source.credits_charged || 0), product_summary: ['pokemon','pokemoncenter'].includes(store) ? pokemonCenterWebhookSummary(source) : clean(source.product_name || source.sku || 'Checkout').slice(0,500),
      updated_at: new Date().toISOString()
    };
    let tracked;
    if (prior?.id) { const r=await supabase.from('tracked_orders').update(payload).eq('id', prior.id).select().single(); tracked=r.data; }
    else {
      const r=await supabase.from('tracked_orders').insert(payload).select().single();
      if (r.error && !/duplicate|unique/i.test(r.error.message||'')) throw r.error;
      tracked=r.data;
      if (!tracked) {
        const fallback=await supabase.from('tracked_orders').select('*').eq('user_id', userId).eq('store', store).eq('order_number', orderNumber).maybeSingle();
        tracked=fallback.data;
        if (tracked?.id && !tracked.source_order_id) {
          const linked=await supabase.from('tracked_orders').update({ source_order_id: source.id, service_order_external_id: source.external_order_id || null, source_email: resolvedEmail, profile_id: matchingAccount?.profile_id || tracked.profile_id || null }).eq('id', tracked.id).select().single();
          tracked=linked.data || tracked;
        }
      }
    }
    if (tracked && ['pokemon','pokemoncenter'].includes(store)) {
      try { await syncPokemonCenterWebhookItems(supabase, tracked, source); }
      catch (itemError) { console.warn(`[POKEMON ITEMS] ${orderNumber}: ${itemError.message || itemError}`); }
    }
    // Pokemon Center is deliberately exempt: Stellar can keep the first queue entry's email for
    // later profile checkouts. Its P-number is authoritative, so a different receiving mailbox is
    // evidence we must retain, not a mismatched link to delete.
    if (tracked && !isDiscordHistory && exactProfileIdentity?.email &&
        (!targetCheckoutMailbox || targetCheckoutMailbox === exactProfileIdentity.email) &&
        !['supreme','pokemon','pokemoncenter'].includes(store) && !['matched','probable'].includes(lower(tracked.reconciliation_status))) {
      await removeMismatchedOrderEmailLinks(supabase, tracked.id, exactProfileIdentity.email);
    }
    if (tracked && ['confirmed','processing','shipped','delivered'].includes(lower(tracked.status))) {
      await ensureInvestmentRow(supabase, tracked, source, true);
    } else if (tracked && ['canceled','refunded'].includes(lower(tracked.status))) {
      const { data: investment } = await supabase.from('investment_products').select('id').eq('user_id', tracked.user_id).eq('source_order_id', source.id).maybeSingle();
      if (investment?.id) await ensureInvestmentRow(supabase, tracked, source, false);
    }
  }
  return serviceOrders;
}

async function loadScanAccounts(supabase, onlyUserId = null, { preferOAuth = false } = {}) {
  // Never use a one-shot profiles query here. Supabase/PostgREST caps a response page (normally
  // at 1,000 rows), and the global Pokemon Center recovery must include profiles belonging to
  // EVERY website user. A profile outside that first page previously meant its mailbox credential
  // was never loaded even though reconciliation still reported hundreds of selected mailboxes.
  const profiles = await fetchAllSupabaseRows(() => {
    let q = supabase.from('profiles').select('id,user_id,profile_name');
    if (onlyUserId) q = q.eq('user_id', onlyUserId);
    return q.order('id', { ascending: true });
  }, 500);

  // Verified mailbox rows are also treated as a durable link between Order Tracker and a profile.
  // This prevents a successfully tested mailbox from disappearing from the tracker when one of the
  // optional credential tables is unavailable or a legacy profile row is shaped differently.
  let verifiedStates = [];
  try {
    verifiedStates = await fetchAllSupabaseRows(() => {
      let q = supabase.from('imap_scan_accounts').select('*');
      if (onlyUserId) q = q.eq('user_id', onlyUserId);
      return q.order('user_id', { ascending: true }).order('email', { ascending: true });
    }, 500);
  } catch (_) {}

  const ids = [...new Set([
    ...profiles.map(p => p.id),
    ...verifiedStates.map(row => row.profile_id).filter(Boolean)
  ])];

  const pmap = new Map(profiles.map(p => [String(p.id), p]));
  for (const state of verifiedStates) {
    if (state.profile_id && !pmap.has(String(state.profile_id))) {
      pmap.set(String(state.profile_id), { id: state.profile_id, user_id: state.user_id });
    }
  }
  const byKey = new Map();
  let currentCredentialRows = 0;
  let legacyCredentialRows = 0;
  let usableDirectCredentials = 0;
  let skippedUnknownProfiles = 0;
  let skippedMissingMailboxAccess = 0;
  const addCredential = (c = {}) => {
    const p = pmap.get(String(c.profile_id));
    const email = lower(c.login_email);
    const provider = providerForEmail(email);
    const pass = normalizeMailboxPassword(c.gmail_app_password, provider?.name);
    if (!p) { skippedUnknownProfiles++; return; }
    if (!email || !pass || !provider) { skippedMissingMailboxAccess++; return; }
    const key = `${p.user_id}:${email}`;
    if (!byKey.has(key)) {
      usableDirectCredentials++;
      byKey.set(key, { user_id: p.user_id, profile_id: p.id, email, password: pass, provider, ingestion_source: 'profile_builder_direct_imap' });
    }
  };

  // Current multi-store credential table. Older deployments may not have this migration installed yet.
  try {
    // Large users can own hundreds of profiles. Chunk `in` filters to avoid PostgREST
    // returning 400 Bad Request when the generated query URL is too large.
    for (let i = 0; i < ids.length; i += 75) {
      const { data: creds, error: ce } = await supabase
        .from('profile_store_credentials')
        .select('*')
        .in('profile_id', ids.slice(i, i + 75));
      if (ce) throw ce;
      currentCredentialRows += (creds || []).length;
      for (const c of creds || []) addCredential(c);
    }
  } catch (err) {
    console.warn('IMAP credential table unavailable; checking legacy accounts table:', err.message);
  }

  // Legacy/fallback account row used by the profile editor. This also covers profiles saved before
  // profile_store_credentials was installed or when that migration silently failed.
  try {
    for (let i = 0; i < ids.length; i += 75) {
      const { data: accounts, error: ae } = await supabase
        .from('accounts')
        .select('profile_id,login_email,gmail_app_password')
        .in('profile_id', ids.slice(i, i + 75));
      if (ae) throw ae;
      legacyCredentialRows += (accounts || []).length;
      for (const account of accounts || []) addCredential(account);
    }
  } catch (err) {
    console.warn('Legacy IMAP accounts lookup failed:', err.message);
  }

  // Final fallback: rebuild verified mailbox credentials directly from their linked profile.
  // This is intentionally done after the normal table scans so current credentials remain canonical.
  for (const state of verifiedStates) {
    const email = lower(state.email);
    if (!email || !state.profile_id || (onlyUserId && String(state.user_id) !== String(onlyUserId))) continue;
    const key = `${state.user_id}:${email}`;
    if (byKey.has(key)) continue;
    const provider = providerForEmail(email);
    if (!provider) continue;

    let credential = null;
    try {
      const r = await supabase.from('profile_store_credentials')
        .select('profile_id,login_email,gmail_app_password')
        .eq('profile_id', state.profile_id)
        .not('gmail_app_password', 'is', null)
        .limit(1);
      credential = r.data?.[0] || null;
    } catch (_) {}
    if (!credential) {
      try {
        const r = await supabase.from('accounts')
          .select('profile_id,login_email,gmail_app_password')
          .eq('profile_id', state.profile_id)
          .limit(1);
        credential = r.data?.[0] || null;
      } catch (_) {}
    }
    const password = normalizeMailboxPassword(credential?.gmail_app_password, provider.name);
    if (password) {
      byKey.set(key, {
        user_id: state.user_id,
        profile_id: state.profile_id,
        email,
        password,
        provider
      });
    }
  }

  const imported = await loadImportedScanAccounts(supabase, onlyUserId);
  for (const account of imported) {
    const key = `${account.user_id}:${account.email}`;
    const existing = byKey.get(key);
    if (!existing || (preferOAuth && account.auth_method === 'oauth2' && account.refresh_token_enc &&
        account.client_id_enc && existing.auth_method !== 'oauth2')) byKey.set(key, account);
  }
  const accounts = [...byKey.values()];
  // Arrays may carry non-index metadata without changing any existing caller that iterates them.
  // Global Pokemon diagnostics use this to prove whether the complete cross-user mailbox source
  // was loaded, instead of presenting a mailbox count with no indication that a first-page cap hit.
  Object.defineProperty(accounts, 'loaderDiagnostics', {
    enumerable: false,
    value: {
      scope: onlyUserId ? 'single_user' : 'all_website_users',
      profiles_loaded: profiles.length,
      verified_states_loaded: verifiedStates.length,
      current_credential_rows: currentCredentialRows,
      legacy_credential_rows: legacyCredentialRows,
      usable_direct_mailboxes: usableDirectCredentials,
      imported_mailboxes_loaded: imported.length,
      skipped_unknown_profiles: skippedUnknownProfiles,
      skipped_missing_mailbox_access: skippedMissingMailboxAccess,
      account_candidates: accounts.length
    }
  });
  return accounts;
}

async function upsertScanState(supabase, account, patch, requireCheckpoint = false) {
  const stateUserId = account.archive_user_id || account.user_id;
  const response = await supabase.from('imap_scan_accounts').upsert({
    user_id: stateUserId, profile_id: account.profile_id, email: account.email,
    provider: account.provider.name, updated_at: new Date().toISOString(), ...patch
  }, { onConflict: 'user_id,email' });
  if (requireCheckpoint && response?.error) throw response.error;
  if (account.imported_account_id) {
    const importedPatch = { updated_at: new Date().toISOString() };
    if (Object.prototype.hasOwnProperty.call(patch, 'last_scan_at')) importedPatch.last_scan_at = patch.last_scan_at;
    if (Object.prototype.hasOwnProperty.call(patch, 'last_success_at')) importedPatch.last_success_at = patch.last_success_at;
    if (Object.prototype.hasOwnProperty.call(patch, 'last_seen_uid')) importedPatch.last_seen_uid = patch.last_seen_uid;
    if (Object.prototype.hasOwnProperty.call(patch, 'last_error')) importedPatch.last_error = patch.last_error;
    importedPatch.status = patch.last_error ? 'error' : (patch.last_success_at ? 'connected' : 'ready');
    try { await supabase.from('imported_mail_accounts').update(importedPatch).eq('id', account.imported_account_id); } catch (_) {}
  }
}


async function archiveEmailMetadata(supabase, account, parsed, uid, classification = {}) {
  const subject = clean(parsed.subject);
  const fromText = clean(parsed.from?.text || parsed.from || '');
  const toText = clean(parsed.to?.text || parsed.to || '');
  const ccText = clean(parsed.cc?.text || parsed.cc || '');
  const bodyText = readableEmailText(parsed, classification.store);
  const senderStore = Object.keys(RETAILERS).find(retailer => retailerSender(fromText,retailer));
  const store = classification.store || senderStore || detectStore(fromText, subject, bodyText) || 'unknown';
  const emailType = classification.status || detectRetailerEmailStatus(store, subject, bodyText) || 'unknown';
  const referenceText = ['costco','pokemoncenter','supreme'].includes(store) ? `${bodyText}\n${parsed.html || ''}` : bodyText;
  const orderNumber = classification.orderNumber || (store !== 'unknown' ? extractOrderNumber(store, subject, referenceText) : '') || null;
  const messageId = clean(parsed.messageId) || `${account.email}:${uid}`;
  const receivedAt = (parsed.date || new Date()).toISOString();
  const keepForever = ['confirmed','processing','shipped','delivered','canceled','refunded','payment_needed'].includes(emailType);
  const row = {
    user_id: account.archive_user_id || account.user_id, message_id: messageId, imap_uid: Number(uid || 0) || null,
    mailbox_email: lower(account.email), from_text: fromText.slice(0,1000), to_text: toText.slice(0,2000), cc_text: ccText.slice(0,2000),
    subject: subject.slice(0,1000), received_at: receivedAt, store, email_type: emailType, order_number: orderNumber,
    source_type: account.ingestion_source || (String(account.provider?.name || '').startsWith('aycd') ? 'aycd' : 'direct_imap'),
    snippet: bodyText.replace(/\s+/g,' ').slice(0,600), keep_forever: keepForever, is_order_related: keepForever,
    body_text: bodyText.slice(0,250000),
    body_html: parsed.html ? sanitizeReceiptHtml(String(parsed.html).slice(0,250000)) : null,
    has_attachments: Number(parsed._attachmentCount ?? (Array.isArray(parsed.attachments) ? parsed.attachments.length : 0)) > 0,
    attachment_count: Number(parsed._attachmentCount ?? (Array.isArray(parsed.attachments) ? parsed.attachments.length : 0)),
    ...(classification.archiveOnly && keepForever ? {
      overnight_link_user_id:account.user_id, overnight_link_after:new Date().toISOString()
    } : {}),
    ...(classification.orderRefIndex ? {
      order_ref_keys:exactArchiveKeys({
        store, status:emailType, from:fromText, subject, text:bodyText, html:String(parsed.html || ''),
        parsedNumbers:store === 'amazon' ? extractOrderNumbers(store,subject,`${bodyText}\n${parsed.html || ''}`) : []
      }),
      order_refs_indexed_at:new Date().toISOString()
    } : {}),
    updated_at: new Date().toISOString()
  };
  let { data, error } = await supabase.from('email_messages').upsert(row, { onConflict:'user_id,message_id' })
    .select(classification.archiveOnly ? 'id' : '*').single();
  if (error && !classification.archiveOnly && /body_text|body_html|column .* does not exist|schema cache/i.test(String(error.message || ''))) {
    const legacyRow = { ...row };
    delete legacyRow.body_text;
    delete legacyRow.body_html;
    ({ data, error } = await supabase.from('email_messages').upsert(legacyRow, { onConflict:'user_id,message_id' }).select().single());
  }
  if (error) {
    // Keep order scanning operational before the optional Email Center migration is installed.
    if (classification.archiveOnly || !/email_messages|relation .* does not exist|schema cache/i.test(String(error.message||''))) throw error;
    return null;
  }
  // Older AYCD imports sometimes stored only Target's invisible preheader while a later OAuth/IMAP
  // fetch has the complete RFC822 message. If the fresh copy is readable, repair any legacy copy
  // of the same Target event as well. This keeps existing tracked_order_emails links and the
  // "View all order emails" screen from continuing to show the stale &#8199;/&#847; body.
  if (!classification.archiveOnly) {
    try { await backfillDamagedTargetArchiveCopies(supabase, account, data, row); } catch (_) {}
  }
  return data;
}

function optionalPaymentAlertSchemaMissing(error) {
  return /retailer_account_alerts|relation .* does not exist|schema cache|column .* does not exist/i.test(String(error?.message || error || ''));
}

async function upsertRetailerPaymentAlert(supabase, account, parsed, archivedEmail = null) {
  const subject = clean(parsed?.subject);
  const text = readableEmailText(parsed || {});
  const store = detectStore(parsed?.from?.text || parsed?.from || '', subject, text);
  if (!isRetailerPaymentAlert(store, subject, text)) return null;

  const details = parseRetailerPaymentAlert(store, subject, text, parsed?.html || '');
  // Imported AYCD/OAuth mail is archived under the importing super admin so Email Center can
  // retain one canonical copy. The payment warning, however, belongs to the website user matched
  // to that mailbox. Prefer the matched owner and use the archive owner only as a legacy fallback.
  const userId = account.user_id || account.archive_user_id;
  const mailboxEmail = lower(account.email);
  const messageId = clean(parsed?.messageId) || `${mailboxEmail}:${Number(archivedEmail?.imap_uid || 0)}`;
  const receivedAt = (parsed?.date || new Date()).toISOString();
  const row = {
    user_id:userId,
    profile_id:account.profile_id || null,
    email_id:archivedEmail?.id || null,
    message_id:messageId,
    dedupe_key:retailerPaymentAlertDedupeKey(store, mailboxEmail, details),
    store:normalizeStoreKey(store),
    alert_type:details.alert_type,
    severity:details.severity,
    mailbox_email:mailboxEmail,
    product_hint:details.product_hint,
    deadline_text:details.deadline_text || null,
    action_url:details.action_url || null,
    subject:details.subject.slice(0,1000),
    received_at:receivedAt,
    body_excerpt:details.body_excerpt,
    updated_at:new Date().toISOString()
  };
  try {
    const result = await supabase.from('retailer_account_alerts')
      .upsert(row, { onConflict:'user_id,message_id' }).select().single();
    if (result.error) throw result.error;
    return result.data || row;
  } catch (error) {
    if (optionalPaymentAlertSchemaMissing(error)) {
      console.warn('[RETAILER PAYMENT ALERT] Run backend/sql/POKEMON_CENTER_PAYMENT_ALERTS.sql to enable the alert center.');
      return null;
    }
    throw error;
  }
}

let retailerPaymentAlertOwnerCache = { expires_at:0, map:null };
async function buildRetailerPaymentAlertOwnerMap(supabase) {
  if (retailerPaymentAlertOwnerCache.map && retailerPaymentAlertOwnerCache.expires_at > Date.now()) {
    return retailerPaymentAlertOwnerCache.map;
  }
  let ownerMap = new Map();
  try { ownerMap = await buildMailboxOwnerMap(supabase); } catch (_) {}

  // An imported mailbox can remain usable even if its source profile credential row has changed.
  // Keep the explicit matched owner from the import table as an additional durable lookup.
  try {
    const imported = await fetchAllSupabaseRows(() => supabase.from('imported_mail_accounts')
      .select('email,matched_user_id,matched_profile_id,imported_by_user_id')
      .eq('is_enabled', true)
      .order('id', { ascending:true }), 500);
    for (const row of imported) {
      const mailbox = lower(row.email);
      if (!mailbox || !row.matched_user_id) continue;
      ownerMap.set(mailbox, {
        match_status:'matched',
        matched_user_id:String(row.matched_user_id),
        matched_profile_id:row.matched_profile_id || null,
        archive_user_id:row.imported_by_user_id || null
      });
    }
  } catch (_) {}
  retailerPaymentAlertOwnerCache = { expires_at:Date.now() + 5 * 60 * 1000, map:ownerMap };
  return ownerMap;
}

function archivedRetailerPaymentAlertOwner(email, ownerMap) {
  const mailbox = lower(email?.mailbox_email);
  const match = ownerMap.get(mailbox);
  if (match?.match_status === 'matched' && match.matched_user_id) {
    return { user_id:String(match.matched_user_id), profile_id:match.matched_profile_id || null };
  }
  return { user_id:email?.user_id || null, profile_id:null };
}

async function syncRetailerPaymentAlertsFromArchive(supabase, userId, includeAll = false) {
  // A payment warning may already be behind the mailbox UID checkpoint because an older build
  // archived it as "unknown". Rehydrate those exact subjects from Email Center on each alert-list
  // load. The upsert is idempotent and does not change an alert the user already resolved.
  // Do not scope this metadata lookup to email_messages.user_id. Imported mail is intentionally
  // archived under the importing super admin, while the warning belongs to the matched website
  // user. Ownership is resolved below before anything is returned to a user.
  let result = await supabase.from('email_messages')
    .select('id,user_id,message_id,imap_uid,mailbox_email,from_text,to_text,subject,received_at,store,email_type,snippet,body_text,body_html,source_type')
    .or('subject.ilike.%ACTION REQUIRED on Your Preorder%,subject.ilike.%update your payment%')
    .order('received_at', { ascending:false })
    .limit(includeAll ? 1000 : 500);
  if (result.error && /body_text|body_html|source_type|column .* does not exist|schema cache/i.test(String(result.error.message || ''))) {
    result = await supabase.from('email_messages')
      .select('id,user_id,message_id,imap_uid,mailbox_email,from_text,to_text,subject,received_at,store,email_type,snippet')
      .or('subject.ilike.%ACTION REQUIRED on Your Preorder%,subject.ilike.%update your payment%')
      .order('received_at', { ascending:false })
      .limit(includeAll ? 1000 : 500);
  }
  if (result.error) {
    if (/email_messages|relation .* does not exist|schema cache/i.test(String(result.error.message || ''))) return { checked:0, saved:0 };
    throw result.error;
  }

  const ownerMap = await buildRetailerPaymentAlertOwnerMap(supabase);
  let saved = 0;
  for (const email of result.data || []) {
    const text = archivedRetailerReadableText(email);
    const store = detectStore(email.from_text || '', email.subject || '', text);
    if (!isRetailerPaymentAlert(store, email.subject || '', text)) continue;
    const owner = archivedRetailerPaymentAlertOwner(email, ownerMap);
    // Clean up rows that an older build assigned to the archive/import owner. This happens before
    // the current-user filter so the super admin does not keep seeing somebody else's stale alert.
    if (owner.user_id && email.user_id && String(email.user_id) !== String(owner.user_id)) {
      try {
        await supabase.from('retailer_account_alerts').update({
          state:'resolved', resolved_at:new Date().toISOString(), updated_at:new Date().toISOString()
        }).eq('message_id', email.message_id).eq('mailbox_email', lower(email.mailbox_email))
          .eq('user_id', email.user_id);
      } catch (_) {}
    }
    if (!owner.user_id || (!includeAll && String(owner.user_id) !== String(userId))) continue;
    const account = {
      user_id:owner.user_id,
      archive_user_id:email.user_id || userId,
      profile_id:owner.profile_id,
      email:lower(email.mailbox_email),
      provider:providerForEmail(email.mailbox_email) || { name:'archive' }
    };
    const parsed = {
      subject:email.subject || '', from:{ text:email.from_text || '' }, to:{ text:email.to_text || '' },
      text, html:email.body_html || null, date:new Date(email.received_at || Date.now()), messageId:email.message_id
    };
    const alert = await upsertRetailerPaymentAlert(supabase, account, parsed, email);
    if (alert) saved++;
    if (lower(email.email_type) !== 'payment_needed') {
      try {
        await supabase.from('email_messages').update({
          store:normalizeStoreKey(store), email_type:'payment_needed', keep_forever:true,
          is_order_related:true, updated_at:new Date().toISOString()
        }).eq('id', email.id);
      } catch (_) {}
    }
  }
  return { checked:(result.data || []).length, saved };
}

async function listOpenRetailerPaymentAlerts(supabase, userId, includeAll = false) {
  try {
    let query = supabase.from('retailer_account_alerts').select('*');
    if (!includeAll) query = query.eq('user_id', userId);
    const result = await query.eq('state','open')
      .order('received_at', { ascending:false }).limit(includeAll ? 1000 : 250);
    if (result.error) throw result.error;
    const groups = new Map();
    for (const alert of result.data || []) {
      const dedupe = clean(alert.dedupe_key) || clean(alert.id);
      const key = includeAll ? `${alert.user_id}:${dedupe}` : dedupe;
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, { ...alert, action_url:safeRetailerPaymentUrl(alert.action_url, alert.store), reminder_count:1 });
      else groups.get(key).reminder_count += 1;
    }
    return { alerts:[...groups.values()], total_open:(result.data || []).length, migration_required:false };
  } catch (error) {
    if (optionalPaymentAlertSchemaMissing(error)) return { alerts:[], total_open:0, migration_required:true };
    throw error;
  }
}

async function linkOrderEmail(supabase, orderId, emailId, status, eventAt, requireLink = false) {
  if (!orderId || !emailId) return;
  try {
    const result = await supabase.from('tracked_order_emails').upsert({
      order_id: orderId,
      email_id: emailId,
      event_type: status || 'unknown',
      event_at: eventAt || new Date().toISOString(),
      updated_at: new Date().toISOString()
    }, { onConflict:'order_id,email_id' });
    if (requireLink && result?.error) throw result.error;
  } catch (error) {
    if (requireLink) throw error;
    // Optional migration. The legacy linked_order_id continues to work until installed.
  }
}


async function reconcileTrackedOrderItems(supabase, trackedOrder, serviceOrder, retail, status, eventAt, emailId) {
  if (!trackedOrder?.id || !['target','supreme'].includes(lower(trackedOrder.store))) return null;
  const expected = expectedWebhookItems(serviceOrder);
  const parsedItems = Array.isArray(retail?.items) ? retail.items : [];
  let existing = [];
  try {
    const r = await supabase.from('tracked_order_items').select('*').eq('order_id', trackedOrder.id).order('created_at');
    if (r.error) throw r.error;
    existing = r.data || [];
  } catch (error) {
    if (/tracked_order_items|relation .* does not exist|schema cache/i.test(String(error.message || ''))) return null;
    throw error;
  }

  // Some Target cancellation MIME alternatives visually contain the complete product block but
  // flatten it in a way that parseTargetItems cannot turn into a Qty row. Use the title/SKU from
  // the webhook only as evidence against the cancellation's own "Canceled items" section. This
  // advances the intended main item without treating an unrelated filler cancellation as a full
  // order cancellation.
  if (lower(trackedOrder.store) === 'target' && status === 'canceled' && existing.length && expected.length) {
    const rawCancellationText = String(retail?.cancellation_text || '');
    const matchedExpected = expected.filter(expectedItem =>
      targetCancellationItemMatches(expectedItem, parsedItems, rawCancellationText)
    );
    const eventMs = new Date(eventAt || 0).getTime();
    for (const expectedItem of matchedExpected) {
      const candidates = existing.filter(item => item.role === 'main' && (
        mainItemMatch([expectedItem], item) || (expected.length === 1 && existing.filter(row => row.role === 'main').length === 1)
      ));
      for (const old of candidates) {
        const oldMs = new Date(old.last_event_at || 0).getTime();
        if (Number.isFinite(eventMs) && Number.isFinite(oldMs) && oldMs > eventMs) continue;
        const r = await supabase.from('tracked_order_items').update({
          status:'canceled', last_event_at:eventAt, last_email_id:emailId || null,
          updated_at:new Date().toISOString()
        }).eq('id', old.id).select().single();
        if (r.error) throw r.error;
        existing = existing.map(item => item.id === old.id ? r.data : item);
      }
    }
  }

  // Target uses item-level cancellations for the shipping-threshold filler, but it also sends
  // a separate full-order cancellation when the entire checkout is killed. A full-order email
  // often has no item rows, so apply it to every known line item explicitly.
  if (lower(trackedOrder.store) === 'target' && status === 'canceled' && retail?.cancellation_scope === 'full_order' && existing.length) {
    const eventMs = new Date(eventAt || 0).getTime();
    for (const old of [...existing]) {
      const oldMs = new Date(old.last_event_at || 0).getTime();
      if (Number.isFinite(eventMs) && Number.isFinite(oldMs) && oldMs > eventMs) continue;
      const r = await supabase.from('tracked_order_items').update({
        status: 'canceled', last_event_at: eventAt, last_email_id: emailId || null,
        updated_at: new Date().toISOString()
      }).eq('id', old.id).select().single();
      if (r.error) throw r.error;
      existing = existing.map(x => x.id === old.id ? r.data : x);
    }
  }

  const singleLineDeliveryAlias = lower(trackedOrder.store) === 'target' && status === 'delivered'
    ? targetSingleLineDeliveryAlias(expected, parsedItems, existing)
    : null;
  const matchedIds = [];
  for (const item of parsedItems) {
    const forcedAliasMatch = singleLineDeliveryAlias && parsedItems.length === 1;
    let best = forcedAliasMatch ? singleLineDeliveryAlias.main : null, bestScore = forcedAliasMatch ? 1 : 0;
    if (!forcedAliasMatch) {
      for (const old of existing) {
        const score = Math.max(
          mainItemMatch([{ product_name: old.product_name, sku: old.sku }], item) ? 1 : 0,
          reconcileNorm(old.product_name) === reconcileNorm(item.product_name) ? 1 : 0
        );
        const sizeCompatible = !old.size || !item.size || reconcileNorm(old.size) === reconcileNorm(item.size);
        if (score > bestScore && sizeCompatible) { best = old; bestScore = score; }
      }
    }
    const isMain = forcedAliasMatch || expected.some(e => mainItemMatch([e], item) && (!e.size || !item.size || reconcileNorm(e.size) === reconcileNorm(item.size)));
    const role = isMain ? 'main' : (lower(trackedOrder.store) === 'target' ? 'filler' : 'normal');
    const itemStatus = lower(item.status || status || 'confirmed');
    const nextItemStatus = itemStatus === 'pending' ? 'confirmed' : itemStatus;
    const priorItemStatus = lower(best?.status);
    const keepItemStatus = ['supreme','target'].includes(lower(trackedOrder.store)) &&
      keepTargetItemStatus(best,nextItemStatus,eventAt);
    const payload = {
      retailer_order_number: trackedOrder.order_number,
      // Keep the readable confirmation/webhook title when Target's delivery system replaces it
      // with an internal abbreviation such as "Pokemon A0000 Trading Cards".
      product_name: clean(forcedAliasMatch ? best.product_name : item.product_name).slice(0,500),
      sku: clean(item.sku) || best?.sku || null,
      size: clean(item.size) || best?.size || null,
      style: clean(item.style) || best?.style || null,
      quantity: Math.max(1, Number(item.quantity || best?.quantity || 1)),
      price: item.price == null ? (best?.price ?? null) : Number(item.price),
      role: best?.role === 'main' ? 'main' : role,
      status: keepItemStatus ? priorItemStatus : nextItemStatus,
      last_event_at: keepItemStatus ? best.last_event_at : eventAt,
      last_email_id: keepItemStatus ? best.last_email_id : emailId || null,
      updated_at: new Date().toISOString()
    };
    let saved;
    if (best?.id) {
      const r = await supabase.from('tracked_order_items').update(payload).eq('id', best.id).select().single();
      if (r.error) throw r.error; saved = r.data;
      existing = existing.map(x => x.id === best.id ? saved : x);
    } else {
      const r = await supabase.from('tracked_order_items').insert({ order_id: trackedOrder.id, ...payload }).select().single();
      if (r.error) throw r.error; saved = r.data; existing.push(saved);
    }
    if (saved?.id) matchedIds.push(saved.id);
  }

  // Target's manual-cancellation template says only "order ending in 0707" in the subject,
  // while the body contains the complete order and canceled product. Older imports can also
  // contain two main rows for the same webhook product. Once this exact cancellation is linked
  // to the order, update every matching main alias so one stale confirmed duplicate cannot keep
  // the card blue or prevent the one-time credit refund.
  if (lower(trackedOrder.store) === 'target' && status === 'canceled' && existing.length) {
    const rawCancellationText = String(retail?.cancellation_text || '');
    const eventMs = new Date(eventAt || 0).getTime();
    const matchingMainRows = existing.filter(item =>
      item.role === 'main' && targetCancellationItemMatches(item, parsedItems, rawCancellationText)
    );
    for (const old of matchingMainRows) {
      const oldMs = new Date(old.last_event_at || 0).getTime();
      if (Number.isFinite(eventMs) && Number.isFinite(oldMs) && oldMs > eventMs) continue;
      const r = await supabase.from('tracked_order_items').update({
        status:'canceled', last_event_at:eventAt, last_email_id:emailId || null,
        updated_at:new Date().toISOString()
      }).eq('id', old.id).select().single();
      if (r.error) throw r.error;
      existing = existing.map(item => item.id === old.id ? r.data : item);
    }
  }

  // A Target confirmation containing only the filler is the critical ghost-success case.
  // Create an explicit missing main-item row so an unrelated filler cancellation cannot be
  // interpreted as a successful checkout or as a cancellation of the desired product.
  if (status === 'confirmed' && expected.length) {
    for (const e of expected) {
      const hasMain = existing.some(i => i.role === 'main' && mainItemMatch([e], i));
      const emailContainsMain = parsedItems.some(i => mainItemMatch([e], i));
      if (!hasMain && !emailContainsMain) {
        const r = await supabase.from('tracked_order_items').insert({
          order_id: trackedOrder.id, retailer_order_number: trackedOrder.order_number,
          product_name: clean(e.product_name || e.sku || trackedOrder.product_summary || 'Expected item').slice(0,500),
          sku: clean(e.sku) || null, size: clean(e.size) || null, quantity: Math.max(1,Number(e.quantity||1)), price:e.price==null?null:Number(e.price),
          role:'main', status:'missing', last_event_at:eventAt, last_email_id:emailId||null, updated_at:new Date().toISOString()
        }).select().single();
        if (!r.error && r.data) existing.push(r.data);
      }
    }
  }

  // Shipping is many-to-many: one order can have several tracking numbers and one shipment
  // can contain only a subset of a multi-item Supreme order.
  const tracking = clean(retail?.tracking_number);
  if (tracking && ['shipped','delivered'].includes(status)) {
    const protectDelivered = ['supreme','target'].includes(lower(trackedOrder.store));
    const prior = protectDelivered ? await supabase.from('tracked_order_shipments')
      .select('id,status').eq('order_id',trackedOrder.id).eq('tracking_number',tracking).maybeSingle() : null;
    if (prior?.error) throw prior.error;
    const carrier = detectCarrierFromTracking(tracking, '');
    const shipPayload = {
      order_id: trackedOrder.id, retailer_order_number: trackedOrder.order_number,
      tracking_number: tracking, carrier: carrier || null, status,
      shipped_at: status === 'shipped' ? eventAt : undefined,
      delivered_at: status === 'delivered' ? eventAt : null,
      last_email_id: emailId || null, updated_at: new Date().toISOString()
    };
    if (shipPayload.shipped_at === undefined) delete shipPayload.shipped_at;
    const sr = status === 'shipped' && lower(prior?.data?.status) === 'delivered'
      ? prior : await supabase.from('tracked_order_shipments').upsert(shipPayload,{onConflict:'order_id,tracking_number'}).select().single();
    if (sr.error) throw sr.error;
    for (const itemId of matchedIds) {
      await supabase.from('tracked_order_shipment_items').upsert({ shipment_id: sr.data.id, item_id: itemId, quantity:1 }, { onConflict:'shipment_id,item_id' });
    }
  } else if (status === 'delivered' && matchedIds.length) {
    // Target delivery mail may omit the tracking number. Mark the shipment(s) already linked
    // to the delivered item rather than inventing a new package.
    const links = await supabase.from('tracked_order_shipment_items').select('shipment_id').in('item_id', matchedIds);
    const shipmentIds = [...new Set((links.data||[]).map(x=>x.shipment_id).filter(Boolean))];
    if (shipmentIds.length) await supabase.from('tracked_order_shipments').update({status:'delivered',delivered_at:eventAt,updated_at:new Date().toISOString()}).in('id',shipmentIds);
  }

  const refreshed = await supabase.from('tracked_order_items').select('*').eq('order_id',trackedOrder.id).order('created_at');
  if (refreshed.error) throw refreshed.error;
  const overall = deriveOverallStatus(refreshed.data || []);
  const mainMissing = (refreshed.data || []).some(i => i.role === 'main' && i.status === 'missing');
  const note = mainMissing ? 'Main webhook item was not present in the retailer confirmation; filler-only order detected.' : null;
  await supabase.from('tracked_orders').update({
    status: overall,
    reconciliation_status: mainMissing ? 'main_item_missing' : 'matched',
    reconciliation_note: note,
    last_status_at: eventAt,
    updated_at: new Date().toISOString()
  }).eq('id',trackedOrder.id);
  return { items: refreshed.data || [], overall_status: overall, main_missing: mainMissing };
}

async function matchSupremeServiceOrder(supabase, account, serviceOrders, retail, eventAt, messageId) {
  const candidates = [];
  const trackedResult = await supabase.from('tracked_orders')
    .select('source_order_id,order_number,reconciliation_note,reconciliation_score')
    .eq('user_id', account.user_id).eq('store', 'supreme');
  const trackedBySource = new Map((trackedResult.data || []).map(row => [String(row.source_order_id || ''), row]));
  const incomingRef = normalizeOrderRef(retail.order_number);

  for (const order of serviceOrders) {
    const site = normalizeStoreKey(order.site || order.metadata?.site || extractNamedPayloadValue(order.raw_payload || {}, ['site','store']));
    if (site !== 'supreme') continue;
    const tracked = trackedBySource.get(String(order.id)) || null;
    const trackedRef = normalizeOrderRef(tracked?.order_number);

    // During the new batch matcher, a row already claimed by a different retailer order is
    // locked so a later near-identical confirmation cannot steal it. Legacy assignments do not
    // have this marker and remain eligible to be repaired.
    if (tracked?.reconciliation_note === 'supreme_batch_v2' && trackedRef && incomingRef && trackedRef !== incomingRef) continue;

    let score = matchScore(order, retail, eventAt, account.email);
    if (trackedRef && incomingRef && trackedRef === incomingRef) score += 25;
    const sourceRefs = collectOrderRefs(order);
    if (incomingRef && sourceRefs.includes(incomingRef)) score += 25;
    if (score >= 55) candidates.push({ order, score });
  }
  candidates.sort((a,b) => b.score-a.score || Math.abs(new Date(a.order.created_at)-new Date(eventAt))-Math.abs(new Date(b.order.created_at)-new Date(eventAt)) || String(a.order.id).localeCompare(String(b.order.id)));
  return candidates[0] || null;
}

function archivedRetailerReadableText(email = {}) {
  const plain = clean(email.body_text || '');
  // Some older archive rows contain only a tiny preheader/plain-text fragment while the complete
  // Supreme receipt survived in body_html. Prefer the richer representation for reconciliation.
  if (plain.length >= 180 && /Order\s+\d{6,20}|successfully submitted|Price:/i.test(plain)) return plain;
  let html = String(email.body_html || '');
  if (html) {
    html = html
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<br\s*\/?\s*>/gi, '\n')
      .replace(/<\/p\s*>|<\/div\s*>|<\/tr\s*>|<\/li\s*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;|&#160;|&#8199;|&#847;/gi, ' ')
      .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
      .replace(/=3D/gi, '=')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n[ \t]+/g, '\n')
      .trim();
  }
  if (html.length > plain.length) return html;
  return plain || clean(email.snippet || '');
}

function isSupremeConfirmationArchiveEmail(email = {}, text = '') {
  const subject = clean(email.subject || '').toLowerCase();
  const stored = lower(email.email_type || '');
  const body = clean(text || '').toLowerCase();
  if (stored === 'confirmed') return true;
  // Supreme's confirmation subjects are not always an exact `online shop order` string; archived
  // copies can include the retailer order number or punctuation. Shipment/cancel/refund subjects
  // are explicitly excluded before accepting the broader confirmation pattern.
  if (/shipped|shipment|tracking|delivered|cancel|refund/.test(subject)) return false;
  if (/^online\s+shop\s+order(?:\s*(?:#|no\.?|number)?\s*\d{6,20})?\s*[.!-]*$/i.test(subject)) return true;
  if (/order\s+confirmation|thanks\s+for\s+your\s+order/.test(subject)) return true;
  if (/successfully\s+submitted|your\s+order\s+has\s+been\s+submitted/.test(body) && /\border\s+\d{6,20}\b/i.test(`${email.subject || ''}\n${text || ''}`)) return true;
  return false;
}

async function rebuildSupremeBatchAssignments(supabase, userId, retailerEmails = []) {
  const confirmationEmails = [];
  let supremeArchiveSeen = 0, supremeConfirmedSeen = 0, supremeParsedOrders = 0, supremeParsedItems = 0;
  for (const email of retailerEmails || []) {
    const text = archivedRetailerReadableText(email);
    const store = lower(email.store) === 'supreme' ? 'supreme' : detectStore(email.from_text || '', email.subject || '', text);
    if (store !== 'supreme') continue;
    supremeArchiveSeen++;
    // Prefer the archive's stored classification when available. Older Supreme rows can have a
    // stripped/plain body that no longer contains enough text for detectStatus(), even though the
    // original subject was the authoritative `online shop order` confirmation.
    const status = isSupremeConfirmationArchiveEmail(email, text)
      ? 'confirmed'
      : detectStatus(email.subject || '', text);
    if (status !== 'confirmed') continue;
    supremeConfirmedSeen++;
    const retail = parseRetailEmail('supreme', 'confirmed', email.subject || '', text);
    // The archive column is populated when the live MIME message is first ingested. Use it as a
    // durable fallback if later HTML/plain-text normalization cannot rediscover `Order 123...`.
    retail.order_number = clean(retail.order_number || email.order_number);
    if (!retail.order_number) continue;
    supremeParsedOrders++;
    supremeParsedItems += (retail.items || []).length;
    confirmationEmails.push({ email, retail, eventAt: new Date(email.received_at || Date.now()).toISOString() });
  }
  const allOrders = await loadServiceOrders(supabase, userId);
  const supremeOrders = allOrders.filter(order => normalizeStoreKey(order.site || order.metadata?.site || extractNamedPayloadValue(order.raw_payload || {}, ['site','store'])) === 'supreme');
  // Report the actual webhook/service-order count even when no Supreme email has been archived yet.
  // Previously this function returned before loading service orders, producing the misleading
  // `Supreme webhook orders: 0` while the diagnostic immediately below showed Supreme rows.
  if (!confirmationEmails.length) return { confirmations:0, assigned:0, skipped:0, supreme_archive_seen:supremeArchiveSeen, supreme_confirmed_seen:supremeConfirmedSeen, parsed_order_numbers:supremeParsedOrders, parsed_items:supremeParsedItems, supreme_webhook_orders:supremeOrders.length, candidate_pairs:0 };

  if (!supremeOrders.length) return { confirmations:confirmationEmails.length, assigned:0, skipped:confirmationEmails.length, supreme_archive_seen:supremeArchiveSeen, supreme_confirmed_seen:supremeConfirmedSeen, parsed_order_numbers:supremeParsedOrders, parsed_items:supremeParsedItems, supreme_webhook_orders:0 };

  // Global one-to-one assignment. Retailer-confirmation checkout time + exact item set carry most
  // of the score. Mailbox/profile identity is only a small hint because Supreme bot profile names
  // are not guaranteed to point at the actual purchase inbox.
  const pairs = [];
  for (const c of confirmationEmails) {
    const mailbox = lower(c.email.mailbox_email);
    for (const order of supremeOrders) {
      let score = matchScore(order, c.retail, c.eventAt, mailbox);
      const hasItems = (c.retail.items || []).length > 0;
      const incomingRef = normalizeOrderRef(c.retail.order_number);
      const sourceRefs = collectOrderRefs(order);

      // If a historical webhook already contains the retailer order number anywhere in its raw
      // payload/metadata, that is an exact identity match and must dominate fuzzy scoring.
      if (incomingRef && sourceRefs.includes(incomingRef)) score += 100;

      // Some Supreme confirmations survive archive ingestion with the order number and subject but
      // without parseable line-item rows / checkout-time text. The old threshold made those rows
      // mathematically impossible to match: matchScore() could contribute only 20-30 points while
      // the no-item threshold was 40. For those legacy rows, use the confirmation's arrival time as
      // a strict fallback signal. Supreme confirmations are sent immediately after checkout.
      if (!hasItems && !clean(c.retail.retailer_checkout_at)) {
        const createdMs = new Date(order.created_at || 0).getTime();
        const emailMs = new Date(c.eventAt || 0).getTime();
        if (Number.isFinite(createdMs) && Number.isFinite(emailMs)) {
          const mins = Math.abs(emailMs - createdMs) / 60000;
          if (mins <= 2) score += 30;
          else if (mins <= 5) score += 22;
          else if (mins <= 12) score += 12;
          else if (mins > 20) continue;
        }
      }

      const threshold = hasItems ? 55 : 32;
      if (score >= threshold) pairs.push({ c, order, score, hasItems });
    }
  }
  pairs.sort((a,b) => b.score-a.score
    || Math.abs(new Date(a.order.created_at)-new Date(a.c.eventAt))-Math.abs(new Date(b.order.created_at)-new Date(b.c.eventAt))
    || String(a.order.id).localeCompare(String(b.order.id)));

  const batchOrderIds = new Set(pairs.map(pair => String(pair.order.id)));
  const usedEmails = new Set(), usedOrders = new Set(), assignments = [];
  for (const pair of pairs) {
    const emailKey = String(pair.c.email.id || pair.c.email.message_id || pair.c.retail.order_number);
    const orderKey = String(pair.order.id);
    if (usedEmails.has(emailKey) || usedOrders.has(orderKey)) continue;
    usedEmails.add(emailKey); usedOrders.add(orderKey); assignments.push(pair);
  }

  if (!assignments.length) return { confirmations:confirmationEmails.length, assigned:0, skipped:confirmationEmails.length, supreme_archive_seen:supremeArchiveSeen, supreme_confirmed_seen:supremeConfirmedSeen, parsed_order_numbers:supremeParsedOrders, parsed_items:supremeParsedItems, supreme_webhook_orders:supremeOrders.length, candidate_pairs:pairs.length };

  const { data: allTrackedRows } = await supabase.from('tracked_orders').select('*').eq('user_id',userId).eq('store','supreme');
  const trackedRows = (allTrackedRows || []).filter(row => batchOrderIds.has(String(row.source_order_id || '')));
  const trackedBySource = new Map(trackedRows.map(row => [String(row.source_order_id || ''), row]));
  const trackedIds = trackedRows.map(row => row.id).filter(Boolean);

  // Manual Supreme reconciliation is a rebuild, not an incremental guess. Clear old Supreme
  // mail links and item/shipment projections, then replay every archived Supreme message in time
  // order after the confirmations have been assigned.
  if (trackedIds.length) {
    try {
      const shipmentRows = await supabase.from('tracked_order_shipments').select('id').in('order_id',trackedIds);
      const shipmentIds = (shipmentRows.data || []).map(x=>x.id).filter(Boolean);
      if (shipmentIds.length) await supabase.from('tracked_order_shipment_items').delete().in('shipment_id',shipmentIds);
      await supabase.from('tracked_order_shipments').delete().in('order_id',trackedIds);
    } catch (_) {}
    try { await supabase.from('tracked_order_items').delete().in('order_id',trackedIds); } catch (_) {}
    try { await supabase.from('tracked_order_emails').delete().in('order_id',trackedIds); } catch (_) {}
    try { await supabase.from('email_messages').update({linked_order_id:null,updated_at:new Date().toISOString()}).eq('user_id',userId).eq('store','supreme'); } catch (_) {}
  }

  // Move every Supreme tracked order to a temporary unique reference first so swapped legacy
  // assignments cannot hit the unique (user, store, order_number) constraint while being fixed.
  for (const row of trackedRows || []) {
    const tempRef = `supreme-rematch-${String(row.source_order_id || row.id).replace(/[^a-zA-Z0-9_-]/g,'').slice(-48)}`;
    await supabase.from('tracked_orders').update({
      order_number: tempRef, status:'waiting_confirmation', reconciliation_status:'pending', reconciliation_note:'supreme_batch_rebuild',
      tracking_number:null, carrier:null, last_message_id:null, updated_at:new Date().toISOString()
    }).eq('id',row.id);
  }

  for (const pair of assignments) {
    const tracked = trackedBySource.get(String(pair.order.id));
    if (!tracked?.id) continue;
    const ref = clean(pair.c.retail.order_number);
    const sourceMetadata = { ...(pair.order.metadata || {}), purchase_id:ref, order_number:ref, supreme_batch_match_version:2,
      supreme_retailer_checkout_at:pair.c.retail.retailer_checkout_at || null, supreme_confirmation_email_id:pair.c.email.id || null };
    await supabase.from('tracked_orders').update({
      order_number:ref, source_email:lower(pair.c.email.mailbox_email)||tracked.source_email,
      status:'confirmed', order_date:pair.c.retail.retailer_checkout_at || pair.c.eventAt,
      last_status_at:pair.c.eventAt, reconciliation_status:'matched', reconciliation_score:pair.score,
      reconciliation_note:'supreme_batch_v2', updated_at:new Date().toISOString()
    }).eq('id',tracked.id);
    await supabase.from('orders').update({ external_order_id:ref, status:'confirmed', metadata:sourceMetadata }).eq('id',pair.order.id);
  }

  // Unassigned Supreme checkouts retain their webhook identity instead of the temporary reference.
  for (const order of supremeOrders) {
    if (!batchOrderIds.has(String(order.id)) || usedOrders.has(String(order.id))) continue;
    const tracked = trackedBySource.get(String(order.id)); if (!tracked?.id) continue;
    const fallback = serviceOrderNumber({ ...order, external_order_id: null }) || clean(order.id);
    await supabase.from('tracked_orders').update({ order_number:fallback, reconciliation_note:null, updated_at:new Date().toISOString() }).eq('id',tracked.id);
  }

  return { confirmations:confirmationEmails.length, assigned:assignments.length, skipped:confirmationEmails.length-assignments.length, supreme_archive_seen:supremeArchiveSeen, supreme_confirmed_seen:supremeConfirmedSeen, parsed_order_numbers:supremeParsedOrders, parsed_items:supremeParsedItems, supreme_webhook_orders:supremeOrders.length, candidate_pairs:pairs.length,
    assignments:assignments.map(x=>({ order_number:x.c.retail.order_number, source_order_id:x.order.id, mailbox:lower(x.c.email.mailbox_email), score:x.score, parsed_items:(x.c.retail.items||[]).map(i=>({name:i.product_name,size:i.size,price:i.price})), retailer_checkout_at:x.c.retail.retailer_checkout_at||null, webhook_checkout_at:parseSupremeWebhookCheckoutAt(x.order)||null })),
    top_candidates:pairs.slice(0,25).map(x=>({order_number:x.c.retail.order_number,source_order_id:x.order.id,mailbox:lower(x.c.email.mailbox_email),score:x.score,has_items:x.hasItems,email_at:x.c.eventAt,webhook_at:x.order.created_at||null})) };
}

async function saveParsedMessage(supabase, account, parsed, uid, adjustCredits = null, confirmPendingAmazonCheckout = null, archivedRow = null) {
  const subject = clean(parsed.subject);
  const from = parsed.from?.text || '';
  const exactOrder = archivedRow?._exactArchiveOrder;
  const text = readableEmailText(parsed, exactOrder?.store || archivedRow?.store);
  const store = exactOrder ? normalizeStoreKey(exactOrder.store) : detectStore(from, subject, text);
  const status = detectRetailerEmailStatus(store, subject, text);
  if (!store || status === 'unknown') {
    const archivedEmail = archivedRow || await archiveEmailMetadata(supabase, account, parsed, uid, { store: store || 'unknown', status });
    return { ignored: true, email_id: archivedEmail?.id || null };
  }

  // Pokemon Center sometimes places the P-number only inside an HTML tracking/order URL. The
  // rendered text intentionally drops href attributes, so include decoded HTML for this one
  // retailer while keeping the rest of the parser on readable text.
  const orderNumberSearchText = ['pokemoncenter','amazon','costco','supreme'].includes(store) ? `${text}\n${String(parsed.html || '')}` : text;
  const orderNumbers = extractOrderNumbers(store, subject, orderNumberSearchText);
  const costcoRefProven = store !== 'costco' || (retailerSender(from,'costco') && orderNumbers.length === 1);
  // Internal archive-repair jobs already have an exact tracked-order/source-order pair. Preserve
  // that exact retailer reference when an older stored MIME copy contains only Target's
  // "order ending in 2631" subject or a truncated preheader. This field is never accepted from a
  // public route; it is attached only while replaying a cancellation already linked in our DB.
  const forcedPlatformOrderNumber = clean(parsed._platformOrderNumber || '');
  if (forcedPlatformOrderNumber && clean(parsed._platformSourceOrderId)) {
    const forcedRef = normalizeOrderRef(forcedPlatformOrderNumber);
    const existingIndex = orderNumbers.findIndex(value => normalizeOrderRef(value) === forcedRef);
    if (existingIndex >= 0) orderNumbers.splice(existingIndex, 1);
    orderNumbers.unshift(forcedPlatformOrderNumber);
  }
  // The original RFC822 source sometimes contains the Pokemon P-number even when a malformed or
  // truncated text/html alternative does not. Live discovery may supply that exact fallback.
  // When it does, make that explicitly requested/matched P-number authoritative even if another
  // P-like reference appears earlier in the raw MIME source.
  const discoveredPokemonRef = clean(parsed._pokemonCenterOrderNumber || '');
  if (store === 'pokemoncenter' && /^P\d{8,12}$/i.test(discoveredPokemonRef)) {
    const normalizedDiscoveredRef = normalizeOrderRef(discoveredPokemonRef);
    const existingIndex = orderNumbers.findIndex(value => normalizeOrderRef(value) === normalizedDiscoveredRef);
    if (existingIndex >= 0) orderNumbers.splice(existingIndex, 1);
    orderNumbers.unshift(discoveredPokemonRef.toUpperCase());
  }
  const primaryOrderNumber = orderNumbers[0] || '';
  let archivedEmail = archivedRow || await archiveEmailMetadata(supabase, account, parsed, uid, { store, status, orderNumber: primaryOrderNumber || null });
  if (!costcoRefProven) return { ignored:true,reason:'costco_sender_or_reference_not_proven',email_id:archivedEmail?.id || null };
  if (isRetailerPaymentAlert(store, subject, text)) {
    const parsedAlert = parseRetailerPaymentAlert(store, subject, text, parsed.html || '');
    const alert = await upsertRetailerPaymentAlert(supabase, account, parsed, archivedEmail);
    return {
      saved:true,
      alert_saved:Boolean(alert),
      status:'payment_needed',
      store:normalizeStoreKey(store),
      mailbox_email:lower(account.email),
      product_hint:alert?.product_hint || parsedAlert.product_hint,
      order_number:normalizeStoreKey(store) === 'target' ? (parsedAlert.order_number || primaryOrderNumber || null) : null,
      email_id:archivedEmail?.id || null,
      alert_id:alert?.id || null
    };
  }
  if (!primaryOrderNumber) return { ignored: true, email_id: archivedEmail?.id || null };

  const messageId = clean(parsed.messageId) || `${account.email}:${uid}`;
  const eventAt = (parsed.date || new Date()).toISOString();
  const amounts = store === 'costco' ? extractCostcoOrderAmounts(text,status) : extractAmounts(text);
  const productSummary = extractProductSummary(subject, text, store);
  const retail = parseRetailEmail(store, status, subject, text);
  retail.order_number = retail.order_number || primaryOrderNumber;
  const bodyLinesForName = text.replace(/\r/g,'').split('\n').map(x=>x.trim()).filter(Boolean);
  if (store === 'supreme') { const di = bodyLinesForName.findIndex(x=>/^Dear\b/i.test(x)); if (di>=0) retail.customer_name = bodyLinesForName.slice(di,di+3).join(' ').replace(/^Dear\s*/i,'').replace(/,$/,'').trim(); }
  const receiptHtml = parsed.html ? sanitizeReceiptHtml(String(parsed.html).slice(0, 250000)) : `<pre>${htmlEscape(text.slice(0, 250000))}</pre>`;
  const nightly = Boolean(archivedRow?._overnightPhysicalOwners);
  const exactServiceOrder = exactOrder ? await supabase.from('orders').select('*')
    .eq('id',exactOrder.source_order_id).eq('user_id',exactOrder.user_id).maybeSingle() : null;
  if (exactServiceOrder?.error) throw exactServiceOrder.error;
  if (exactOrder && (!exactServiceOrder.data || isOrderTrackerDeleted(exactServiceOrder.data) ||
        normalizeStoreKey(exactServiceOrder.data.site || exactServiceOrder.data.metadata?.site ||
          extractNamedPayloadValue(exactServiceOrder.data.raw_payload || {}, ['site','store'])) !== store)) {
    return { ignored:true, reason:'exact_source_not_verified', email_id:archivedEmail?.id || null };
  }
  const supremeReceipt = nightly && store === 'supreme' && !exactOrder && orderNumbers.length === 1 &&
    retailerSender(from,'supreme') ? await resolveArchivedSupremeCheckout(supabase,account,
      { ...retail,order_number:primaryOrderNumber },status,archivedRow._overnightShouldContinue) : null;
  let serviceOrders = exactOrder ? [exactServiceOrder.data] : nightly && ['pokemoncenter','supreme'].includes(store) ? []
    : nightly && store !== 'macys'
      ? await loadNightlyExactServiceOrders(supabase, account.user_id, orderNumbers, archivedRow._overnightShouldContinue)
      : await loadServiceOrders(supabase, account.user_id);
  if (!serviceOrders || archivedRow?._overnightShouldContinue?.() === false) return { interrupted_for_schedule:true };
  const forcedPlatformSourceOrderId = clean(parsed._platformSourceOrderId || '');
  if (forcedPlatformSourceOrderId && !serviceOrders.some(order => String(order.id) === forcedPlatformSourceOrderId)) {
    try {
      const forced = await supabase.from('orders').select('*')
        .eq('id', forcedPlatformSourceOrderId)
        .eq('user_id', account.user_id)
        .maybeSingle();
      if (!forced.error && forced.data?.id) serviceOrders = [forced.data, ...serviceOrders];
    } catch (_) {}
  }
  let pokemonGlobalOrder = null;
  if (store === 'pokemoncenter' && !exactOrder && (!nightly || retailerSender(from,'pokemoncenter')) &&
      (orderNumbers.length === 1 || discoveredPokemonRef || forcedPlatformOrderNumber)) {
    pokemonGlobalOrder = await findPokemonCenterServiceOrderGlobally(supabase, primaryOrderNumber, { allowRecentScan:!nightly });
    if (pokemonGlobalOrder?.id && !serviceOrders.some(order => String(order.id) === String(pokemonGlobalOrder.id))) {
      serviceOrders = [pokemonGlobalOrder, ...serviceOrders];
    }
  }

  // Amazon confirmation emails are intentionally one-to-one with bot checkout pings. A burst
  // of 15 possible successes plus 2 actual Amazon confirmation emails must confirm exactly 2
  // webhook orders, never all 15.
  let matchedServiceOrders = [];
  let amazonPendingMatch = null;
  if (exactOrder && !(store === 'amazon' && status === 'confirmed')) {
    matchedServiceOrders = serviceOrders;
  } else if (store === 'amazon' && status === 'confirmed') {
    const astralReceipt = orderNumbers.length === 1 ? amazonReceiptIdentity({
      from, body:`${text}\n${parsed.html || ''}`, orderNumber:primaryOrderNumber, amounts,
      quantity:extractAmazonItemQuantity(subject, text, 0), eventMs:Date.parse(eventAt),
      mailbox:account.email, windowMs:AMAZON_EMAIL_MATCH_WINDOW_MS
    }) : null;
    const exact = serviceOrders.filter(o => normalizeStoreKey(o.site || o.metadata?.site) === 'amazon' &&
      collectOrderRefs(o).includes(normalizeOrderRef(primaryOrderNumber)));
    if (exact.length > 1) return { ignored:true, reason:'multiple_exact_amazon_orders', email_id:archivedEmail?.id || null };
    const direct = exact[0];
    if (direct) {
      if (direct.metadata?.astral_activity_id && pendingAmazonVerification(direct) && !astralReceiptEvidence(direct, astralReceipt)) {
        return { ignored:true, reason:'astral_receipt_not_proven', email_id:archivedEmail?.id || null };
      }
      matchedServiceOrders = [direct];
      const directMetadata = direct.metadata || {};
      // An exact retailer number proves ownership, but it must still pass through the Amazon
      // email-verification finalizer. Older code treated the direct match as an ordinary receipt,
      // which linked the email while silently skipping credits and the Discord success ping.
      if (direct.status === 'pending_email_verification' || directMetadata.email_verification_required === true) {
        if (exactOrder && (archivedRow.order_ref_keys?.length !== 1 || !astralReceipt && directMetadata.astral_activity_id)) {
          return { ignored:true, reason:'ambiguous_amazon_confirmation', email_id:archivedEmail?.id || null };
        }
        amazonPendingMatch = { serviceOrder:direct, emailQuantity:extractAmazonItemQuantity(subject, text), match_method:'exact_order_number' };
      }
    } else if (!exactOrder) {
      amazonPendingMatch = await matchPendingAmazonOrder(supabase, account, parsed, primaryOrderNumber, amounts, messageId, astralReceipt);
      if (amazonPendingMatch?.serviceOrder) {
        amazonPendingMatch.match_method ||= 'webhook_time_window';
        matchedServiceOrders = [amazonPendingMatch.serviceOrder];
      }
    }
  } else if (store === 'macys' && status === 'confirmed') {
    const direct = serviceOrders.find(o => collectOrderRefs(o).includes(normalizeOrderRef(primaryOrderNumber)));
    const timeMatch = direct || matchServiceOrderByMailboxTime(
      serviceOrders, account, 'macys', parsed, messageId, MACYS_EMAIL_MATCH_WINDOW_MS
    );
    if (timeMatch) matchedServiceOrders = [timeMatch];
  } else if (store === 'supreme') {
    // Confirmation emails are deliberately re-scored across the whole Supreme checkout batch.
    // Shipment emails then use the retailer order number learned from the confirmation.
    const directOrders = serviceOrders.filter(o => normalizeStoreKey(o.site || o.metadata?.site ||
      extractNamedPayloadValue(o.raw_payload || {},['site','store'])) === 'supreme' &&
      collectOrderRefs(o).includes(normalizeOrderRef(primaryOrderNumber)));
    if (directOrders.length > 1) return { ignored:true,reason:'ambiguous_retailer_order',email_id:archivedEmail?.id || null };
    const direct = directOrders[0];
    if (nightly) {
      if (supremeReceipt?.id) matchedServiceOrders = [supremeReceipt];
    } else if (direct) matchedServiceOrders = [direct];
    else if (status === 'confirmed') {
      const winner = await matchSupremeServiceOrder(supabase, account, serviceOrders, retail, eventAt, messageId);
      if (winner?.order) matchedServiceOrders = [winner.order];
    }
  } else if (store === 'pokemoncenter') {
    // Never assign Pokemon Center ownership from the mailbox that received the email. The exact
    // P-order number points back to the Stellar webhook, whose Profile field already determined
    // the website owner. This allows user 2's order update to be read from user 1's mailbox.
    if (pokemonGlobalOrder?.id) matchedServiceOrders = [pokemonGlobalOrder];
  } else {
    const incomingRefs = new Set(orderNumbers.map(normalizeOrderRef).filter(Boolean));
    matchedServiceOrders = serviceOrders.filter(o => collectOrderRefs(o).some(ref => incomingRefs.has(ref)) ||
      (store === 'costco' && forcedPlatformSourceOrderId && String(o.id) === forcedPlatformSourceOrderId &&
        normalizeOrderRef(primaryOrderNumber) === normalizeOrderRef(forcedPlatformOrderNumber)));
    if (['target','costco'].includes(store)) {
      matchedServiceOrders = matchedServiceOrders.filter(order => {
        const orderStore = normalizeStoreKey(order.site || order.metadata?.site ||
          extractNamedPayloadValue(order.raw_payload || {}, ['site','store']));
        const checkoutMailbox = lower(order.metadata?.checkout_account_email || '');
        return orderStore === store && (!nightly || !checkoutMailbox || checkoutMailbox === lower(account.email));
      });
      if (matchedServiceOrders.length > 1) {
        return { ignored:true,reason:'ambiguous_retailer_order',email_id:archivedEmail?.id || null };
      }
    }
    if (store === 'walmart') {
      const exactTrackedSource = await findWalmartServiceOrderViaExactTracker(
        supabase, account, orderNumbers, serviceOrders
      );
      // The exact existing tracker is more specific than a legacy source payload. Prefer its
      // source_order_id even if a duplicate/corrupt source record happens to expose the same ID.
      if (exactTrackedSource) matchedServiceOrders = [exactTrackedSource];
    }
  }

  // Only track retailer emails that correspond to checkouts recorded by this platform.
  if (!matchedServiceOrders.length) return { ignored: true, reason: 'not_a_platform_order', email_id: archivedEmail?.id || null };
  if (archivedRow?._overnightShouldContinue?.() === false) return { interrupted_for_schedule:true };

  const results = [];
  for (let index = 0; index < matchedServiceOrders.length; index++) {
    let serviceOrder = matchedServiceOrders[index];
    const serviceRefs = collectOrderRefs(serviceOrder);
    const matchedOrderNumber = exactOrder?.order_number || orderNumbers.find(n => serviceRefs.includes(normalizeOrderRef(n))) || primaryOrderNumber;
    let astralVerifiedEarly = false;
    if (serviceOrder.metadata?.astral_activity_id && status === 'confirmed' && pendingAmazonVerification(serviceOrder)) {
      if (!amazonPendingMatch || typeof confirmPendingAmazonCheckout !== 'function') continue;
      const owners = archivedRow?._overnightPhysicalOwners || new Set((await loadScanAccounts(supabase, null))
        .filter(row => lower(row.email) === lower(account.email)).map(row => String(row.user_id)));
      if (owners.size !== 1 || !owners.has(String(serviceOrder.user_id))) continue;
      const result = await confirmPendingAmazonCheckout({
        serviceOrder, amazonOrderNumber:matchedOrderNumber, messageId, eventAt,
        emailTotal:amounts.total, emailQuantity:amazonPendingMatch.emailQuantity
      });
      if (!result?.order || result.match_blocked) continue;
      serviceOrder = result.order;
      astralVerifiedEarly = true;
    }

    const orderOwnerUserId = store === 'pokemoncenter' ? serviceOrder.user_id : account.user_id;
    let { data: existing, error:lookupError } = await supabase.from('tracked_orders').select('*').eq('source_order_id', serviceOrder.id).maybeSingle();
    if (lookupError) throw lookupError;
    if (!existing) {
      // For Pokemon Center, create/sync the tracker under the webhook profile owner, not under
      // whichever mailbox happened to receive Pokemon Center's confirmation email.
      await syncServiceOrders(supabase, orderOwnerUserId, store === 'pokemoncenter' ? [] : [account], { serviceOrders:[serviceOrder] });
      const lookup = await supabase.from('tracked_orders').select('*').eq('source_order_id', serviceOrder.id).maybeSingle();
      if (lookup.error) throw lookup.error;
      existing = lookup.data;
    }
    if (!existing) continue;
    if (exactOrder && String(existing.id) !== String(exactOrder.id)) continue;

    // If a previous version misclassified this exact same message (for example the BAM order
    // confirmation that was marked delivered), allow the corrected classifier to replace it.
    const sameMessageReclassification = clean(existing.last_message_id) === messageId && existing.status !== status;
    const lateAmazonGhostConfirmation = store === 'amazon' && status === 'confirmed' && existing.status === 'canceled' && !!serviceOrder.metadata?.ghost_suspected_at;
    const guardedLifecycle = exactOrder || ['target','costco','pokemoncenter','supreme'].includes(store);
    const olderArchiveEvent = Boolean(guardedLifecycle && existing.last_message_id && Date.parse(eventAt) < Date.parse(existing.last_status_at));
    const advancesFulfillment = olderArchiveEvent && olderEmailAdvancesFulfillment(store,status,existing.status);
    const shouldAdvance = (!olderArchiveEvent || advancesFulfillment) && (sameMessageReclassification || lateAmazonGhostConfirmation ||
      statusRank(status) >= statusRank(existing.status) || ['canceled','refunded'].includes(status));

    const preserveFinancials = ['amazon','pokemoncenter','supreme'].includes(store) && status !== 'confirmed';
    const costcoAmountPatch = store === 'costco' ? costcoFinancialPatch(existing,amounts) : null;
    const existingConfirmationReceipt = hasLegacyConfirmationReceipt(existing || {});
    const parsedTracking = extractTracking(text);
    const priorTracking = normalizeTrackingNumber(existing?.tracking_number);
    const useConfirmationBody = status === 'confirmed' && (!olderArchiveEvent || !existingConfirmationReceipt ||
      (store === 'costco' && amounts.total != null && costcoContainsMarkup(existing.receipt_text)));
    const tracking = (olderArchiveEvent ? priorTracking || parsedTracking : parsedTracking || priorTracking) || null;
    const patch = {
      user_id: orderOwnerUserId,
      source_order_id: serviceOrder.id,
      service_order_external_id: serviceOrder.external_order_id || null,
      profile_id: existing?.profile_id || (store === 'pokemoncenter' ? null : account.profile_id),
      // Pokemon Center's physical receiving mailbox is not authoritative profile identity. Preserve
      // the source/profile email captured from the webhook instead of replacing it with user 1's inbox.
      source_email: exactOrder ? (exactOrder.checkout_mailbox || existing.source_email) : store === 'pokemoncenter' ? (existing?.source_email || lower(serviceOrder.metadata?.checkout_account_email || '') || account.email) : account.email,
      store,
      order_number: matchedOrderNumber,
      status: astralVerifiedEarly ? serviceOrder.status : (shouldAdvance ? status : existing.status),
      order_date: existing?.order_date || eventAt,
      last_status_at: shouldAdvance ? eventAt : existing.last_status_at,
      ...(costcoAmountPatch || {
        subtotal: preserveFinancials ? existing?.subtotal ?? null : (amounts.subtotal ?? existing?.subtotal ?? null),
        tax: preserveFinancials ? existing?.tax ?? null : (amounts.tax ?? existing?.tax ?? null),
        shipping: preserveFinancials ? existing?.shipping ?? null : (amounts.shipping ?? existing?.shipping ?? null),
        total: preserveFinancials ? existing?.total ?? null : (amounts.total ?? existing?.total ?? null)
      }),
      tracking_number: tracking,
      carrier: detectCarrierFromTracking(tracking || '', `${subject} ${text.slice(0,2000)}`) || (priorTracking ? existing?.carrier : null) || null,
      product_summary: store === 'costco' ? costcoReceiptProductSummary(existing,serviceOrder,text,matchedOrderNumber)
        : (serviceOrder.metadata?.astral_activity_id ? serviceOrder.product_name : null) ||
        (status === 'confirmed' ? productSummary : existing?.product_summary || productSummary) || null,
      ...(serviceOrder.metadata?.astral_activity_id ? { credits_spent:Number(serviceOrder.credits_charged || 0) } : {}),
      // receipt_* is tax/confirmation evidence. Older code filled it with the first shipping or
      // delivery message when no confirmation had been found, which made a $0 delivered order
      // incorrectly expose that delivery body as "View confirmed receipt".
      receipt_html: useConfirmationBody ? receiptHtml : (existingConfirmationReceipt ? existing?.receipt_html : null),
      receipt_text: useConfirmationBody ? text.slice(0, 250000) : (existingConfirmationReceipt ? existing?.receipt_text : null),
      // Preserve the confirmation subject after later lifecycle updates so legacy receipt rows
      // remain classifiable even when the most recent event was shipped/delivered.
      raw_subject: useConfirmationBody || !existing?.raw_subject ? subject : existing.raw_subject,
      last_message_id: olderArchiveEvent ? existing.last_message_id : messageId,
      updated_at: new Date().toISOString()
    };
    const { data: order, error } = await supabase.from('tracked_orders').update(patch).eq('id', existing.id).select().single();
    if (error) throw error;
    if (store === 'pokemoncenter') {
      try { await syncPokemonCenterWebhookItems(supabase, order, serviceOrder); }
      catch (itemError) { console.warn(`[POKEMON ITEMS] ${matchedOrderNumber}: ${itemError.message || itemError}`); }
    }
    if (store === 'supreme') {
      const score = matchScore(serviceOrder, retail, eventAt, account.email);
      await supabase.from('tracked_orders').update({ reconciliation_score: score, reconciliation_status: score >= 80 ? 'matched' : 'probable', reconciliation_note:'supreme_batch_v2', updated_at:new Date().toISOString() }).eq('id', order.id).then(()=>{}).catch(()=>{});
    }

    let effectiveArchivedEmail = archivedEmail;
    if (store === 'pokemoncenter' && archivedEmail?.id) {
      archivedEmail = await enforcePokemonCenterExactEmailOwnership(supabase, archivedEmail, order.id, matchedOrderNumber);
      effectiveArchivedEmail = await mirrorPokemonCenterEmailToOrderOwner(supabase, archivedEmail, orderOwnerUserId, order.id);
    }
    if (effectiveArchivedEmail?.id) {
      // Keep the legacy single-link populated for older UI/code, and also record the new
      // many-to-many link so one shipment email can belong to the correct platform order even
      // when Pokemon Center delivered that message to another user's mailbox.
      let archivePatch = supabase.from('email_messages').update({
        ...(!effectiveArchivedEmail.linked_order_id ? { linked_order_id:order.id } : {}),
        is_order_related:true, keep_forever:true, updated_at:new Date().toISOString()
      }).eq('id',effectiveArchivedEmail.id);
      if (exactOrder && !effectiveArchivedEmail.linked_order_id) archivePatch = archivePatch.is('linked_order_id',null);
      const archiveUpdate = await archivePatch;
      if (nightly && archiveUpdate?.error) throw archiveUpdate.error;
      await linkOrderEmail(supabase, order.id, effectiveArchivedEmail.id, status, eventAt, Boolean(exactOrder));
    }

    let lineReconciliation = null;
    if ((!olderArchiveEvent || advancesFulfillment || (store === 'target' && status === 'delivered' &&
         lower(existing.status) === 'delivered')) && ['target','supreme'].includes(store)) {
      try { lineReconciliation = await reconcileTrackedOrderItems(supabase, order, serviceOrder, retail, status, eventAt, effectiveArchivedEmail?.id || null); }
      catch (reconcileError) { console.warn(`[ORDER-ITEMS] ${store} ${matchedOrderNumber}: ${reconcileError.message || reconcileError}`); }
    }

    if (index === 0) {
      await supabase.from('tracked_order_events').upsert({
        order_id: order.id, user_id: orderOwnerUserId, status, event_at: eventAt, subject,
        message_id: messageId, source_email: account.email, body_excerpt: text.slice(0, 1000)
      }, { onConflict: 'user_id,message_id', ignoreDuplicates: true });
    }

    const effectiveStatus = lineReconciliation?.overall_status || ((nightly || guardedLifecycle) && !shouldAdvance ? existing.status : status);
    const sourceMetadata = {
      ...(serviceOrder.metadata || {}),
      purchase_id: serviceOrder.metadata?.purchase_id || matchedOrderNumber,
      order_number: matchedOrderNumber,
      confirmation_status: nightly && !shouldAdvance ? effectiveStatus : status,
      imap_status: effectiveStatus,
      item_level_reconciled_at: lineReconciliation ? eventAt : (serviceOrder.metadata?.item_level_reconciled_at || null),
      imap_last_message_at: olderArchiveEvent ? (serviceOrder.metadata?.imap_last_message_at || existing.last_status_at) : eventAt,
      imap_last_message_id: olderArchiveEvent ? existing.last_message_id : messageId,
      ...(store === 'supreme' ? { supreme_batch_match_version: 2, supreme_retailer_checkout_at: retail.retailer_checkout_at || serviceOrder.metadata?.supreme_retailer_checkout_at || null } : {})
    };
    if (useConfirmationBody) sourceMetadata.confirmed_by_email_at = eventAt;

    const deferAmazonConfirmation = store === 'amazon' && status === 'confirmed' && amazonPendingMatch && serviceOrder.id === amazonPendingMatch.serviceOrder?.id && typeof confirmPendingAmazonCheckout === 'function';
    if (!deferAmazonConfirmation && !astralVerifiedEarly) {
      const orderUpdate = await supabase.from('orders').update({ status: effectiveStatus, external_order_id: matchedOrderNumber, metadata: sourceMetadata }).eq('id', serviceOrder.id);
      if (nightly && orderUpdate?.error) throw orderUpdate.error;
    }
    if (nightly && store === 'supreme' && status === 'confirmed' && archivedRow?.order_ref_keys?.length) {
      await requeueSupremeArchiveFulfillment(supabase,archivedRow,account,matchedOrderNumber,eventAt,archivedRow._overnightShouldContinue);
    }
    if (deferAmazonConfirmation && !astralVerifiedEarly) {
      const confirmed = await confirmPendingAmazonCheckout({
        serviceOrder, amazonOrderNumber: matchedOrderNumber, messageId, eventAt,
        emailTotal: amounts.total, emailQuantity: amazonPendingMatch.emailQuantity
      });
      if (confirmed?.order) {
        serviceOrder = confirmed.order;
        await supabase.from('tracked_orders').update({ credits_spent: Number(confirmed.order.credits_charged || 0), updated_at: new Date().toISOString() }).eq('id', order.id);
      }
    }

    const inactive = ['canceled','refunded'].includes(effectiveStatus);
    await ensureInvestmentRow(supabase, order, serviceOrder, !inactive);
    if (!olderArchiveEvent && inactive && (!nightly || ['canceled','refunded'].includes(status)) &&
        !existing.credits_refunded && Number(serviceOrder.credits_charged || 0) > 0 && typeof adjustCredits === 'function') {
      const refund = Number(serviceOrder.credits_charged || 0);
      // The tracker flag normally makes this one-shot. Check the credit ledger too so a process
      // restart between adding credits and saving credits_refunded cannot issue the same refund a
      // second time when the linked cancellation is replayed.
      let ledgerAlreadyRefunded = false;
      try {
        const priorRefund = await supabase.from('credit_transactions')
          .select('id')
          .eq('user_id',orderOwnerUserId)
          .eq('order_id',serviceOrder.id)
          .eq('reason','imap_order_canceled_refund')
          .limit(1);
        if (priorRefund.error && exactOrder) throw priorRefund.error;
        if (!priorRefund.error) ledgerAlreadyRefunded = Boolean(priorRefund.data?.length);
      } catch (error) {
        if (exactOrder) throw error;
      }
      if (!ledgerAlreadyRefunded) {
        await adjustCredits({ userId: orderOwnerUserId, delta: refund, reason: 'imap_order_canceled_refund', note: `Credits refunded after ${store} order ${matchedOrderNumber} was ${effectiveStatus}`, metadata: { tracked_order_id: order.id, source_order_id: serviceOrder.id, imap_status: effectiveStatus }, orderId: serviceOrder.id });
      }
      await supabase.from('tracked_orders').update({ credits_refunded: true, credits_refunded_at: new Date().toISOString() }).eq('id', order.id);
      await supabase.from('orders').update({ status: 'canceled', metadata: { ...sourceMetadata, imap_canceled_at: new Date().toISOString(), credits_refunded_by_imap: refund, imap_refund_reused_existing_ledger: ledgerAlreadyRefunded } }).eq('id', serviceOrder.id);
    }
    results.push({ saved: true, order_id: order.id, status, order_number: matchedOrderNumber });
  }

  const email_id = archivedEmail?.id || null;
  if (!results.length) return { ignored:true, email_id };
  return results.length === 1 ? { ...results[0], email_id } : { saved: true, status, matched_orders: results.length, orders: results, email_id };
}

function imapUidSet(values = []) {
  return [...new Set((values || []).map(Number).filter(Number.isFinite).filter(v => v > 0))]
    .sort((a, b) => a - b)
    .join(',');
}

function historicalRepairMailboxNames(account = {}, boxes = []) {
  const flagsFor = box => {
    if (box?.flags instanceof Set) return [...box.flags].map(String);
    if (Array.isArray(box?.flags)) return box.flags.map(String);
    if (box?.flags && typeof box.flags !== 'string' && typeof box.flags[Symbol.iterator] === 'function') return [...box.flags].map(String);
    return clean(box?.flags).split(/\s+/).filter(Boolean);
  };
  const selectable = box => clean(box?.path) && box.selectable !== false &&
    !flagsFor(box).some(flag => lower(flag) === '\\noselect');
  const usable = (boxes || []).filter(selectable);

  // Gmail's All Mail contains Inbox, archived, and labeled messages once. Searching every Gmail
  // label would fetch duplicates with label-local UIDs, so retain the proven All Mail behavior.
  if (lower(account.provider?.name) === 'gmail') {
    const all = usable.find(box => clean(box.specialUse) === '\\All')?.path;
    return [all || 'INBOX'];
  }

  const names = [];
  const add = value => {
    const name = clean(value);
    if (name && !names.some(existing => lower(existing) === lower(name))) names.push(name);
  };
  add(usable.find(box => lower(box.path) === 'inbox')?.path || 'INBOX');
  for (const use of ['\\Archive','\\All','\\Junk']) {
    for (const box of usable) if (clean(box.specialUse) === use) add(box.path);
  }
  for (const box of usable) {
    const specialUse = clean(box.specialUse);
    // Sent and Drafts can contain copies authored by the mailbox owner rather than receipts that
    // were actually received. Trash is included because a user can still see an old order there.
    if (['\\Sent','\\Drafts'].includes(specialUse)) continue;
    add(box.path);
  }
  return names.slice(0, 120);
}

function describeImapError(err, mailboxName = '') {
  const parts = [];
  if (mailboxName) parts.push(`folder=${mailboxName}`);
  if (err?.message) parts.push(`message=${err.message}`);
  if (err?.responseText) parts.push(`response=${err.responseText}`);
  if (err?.responseStatus) parts.push(`status=${err.responseStatus}`);
  if (err?.code) parts.push(`code=${err.code}`);
  if (err?.command) parts.push(`command=${err.command}`);
  return parts.join(' | ') || String(err || 'Unknown IMAP error');
}


async function markAmazonGhostCandidates(supabase, account) {
  const cutoff = new Date(Date.now() - AMAZON_GHOST_GRACE_MS).toISOString();
  const { data, error } = await supabase.from('orders').select('*')
    .eq('user_id', account.user_id)
    .eq('status', 'pending_email_verification')
    .lt('created_at', cutoff)
    .order('created_at', { ascending:true })
    .limit(500);
  if (error) return { marked:0, error:error.message };
  let marked = 0;
  for (const serviceOrder of data || []) {
    const meta = serviceOrder.metadata || {};
    if (!String(serviceOrder.site || meta.site || '').toLowerCase().includes('amazon')) continue;
    if (meta.matched_email_message_id || meta.email_verified_at || Number(serviceOrder.credits_charged || 0) > 0) continue;
    const emails = findEmailValues(serviceOrder.raw_payload || {});
    // Never ghost-close an Amazon ping unless the webhook itself identifies this exact mailbox.
    // If account identity is missing/ambiguous, leave it yellow for manual review.
    if (!emails.size || !emails.has(lower(account.email))) continue;
    if (meta.ghost_suspected_at) continue;
    const now = new Date().toISOString();
    const nextMeta = { ...meta, ghost_suspected_at: now, ghost_reason: 'No Amazon confirmation email found after a successful mailbox scan.', confirmation_status:'ghost_suspected' };
    await supabase.from('orders').update({ metadata: nextMeta }).eq('id', serviceOrder.id).eq('status','pending_email_verification');
    const { data: tracked } = await supabase.from('tracked_orders').select('*').eq('source_order_id', serviceOrder.id).maybeSingle();
    if (tracked?.id) {
      await supabase.from('tracked_orders').update({
        status:'canceled',
        last_status_at:now,
        product_summary: clean(tracked.product_summary || serviceOrder.product_name || 'Amazon checkout') + ' · Ghost checkout: no retailer confirmation email found',
        updated_at:now
      }).eq('id', tracked.id);
      try {
        await supabase.from('tracked_order_events').upsert({
          order_id:tracked.id,user_id:account.user_id,status:'canceled',event_at:now,
          subject:'Amazon ghost checkout — no confirmation email found',
          message_id:`ghost:${serviceOrder.id}`,source_email:account.email,
          body_excerpt:'No Amazon confirmation email was found after the mailbox successfully scanned beyond the checkout grace period. No credits were charged.'
        },{onConflict:'user_id,message_id',ignoreDuplicates:true});
      } catch (_) {}
    }
    marked += 1;
  }
  if (marked) console.log(`[AMAZON GHOST] ${account.email}: marked ${marked} unconfirmed webhook checkout(s) as ghost candidates; credits remain uncharged.`);
  return { marked };
}

async function scanImportedAccount(supabase, account, adjustCredits = null, onProgress = null, confirmPendingAmazonCheckout = null, options = {}) {
  const interrupted = { checked:0,total:0,saved:0,archived:0,more_pending:true,interrupted_for_schedule:true };
  if (options.shouldContinue?.() === false) return interrupted;
  const { data: row, error: rowError } = await supabase.from('imported_mail_accounts').select('*').eq('id', account.imported_account_id).maybeSingle();
  if (rowError || !row) throw rowError || new Error('Imported mailbox row no longer exists.');
  const effectiveAccount = { ...account, last_error:row.last_error, last_scan_at:row.last_scan_at, updated_at:row.updated_at };
  const microsoftBackoffMs = microsoftBackoffRemainingMs(effectiveAccount);
  if (microsoftBackoffMs > 0) {
    if (onProgress) onProgress({ checked:0,total:0,saved:0,rateLimited:true,retryAfterMs:microsoftBackoffMs });
    return { checked:0,total:0,saved:0,archived:0,skipped_rate_limited:true,retry_after_ms:microsoftBackoffMs };
  }
  const lastSuccessMs = row.last_success_at ? new Date(row.last_success_at).getTime() : 0;
  if (!options.force && MIN_RESCAN_INTERVAL_MS > 0 && lastSuccessMs && Date.now() - lastSuccessMs < MIN_RESCAN_INTERVAL_MS) {
    if (onProgress) onProgress({ checked:0,total:0,saved:0,skippedRecent:true });
    return { checked:0,total:0,saved:0,skipped_recent:true };
  }
  if (options.shouldContinue?.() === false) return interrupted;
  const auth = await imapAuthForAccount(supabase,account);
  if (options.shouldContinue?.() === false) return interrupted;
  const client = createGuardedImapFlow({
    host:account.provider.host,port:account.provider.port,secure:account.provider.secure,
    auth,logger:false,
    connectionTimeout:30000,greetingTimeout:30000,socketTimeout:120000
  });
  const maxMessages = Math.max(25, Number(options.maxMessagesPerMailbox || MAX_MESSAGES_PER_SCAN));
  const deadlineMs = Math.max(30000, Number(options.mailboxDeadlineMs || IMAP_ACCOUNT_SCAN_DEADLINE_MS));
  let deadlineExpired = false;
  const deadlineTimer = setTimeout(() => {
    deadlineExpired = true;
    try { client.close(); } catch (_) {}
  }, deadlineMs);
  let checked=0,saved=0,archived=0,total=0;
  let morePending=false;
  let cutoff=false;
  let activeMailbox = '';
  const folderState = row.folder_state && typeof row.folder_state === 'object' ? { ...row.folder_state } : {};
  const started = new Date().toISOString();
  const replaySince = new Date(options.replaySinceAt || 0);
  const isReplay = replaySince.getTime() > 0;
  try {
    console.log(`[DIRECT IMAP] START ${account.email}`);
    await client.connect();
    if (options.shouldContinue?.() === false) return interrupted;
    let boxes=[]; try{boxes=await client.list();}catch(_){}
    const requested = new Set(String(row.folders || 'Inbox').split(',').map(v=>lower(v)).filter(Boolean));
    const folders=[];
    const addFolder = name => { if(name && !folders.includes(name)) folders.push(name); };
    if (account.provider.name === 'gmail') {
      addFolder(boxes.find(b=>b.specialUse==='\\All')?.path || 'INBOX');
    } else {
      addFolder(boxes.find(b=>lower(b.path)==='inbox')?.path || 'INBOX');
      if ([...requested].some(v=>/junk|spam/.test(v))) {
        const junk=boxes.find(b=>b.specialUse==='\\Junk') || boxes.find(b=>/junk|spam/i.test(String(b.path||b.name||'')));
        if(junk?.path)addFolder(junk.path);
      }
    }
    if (options.serialNightly) {
      // All Mail already includes Gmail's archive and Inbox. For other OAuth providers,
      // scan Archive and explicitly configured folders with their own UID checkpoints.
      for (const box of boxes) {
        const isArchive = account.provider.name !== 'gmail' && (box.specialUse === '\\Archive' || lower(box.path) === 'archive');
        const explicit = requested.has(lower(box.path)) || requested.has(lower(box.name));
        if (isArchive || (explicit && (account.provider.name !== 'gmail' || !/^(inbox|\\inbox)$/i.test(box.path)))) {
          addFolder(box.path);
        }
      }
    }
    for (const mailboxName of folders) {
      if (options.shouldContinue?.() === false) { cutoff = true; break; }
      activeMailbox = mailboxName;
      const lock=await client.getMailboxLock(mailboxName);
      try {
        const key=lower(mailboxName);
        const prior=folderState[key]||{};
        let highestUid=Number(prior.last_seen_uid||0);
        let ids=[];
        if (isReplay) ids=await client.search({since:replaySince},{uid:true});
        else if(highestUid>0) ids=await client.search({uid:`${highestUid+1}:*`},{uid:true});
        else {
          const configuredStart=new Date(INITIAL_SCAN_START);const fallbackStart=new Date(Date.now()-INITIAL_LOOKBACK_DAYS*86400000);
          ids=await client.search({since:Number.isNaN(configuredStart.getTime())?fallbackStart:configuredStart},{uid:true});
        }
        ids=(ids||[]).map(Number).filter(uid => uid > (isReplay ? 0 : highestUid)).sort((a,b)=>a-b);
        if (ids.length > maxMessages) morePending = true;
        ids=ids.slice(0,maxMessages);
        console.log(`[DIRECT IMAP] ${account.email} folder=${mailboxName} checkpoint=${highestUid || 0} queued=${ids.length}`);
        total += ids.length;
        if(onProgress)onProgress({checked,total,saved,archived,folder:mailboxName});
        const uidRange = imapUidSet(ids);
        if (!uidRange) continue;
        if (options.shouldContinue?.() === false) { cutoff = true; break; }
        // search(..., { uid:true }) returns message UIDs. ImapFlow fetch() treats
        // its range as sequence numbers unless uid:true is supplied in the
        // THIRD options argument. Without this, Outlook commonly replies with
        // a generic "Command failed" for perfectly valid UID values.
        const messages = options.serialNightly
          ? fetchNightlyMessages(client, ids, { shouldContinue:options.shouldContinue, pause:pauseBetweenNightlyMessages })
          : client.fetch(uidRange,{uid:true,source:true,envelope:true},{uid:true});
        for await (const msg of messages) {
          if (options.shouldContinue?.() === false) { msg.source=null; cutoff = true; break; }
          checked++;
          try {
            const parsed=await (options.serialNightly ? parseNightlyMessage : parseMailboxMessage)(msg.source);
            msg.source=null;
            const result=options.archiveOnly
              ? { email_id:(await archiveEmailMetadata(supabase,account,parsed,msg.uid,{ archiveOnly:true, orderRefIndex:options.orderRefIndex }))?.id }
              : await saveParsedMessage(supabase,account,parsed,msg.uid,adjustCredits,confirmPendingAmazonCheckout);
            const savedUid = Math.max(highestUid, Number(msg.uid||0));
            if (options.serialNightly && !isReplay) {
              const checkpointAt = new Date().toISOString();
              const checkpoint = { ...folderState, [key]:{ last_seen_uid:savedUid, updated_at:checkpointAt } };
              const durable = await supabase.from('imported_mail_accounts').update({
                folder_state:checkpoint, updated_at:checkpointAt
              }).eq('id',account.imported_account_id);
              if (durable.error) throw durable.error;
              folderState[key] = checkpoint[key];
            }
            highestUid = savedUid;
            if(result?.email_id)archived++;
            if(result?.saved)saved++;
          } catch(e) {
            msg.source=null;
            throw new Error(`UID ${msg.uid} was not processed: ${e.message || e}`);
          }
          if(onProgress)onProgress({checked,total,saved,archived,folder:mailboxName});
        }
        if (options.shouldContinue?.() === false) cutoff = true;
        if (!cutoff && !isReplay) folderState[key]={last_seen_uid:highestUid,updated_at:new Date().toISOString()};
      } finally {lock.release();}
      if (cutoff) break;
    }
    const now=new Date().toISOString();
    const update = await supabase.from('imported_mail_accounts').update({
      ...(!isReplay ? { folder_state:folderState } : {}), last_scan_at:now,
      ...(!cutoff && !isReplay ? { last_success_at:now,last_error:null,status:'connected' } : {}),updated_at:now
    }).eq('id',account.imported_account_id);
    if (update.error) throw update.error;
    if (cutoff) return { checked,total,saved,archived,more_pending:true,interrupted_for_schedule:true };
    if (!isReplay) await upsertScanState(supabase,account,{last_scan_at:now,last_success_at:now,last_error:null,is_enabled:true,scan_started_at:started,scanned_through_at:now,initial_scan_start_at:INITIAL_SCAN_START});
    if (!isReplay && !options.archiveOnly && !morePending && options.shouldContinue?.() !== false && options.markAmazonGhostCandidates !== false) {
      await markAmazonGhostCandidates(supabase, account).catch(()=>{});
    }
    console.log(`[DIRECT IMAP] COMPLETE ${account.email} checked=${checked} archived=${archived} linked=${saved} folders=${folders.length}`);
    return {checked,total,saved,archived,folders:folders.length,more_pending:morePending};
  } catch(err) {
    const effectiveError = deadlineExpired ? new Error(`Mailbox scan exceeded ${Math.round(deadlineMs/1000)} seconds.`) : err;
    console.error(`[DIRECT IMAP] FAILED ${account.email}: ${describeImapError(effectiveError, activeMailbox)}`);
    const now=new Date().toISOString();
    try{await supabase.from('imported_mail_accounts').update({ ...(!isReplay ? { folder_state:folderState } : {}), last_scan_at:now,last_error:String(effectiveError.message||effectiveError).slice(0,1000),status:'error',updated_at:now}).eq('id',account.imported_account_id);}catch(_){}
    if (options.shouldContinue?.() === false) return { ...interrupted, checked, total, saved, archived };
    await recordMicrosoftRateLimit(supabase, { ...account, last_scan_at:now }, effectiveError);
    throw effectiveError;
  } finally {
    clearTimeout(deadlineTimer);
    if (options.shouldContinue?.() === false) {
      try { client.close(); } catch (_) {}
    }
    await disposeImapClient(client);
  }
}

async function scanAccount(supabase, account, adjustCredits = null, onProgress = null, confirmPendingAmazonCheckout = null, options = {}) {
  const interrupted = { checked:0,total:0,saved:0,archived:0,more_pending:true,interrupted_for_schedule:true };
  if (options.shouldContinue?.() === false) return interrupted;
  if (account.imported_account_id) return scanImportedAccount(supabase, account, adjustCredits, onProgress, confirmPendingAmazonCheckout, options);
  const stateOwnerId = account.archive_user_id || account.user_id;
  const stateResp = await supabase.from('imap_scan_accounts').select('*').eq('user_id', stateOwnerId).eq('email', account.email).maybeSingle();
  if (stateResp.error) throw stateResp.error;
  const state = stateResp.data || {};
  const microsoftBackoffMs = microsoftBackoffRemainingMs({ ...account, last_error:state.last_error, last_scan_at:state.last_scan_at, updated_at:state.updated_at });
  if (microsoftBackoffMs > 0) {
    if (onProgress) onProgress({ checked:0,total:0,saved:0,rateLimited:true,retryAfterMs:microsoftBackoffMs });
    return { checked:0,total:0,saved:0,archived:0,skipped_rate_limited:true,retry_after_ms:microsoftBackoffMs };
  }
  const lastSuccessMs = state.last_success_at ? new Date(state.last_success_at).getTime() : 0;
  if (!options.force && MIN_RESCAN_INTERVAL_MS > 0 && lastSuccessMs && Date.now() - lastSuccessMs < MIN_RESCAN_INTERVAL_MS) {
    if (onProgress) onProgress({ checked: 0, total: 0, saved: 0, skippedRecent: true });
    return { checked: 0, total: 0, saved: 0, skipped_recent: true };
  }
  if (options.shouldContinue?.() === false) return interrupted;
  const auth = await imapAuthForAccount(supabase, account);
  if (options.shouldContinue?.() === false) return interrupted;
  const client = createGuardedImapFlow({
    host: account.provider.host, port: account.provider.port, secure: account.provider.secure,
    auth, logger: false,
    connectionTimeout: 30000, greetingTimeout: 30000, socketTimeout: 120000
  });
  const maxMessages = Math.max(25, Number(options.maxMessagesPerMailbox || MAX_MESSAGES_PER_SCAN));
  const deadlineMs = Math.max(30000, Number(options.mailboxDeadlineMs || IMAP_ACCOUNT_SCAN_DEADLINE_MS));
  let deadlineExpired = false;
  const deadlineTimer = setTimeout(() => {
    deadlineExpired = true;
    try { client.close(); } catch (_) {}
  }, deadlineMs);
  let saved = 0, archived = 0, checked = 0, highestUid = Number(state.last_seen_uid || 0), total = 0, morePending = false;
  const replaySince = new Date(options.replaySinceAt || 0);
  const isReplay = replaySince.getTime() > 0;
  const scanStartedAt = new Date().toISOString();
  try {
    await client.connect();
    if (options.shouldContinue?.() === false) return interrupted;
    let mailboxName = 'INBOX';
    if (account.provider.name === 'gmail') {
      try {
        const boxes = await client.list();
        mailboxName = boxes.find(box => box.specialUse === '\\All')?.path || 'INBOX';
      } catch (_) {}
    }
    if (options.shouldContinue?.() === false) return interrupted;
    const lock = await client.getMailboxLock(mailboxName);
    try {
      let uids = [];
      if (isReplay) {
        uids = await client.search({ since:replaySince }, { uid:true });
      } else if (highestUid > 0) {
        uids = await client.search({ uid: `${highestUid + 1}:*` }, { uid: true });
      } else {
        const configuredStart = new Date(INITIAL_SCAN_START);
        const fallbackStart = new Date(Date.now() - INITIAL_LOOKBACK_DAYS * 86400000);
        const since = Number.isNaN(configuredStart.getTime()) ? fallbackStart : configuredStart;
        uids = await client.search({ since }, { uid: true });
      }
      uids = (uids || []).map(Number).filter(uid => uid > (isReplay ? 0 : highestUid)).sort((a,b)=>a-b);
      total = uids.length;
      if (options.shouldContinue?.() === false) return interrupted;
      if (!uids.length) {
        const now = new Date().toISOString();
        if (!isReplay) await upsertScanState(supabase, account, { last_scan_at: now, last_success_at: now, last_error: null, is_enabled: true, scan_started_at: scanStartedAt, scanned_through_at: now, initial_scan_start_at: state.initial_scan_start_at || INITIAL_SCAN_START }, true);
        if (!isReplay && !options.archiveOnly && options.markAmazonGhostCandidates !== false) {
          await markAmazonGhostCandidates(supabase, account).catch(()=>{});
        }
        if (onProgress) onProgress({ checked: 0, total: 0, saved: 0, archived: 0 });
        return { checked: 0, total: 0, saved: 0, archived: 0 };
      }
      morePending = uids.length > maxMessages;
      const batch = uids.slice(0, maxMessages);
      total = batch.length;
      if (onProgress) onProgress({ checked: 0, total, saved: 0, archived: 0 });
      const uidRange = imapUidSet(batch);
      if (!uidRange) return { checked: 0, total: 0, saved: 0 };
      let batchHighestUid = highestUid;
      const messages = options.serialNightly
        ? fetchNightlyMessages(client, batch, { shouldContinue:options.shouldContinue, pause:pauseBetweenNightlyMessages })
        : client.fetch(uidRange, { uid:true, source:true, envelope:true }, { uid:true });
      for await (const msg of messages) {
        if (options.shouldContinue?.() === false) { msg.source=null; return { ...interrupted, checked, total, saved, archived }; }
        checked += 1;
        try {
          const parsed = await (options.serialNightly ? parseNightlyMessage : parseMailboxMessage)(msg.source);
          msg.source = null;
          const result = options.archiveOnly
            ? { email_id:(await archiveEmailMetadata(supabase, account, parsed, msg.uid, { archiveOnly:true, orderRefIndex:options.orderRefIndex }))?.id }
            : await saveParsedMessage(supabase, account, parsed, msg.uid, adjustCredits, confirmPendingAmazonCheckout);
          const savedUid = Math.max(batchHighestUid, Number(msg.uid || 0));
          if (options.serialNightly && !isReplay) {
            await upsertScanState(supabase, account, { last_seen_uid:savedUid, scan_started_at:scanStartedAt }, true);
          }
          batchHighestUid = savedUid;
          if (result?.email_id) archived += 1;
          if (result?.saved) saved += 1;
        } catch (e) {
          msg.source = null;
          throw new Error(`UID ${msg.uid} was not processed: ${e.message || e}`);
        }
        if (onProgress) onProgress({ checked, total, saved, archived });
      }
      if (options.shouldContinue?.() === false) return { ...interrupted, checked, total, saved, archived };
      // Only commit the batch after every fetched message was processed. Date replays never
      // advance the ordinary cursor: they may have skipped unread, older messages.
      if (!isReplay) highestUid = batchHighestUid;
    } finally { lock.release(); }
    const now = new Date().toISOString();
    if (!isReplay) await upsertScanState(supabase, account, { last_scan_at: now, last_success_at: now, last_error: null, last_seen_uid: highestUid, is_enabled: true, scan_started_at: scanStartedAt, scanned_through_at: now, initial_scan_start_at: state.initial_scan_start_at || INITIAL_SCAN_START }, true);
    if (!isReplay && !options.archiveOnly && !morePending && options.shouldContinue?.() !== false && options.markAmazonGhostCandidates !== false) {
      await markAmazonGhostCandidates(supabase, account).catch(()=>{});
    }
    return { checked, total, saved, archived, more_pending:morePending };
  } catch (err) {
    if (options.shouldContinue?.() === false) return { ...interrupted, checked, total, saved, archived };
    const effectiveError = deadlineExpired ? new Error(`Mailbox scan exceeded ${Math.round(deadlineMs/1000)} seconds.`) : err;
    console.error(`[DIRECT IMAP] FAILED ${account.email}: ${describeImapError(effectiveError, 'INBOX')}`);
    await upsertScanState(supabase, account, { last_scan_at: new Date().toISOString(), last_error: describeImapError(effectiveError, 'INBOX').slice(0, 1000), scan_started_at: scanStartedAt });
    await recordMicrosoftRateLimit(supabase, account, effectiveError);
    throw effectiveError;
  } finally {
    clearTimeout(deadlineTimer);
    if (options.shouldContinue?.() === false) {
      try { client.close(); } catch (_) {}
    }
    await disposeImapClient(client);
  }
}


const POKEMON_CENTER_LIVE_DISCOVERY_SUBJECTS = Object.freeze([
  'Thank you for shopping at PokemonCenter.com!',
  'order is on its way',
  'package will arrive soon',
  'package has been delivered',
  'running a little behind',
  'ACTION REQUIRED on Your Preorder',
  'Please update your payment soon',
  'update your payment'
]);

async function discoverPokemonCenterConfirmationsGlobally(
  supabase,
  onlyUserId,
  trackedRows = [],
  adjustCredits = null,
  confirmPendingAmazonCheckout = null
) {
  // Database replay cannot repair a message that an earlier UID checkpoint never archived. During
  // a multi-profile Stellar run, Pokemon Center can deliver checkout 2/3/etc. to checkout 1's
  // mailbox, and later shipment/delivery notices can move to yet another mailbox. Search every
  // eligible physical mailbox for the complete lifecycle; saveParsedMessage() routes each event
  // to the webhook order owner using only the exact P-number.
  const targetRows = (trackedRows || []).filter(row => {
    const store = normalizeStoreKey(row.store || '');
    return store === 'pokemoncenter' && /^P\d{6,}$/i.test(clean(row.order_number || ''));
  });
  const targetRefs = new Set(targetRows.map(row => normalizeOrderRef(row.order_number)).filter(Boolean));

  const dates = targetRows
    .map(row => new Date(row.order_date || row.created_at || 0).getTime())
    .filter(ms => Number.isFinite(ms) && ms > 0);
  const earliest = dates.length ? Math.min(...dates) : Date.now() - INITIAL_LOOKBACK_DAYS * 86400000;
  const since = new Date(Math.max(0, earliest - 14 * 86400000));
  const loadedAccounts = await loadScanAccounts(supabase, onlyUserId);

  // One physical inbox only needs one search even if several profiles or website users reference
  // it. Prefer a direct Profile Builder credential over an imported copy when both are available.
  const accountByEmail = new Map();
  for (const account of loadedAccounts || []) {
    const key = lower(account.email);
    if (!key) continue;
    const prior = accountByEmail.get(key);
    if (!prior || (prior.imported_account_id && !account.imported_account_id)) accountByEmail.set(key, account);
  }
  const accounts = [...accountByEmail.values()];
  const loaderDiagnostics = loadedAccounts.loaderDiagnostics || {};
  const debug = [
    `Live Pokemon Center discovery: target_orders=${targetRefs.size} physical_mailboxes=${accounts.length} since=${since.toISOString()}`,
    `Global mailbox loader: scope=${loaderDiagnostics.scope || (onlyUserId ? 'single_user' : 'all_website_users')} profiles=${loaderDiagnostics.profiles_loaded ?? '-'} verified_states=${loaderDiagnostics.verified_states_loaded ?? '-'} current_credentials=${loaderDiagnostics.current_credential_rows ?? '-'} legacy_credentials=${loaderDiagnostics.legacy_credential_rows ?? '-'} usable_direct_mailboxes=${loaderDiagnostics.usable_direct_mailboxes ?? '-'} imported_mailboxes=${loaderDiagnostics.imported_mailboxes_loaded ?? '-'} account_candidates=${loaderDiagnostics.account_candidates ?? loadedAccounts.length} skipped_unknown_profiles=${loaderDiagnostics.skipped_unknown_profiles ?? '-'} skipped_missing_access=${loaderDiagnostics.skipped_missing_mailbox_access ?? '-'}`
  ];
  let mailboxesChecked = 0;
  let mailboxFailures = 0;
  let messagesFound = 0;
  let messagesProcessed = 0;
  let messagesMatched = 0;
  let messagesSaved = 0;
  let paymentAlertsFound = 0;
  let paymentAlertsSaved = 0;
  let rawSourceOrderNumbersRecovered = 0;
  const matchedOrderNumbers = new Set();
  const mailboxMatches = new Map();
  const paymentAlertMailboxes = new Set();
  const mailboxFailuresDetail = [];
  const lifecycleSubjects = POKEMON_CENTER_LIVE_DISCOVERY_SUBJECTS;

  const worker = async account => {
    let client = null;
    let mailboxName = 'INBOX';
    try {
      // Credential construction belongs inside the per-mailbox boundary. Previously the first
      // broken OAuth/app-password row threw here before the try block, aborting all ~600 inboxes
      // and reporting a misleading zero selected/zero checked result.
      const auth = await imapAuthForAccount(supabase, account);
      client = createGuardedImapFlow({
        host:account.provider.host, port:account.provider.port, secure:account.provider.secure,
        auth, logger:false,
        connectionTimeout:30000, greetingTimeout:30000, socketTimeout:120000
      }, 'POKEMON GLOBAL IMAP');
      await client.connect();
      let boxes = [];
      try { boxes = await client.list(); } catch (_) {}
      mailboxName = boxes.find(box => box.specialUse === '\\All')?.path
        || boxes.find(box => lower(box.path) === 'inbox')?.path
        || 'INBOX';
      const lock = await client.getMailboxLock(mailboxName);
      try {
        mailboxesChecked++;
        // This intentionally ignores the normal last_seen_uid checkpoint. The entire purpose is
        // to recover older lifecycle messages that existed before the tracker archived them.
        let uids = [];
        try {
          uids = await client.search({
            since,
            or:lifecycleSubjects.map(subject => ({ subject }))
          }, { uid:true }) || [];
        } catch (combinedSearchError) {
          // Some older IMAP servers reject a multi-branch OR. Fall back to four small searches
          // inside this mailbox rather than failing the mailbox or the global job.
          if (debug.length < 240) debug.push(`Live mailbox ${account.email}: combined lifecycle SEARCH failed; using subject fallbacks (${combinedSearchError.message || combinedSearchError})`);
          const uidSet = new Set();
          for (const subject of lifecycleSubjects) {
            try {
              const hits = await client.search({ since, subject }, { uid:true }) || [];
              for (const uid of hits) uidSet.add(Number(uid));
            } catch (searchError) {
              if (debug.length < 240) debug.push(`Live mailbox ${account.email}: subject SEARCH failed subject=${JSON.stringify(subject)} (${searchError.message || searchError})`);
            }
          }
          uids = [...uidSet];
        }
        uids = [...new Set((uids || []).map(Number).filter(Number.isFinite).filter(uid => uid > 0))]
          .sort((a,b) => a-b)
          .slice(-500);
        messagesFound += uids.length;
        if (uids.length && debug.length < 240) debug.push(`Live mailbox ${account.email}: lifecycle_candidates=${uids.length}`);

        for (let offset = 0; offset < uids.length; offset += 50) {
          const uidRange = imapUidSet(uids.slice(offset, offset + 50));
          if (!uidRange) continue;
          for await (const msg of client.fetch(uidRange, { uid:true, source:true, envelope:true }, { uid:true })) {
            messagesProcessed++;
            try {
              const parsed = await simpleParser(msg.source);
              const text = readableEmailText(parsed);
              const store = detectStore(parsed.from?.text || '', parsed.subject || '', text);

              // Target and Pokemon Center payment warnings must be recoverable even if an older
              // UID checkpoint passed them before the alert feature was installed. Process them
              // before Pokemon Center's exact P-order lifecycle gate.
              if (isRetailerPaymentAlert(store, parsed.subject || '', text)) {
                paymentAlertsFound++;
                paymentAlertMailboxes.add(lower(account.email));
                const result = await saveParsedMessage(
                  supabase, account, parsed, msg.uid, adjustCredits, confirmPendingAmazonCheckout
                );
                if (result?.alert_saved) paymentAlertsSaved++;
                if (debug.length < 240) debug.push(
                  `Live retailer payment alert: store=${store} receiving_mailbox=${account.email} uid=${msg.uid} result=${result?.alert_saved ? 'SAVED' : `NOT_SAVED:${result?.reason || 'alert table unavailable'}`} subject=${JSON.stringify(clean(parsed.subject || '').slice(0,160))}`
                );
                continue;
              }
              if (store !== 'pokemoncenter') continue;

              const rawSource = Buffer.isBuffer(msg.source) ? msg.source.toString('utf8') : String(msg.source || '');
              const parsedRefs = extractOrderNumbers('pokemoncenter', parsed.subject || '', `${text}\n${String(parsed.html || '')}`)
                .map(normalizeOrderRef).filter(Boolean);
              const rawRefs = [...rawSource.matchAll(/\b(P\d{8,12})\b/gi)]
                .map(match => normalizeOrderRef(match[1])).filter(Boolean);
              const refs = [...new Set([...parsedRefs, ...rawRefs])];
              const matchedRef = refs.find(ref => targetRefs.has(ref));
              if (!matchedRef) continue;
              if (!parsedRefs.includes(matchedRef) && rawRefs.includes(matchedRef)) {
                rawSourceOrderNumbersRecovered++;
                if (debug.length < 240) debug.push(`Live Pokemon raw-source P-number recovered: order=${matchedRef} receiving_mailbox=${account.email} uid=${msg.uid}`);
              }
              parsed._pokemonCenterOrderNumber = matchedRef;
              messagesMatched++;
              matchedOrderNumbers.add(matchedRef);
              const status = detectStatus(parsed.subject || '', text);
              mailboxMatches.set(`${matchedRef}|${status}|${lower(account.email)}`, {
                order_number:matchedRef,
                event_type:status,
                receiving_mailbox:lower(account.email),
                subject:clean(parsed.subject || '').slice(0,180)
              });
              const result = await saveParsedMessage(
                supabase, account, parsed, msg.uid, adjustCredits, confirmPendingAmazonCheckout
              );
              if (result?.saved) messagesSaved++;
              if (debug.length < 240) debug.push(
                `Live Pokemon lifecycle: order=${matchedRef} status=${status} receiving_mailbox=${account.email} result=${result?.saved ? 'SAVED' : `IGNORED:${result?.reason || 'unknown'}`}`
              );
            } catch (messageError) {
              if (debug.length < 240) debug.push(`Live Pokemon message ERROR: mailbox=${account.email} uid=${msg.uid} ${messageError.message || messageError}`);
            }
          }
        }
      } finally {
        lock.release();
      }
    } catch (mailboxError) {
      mailboxFailures++;
      const errorText = describeImapError(mailboxError, mailboxName);
      mailboxFailuresDetail.push({ email:lower(account.email), error:errorText.slice(0,500) });
      if (debug.length < 240) debug.push(`Live Pokemon mailbox ERROR: mailbox=${account.email} ${errorText}`);
      console.warn(`[POKEMON GLOBAL IMAP] ${account.email}: ${errorText}`);
    } finally {
      if (client) try { await client.logout(); } catch (_) {}
    }
  };

  // Keep enough concurrency to make a website-wide repair practical without opening hundreds of
  // IMAP sockets at once. Counters are additive and each message write is idempotent by Message-ID.
  for (let i = 0; i < accounts.length; i += RECONCILE_IMAP_CONCURRENCY) {
    await Promise.all(accounts.slice(i, i + RECONCILE_IMAP_CONCURRENCY).map(worker));
  }

  return {
    mailboxes_selected:accounts.length,
    mailboxes_checked:mailboxesChecked,
    mailbox_failures:mailboxFailures,
    mailbox_failure_details:mailboxFailuresDetail.sort((a,b) => a.email.localeCompare(b.email)),
    selected_mailboxes:accounts.map(account => lower(account.email)).filter(Boolean).sort(),
    loader_diagnostics:loaderDiagnostics,
    messages_found:messagesFound,
    messages_processed:messagesProcessed,
    messages_matched:messagesMatched,
    messages_saved:messagesSaved,
    payment_alerts_found:paymentAlertsFound,
    payment_alerts_saved:paymentAlertsSaved,
    payment_alert_mailboxes:[...paymentAlertMailboxes].sort(),
    raw_source_order_numbers_recovered:rawSourceOrderNumbersRecovered,
    matched_order_numbers:[...matchedOrderNumbers].sort(),
    mailbox_matches:[...mailboxMatches.values()].sort((a,b) => a.order_number.localeCompare(b.order_number) || a.event_type.localeCompare(b.event_type)),
    since:since.toISOString(),
    debug
  };
}

async function replayPokemonCenterArchiveForOrder(
  supabase,
  order,
  adjustCredits = null,
  confirmPendingAmazonCheckout = null
) {
  // Pokemon Center can deliver a later queue entry to a completely different user's inbox. The
  // P-number is therefore the only ownership key here: search the website-wide archive for that
  // exact reference, then let saveParsedMessage() resolve the original webhook owner globally.
  const orderRef = normalizeOrderRef(order?.order_number);
  if (!/^P\d{6,}$/i.test(orderRef)) {
    return { metadata_scanned:0, candidates_found:0, messages_processed:0, messages_saved:0, receiving_mailboxes:[] };
  }
  const columns = 'id,user_id,mailbox_email,source_type,subject,from_text,to_text,cc_text,body_text,body_html,snippet,received_at,message_id,imap_uid,store,linked_order_id,email_type,order_number';
  const discovery = await fetchPokemonCenterArchiveCandidates(supabase, null, columns, [order]);
  let processed = 0;
  let saved = 0;
  const receivingMailboxes = new Set();
  for (const email of discovery.rows || []) {
    const archivedText = archivedRetailerReadableText(email);
    const refs = new Set([
      normalizeOrderRef(email.order_number),
      ...extractOrderNumbers('pokemoncenter', email.subject || '', `${archivedText}\n${String(email.body_html || '')}`)
        .map(normalizeOrderRef)
    ].filter(Boolean));
    if (!refs.has(orderRef)) continue;
    processed++;
    const receivingMailbox = lower(email.mailbox_email);
    if (receivingMailbox) receivingMailboxes.add(receivingMailbox);
    const account = {
      // This is the archive row's receiving owner, not the checkout owner. saveParsedMessage()
      // deliberately replaces it with the exact P-number's service-order owner before linking.
      user_id:email.user_id || order.user_id,
      archive_user_id:email.user_id || order.user_id,
      profile_id:null,
      email:receivingMailbox,
      provider:providerForEmail(receivingMailbox) || { name:'archive' },
      ingestion_source:email.source_type || 'pokemon_global_archive_find'
    };
    const parsed = {
      subject:email.subject || '',
      from:{ text:email.from_text || '' },
      to:{ text:email.to_text || '' },
      cc:{ text:email.cc_text || '' },
      text:archivedText,
      html:email.body_html || null,
      date:new Date(email.received_at || Date.now()),
      messageId:email.message_id,
      _pokemonCenterOrderNumber:clean(order.order_number).toUpperCase()
    };
    const result = await saveParsedMessage(
      supabase, account, parsed, email.imap_uid || 0, adjustCredits, confirmPendingAmazonCheckout
    );
    if (result?.saved) saved++;
  }
  return {
    metadata_scanned:discovery.metadata_scanned || 0,
    candidates_found:discovery.candidates_found || 0,
    messages_processed:processed,
    messages_saved:saved,
    receiving_mailboxes:[...receivingMailboxes].sort()
  };
}

async function findPokemonCenterOrderAcrossAllMailboxes(
  supabase,
  order,
  adjustCredits = null,
  confirmPendingAmazonCheckout = null
) {
  const orderNumber = clean(order?.order_number).toUpperCase();
  const orderRef = normalizeOrderRef(orderNumber);
  if (!/^P\d{6,}$/i.test(orderRef)) throw new Error('A valid Pokemon Center P-order number is required.');

  const loadedAccounts = await loadScanAccounts(supabase, null);
  const accountByEmail = new Map();
  for (const account of loadedAccounts || []) {
    const key = lower(account.email);
    if (!key) continue;
    const prior = accountByEmail.get(key);
    if (!prior || (prior.imported_account_id && !account.imported_account_id)) accountByEmail.set(key, account);
  }
  const accounts = [...accountByEmail.values()];
  const loaderDiagnostics = loadedAccounts.loaderDiagnostics || {};
  let mailboxesChecked = 0;
  let mailboxFailures = 0;
  let messagesFound = 0;
  let messagesProcessed = 0;
  let messagesMatched = 0;
  let messagesSaved = 0;
  let confirmationFound = false;
  const receivingMailboxes = new Set();
  const mailboxFailuresDetail = [];
  const mailboxMatches = new Map();

  const worker = async account => {
    let client = null;
    let activeFolder = 'INBOX';
    try {
      const auth = await imapAuthForAccount(supabase, account);
      client = createGuardedImapFlow({
        host:account.provider.host, port:account.provider.port, secure:account.provider.secure,
        auth, logger:false,
        connectionTimeout:30000, greetingTimeout:30000, socketTimeout:120000
      }, 'POKEMON EXACT GLOBAL IMAP');
      await client.connect();
      let boxes = [];
      try { boxes = await client.list(); } catch (_) {}
      const folders = historicalRepairMailboxNames(account, boxes);
      mailboxesChecked++;
      const processedKeys = new Set();

      for (const folder of folders) {
        activeFolder = folder;
        let lock = null;
        try {
          lock = await client.getMailboxLock(folder);
          const uidSet = new Set();
          // Do not use a date window here. The exact P-number is authoritative and some inboxes
          // receive the confirmation long after the webhook or move it into an archive folder.
          for (const criteria of [{ text:orderNumber }, { subject:orderNumber }]) {
            try {
              const hits = await client.search(criteria, { uid:true }) || [];
              for (const uid of hits) if (Number(uid) > 0) uidSet.add(Number(uid));
            } catch (_) {}
          }
          const uids = [...uidSet].sort((a,b) => a-b).slice(-100);
          messagesFound += uids.length;
          const fresh = uids.filter(uid => !processedKeys.has(`${lower(folder)}:${uid}`));
          for (const uid of fresh) processedKeys.add(`${lower(folder)}:${uid}`);
          const uidRange = imapUidSet(fresh);
          if (!uidRange) continue;
          for await (const msg of client.fetch(uidRange, { uid:true, source:true, envelope:true }, { uid:true })) {
            messagesProcessed++;
            try {
              const rawSource = Buffer.isBuffer(msg.source) ? msg.source.toString('utf8') : String(msg.source || '');
              const parsed = await parseMailboxMessage(msg.source);
              msg.source = null;
              const text = readableEmailText(parsed);
              const store = normalizeStoreKey(detectStore(parsed.from?.text || '', parsed.subject || '', text));
              const refs = new Set([
                ...extractOrderNumbers('pokemoncenter', parsed.subject || '', `${text}\n${String(parsed.html || '')}`),
                ...[...rawSource.matchAll(/\b(P\d{6,12})\b/gi)].map(match => match[1])
              ].map(normalizeOrderRef).filter(Boolean));
              if (store !== 'pokemoncenter' || !refs.has(orderRef)) continue;
              parsed._pokemonCenterOrderNumber = orderNumber;
              messagesMatched++;
              const receivingMailbox = lower(account.email);
              receivingMailboxes.add(receivingMailbox);
              const status = detectStatus(parsed.subject || '', text);
              const result = await saveParsedMessage(
                supabase, account, parsed, msg.uid, adjustCredits, confirmPendingAmazonCheckout
              );
              if (result?.saved) messagesSaved++;
              if (status === 'confirmed') {
                confirmationFound = !!result?.saved || await trackedOrderHasConfirmation(supabase, order.id);
              }
              mailboxMatches.set(`${orderRef}|${status}|${receivingMailbox}`, {
                order_number:orderNumber,
                event_type:status,
                receiving_mailbox:receivingMailbox,
                subject:clean(parsed.subject || '').slice(0,180),
                saved:!!result?.saved
              });
            } catch (messageError) {
              msg.source = null;
              console.warn(`[POKEMON EXACT GLOBAL IMAP] Parse/link failed ${account.email} folder=${folder} uid=${msg.uid}: ${messageError.message || messageError}`);
            }
          }
        } catch (folderError) {
          console.warn(`[POKEMON EXACT GLOBAL IMAP] Folder search failed ${account.email} ${folder}: ${folderError.message || folderError}`);
        } finally {
          if (lock) lock.release();
        }
        if (confirmationFound) break;
      }
    } catch (mailboxError) {
      mailboxFailures++;
      const errorText = describeImapError(mailboxError, activeFolder);
      mailboxFailuresDetail.push({ email:lower(account.email), error:errorText.slice(0,500) });
      console.warn(`[POKEMON EXACT GLOBAL IMAP] ${account.email}: ${errorText}`);
    } finally {
      if (client) await disposeImapClient(client);
    }
  };

  // Stop opening new batches once the exact confirmation has been found and linked. Every batch
  // remains bounded, while a no-match still proves that every connected physical mailbox ran.
  for (let index = 0; index < accounts.length && !confirmationFound; index += RECONCILE_IMAP_CONCURRENCY) {
    await Promise.all(accounts.slice(index, index + RECONCILE_IMAP_CONCURRENCY).map(worker));
    await releaseMailboxBatchMemory();
  }

  return {
    mailboxes_selected:accounts.length,
    mailboxes_checked:mailboxesChecked,
    mailbox_failures:mailboxFailures,
    mailbox_failure_details:mailboxFailuresDetail.sort((a,b) => a.email.localeCompare(b.email)),
    loader_diagnostics:loaderDiagnostics,
    messages_found:messagesFound,
    messages_processed:messagesProcessed,
    messages_matched:messagesMatched,
    messages_saved:messagesSaved,
    matched_order_numbers:messagesMatched ? [orderNumber] : [],
    receiving_mailboxes:[...receivingMailboxes].sort(),
    mailbox_matches:[...mailboxMatches.values()],
    confirmation_found:confirmationFound
  };
}

async function trackedOrderHasConfirmation(supabase, orderId) {
  const junction = await supabase.from('tracked_order_emails')
    .select('order_id').eq('order_id', orderId).eq('event_type','confirmed').limit(1);
  if (!junction.error && (junction.data || []).length) return true;
  const legacy = await supabase.from('email_messages')
    .select('id').eq('linked_order_id', orderId).eq('email_type','confirmed').limit(1);
  return !legacy.error && (legacy.data || []).length > 0;
}


function requestedPokemonCenterOrderNumbers(value) {
  const raw = Array.isArray(value) ? value.join(' ') : String(value || '');
  return [...new Set([...raw.matchAll(/\bP\d{8,12}\b/gi)].map(match => match[0].toUpperCase()))];
}

async function recoverPokemonCenterFromOneTimeMailbox(
  supabase,
  archiveUserId,
  mailboxEmail,
  mailboxPassword,
  requestedOrderNumbers,
  adjustCredits = null,
  confirmPendingAmazonCheckout = null
) {
  const email = lower(mailboxEmail);
  const provider = providerForEmail(email);
  const password = normalizeMailboxPassword(mailboxPassword, provider?.name);
  const orderNumbers = requestedPokemonCenterOrderNumbers(requestedOrderNumbers);
  if (!email || !email.includes('@') || !provider) throw new Error('Enter a supported Gmail, Outlook, Hotmail, or Yahoo mailbox address.');
  if (!password) throw new Error('Enter the mailbox app password.');
  if (!orderNumbers.length) throw new Error('Enter at least one Pokemon Center P-order number.');
  if (orderNumbers.length > 10) throw new Error('A one-time recovery can search at most 10 Pokemon Center orders.');

  // Refuse arbitrary inbox scraping. Each requested P-number must already resolve to an exact
  // Pokemon Center webhook/service order on this platform before the mailbox can be searched.
  const platformOrderNumbers = [];
  const missingPlatformOrders = [];
  for (const orderNumber of orderNumbers) {
    const source = await findPokemonCenterServiceOrderGlobally(supabase, orderNumber);
    if (source?.id) platformOrderNumbers.push(orderNumber);
    else missingPlatformOrders.push(orderNumber);
  }
  if (!platformOrderNumbers.length) throw new Error('None of those P-order numbers belongs to a Pokemon Center checkout recorded by this website.');
  const platformRefs = new Set(platformOrderNumbers.map(normalizeOrderRef));

  // This account object exists only for this function call. It is deliberately never passed to
  // loadScanAccounts(), upsertScanState(), imported_mail_accounts, or a profile credential table.
  const account = {
    user_id: archiveUserId,
    archive_user_id: archiveUserId,
    profile_id: null,
    email,
    password,
    provider,
    ingestion_source: 'pokemon_one_time_imap'
  };
  const client = createGuardedImapFlow({
    host:provider.host, port:provider.port, secure:provider.secure,
    auth:{ user:email, pass:password }, logger:false,
    connectionTimeout:30000, greetingTimeout:30000, socketTimeout:120000
  }, 'POKEMON ONE-TIME IMAP');
  let mailboxName = 'INBOX';
  let messagesFound = 0;
  let messagesProcessed = 0;
  let messagesSaved = 0;
  const matched = new Map();
  try {
    await client.connect();
    let boxes = [];
    try { boxes = await client.list(); } catch (_) {}
    mailboxName = boxes.find(box => box.specialUse === '\\All')?.path
      || boxes.find(box => lower(box.path) === 'inbox')?.path
      || 'INBOX';
    const lock = await client.getMailboxLock(mailboxName);
    try {
      const uidSet = new Set();
      for (const orderNumber of platformOrderNumbers) {
        const uids = await client.search({ text:orderNumber }, { uid:true }) || [];
        for (const uid of uids) if (Number(uid) > 0) uidSet.add(Number(uid));
      }
      const uids = [...uidSet].sort((a,b) => a-b).slice(-100);
      messagesFound = uids.length;
      for (let offset = 0; offset < uids.length; offset += 25) {
        const uidRange = imapUidSet(uids.slice(offset, offset + 25));
        if (!uidRange) continue;
        for await (const msg of client.fetch(uidRange, { uid:true, source:true, envelope:true }, { uid:true })) {
          messagesProcessed++;
          const parsed = await simpleParser(msg.source);
          const text = readableEmailText(parsed);
          const rawSource = Buffer.isBuffer(msg.source) ? msg.source.toString('utf8') : String(msg.source || '');
          const refs = [...new Set([
            ...extractOrderNumbers('pokemoncenter', parsed.subject || '', `${text}\n${String(parsed.html || '')}`),
            ...[...rawSource.matchAll(/\b(P\d{8,12})\b/gi)].map(value => value[1])
          ].map(normalizeOrderRef).filter(Boolean))];
          const matchedRef = refs.find(ref => platformRefs.has(ref));
          const store = detectStore(parsed.from?.text || '', parsed.subject || '', text);
          if (store !== 'pokemoncenter' || !matchedRef) continue;
          parsed._pokemonCenterOrderNumber = matchedRef;
          const result = await saveParsedMessage(
            supabase, account, parsed, msg.uid, adjustCredits, confirmPendingAmazonCheckout
          );
          if (result?.saved) messagesSaved++;
          const status = detectStatus(parsed.subject || '', text);
          matched.set(`${matchedRef}|${status}`, {
            order_number:matchedRef,
            event_type:status,
            subject:clean(parsed.subject || '').slice(0,180),
            receiving_mailbox:email,
            saved:!!result?.saved,
            result:result?.saved ? 'linked' : (result?.reason || 'already_archived')
          });
        }
      }
    } finally {
      lock.release();
    }
  } catch (error) {
    throw new Error(`One-time mailbox search failed: ${describeImapError(error, mailboxName)}`);
  } finally {
    try { await client.logout(); } catch (_) {}
  }

  const matchedEvents = [...matched.values()].sort((a,b) =>
    a.order_number.localeCompare(b.order_number) || a.event_type.localeCompare(b.event_type)
  );
  const matchedOrderNumbers = [...new Set(matchedEvents.map(item => item.order_number))].sort();
  return {
    mailbox:email,
    requested_order_numbers:orderNumbers,
    platform_order_numbers:platformOrderNumbers,
    missing_platform_orders:missingPlatformOrders,
    messages_found:messagesFound,
    messages_processed:messagesProcessed,
    messages_saved:messagesSaved,
    matched_order_numbers:matchedOrderNumbers,
    not_found:platformOrderNumbers.filter(orderNumber => !matchedOrderNumbers.includes(orderNumber)),
    matched_events:matchedEvents,
    credential_saved:false
  };
}


async function linkedTrackedOrderIds(supabase, orderIds = []) {
  const ids = [...new Set((orderIds || []).filter(Boolean))];
  const linked = new Set();
  if (!ids.length) return linked;
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    try {
      const r = await supabase.from('tracked_order_emails').select('order_id').in('order_id', chunk);
      if (!r.error) for (const row of r.data || []) if (row.order_id) linked.add(String(row.order_id));
    } catch (_) {}
    try {
      const r = await supabase.from('email_messages').select('linked_order_id').in('linked_order_id', chunk);
      if (!r.error) for (const row of r.data || []) if (row.linked_order_id) linked.add(String(row.linked_order_id));
    } catch (_) {}
  }
  return linked;
}

async function targetOrdersMissingConfirmation(supabase, userId = null, limit = 100) {
  const rows = await fetchAllSupabaseRows(() => {
    let query = supabase.from('tracked_orders')
      .select('id,user_id,source_order_id,profile_id,source_email,store,order_number,order_date,status,total,reconciliation_status')
      .eq('store','target')
      .not('order_number','is',null)
      .order('order_date',{ascending:false});
    if (userId) query = query.eq('user_id', userId);
    return query;
  }, 500);
  if (!rows.length) return [];

  const confirmed = new Set();
  const ids = rows.map(row => row.id).filter(Boolean);
  for (let i = 0; i < ids.length; i += 100) {
    const result = await supabase.from('tracked_order_emails')
      .select('order_id')
      .eq('event_type','confirmed')
      .in('order_id', ids.slice(i, i + 100));
    if (!result.error) for (const row of result.data || []) if (row.order_id) confirmed.add(String(row.order_id));
  }

  const max = Math.max(1, Math.min(500, Number(limit || 100)));
  return rows.filter(order => {
    const missingConfirmation = !confirmed.has(String(order.id));
    const waitingOrZero = lower(order.status) === 'waiting_confirmation' || Number(order.total || 0) <= 0;
    return missingConfirmation && waitingOrZero;
  }).slice(0, max);
}

function targetLifecycleNeedsRepair(order = {}, eventTypes = []) {
  const status = lower(order.status || '');
  const events = (eventTypes || []).map(lower).filter(Boolean);
  const confirmed = events.filter(event => event === 'confirmed').length;
  const shipped = events.filter(event => event === 'shipped').length;
  const delivered = events.filter(event => event === 'delivered').length;

  // This is deliberately Target-only. A Target order normally produces four useful messages:
  // confirmation, label/shipping, arriving-today/out-for-delivery, and delivered. Revisit every
  // non-final order so a message that arrived after the last UID checkpoint can advance it. Also
  // revisit delivered cards with a thin history, which is the specific "delivered but only two
  // emails" failure this repair path is intended to backfill.
  // A linked cancellation/refund is authoritative lifecycle evidence. If the card is still blue,
  // its projection/refund step was interrupted and must be replayed even when the timeline already
  // contains four or more messages.
  if (events.some(event => event === 'canceled' || event === 'refunded') && !['canceled','refunded'].includes(status)) return true;
  if (status === 'waiting_confirmation') return true;
  if (['confirmed','processing'].includes(status)) return confirmed < 1 || events.length < 4;
  if (status === 'shipped') return confirmed < 1 || shipped < 2 || events.length < 4;
  if (status === 'delivered') return confirmed < 1 || shipped < 2 || delivered < 1 || events.length < 4;
  return false;
}

async function targetOrdersNeedingLifecycleRepair(supabase, userId = null, limit = 250) {
  const rows = await fetchAllSupabaseRows(() => {
    let query = supabase.from('tracked_orders')
      .select('id,user_id,source_order_id,profile_id,source_email,store,order_number,order_date,status,total,reconciliation_status')
      .eq('store','target')
      .not('order_number','is',null)
      .order('order_date',{ascending:false});
    if (userId) query = query.eq('user_id', userId);
    return query;
  }, 500);
  if (!rows.length) return [];

  const eventsByOrder = new Map(rows.map(order => [String(order.id), []]));
  const ids = rows.map(order => order.id).filter(Boolean);
  for (let i = 0; i < ids.length; i += 100) {
    const result = await supabase.from('tracked_order_emails')
      .select('order_id,event_type')
      .in('order_id', ids.slice(i, i + 100));
    if (result.error) throw result.error;
    for (const event of result.data || []) {
      const key = String(event.order_id || '');
      if (eventsByOrder.has(key)) eventsByOrder.get(key).push(event.event_type);
    }
  }

  const max = Math.max(1, Math.min(500, Number(limit || 250)));
  return rows.filter(order => targetLifecycleNeedsRepair(order, eventsByOrder.get(String(order.id)) || []))
    .slice(0, max);
}

async function runCheckpointedTargetRepair(
  supabase,
  userId,
  orders,
  reconcileJob,
  adjustCredits,
  confirmPendingAmazonCheckout,
  emailWorkToken
) {
  const targetGroups = new Map();
  for (const order of orders || []) {
    const key = targetRepairMailboxKey(order);
    if (!targetGroups.has(key)) targetGroups.set(key, []);
    targetGroups.get(key).push(order);
  }
  const checkpointResults = reconcileJob.target_checkpoint?.results_by_key || {};
  const attemptedIds = new Set();
  const summary = {
    checked_orders:0, matched_messages:0, repaired_orders:0, mailbox_failures:0,
    candidates:(orders || []).length, mailboxes_total:targetGroups.size,
    mailboxes_completed:0, mailboxes_resumed:0, details:[]
  };
  const merge = (result = {}, resumed = false) => {
    summary.checked_orders += Number(result.checked_orders || 0);
    summary.matched_messages += Number(result.matched_messages || 0);
    summary.repaired_orders += Number(result.repaired_orders || 0);
    summary.mailbox_failures += Number(result.mailbox_failures || 0);
    summary.mailboxes_completed++;
    if (resumed) summary.mailboxes_resumed++;
    if (!resumed && Array.isArray(result.details) && summary.details.length < 80) {
      summary.details.push(...result.details.slice(0, 80 - summary.details.length));
    }
  };

  let mailboxIndex = 0;
  for (const [checkpointKey, mailboxOrders] of targetGroups.entries()) {
    mailboxIndex++;
    for (const order of mailboxOrders) attemptedIds.add(String(order.id));
    if (checkpointResults[checkpointKey]) {
      merge(checkpointResults[checkpointKey], true);
      continue;
    }
    updateRetailerReconcileJob(
      reconcileJob,
      'target_lifecycle_repair',
      4,
      `Target exact-order repair · mailbox ${mailboxIndex} of ${targetGroups.size} · ${lower(mailboxOrders[0]?.source_email) || 'linked profile mailbox'}…`
    );
    const result = await runHistoricalOrderEmailRepair(
      supabase,
      userId,
      adjustCredits,
      confirmPendingAmazonCheckout,
      {
        maxOrders:Math.max(1, mailboxOrders.length),
        forceLinked:true,
        onlyStore:'target',
        priorityOrderIds:mailboxOrders.map(order => String(order.id)),
        emailWorkToken,
        waitForEmailWork:true
      }
    );
    merge(result, false);
    checkpointResults[checkpointKey] = {
      mailbox:lower(mailboxOrders[0]?.source_email),
      order_ids:mailboxOrders.map(order => String(order.id)),
      checked_orders:Number(result.checked_orders || 0),
      matched_messages:Number(result.matched_messages || 0),
      repaired_orders:Number(result.repaired_orders || 0),
      mailbox_failures:Number(result.mailbox_failures || 0),
      skipped:Boolean(result.skipped),
      reason:clean(result.reason || ''),
      completed_at:new Date().toISOString()
    };
    reconcileJob.target_checkpoint = {
      ...(reconcileJob.target_checkpoint || {}),
      completed_count:Object.keys(checkpointResults).length,
      total_mailboxes:targetGroups.size,
      results_by_key:checkpointResults,
      updated_at:new Date().toISOString(),
      repair_complete:false
    };
    // This write is intentionally inside the mailbox loop. If Render restarts after mailbox 151,
    // the next run starts at 152 instead of reconnecting to the first Target account.
    await persistRetailerReconcileJob(supabase, userId, reconcileJob);
    await releaseMailboxBatchMemory();
  }

  reconcileJob.target_checkpoint = {
    ...(reconcileJob.target_checkpoint || {}),
    completed_count:Object.keys(checkpointResults).length,
    total_mailboxes:targetGroups.size,
    results_by_key:checkpointResults,
    updated_at:new Date().toISOString(),
    repair_complete:true
  };
  await persistRetailerReconcileJob(supabase, userId, reconcileJob);
  return { result:summary, attemptedIds };
}

async function amazonOrdersMissingConfirmation(supabase, userId = null, limit = 100) {
  const rows = await fetchAllSupabaseRows(() => {
    let query = supabase.from('tracked_orders')
      .select('id,user_id,source_order_id,profile_id,source_email,store,order_number,order_date,status,total,receipt_html,receipt_text,raw_subject')
      .eq('store','amazon')
      .not('order_number','is',null)
      .order('order_date',{ascending:false});
    if (userId) query = query.eq('user_id', userId);
    return query;
  }, 500);
  if (!rows.length) return [];

  const confirmed = new Set(rows.filter(hasLegacyConfirmationReceipt).map(row => String(row.id)));
  const pendingVerificationSources = new Set();
  const ids = rows.map(row => row.id).filter(Boolean);
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    try {
      const junction = await supabase.from('tracked_order_emails')
        .select('order_id').eq('event_type','confirmed').in('order_id', chunk);
      if (!junction.error) for (const row of junction.data || []) if (row.order_id) confirmed.add(String(row.order_id));
    } catch (_) {}
    // Older installations may only have the legacy direct link. Include it so a completed order
    // is not repeatedly searched after the many-to-many migration is installed.
    try {
      const legacy = await supabase.from('email_messages')
        .select('linked_order_id').eq('email_type','confirmed').in('linked_order_id', chunk);
      if (!legacy.error) for (const row of legacy.data || []) if (row.linked_order_id) confirmed.add(String(row.linked_order_id));
    } catch (_) {}
  }

  // Repair older exact-number confirmations too. Before this update those messages could be linked
  // to the tracker while the source checkout remained pending_email_verification, so the card no
  // longer showed a Find button even though credits and the Discord success were never finalized.
  const sourceIds = [...new Set(rows.map(row => clean(row.source_order_id)).filter(Boolean))];
  for (let i = 0; i < sourceIds.length; i += 100) {
    try {
      const sources = await supabase.from('orders').select('id,status,credits_charged,metadata').in('id', sourceIds.slice(i,i+100));
      if (sources.error) continue;
      for (const source of sources.data || []) {
        const metadata = source.metadata || {};
        const stillPending = source.status === 'pending_email_verification' ||
          (metadata.email_verification_required === true && !metadata.email_verified_at && Number(source.credits_charged || 0) <= 0);
        if (stillPending) pendingVerificationSources.add(String(source.id));
      }
    } catch (_) {}
  }

  const max = Math.max(1, Math.min(500, Number(limit || 100)));
  return rows.filter(order => !confirmed.has(String(order.id)) || pendingVerificationSources.has(String(order.source_order_id))).slice(0, max);
}

async function walmartOrdersNeedingRepair(supabase, userId = null, limit = 250) {
  const rows = await fetchAllSupabaseRows(() => {
    let query = supabase.from('tracked_orders')
      .select('id,user_id,source_order_id,profile_id,source_email,store,order_number,order_date,status,total,reconciliation_status')
      .eq('store','walmart')
      .not('order_number','is',null)
      .order('order_date',{ascending:false});
    if (userId) query = query.eq('user_id', userId);
    return query;
  }, 500);
  const max = Math.max(1, Math.min(500, Number(limit || 250)));
  return rows.filter(order => {
    const status = lower(order.status);
    // Completed cancellations/refunds are not tax purchases and should not displace the reported
    // waiting/fulfilled orders from the bounded live-repair queue merely because their total is $0.
    if (['canceled','refunded'].includes(status)) return false;
    return status === 'waiting_confirmation' || Number(order.total || 0) <= 0;
  }).slice(0, max);
}

async function reconcileHistoricalOrderProfileIdentity(supabase, rows = []) {
  const sourceIds = [...new Set((rows || []).map(r => r.source_order_id).filter(Boolean))];
  if (!sourceIds.length) return { corrected: 0, unlinked: 0 };
  const sourceMap = new Map();
  for (let i = 0; i < sourceIds.length; i += 100) {
    const r = await supabase.from('orders').select('id,user_id,site,source,metadata,raw_payload').in('id', sourceIds.slice(i, i + 100));
    if (!r.error) for (const source of r.data || []) sourceMap.set(String(source.id), source);
  }
  const indexes = new Map();
  let corrected = 0, unlinked = 0;
  for (const order of rows || []) {
    const store = normalizeStoreKey(order.store || '');
    if (store === 'supreme') continue;
    const source = sourceMap.get(String(order.source_order_id || ''));
    if (!source) continue;
    if (store === 'costco' && lower(source.metadata?.checkout_account_email).includes('@')) continue;
    // Keep an established retailer match for ordinary webhooks, but still repair historical
    // Discord rows because their captured Account field is stronger than a prior profile-name guess.
    if (['matched','probable'].includes(lower(order.reconciliation_status)) && !historicalDiscordCheckoutEmail(source)) continue;
    const uid = String(order.user_id || source.user_id || '');
    if (!uid) continue;
    if (!indexes.has(uid)) indexes.set(uid, await buildProfileMailboxIndex(supabase, uid));
    // A historical Discord embed's Account field is direct checkout evidence. Profile names are
    // not unique and can later be renamed, so they must never replace that captured email. This
    // also repairs rows that an older identity pass incorrectly moved to another profile mailbox.
    const discordIdentity = resolveHistoricalDiscordMailboxIdentity(source, indexes.get(uid));
    const identity = discordIdentity || resolveExactProfileMailbox(source, indexes.get(uid));
    if (!identity?.email) continue;
    const currentEmail = lower(order.source_email);
    const currentProfileId = String(order.profile_id || '');
    if (currentEmail !== lower(identity.email) || currentProfileId !== String(identity.profile_id || '')) {
      const patch = { source_email: lower(identity.email), profile_id: identity.profile_id || order.profile_id || null, updated_at: new Date().toISOString() };
      const upd = await supabase.from('tracked_orders').update(patch).eq('id', order.id);
      if (!upd.error) {
        order.source_email = patch.source_email;
        order.profile_id = patch.profile_id;
        corrected++;
      }
    }
    // Preserve cross-mailbox Pokemon Center events. Ownership still comes from the webhook
    // profile; exact P-number links are allowed to point at any physical receiving inbox.
    if (store !== 'pokemoncenter') {
      unlinked += await removeMismatchedOrderEmailLinks(supabase, order.id, identity.email);
    }
  }
  return { corrected, unlinked };
}

function costcoMessageForOrder({ from, subject, text, html }, ref) {
  if (!retailerSender(from,'costco')) return false;
  const refs = retailerOrderNumbers('costco',subject,text,html);
  return refs.length === 1 && refs[0] === ref;
}

async function replayCostcoArchiveForOrder(supabase, order, adjustCredits, confirmPendingAmazonCheckout, shouldContinue) {
  const result = { found:0, processed:0, saved:0, errors:[], mailbox:lower(order.source_email) };
  const ref = clean(order.order_number);
  if (!order.source_order_id || !/^\d{8,20}$/.test(ref) || shouldContinue?.() === false) return result;
  const sourceResult = await supabase.from('orders').select('id,user_id,site,metadata').eq('id',order.source_order_id)
    .eq('user_id',order.user_id).maybeSingle();
  if (sourceResult.error) throw sourceResult.error;
  const source = sourceResult.data;
  if (!source || isOrderTrackerDeleted(source) || normalizeStoreKey(source.site || source.metadata?.site) !== 'costco') return result;
  const mailbox = lower(source.metadata?.checkout_account_email || result.mailbox);
  result.mailbox = mailbox;
  if (!mailbox.includes('@') || mailbox === 'waiting-for-imap@local') return result;
  const query = (indexed) => supabase.from('email_messages')
    .select('id,user_id,mailbox_email,from_text,to_text,cc_text,subject,body_text,body_html,received_at,message_id,imap_uid,source_type,linked_order_id')
    .eq('user_id',order.user_id).eq('mailbox_email',mailbox)
    .or(`order_number.eq.${ref},subject.ilike.%${ref}%${indexed ? `,order_ref_keys.cs.{costco:${ref}}` : ''}`)
    .order('received_at',{ ascending:true }).limit(30);
  let archived = await query(true);
  if (archived.error && /order_ref_keys|schema cache/i.test(archived.error.message || '')) archived = await query(false);
  if (archived.error) throw archived.error;
  for (const row of archived.data || []) {
    if (shouldContinue?.() === false) break;
    if (row.linked_order_id && String(row.linked_order_id) !== String(order.id)) continue;
    const parsed = {
      messageId:row.message_id, subject:row.subject, date:new Date(row.received_at),
      from:{text:row.from_text}, to:{text:row.to_text}, cc:{text:row.cc_text},
      text:row.body_text || '', html:row.body_html || ''
    };
    if (!costcoMessageForOrder({
      from:row.from_text, subject:row.subject, text:readableEmailText(parsed,'costco'), html:parsed.html
    },ref)) continue;
    result.found++;
    try {
      const saved = await saveParsedMessage(supabase, {
        user_id:order.user_id, archive_user_id:row.user_id, profile_id:order.profile_id, email:mailbox,
        ingestion_source:row.source_type || 'costco_archive_replay'
      }, parsed,row.imap_uid || 0,adjustCredits,confirmPendingAmazonCheckout,{
        ...row,store:'costco',_exactArchiveOrder:{...order,checkout_mailbox:mailbox}
      });
      result.processed++;
      if (saved?.saved) result.saved++;
    } catch (error) {
      result.errors.push(clean(error.message || error).slice(0,500));
    }
  }
  return result;
}

async function repairHistoricalOrderEmails(supabase, userId = null, adjustCredits = null, confirmPendingAmazonCheckout = null, options = {}) {
  const maxOrders = Math.max(1, Math.min(500, Number(options.maxOrders || 20)));
  const onlyStore = normalizeStoreKey(options.onlyStore || '');
  const priorityIds = [...new Set((options.priorityOrderIds || []).map(String).filter(Boolean))];
  const rowsById = new Map();

  // Always load explicitly damaged/linked orders first, even when they are months old. The old
  // implementation only inspected the newest 100 candidates, so an older broken Target order
  // could be reported as "reconciled" without ever being fetched from its OAuth/IMAP mailbox.
  for (let i = 0; i < priorityIds.length; i += 100) {
    let pq = supabase.from('tracked_orders')
      .select('id,user_id,source_order_id,profile_id,source_email,store,order_number,order_date,status,reconciliation_status')
      .in('id', priorityIds.slice(i, i + 100));
    if (userId) pq = pq.eq('user_id', userId);
    const pr = await pq;
    if (pr.error) throw pr.error;
    for (const row of pr.data || []) rowsById.set(String(row.id), row);
  }

  // Rotate through the oldest unresolved rows as well as the newest orders below. Without this
  // window, scheduled repair always revisits recent website checkouts and historical Discord
  // imports from January/February can remain outside the candidate limit forever.
  if (!priorityIds.length) {
    const windowSize = Math.max(maxOrders * 8, 100);
    const loadHistoricalWindow = async (start) => {
      let historicalQuery = supabase.from('tracked_orders')
        .select('id,user_id,source_order_id,profile_id,source_email,store,order_number,order_date,status,reconciliation_status')
        .eq('status','waiting_confirmation')
        .not('order_number','is',null)
        .order('order_date',{ascending:true})
        .range(start, start + windowSize - 1);
      if (userId) historicalQuery = historicalQuery.eq('user_id', userId);
      return historicalQuery;
    };
    let historical = await loadHistoricalWindow(historicalRepairCandidateCursor);
    if (historical.error) throw historical.error;
    if (!(historical.data || []).length && historicalRepairCandidateCursor > 0) {
      historicalRepairCandidateCursor = 0;
      historical = await loadHistoricalWindow(0);
      if (historical.error) throw historical.error;
    }
    for (const row of historical.data || []) rowsById.set(String(row.id), row);
    historicalRepairCandidateCursor = (historical.data || []).length < windowSize
      ? 0
      : historicalRepairCandidateCursor + windowSize;
  }

  let q = supabase.from('tracked_orders')
    .select('id,user_id,source_order_id,profile_id,source_email,store,order_number,order_date,status,reconciliation_status')
    .not('order_number','is',null)
    .order('order_date',{ascending:false})
    .limit(Math.max(maxOrders * 8, 100));
  if (userId) q = q.eq('user_id', userId);
  const recent = await q;
  if (recent.error) throw recent.error;
  for (const row of recent.data || []) if (!rowsById.has(String(row.id))) rowsById.set(String(row.id), row);
  const rows = [...rowsById.values()];

  // Legacy bot/Astral webhooks frequently carried only a Profile name. Re-resolve that
  // profile inside the already-known website user before deciding which mailbox to search.
  // This prevents a historical order from being searched in another profile's mailbox.
  const identityRepair = await reconcileHistoricalOrderProfileIdentity(supabase, rows || []);

  const validRows = (rows || []).filter(order => {
    const email = lower(order.source_email);
    return (!onlyStore || normalizeStoreKey(order.store || '') === onlyStore) &&
      email && email !== 'waiting-for-imap@local' && email.includes('@') && clean(order.order_number);
  });
  const linked = await linkedTrackedOrderIds(supabase, validRows.map(order => order.id));
  // Normally historical repair only touches orders with no linked mail. Manual retailer
  // reconciliation can force a source re-fetch for already-linked orders whose AYCD copy was
  // truncated to an invisible Target preheader before HTML parsing was fixed.
  const eligible = options.forceLinked ? validRows : validRows.filter(order => !linked.has(String(order.id)));
  const prioritySet = new Set(priorityIds);
  const candidates = [
    ...eligible.filter(order => prioritySet.has(String(order.id))),
    ...eligible.filter(order => !prioritySet.has(String(order.id)))
  ].slice(0, maxOrders);
  if (!candidates.length) return { checked_orders:0, matched_messages:0, repaired_orders:0, identity_corrected:identityRepair.corrected, wrong_links_removed:identityRepair.unlinked, skipped:true };

  let checkedOrders = 0, matchedMessages = 0, repairedOrders = 0, mailboxFailures = 0;
  const repairedOrderIds = new Set();
  const archiveReplayByOrder = new Map();
  let walmartArchiveDiscovery = { rows:[], metadata_scanned:0, candidates_found:0 };

  // Replay exact historical Walmart messages from the durable archive before requiring a live
  // mailbox connection. This is essential for Discord imports: the email was often archived
  // months before the corresponding tracked order existed, so it could not have been linked then.
  const walmartCandidates = candidates.filter(order => normalizeStoreKey(order.store || '') === 'walmart');
  if (walmartCandidates.length && userId) {
    const archiveColumns = 'id,user_id,mailbox_email,source_type,subject,from_text,to_text,cc_text,body_text,body_html,snippet,received_at,message_id,imap_uid,store,linked_order_id,email_type,order_number';
    try {
      walmartArchiveDiscovery = await fetchWalmartArchiveCandidatesForOrders(
        supabase, userId, walmartCandidates, archiveColumns, Math.max(300, walmartCandidates.length * 12)
      );
      for (const email of walmartArchiveDiscovery.rows || []) {
        const target = walmartCandidates.find(order => walmartArchiveRowMatchesTrackedOrder(email, order));
        if (!target) continue;
        const replay = archiveReplayByOrder.get(String(target.id)) || { found:0, processed:0, saved:0, errors:[] };
        replay.found++;
        try {
          const archivedText = archivedRetailerReadableText(email);
          const account = {
            user_id:target.user_id,
            archive_user_id:email.user_id || target.user_id,
            profile_id:target.profile_id || null,
            email:lower(email.mailbox_email || target.source_email),
            provider:providerForEmail(email.mailbox_email || target.source_email) || { name:'archive' },
            ingestion_source:email.source_type || 'walmart_targeted_archive_replay'
          };
          const parsed = {
            subject:email.subject || '', from:{ text:email.from_text || '' }, to:{ text:email.to_text || '' },
            cc:{ text:email.cc_text || '' }, text:archivedText, html:email.body_html || null,
            date:new Date(email.received_at || Date.now()), messageId:email.message_id
          };
          const result = await saveParsedMessage(supabase, account, parsed, email.imap_uid || 0, adjustCredits, confirmPendingAmazonCheckout);
          replay.processed++;
          if (result?.saved) {
            replay.saved++;
            matchedMessages++;
            repairedOrderIds.add(String(target.id));
          }
        } catch (error) {
          replay.errors.push(clean(error.message || error).slice(0,500));
          console.warn(`[WALMART ARCHIVE REPLAY] ${target.order_number}: ${error.message || error}`);
        }
        archiveReplayByOrder.set(String(target.id), replay);
      }
    } catch (error) {
      walmartArchiveDiscovery.error = clean(error.message || error).slice(0,500);
      console.warn('[WALMART TARGETED ARCHIVE DISCOVERY]', error.message || error);
    }
  }

  for (const order of candidates.filter(row=>normalizeStoreKey(row.store) === 'costco').slice(0,20)) {
    if (options.shouldContinue?.() === false) break;
    try {
      const replay = await replayCostcoArchiveForOrder(supabase,order,adjustCredits,confirmPendingAmazonCheckout,options.shouldContinue);
      archiveReplayByOrder.set(String(order.id),replay);
      if (replay.saved) {
        matchedMessages += replay.saved;
        repairedOrderIds.add(String(order.id));
      }
    } catch (error) {
      archiveReplayByOrder.set(String(order.id),{ found:0,processed:0,saved:0,errors:[clean(error.message || error).slice(0,500)] });
    }
  }
  const accounts = await loadScanAccounts(supabase, userId);
  const accountMap = new Map(accounts.map(account => [`${account.user_id}:${lower(account.email)}`, account]));
  const profileAccountMap = new Map();
  for (const account of accounts) {
    if (!account.profile_id) continue;
    const key = `${account.user_id}:${account.profile_id}`;
    // Prefer Profile Builder IMAP/app-password rows over imported AYCD OAuth rows when both exist.
    const existing = profileAccountMap.get(key);
    if (!existing || (existing.imported_account_id && !account.imported_account_id)) profileAccountMap.set(key, account);
  }
  const resolveRepairAccount = (order) => {
    if (normalizeStoreKey(order.store) === 'costco') {
      const mailbox = archiveReplayByOrder.get(String(order.id))?.mailbox || order.source_email;
      return accountMap.get(`${order.user_id}:${lower(mailbox)}`) || null;
    }
    const exact = accountMap.get(`${order.user_id}:${lower(order.source_email)}`);
    if (exact) return exact;
    if (order.profile_id) return profileAccountMap.get(`${order.user_id}:${order.profile_id}`) || null;
    return null;
  };
  const byMailbox = new Map();
  for (const order of candidates) {
    const account = resolveRepairAccount(order);
    if (!account) continue;
    const key = `${account.user_id}:${lower(account.email)}`;
    if (!byMailbox.has(key)) byMailbox.set(key, { account, orders:[] });
    byMailbox.get(key).orders.push(order);
  }

  const details = [];
  // Report orders that could not even be mapped to a connected OAuth2/IMAP mailbox. This makes
  // a bad profile/mailbox association visible instead of looking like a parser failure.
  for (const order of candidates) {
    const account = resolveRepairAccount(order);
    if (!account) {
      checkedOrders++;
      const replay = archiveReplayByOrder.get(String(order.id));
      details.push({
        tracked_order_id: order.id, order_number: clean(order.order_number), mailbox: replay?.mailbox || lower(order.source_email),
        store: lower(order.store), profile_id: order.profile_id || null,
        result: replay?.saved ? 'archive_mime_processed' : 'mailbox_not_connected',
        messages_found: replay?.found || 0, messages_processed: replay?.processed || 0,
        saved_messages: replay?.saved || 0, archive_errors:replay?.errors || []
      });
    }
  }
  let mailboxesSinceMemoryRelease = 0;
  for (const { account, orders } of byMailbox.values()) {
    if (options.shouldContinue?.() === false) break;
    let client = null;
    try {
      const microsoftBackoffMs = microsoftBackoffRemainingMs(account);
      if (microsoftBackoffMs > 0) {
        mailboxFailures++;
        for (const order of orders) {
          checkedOrders++;
          const replay = archiveReplayByOrder.get(String(order.id));
          details.push({
            tracked_order_id:order.id, order_number:clean(order.order_number), mailbox:lower(account.email),
            store:lower(order.store), profile_id:account.profile_id || order.profile_id || null,
            result:replay?.saved ? 'archive_mime_processed' : 'microsoft_rate_limited_backoff',
            messages_found:replay?.found || 0, messages_processed:replay?.processed || 0,
            saved_messages:replay?.saved || 0, retry_after_ms:microsoftBackoffMs
          });
        }
        continue;
      }
      const auth = await imapAuthForAccount(supabase,account);
      if (options.shouldContinue?.() === false) break;
      client = createGuardedImapFlow({
        host:account.provider.host, port:account.provider.port, secure:account.provider.secure,
        auth, logger:false,
        connectionTimeout:30000, greetingTimeout:30000, socketTimeout:120000
      });
      console.log(`[ORDER REPAIR] START ${account.email} for ${orders.length} historical order(s)`);
      await client.connect();
      if (options.shouldContinue?.() === false) break;
      let boxes=[]; try { boxes=await client.list(); } catch (_) {}
      const mailboxNames = historicalRepairMailboxNames(account, boxes);
      const processedMessageKeys = new Set();
      for (const order of orders) {
        if (options.shouldContinue?.() === false) break;
        checkedOrders++;
        const orderNumber = clean(order.order_number);
        const replay = archiveReplayByOrder.get(String(order.id));
        const detail = {
          tracked_order_id: order.id, order_number: orderNumber, mailbox: lower(account.email),
          store: lower(order.store), auth_method: account.auth_method || (account.imported_account_id ? 'imported' : 'app_password'),
          mailbox_source: account.imported_account_id ? 'aycd_imported_oauth' : 'profile_builder_imap', profile_id: account.profile_id || order.profile_id || null,
          result: 'searching', messages_found: replay?.found || 0, messages_processed: replay?.processed || 0,
          saved_messages: replay?.saved || 0, archive_messages_found:replay?.found || 0,
          archive_messages_saved:replay?.saved || 0, folders_available:mailboxNames.length,
          folders_searched:[], folder_search_methods:[], folder_errors:[], fallback_candidates:0,
          fallback_candidates_scanned:0
        };
        details.push(detail);
        let liveMessagesFound = 0;
        let liveMessagesSaved = 0;
        let folderSucceeded = false;

        // Outlook has no Gmail-style All Mail folder. Search Inbox, Archive, Junk, Trash, and
        // selectable custom folders because historical receipts are commonly moved into folders
        // such as "2026 purchases" while Outlook web search still finds them account-wide.
        for (const mailboxName of mailboxNames) {
          if (options.shouldContinue?.() === false) break;
          let lock = null;
          try {
            lock = await client.getMailboxLock(mailboxName);
            folderSucceeded = true;
            detail.folders_searched.push(mailboxName);
            const uidSet = new Set();
            const searchErrors = [];
            let exactSearchSucceeded = false;
            const searchValues = orderNumberSearchVariants(order.store, orderNumber);
            const searchCriteria = [];
            for (const value of searchValues) searchCriteria.push({ text:value }, { subject:value });
            for (const criteria of searchCriteria) {
              if (options.shouldContinue?.() === false) break;
              try {
                const hits = await client.search(criteria, { uid:true });
                exactSearchSucceeded = true;
                for (const uid of hits || []) if (Number(uid)) uidSet.add(Number(uid));
              } catch (searchError) {
                searchErrors.push(clean(searchError.message || searchError).slice(0,500));
              }
            }
            if (options.shouldContinue?.() === false) break;
            const normalizedRepairStore = normalizeStoreKey(order.store || '');
            const amazonTimeRecovery = normalizedRepairStore === 'amazon';
            const macysTimeRecovery = normalizedRepairStore === 'macys';
            const retailerTimeRecovery = amazonTimeRecovery || macysTimeRecovery;
            const retailerTimeWindow = amazonTimeRecovery ? AMAZON_EMAIL_MATCH_WINDOW_MS : MACYS_EMAIL_MATCH_WINDOW_MS;
            let method = uidSet.size ? 'imap_order_number' : 'imap_order_number_no_match';
            let fallbackSearchError = '';
            // Amazon recovery always checks the webhook-time window, even when an exact search
            // found a cancellation or shipment. A confirmation can use a retailer number that was
            // not present in the original bot webhook, so exact-ID search alone is not sufficient.
            if (!uidSet.size || retailerTimeRecovery) {
              const orderAt = new Date(order.order_date || '');
              if (Number.isFinite(orderAt.getTime())) {
                const since = new Date(orderAt.getTime() - (retailerTimeRecovery ? retailerTimeWindow : 24 * 60 * 60 * 1000));
                const before = new Date(orderAt.getTime() + (retailerTimeRecovery ? retailerTimeWindow : 2 * 24 * 60 * 60 * 1000));
                detail.fallback_since = since.toISOString();
                detail.fallback_before = before.toISOString();
                try {
                  const dateHits = await client.search({ since, before }, { uid:true });
                  const dateUids = [...new Set((dateHits || []).map(Number).filter(Number.isFinite).filter(uid => uid > 0))]
                    .sort((a,b) => a-b).slice(-ORDER_REPAIR_FALLBACK_MAX_MESSAGES);
                  detail.fallback_candidates += dateUids.length;
                  for (let offset = 0; offset < dateUids.length; offset += 50) {
                    if (options.shouldContinue?.() === false) break;
                    const fallbackUidRange = imapUidSet(dateUids.slice(offset, offset + 50));
                    if (!fallbackUidRange) continue;
                    for await (const candidate of client.fetch(fallbackUidRange, { uid:true, source:true, envelope:true }, { uid:true })) {
                      if (options.shouldContinue?.() === false) { candidate.source = null; break; }
                      detail.fallback_candidates_scanned++;
                      const candidateSource = candidate.source;
                      candidate.source = null;
                      const exactOrderMatch = rawMessageContainsOrderNumber(orderNumber, candidate.envelope, candidateSource, order.store);
                      const amazonConfirmation = amazonTimeRecovery && rawMessageLooksLikeAmazonConfirmation(candidate.envelope, candidateSource);
                      const macysConfirmation = macysTimeRecovery && rawMessageLooksLikeMacysConfirmation(candidate.envelope, candidateSource);
                      if (exactOrderMatch || amazonConfirmation || macysConfirmation) {
                        uidSet.add(Number(candidate.uid));
                        if (amazonConfirmation) detail.amazon_time_window_candidates = Number(detail.amazon_time_window_candidates || 0) + 1;
                        if (macysConfirmation) detail.macys_time_window_candidates = Number(detail.macys_time_window_candidates || 0) + 1;
                      }
                    }
                  }
                  if (amazonTimeRecovery) method = uidSet.size ? 'amazon_webhook_time_window' : 'amazon_webhook_time_window_no_match';
                  else if (macysTimeRecovery) method = uidSet.size ? 'macys_webhook_time_window' : 'macys_webhook_time_window_no_match';
                  else method = uidSet.size ? 'local_date_window' : 'local_date_window_no_match';
                } catch (fallbackError) {
                  fallbackSearchError = clean(fallbackError.message || fallbackError).slice(0,500);
                }
              }
            }
            detail.folder_search_methods.push({ folder:mailboxName, method, hits:uidSet.size });
            if (!uidSet.size && !exactSearchSucceeded && fallbackSearchError) {
              detail.folder_errors.push({ folder:mailboxName, error:[...searchErrors, fallbackSearchError].filter(Boolean).join(' | ').slice(0,500) });
              continue;
            }

            const uids = [...uidSet].sort((a,b)=>a-b).slice(-50);
            liveMessagesFound += uids.length;
            const fresh = uids.filter(uid => !processedMessageKeys.has(`${lower(mailboxName)}:${uid}`));
            for (const uid of fresh) processedMessageKeys.add(`${lower(mailboxName)}:${uid}`);
            const uidRange = imapUidSet(fresh);
            if (!uidRange || options.shouldContinue?.() === false) continue;
            for await (const msg of client.fetch(uidRange,{uid:true,source:true,envelope:true},{uid:true})) {
              if (options.shouldContinue?.() === false) { msg.source = null; break; }
              detail.messages_processed++;
              try {
                const rawSource = msg.source;
                msg.source = null;
                const parsed = await parseMailboxMessage(rawSource);
                if (normalizedRepairStore === 'costco') {
                  if (!costcoMessageForOrder({
                    from:parsed.from?.text,subject:parsed.subject,text:readableEmailText(parsed,'costco'),html:parsed.html
                  },orderNumber)) continue;
                  if (order.source_order_id) {
                    parsed._platformOrderNumber = orderNumber;
                    parsed._platformSourceOrderId = order.source_order_id;
                  }
                }
                const result = await saveParsedMessage(supabase,account,parsed,msg.uid,adjustCredits,confirmPendingAmazonCheckout);
                parsed.text = null;
                parsed.html = null;
                if (result?.saved) { matchedMessages++; detail.saved_messages++; liveMessagesSaved++; }
              } catch (parseError) {
                msg.source = null;
                detail.error = clean(parseError.message || parseError).slice(0,500);
                console.warn(`[ORDER REPAIR] Parse/link failed ${account.email} folder=${mailboxName} uid=${msg.uid}: ${parseError.message || parseError}`);
              }
            }
          } catch (folderError) {
            detail.folder_errors.push({ folder:mailboxName, error:clean(folderError.message || folderError).slice(0,500) });
            console.warn(`[ORDER REPAIR] Folder search failed ${account.email} ${mailboxName}: ${folderError.message || folderError}`);
          } finally {
            if (lock) lock.release();
          }
        }

        detail.live_messages_found = liveMessagesFound;
        detail.live_messages_saved = liveMessagesSaved;
        detail.messages_found += liveMessagesFound;
        const after = await linkedTrackedOrderIds(supabase,[order.id]);
        if (after.has(String(order.id))) repairedOrderIds.add(String(order.id));
        try {
          const ir = await supabase.from('tracked_order_items').select('product_name,role,status').eq('order_id', order.id).order('created_at');
          if (!ir.error) {
            detail.items = ir.data || [];
            const main = (ir.data || []).filter(i => i.role === 'main');
            detail.main_item_status = main.map(i => i.status).filter(Boolean).join(', ') || null;
            const filler = (ir.data || []).filter(i => i.role === 'filler');
            detail.filler_item_status = filler.map(i => i.status).filter(Boolean).join(', ') || null;
          }
          const tr = await supabase.from('tracked_orders').select('status,reconciliation_status,reconciliation_note').eq('id',order.id).maybeSingle();
          if (!tr.error && tr.data) {
            detail.final_order_status = tr.data.status;
            detail.reconciliation_status = tr.data.reconciliation_status;
            detail.reconciliation_note = tr.data.reconciliation_note || null;
          }
        } catch (_) {}
        if (liveMessagesSaved) detail.result = 'live_mime_processed';
        else if (replay?.saved) detail.result = 'archive_mime_processed';
        else if (detail.error) detail.result = 'message_processing_failed';
        else if (liveMessagesFound) detail.result = 'live_message_found_not_linked';
        else if (!folderSucceeded || (detail.folder_errors.length && detail.folders_searched.length === detail.folder_errors.length)) detail.result = 'imap_search_failed';
        else detail.result = 'no_live_message_found';
      }
      console.log(`[ORDER REPAIR] COMPLETE ${account.email}`);
    } catch (mailboxError) {
      mailboxFailures++;
      console.warn(`[ORDER REPAIR] FAILED ${account.email}: ${describeImapError(mailboxError)}`);
      await recordMicrosoftRateLimit(supabase, account, mailboxError);
      for (const order of orders) {
        if (details.some(detail => String(detail.tracked_order_id) === String(order.id))) continue;
        checkedOrders++;
        const replay = archiveReplayByOrder.get(String(order.id));
        details.push({
          tracked_order_id:order.id, order_number:clean(order.order_number), mailbox:lower(account.email),
          store:lower(order.store), profile_id:account.profile_id || order.profile_id || null,
          result:replay?.saved ? 'archive_mime_processed' : 'mailbox_connection_failed',
          messages_found:replay?.found || 0, messages_processed:replay?.processed || 0,
          saved_messages:replay?.saved || 0, error:describeImapError(mailboxError)
        });
      }
    } finally {
      if (options.shouldContinue?.() === false) {
        try { client?.close(); } catch (_) {}
      }
      await disposeImapClient(client);
      mailboxesSinceMemoryRelease++;
      if (mailboxesSinceMemoryRelease >= TARGET_REPAIR_MAILBOX_BATCH_SIZE) {
        mailboxesSinceMemoryRelease = 0;
        await releaseMailboxBatchMemory();
      }
    }
  }
  if (mailboxesSinceMemoryRelease) await releaseMailboxBatchMemory();
  repairedOrders = repairedOrderIds.size;
  return { checked_orders:checkedOrders, matched_messages:matchedMessages, repaired_orders:repairedOrders, mailbox_failures:mailboxFailures, candidates:candidates.length, identity_corrected:identityRepair.corrected, wrong_links_removed:identityRepair.unlinked, walmart_archive_metadata_scanned:walmartArchiveDiscovery.metadata_scanned || 0, walmart_archive_candidates:walmartArchiveDiscovery.candidates_found || 0, walmart_archive_error:walmartArchiveDiscovery.error || null, details };
}

async function runHistoricalOrderEmailRepair(supabase, userId = null, adjustCredits = null, confirmPendingAmazonCheckout = null, options = {}) {
  const lease = await acquireEmailHeavyWork(`historical-repair:${userId || 'background'}`, {
    token:options.emailWorkToken,
    wait:options.waitForEmailWork === true,
    timeoutMs:options.emailWorkWaitMs,
    onWait:options.onEmailWorkWait
  });
  if (!lease) return { skipped:true, reason:'email_work_running' };
  if (options.shouldContinue?.() === false) {
    lease.release();
    return { interrupted_for_schedule:true };
  }
  if (historicalRepairRunning) {
    lease.release();
    return { skipped:true, reason:'repair_already_running' };
  }
  historicalRepairRunning = true;
  try {
    const result = await repairHistoricalOrderEmails(supabase, userId, adjustCredits, confirmPendingAmazonCheckout, options);
    return options.shouldContinue?.() === false ? { ...result, interrupted_for_schedule:true } : result;
  } finally {
    historicalRepairRunning = false;
    lease.release();
  }
}

async function syncRecentServiceOrdersForBackground(supabase, accounts = [], shouldContinue) {
  try {
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    const r = await supabase.from('orders').select('*').gte('created_at', since)
      .order('created_at',{ascending:false}).limit(2000);
    if (r.error) throw r.error;
    const userIds = [...new Set((r.data || []).map(x => x.user_id).filter(Boolean))].slice(0,100);
    const byUser = new Map(userIds.map(id => [id, []]));
    for (const order of r.data || []) byUser.get(order.user_id)?.push(order);
    for (const userId of userIds) {
      if (shouldContinue?.() === false) break;
      const userAccounts = accounts.filter(a => String(a.user_id) === String(userId));
      try { await syncServiceOrders(supabase, userId, userAccounts, { serviceOrders:byUser.get(userId), shouldContinue }); }
      catch (err) { console.warn(`[ORDER TRACKER] Background order sync failed for ${userId}:`, err.message || err); }
    }
    if (userIds.length) console.log(`[ORDER TRACKER] Background synced tracked-order records for ${userIds.length} recent user(s).`);
  } catch (err) { console.warn('[ORDER TRACKER] Background recent-order sync skipped:', err.message || err); }
}

function archivedTargetCancellationMatchesOrder(order = {}, email = {}) {
  const orderRef = normalizeOrderRef(order.order_number || '');
  if (!orderRef) return false;
  const text = archivedRetailerReadableText(email);
  const status = lower(email.email_type) === 'canceled'
    ? 'canceled'
    : detectStatus(email.subject || '', text);
  if (status !== 'canceled') return false;
  const refs = new Set([
    clean(email.order_number || ''),
    ...extractOrderNumbers('target', email.subject || '', text)
  ].map(normalizeOrderRef).filter(Boolean));
  return refs.has(orderRef);
}

async function repairLinkedTargetCancellationStatuses(
  supabase,
  adjustCredits = null,
  confirmPendingAmazonCheckout = null,
  options = {}
) {
  const limit = Math.max(1, Math.min(
    TARGET_CANCELLATION_REPAIR_MAX_ORDERS,
    Number(options.limit || TARGET_CANCELLATION_REPAIR_MAX_ORDERS)
  ));
  const activeStatuses = ['waiting_confirmation','confirmed','processing','shipped','delivered'];
  const candidateResult = await supabase.from('tracked_orders')
    .select('id,user_id,source_order_id,profile_id,source_email,store,order_number,status,credits_refunded,last_status_at')
    .eq('store','target')
    .in('status', activeStatuses)
    .not('source_order_id','is',null)
    .order('order_date',{ ascending:false })
    .limit(limit);
  if (candidateResult.error) throw candidateResult.error;
  const candidates = candidateResult.data || [];
  if (!candidates.length) return { candidates:0, linked_cancellations:0, replayed:0, repaired:0, still_active:0, errors:0 };

  const byId = new Map(candidates.map(order => [String(order.id), order]));
  const links = new Map();
  const addLink = (orderId, value = {}) => {
    const key = String(orderId || '');
    if (!byId.has(key)) return;
    const emailKey = clean(value.email_id || value.message_id || '');
    if (!emailKey) return;
    const dedupe = `${key}:${emailKey}`;
    if (!links.has(dedupe)) links.set(dedupe, { order_id:key, ...value });
  };
  const ids = [...byId.keys()];
  for (let offset = 0; offset < ids.length; offset += 75) {
    const chunk = ids.slice(offset, offset + 75);
    try {
      const result = await supabase.from('tracked_order_emails')
        .select('order_id,email_id,event_type,event_at')
        .eq('event_type','canceled')
        .in('order_id',chunk);
      if (!result.error) for (const row of result.data || []) addLink(row.order_id, {
        email_id:row.email_id,
        event_at:row.event_at,
        evidence:'tracked_order_emails'
      });
    } catch (_) {}
    try {
      const result = await supabase.from('email_messages')
        .select('id,message_id,linked_order_id,received_at')
        .eq('email_type','canceled')
        .in('linked_order_id',chunk);
      if (!result.error) for (const row of result.data || []) addLink(row.linked_order_id, {
        email_id:row.id,
        message_id:row.message_id,
        event_at:row.received_at,
        evidence:'legacy_link'
      });
    } catch (_) {}
    try {
      const result = await supabase.from('tracked_order_events')
        .select('order_id,message_id,event_at,status')
        .eq('status','canceled')
        .in('order_id',chunk);
      if (!result.error) for (const row of result.data || []) addLink(row.order_id, {
        message_id:row.message_id,
        event_at:row.event_at,
        evidence:'tracked_order_event'
      });
    } catch (_) {}
  }

  const orderedLinks = [...links.values()].sort((a,b) =>
    new Date(a.event_at || 0).getTime() - new Date(b.event_at || 0).getTime()
  );
  const completedOrders = new Set();
  const summary = {
    candidates:candidates.length,
    linked_cancellations:orderedLinks.length,
    replayed:0,
    repaired:0,
    still_active:0,
    errors:0,
    details:[]
  };
  for (let index = 0; index < orderedLinks.length; index++) {
    if (options.shouldContinue?.() === false || amazonManualRecheckPriorityActive()) break;
    const link = orderedLinks[index];
    if (completedOrders.has(link.order_id)) continue;
    const order = byId.get(link.order_id);
    if (!order?.source_order_id) continue;
    try {
      let email = null;
      if (link.email_id) {
        const result = await supabase.from('email_messages').select('*').eq('id',link.email_id).maybeSingle();
        if (!result.error) email = result.data || null;
      }
      if (!email && link.message_id) {
        const result = await supabase.from('email_messages').select('*')
          .eq('message_id',link.message_id)
          .order('received_at',{ ascending:false })
          .limit(1);
        if (!result.error) email = result.data?.[0] || null;
      }
      if (!email || !archivedTargetCancellationMatchesOrder(order,email)) continue;
      const text = archivedRetailerReadableText(email);
      const account = {
        user_id:order.user_id,
        archive_user_id:email.user_id || order.user_id,
        profile_id:order.profile_id || null,
        email:lower(email.mailbox_email || order.source_email || ''),
        provider:providerForEmail(email.mailbox_email || order.source_email || '') || { name:'archive' },
        ingestion_source:email.source_type || 'target_cancellation_replay'
      };
      const parsed = {
        subject:email.subject || '',
        from:{ text:email.from_text || '' },
        to:{ text:email.to_text || '' },
        cc:{ text:email.cc_text || '' },
        text,
        html:email.body_html || null,
        date:new Date(email.received_at || link.event_at || Date.now()),
        messageId:email.message_id || `target-cancel-replay:${email.id}`,
        _platformOrderNumber:order.order_number,
        _platformSourceOrderId:order.source_order_id
      };
      const replay = await saveParsedMessage(
        supabase,
        account,
        parsed,
        email.imap_uid || 0,
        adjustCredits,
        confirmPendingAmazonCheckout
      );
      summary.replayed++;
      const refreshed = await supabase.from('tracked_orders')
        .select('status,credits_refunded,last_status_at')
        .eq('id',order.id)
        .maybeSingle();
      const finalStatus = lower(refreshed.data?.status || order.status);
      const repaired = ['canceled','refunded'].includes(finalStatus);
      if (repaired) {
        summary.repaired++;
        completedOrders.add(link.order_id);
      } else {
        summary.still_active++;
      }
      if (summary.details.length < 60) summary.details.push({
        order_number:order.order_number,
        prior_status:order.status,
        final_status:finalStatus,
        credits_refunded:Boolean(refreshed.data?.credits_refunded),
        replay_saved:Boolean(replay?.saved),
        evidence:link.evidence
      });
    } catch (error) {
      summary.errors++;
      if (summary.details.length < 60) summary.details.push({
        order_number:order?.order_number || null,
        prior_status:order?.status || null,
        error:error.message || String(error),
        evidence:link.evidence
      });
      console.warn(`[TARGET CANCELLATION REPAIR] ${order?.order_number || link.order_id}:`, error.message || error);
    }
    if ((index + 1) % 10 === 0) await releaseMailboxBatchMemory();
  }
  return summary;
}

let scanRunning = false;
async function scanAll(supabase, userId = null, adjustCredits = null, onProgress = null, confirmPendingAmazonCheckout = null, options = {}) {
  const interrupted = { interrupted_for_schedule:true };
  if (options.shouldContinue?.() === false) return interrupted;
  const lease = await acquireEmailHeavyWork(`mailbox-scan:${userId || 'background'}`, {
    token:options.emailWorkToken,
    wait:options.waitForEmailWork === true,
    timeoutMs:options.emailWorkWaitMs,
    onWait:options.onEmailWorkWait
  });
  if (!lease) return { skipped:true, reason:'email_work_running' };
  // A super-admin button click should not sit behind a hundreds-mailbox background cycle. The
  // background scan cooperatively yields; its UID checkpoints are already durable, so the next
  // scheduled cycle resumes without losing or duplicating email.
  if (!userId && amazonManualRecheckPriorityActive()) {
    console.log('[ORDER TRACKER] Background IMAP cycle yielded before loading mailboxes for a manual Amazon recheck.');
    lease.release();
    return { skipped:true, reason:'manual_amazon_recheck_priority' };
  }
  if (!userId && !options.archiveOnly) {
    try {
      const cancellationRepair = await repairLinkedTargetCancellationStatuses(
        supabase,
        adjustCredits,
        confirmPendingAmazonCheckout,
        { shouldContinue:options.shouldContinue }
      );
      if (cancellationRepair.linked_cancellations || cancellationRepair.repaired || cancellationRepair.errors) {
        console.log(`[TARGET CANCELLATION REPAIR] candidates=${cancellationRepair.candidates} linked=${cancellationRepair.linked_cancellations} replayed=${cancellationRepair.replayed} repaired=${cancellationRepair.repaired} still_active=${cancellationRepair.still_active} errors=${cancellationRepair.errors}`);
      }
    } catch (error) {
      console.warn('[TARGET CANCELLATION REPAIR] Background replay skipped:', error.message || error);
    }
    if (amazonManualRecheckPriorityActive()) {
      console.log('[ORDER TRACKER] Background IMAP cycle yielded after Target cancellation repair for a manual Amazon recheck.');
      lease.release();
      return { skipped:true, reason:'manual_amazon_recheck_priority' };
    }
  }
  if (options.shouldContinue?.() === false) {
    lease.release();
    return interrupted;
  }
  if (scanRunning && !userId) {
    if (!options.waitForGlobalScan) {
      lease.release();
      return { skipped:true, reason:'global_scan_running' };
    }
    const waitStartedAt = Date.now();
    const maxWaitMs = Math.max(60 * 1000, Number(options.globalScanWaitMs || 30 * 60 * 1000));
    while (scanRunning && Date.now() - waitStartedAt < maxWaitMs) {
      if (onProgress) onProgress({ phase:'waiting_for_global_scan', accountIndex:0, accountTotal:0, checked:0, total:0 });
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (scanRunning) {
      lease.release();
      throw new Error('The scheduled global mailbox scan is still running. This reconciliation checkpoint was preserved; retry to continue.');
    }
  }
  if (!userId) scanRunning = true;
  try {
    if (options.archiveOnly) {
      const schema = await supabase.from('email_messages').select('overnight_link_user_id,overnight_link_after,body_text,body_html').limit(0);
      if (schema.error) throw new Error(`Install ASTRAL_OVERNIGHT_ORDER_EMAIL.sql before scanning: ${schema.error.message}`);
      const referenceSchema = await supabase.from('email_messages').select('order_ref_keys,order_refs_indexed_at').limit(0);
      options = { ...options, orderRefIndex:!referenceSchema.error };
    }
    let accounts = await loadScanAccounts(supabase, userId, { preferOAuth:options.serialNightly === true });
    if (!userId && amazonManualRecheckPriorityActive()) {
      console.log('[ORDER TRACKER] Background IMAP cycle yielded after mailbox discovery for a manual Amazon recheck.');
      return { skipped:true, reason:'manual_amazon_recheck_priority' };
    }
    const loaderDiagnostics = accounts.loaderDiagnostics || {};
    const onlyMailboxEmails = new Set((Array.isArray(options.onlyMailboxEmails) ? options.onlyMailboxEmails : []).map(lower).filter(Boolean));
    if (onlyMailboxEmails.size) accounts = accounts.filter(account => onlyMailboxEmails.has(lower(account.email)));
    if (options.shouldContinue?.() === false) return interrupted;
    if (!options.skipOrderSync && !options.archiveOnly) {
      if (userId) await syncServiceOrders(supabase, userId, accounts, { shouldContinue:options.shouldContinue });
      else await syncRecentServiceOrdersForBackground(supabase, accounts, options.shouldContinue);
    }
    if (options.shouldContinue?.() === false) return interrupted;
    if (!userId && amazonManualRecheckPriorityActive()) {
      console.log('[ORDER TRACKER] Background IMAP cycle yielded after order sync for a manual Amazon recheck.');
      return { skipped:true, reason:'manual_amazon_recheck_priority' };
    }
    // Mailboxes referenced by pending checkouts are always scanned first so a 500-account
    // imported AYCD pool does not delay a fresh retailer confirmation behind the round-robin queue.
    let pendingEmails = new Set();
    if (!options.serialNightly) try {
      let oq = supabase.from('orders').select('raw_payload,metadata,status,created_at').order('created_at',{ascending:false}).limit(2000);
      if (userId) oq = oq.eq('user_id', userId);
      const or = await oq;
      if (!or.error) {
        for (const order of or.data || []) {
          const status = lower(order.status || order.metadata?.confirmation_status);
          if (['delivered','canceled','refunded'].includes(status)) continue;
          for (const email of findEmailValues(order.raw_payload || {})) pendingEmails.add(email);
          for (const email of findEmailValues(order.metadata || {})) pendingEmails.add(email);
        }
      }
    } catch (_) {}
    accounts.sort((a,b) => Number(pendingEmails.has(b.email)) - Number(pendingEmails.has(a.email)));
    if (options.deferMailboxKeys?.length) {
      const rank = new Map(options.deferMailboxKeys.map((key, index) => [key, index]));
      accounts.sort((a,b) => (rank.get(mailboxCheckpointKey(a)) ?? -1) - (rank.get(mailboxCheckpointKey(b)) ?? -1));
    }
    if (!userId && !options.allAccounts && accounts.length > MAX_ACCOUNTS_PER_CYCLE) {
      const priority = accounts.filter(a => pendingEmails.has(a.email));
      const regular = accounts.filter(a => !pendingEmails.has(a.email));
      const prioritySlice = priority.slice(0, MAX_ACCOUNTS_PER_CYCLE);
      const remainingSlots = Math.max(0, MAX_ACCOUNTS_PER_CYCLE - prioritySlice.length);
      const start = regular.length ? backgroundAccountCursor % regular.length : 0;
      const rotated = regular.length ? [...regular.slice(start), ...regular.slice(0,start)] : [];
      accounts = [...prioritySlice, ...rotated.slice(0, remainingSlots)];
      if (regular.length && remainingSlots) backgroundAccountCursor = (start + remainingSlots) % regular.length;
    }
    const resumeResultsByKey = options.resumeResultsByKey && typeof options.resumeResultsByKey === 'object'
      ? options.resumeResultsByKey
      : {};
    const resumeCompletedKeys = new Set(
      (Array.isArray(options.resumeCompletedKeys) ? options.resumeCompletedKeys : Object.keys(resumeResultsByKey))
        .map(String)
    );
    const results = new Array(accounts.length);
    let completed = 0;
    const pendingEntries = [];
    for (let index = 0; index < accounts.length; index++) {
      const account = accounts[index];
      const checkpointKey = mailboxCheckpointKey(account);
      if (resumeCompletedKeys.has(checkpointKey)) {
        results[index] = {
          email:account.email,
          checkpoint_key:checkpointKey,
          ...(resumeResultsByKey[checkpointKey] || {}),
          resumed:true
        };
        completed++;
      } else {
        pendingEntries.push({ account, index, checkpointKey });
      }
    }
    console.log(`[ORDER TRACKER] ${userId ? 'User/manual' : 'Background'} IMAP cycle: ${accounts.length} mailbox(es), ${pendingEmails.size} pending-checkout email(s) prioritized.`);
    if (onProgress) onProgress({ phase:'scanning', accountIndex:completed, accountTotal:accounts.length, checked:0, total:0, resumed:completed });
    const concurrency = Math.max(1, Math.min(
      pendingEntries.length || 1,
      Number(options.concurrency || (userId ? FULL_EMAIL_SCAN_CONCURRENCY : Math.min(4, FULL_EMAIL_SCAN_CONCURRENCY)))
    ));
    let interruptedForSchedule = false;
    const scanEntry = async entry => {
      const { account, index, checkpointKey } = entry;
      let passes = 0;
      let aggregate = { checked:0, total:0, saved:0, archived:0, more_pending:false };
      try {
        do {
          if (options.shouldContinue?.() === false) { interruptedForSchedule = true; return; }
          passes++;
          const result = await scanAccount(supabase, account, adjustCredits, detail => {
            if (onProgress) onProgress({ phase:'scanning', accountIndex:completed, accountTotal:accounts.length, email:account.email, pass:passes, ...detail });
          }, confirmPendingAmazonCheckout, options);
          aggregate = {
            ...aggregate,
            ...result,
            checked:Number(aggregate.checked || 0) + Number(result.checked || 0),
            total:Number(aggregate.total || 0) + Number(result.total || 0),
            saved:Number(aggregate.saved || 0) + Number(result.saved || 0),
            archived:Number(aggregate.archived || 0) + Number(result.archived || 0),
            more_pending:Boolean(result.more_pending),
            passes
          };
          if (result.interrupted_for_schedule) { interruptedForSchedule = true; return; }
        } while (options.drainBacklog && aggregate.more_pending && passes < Math.max(1, Number(options.maxPassesPerMailbox || 4)));
        results[index] = { email:account.email, checkpoint_key:checkpointKey, ...aggregate };
      } catch (err) {
        results[index] = { email:account.email, checkpoint_key:checkpointKey, ...aggregate, error:err.message || String(err), passes };
      }
      completed++;
      if (typeof options.onCheckpoint === 'function' && !(options.archiveOnly && aggregate.more_pending && !results[index].error)) {
        try {
          // A bad password or disabled mailbox is complete for this reconciliation run too. Save
          // that failed attempt so a restart does not repeatedly hammer the same broken credential.
          // The short resume TTL ensures a later new run will try the account again.
          await options.onCheckpoint({
            checkpointKey,
            account,
            result:{ ...results[index] },
            accountIndex:completed,
            accountTotal:accounts.length
          });
        } catch (checkpointError) {
          // The mailbox UID itself may already be durable. If the job checkpoint write failed, a
          // restarted process safely revisits this mailbox instead of falsely claiming completion.
          results[index].checkpoint_error = checkpointError.message || String(checkpointError);
        }
      }
      if (onProgress) onProgress({ phase:'scanning', accountIndex:completed, accountTotal:accounts.length, email:account.email, accountComplete:true, checked:aggregate.checked, total:aggregate.total, saved:aggregate.saved, archived:aggregate.archived });
    };
    const memoryBatchSize = options.memorySafeBatches === false
      ? Math.max(1, pendingEntries.length)
      : (!userId ? 1 : RECONCILE_MEMORY_BATCH_SIZE);
    let interruptedForAmazonPriority = false;
    for (let batchStart = 0; batchStart < pendingEntries.length; batchStart += memoryBatchSize) {
      if (options.shouldContinue?.() === false || interruptedForSchedule) { interruptedForSchedule = true; break; }
      if (!userId && amazonManualRecheckPriorityActive()) {
        interruptedForAmazonPriority = true;
        console.log(`[ORDER TRACKER] Background IMAP cycle paused after ${completed} mailbox(es) for a manual Amazon recheck.`);
        break;
      }
      const batchEntries = pendingEntries.slice(batchStart, batchStart + memoryBatchSize);
      let nextBatchIndex = 0;
      const scanWorker = async () => {
        for (;;) {
          if (options.shouldContinue?.() === false) { interruptedForSchedule = true; return; }
          if (!userId && amazonManualRecheckPriorityActive()) {
            interruptedForAmazonPriority = true;
            return;
          }
          const entry = batchEntries[nextBatchIndex++];
          if (!entry) return;
          await scanEntry(entry);
        }
      };
      await Promise.all(Array.from({ length:Math.min(concurrency, batchEntries.length) }, () => scanWorker()));
      if (typeof options.onMemoryBatch === 'function') {
        await options.onMemoryBatch({ completed, accountTotal:accounts.length, batchSize:batchEntries.length });
      }
      if (!options.serialNightly || completed % 10 === 0) await releaseMailboxBatchMemory();
      else await yieldReconcileTurn();
    }
    const completeResults = results.filter(Boolean);
    return {
      accounts:accounts.length,
      completed:completeResults.length,
      successful:completeResults.filter(result => !result.error).length,
      failed:completeResults.filter(result => result.error).length,
      checked:completeResults.reduce((sum,result) => sum + Number(result.checked || 0), 0),
      saved:completeResults.reduce((sum,result) => sum + Number(result.saved || 0), 0),
      archived:completeResults.reduce((sum,result) => sum + Number(result.archived || 0), 0),
      backlog_mailboxes:completeResults.filter(result => result.more_pending).length,
      ...(options.archiveOnly && completeResults.some(result => result.more_pending && !result.error)
        ? { skipped:true, reason:'mailbox_backlog_remaining' } : {}),
      resumed_mailboxes:completeResults.filter(result => result.resumed).length,
      loader_diagnostics:loaderDiagnostics,
      interrupted_for_schedule:interruptedForSchedule,
      interrupted_for_amazon_priority:interruptedForAmazonPriority,
      results:completeResults
    };
  } finally {
    if (!userId) scanRunning = false;
    lease.release();
  }
}

async function indexLegacyEmailReferences(supabase, started, shouldContinue) {
  const startMs = Date.now();
  const repairSince = new Date(startMs - 45*86400000).toISOString();
  let indexed = 0;
  const supremeRows = 'or(store.eq.supreme,and(store.eq.unknown,or(from_text.ilike.%supremenewyork.com%,from_text.ilike.%supreme.com%)))';
  const costcoRows = 'or(store.eq.costco,and(store.eq.unknown,from_text.ilike.%costco.%))';
  const indexedBefore = `or(order_refs_indexed_at.is.null,and(received_at.gte.${repairSince},order_refs_indexed_at.lt.${RETAILER_EMAIL_PARSER_REVISION_AT}),and(${supremeRows},order_refs_indexed_at.lt.${SUPREME_EMAIL_PARSER_REVISION_AT}),and(${costcoRows},received_at.gte.${repairSince},order_refs_indexed_at.lt.${COSTCO_RECEIPT_REVISION_AT}))`;
  const retailerWindows = `or(store.in.(${[...Object.keys(RETAILERS),'pokemon'].join(',')}),${supremeRows},${costcoRows},and(store.eq.unknown,or(from_text.ilike.%em.pokemon.com%,subject.ilike.%PokemonCenter.com%)))`;
  // Reserve a small slice of the nightly budget for already-linked Costco confirmations.
  // Otherwise large unrelated backlogs can postpone repairing delivered $0.00 cards.
  const costcoLinked = await supabase.from('email_messages').select('id').eq('store','costco')
    .eq('email_type','confirmed').not('linked_order_id','is',null).gte('received_at',repairSince)
    .or(`order_refs_indexed_at.is.null,order_refs_indexed_at.lt.${COSTCO_RECEIPT_REVISION_AT}`)
    .order('received_at',{ ascending:false }).order('id').limit(25);
  if (shouldContinue?.() === false) return indexed;
  const metadata = await supabase.from('email_messages').select('id')
    .or(`and(${indexedBefore},${retailerWindows})`)
    .in('email_type',['confirmed','processing','shipped','delivered','canceled','refunded','unknown'])
    .order('received_at',{ ascending:false }).order('id').limit(200);
  if (metadata.error) throw metadata.error;
  const priority = costcoLinked.error ? [] : costcoLinked.data || [];
  const candidates = [...new Set([...priority,...(metadata.data || [])].map(row=>row.id))].slice(0,200);
  for (const id of candidates) {
    if (shouldContinue?.() === false || Date.now() - startMs >= 45000) break;
    const body = await supabase.from('email_messages')
      .select('user_id,store,email_type,from_text,subject,body_text,body_html,snippet,overnight_link_user_id,linked_order_id,received_at,order_refs_indexed_at')
      .eq('id',id).maybeSingle();
    if (body.error) throw body.error;
    const row = body.data;
    if (!row || shouldContinue?.() === false) continue;
    const fromStore = Object.keys(RETAILERS).find(retailer => retailerSender(row.from_text,retailer));
    const store = fromStore || normalizeStoreKey(row.store);
    const revision = store === 'supreme' ? SUPREME_EMAIL_PARSER_REVISION_AT :
      store === 'costco' ? COSTCO_RECEIPT_REVISION_AT : RETAILER_EMAIL_PARSER_REVISION_AT;
    if (row.order_refs_indexed_at && Date.parse(row.order_refs_indexed_at) >= Date.parse(revision)) continue;
    const html = row.body_html || '';
    const text = readableEmailText({ text:row.body_text || row.snippet || '', html }, store);
    const status = detectRetailerEmailStatus(store,row.subject,text);
    const keys = exactArchiveKeys({
      store, status, from:row.from_text, subject:row.subject, text, html,
      parsedNumbers:store === 'amazon' ? extractOrderNumbers(store,row.subject,`${text}\n${html}`) : []
    });
    // Do not disturb an existing queue row's backoff. Legacy rows are requeued once when
    // exact evidence was found, regardless of which user imported the physical mailbox.
    const recentRepair = Date.parse(row.received_at) >= Date.parse(repairSince) &&
      (store === 'pokemoncenter' || (store === 'target' && status === 'delivered') ||
        (store === 'costco' && status === 'confirmed' && extractCostcoOrderAmounts(text,status).total != null));
    const update = supabase.from('email_messages').update({
      order_ref_keys:keys, order_refs_indexed_at:started,
      ...(keys.length ? { store, email_type:status, keep_forever:true, is_order_related:true } : {}),
      ...(keys.length === 1 && ['costco','pokemoncenter','supreme'].includes(store) ? {
        order_number:keys[0].split(':')[1]
      } : {}),
      ...(keys.length && !row.overnight_link_user_id && (!row.linked_order_id || keys.length > 1 || recentRepair) ? {
        overnight_link_user_id:row.user_id, overnight_link_after:started
      } : {})
    }).eq('id',id);
    const written = await (row.order_refs_indexed_at
      ? update.eq('order_refs_indexed_at',row.order_refs_indexed_at) : update.is('order_refs_indexed_at',null));
    if (written.error) throw written.error;
    indexed++;
    await yieldReconcileTurn();
  }
  return indexed;
}

async function restoreMissingTrackerOrders(supabase, accounts, shouldContinue) {
  if (shouldContinue?.() === false) return 0;
  const recent = await supabase.rpc('order_tracker_missing_source_orders');
  if (recent.error) throw recent.error;
  const until = Date.now() + 45000;
  const groups = new Map();
  for (const order of recent.data || []) {
    if (!groups.has(order.user_id)) groups.set(order.user_id,[]);
    groups.get(order.user_id).push(order);
  }
  let checked = 0;
  for (const [owner,orders] of groups) {
    const canContinue = () => shouldContinue?.() !== false && Date.now() < until;
    if (!canContinue()) break;
    try {
      await syncServiceOrders(supabase,owner,accounts.filter(a=>String(a.user_id) === String(owner)),
        { serviceOrders:orders, shouldContinue:canContinue });
      checked += orders.length;
    } catch (error) {
      console.warn('[ORDER TRACKER NIGHTLY] Missing checkout tracker sync failed:', error.message || error);
    }
  }
  return checked;
}

async function linkOvernightArchivedEmails(supabase, adjustCredits, confirmPendingAmazonCheckout, { shouldContinue } = {}) {
  const lease = await acquireEmailHeavyWork('overnight-archive-link');
  if (!lease) return { skipped:true, reason:'email_work_running' };
  let linked = 0, processed = 0, retry = 0, catchupQueued = 0, unresolvedOwner = 0, indexed = 0, exactLinked = 0, missingOrdersChecked = 0;
  const started = new Date().toISOString();
  const recentMs = Date.now() - 30*86400000;
  const recent = new Date(recentMs).toISOString();
  const retrySince = Date.now() - 7*86400000;
  const counts = () => ({ linked, processed, retry, catchupQueued, unresolvedOwner, indexed, exactLinked, missingOrdersChecked });
  try {
    if (shouldContinue?.() === false) return { interrupted_for_schedule:true };
    // Legacy receipts predate the queue. Reuse them only when the connected physical mailbox
    // and its archive identify one current website owner. An AYCD importer is not always the owner.
    const currentOwners = new Map();
    const physicalOwners = new Map();
    const accounts = await loadScanAccounts(supabase,null,{ preferOAuth:true });
    for (const account of accounts) {
      const address = lower(account.email);
      const key = `${account.archive_user_id || account.user_id}:${address}`;
      if (!currentOwners.has(key)) currentOwners.set(key, new Set());
      currentOwners.get(key).add(String(account.user_id || ''));
      if (!physicalOwners.has(address)) physicalOwners.set(address, new Set());
      physicalOwners.get(address).add(String(account.user_id || ''));
    }
    const referenceSchema = await supabase.from('email_messages').select('order_ref_keys,order_refs_indexed_at').limit(0);
    const exactIndex = !referenceSchema.error;
    if (exactIndex) {
      try { missingOrdersChecked = await restoreMissingTrackerOrders(supabase,accounts,shouldContinue); }
      catch (error) { console.warn('[ORDER TRACKER NIGHTLY] Missing checkout tracker lookup deferred:', error.message || error); }
      try { indexed = await indexLegacyEmailReferences(supabase,started,shouldContinue); }
      catch (error) { console.warn('[ORDER TRACKER NIGHTLY] Exact archive backfill deferred:', error.message || error); }
    } else {
      console.warn('[ORDER TRACKER NIGHTLY] Exact archive lookup unavailable; check ORDER_TRACKER_EMAIL_REFERENCES.sql.');
    }
    // Give old unlinked confirmations and fulfillment mail a bounded catch-up path. Only
    // metadata is paged here; no attachment/body reads and no cancellation replay in this seed.
    const catchupEnd = Date.now() + 30000;
    let afterId;
    const canSeed = () => shouldContinue?.() !== false && catchupQueued < 100 && Date.now() < catchupEnd;
    while (canSeed()) {
      let query = supabase.from('email_messages').select('id,user_id,mailbox_email')
        .in('store',['target','amazon','walmart','costco','pokemoncenter','supreme'])
        .in('email_type',['confirmed','processing','shipped','delivered'])
        .is('linked_order_id',null).is('overnight_link_after',null)
        .gte('received_at',recent).order('id').limit(50);
      if (afterId) query = query.gt('id',afterId);
      const page = await query;
      if (page.error) {
        console.warn('[ORDER TRACKER NIGHTLY] Legacy archive lookup deferred:', page.error.message);
        break;
      }
      const rows = page.data || [];
      for (const row of rows) {
        if (!canSeed()) break;
        afterId = row.id;
        const owners = currentOwners.get(`${row.user_id}:${lower(row.mailbox_email)}`);
        if (owners?.size !== 1 || ![...owners][0]) continue;
        const queued = await supabase.from('email_messages').update({
          overnight_link_user_id:[...owners][0], overnight_link_after:started
        }).eq('id',row.id).is('overnight_link_after',null);
        if (queued.error) {
          console.warn('[ORDER TRACKER NIGHTLY] Legacy archive queue write deferred:', queued.error.message);
          break;
        }
        catchupQueued++;
      }
      if (rows.length < 50 || !afterId) break;
    }

    while (shouldContinue?.() !== false) {
      const batch = await supabase.from('email_messages')
        .select('id,user_id,overnight_link_user_id,mailbox_email,message_id,imap_uid,received_at,from_text,to_text,cc_text,subject,body_text,body_html,source_type,store,email_type,attachment_count,linked_order_id' +
          (exactIndex ? ',order_ref_keys' : ''))
        .not('overnight_link_user_id','is',null).lte('overnight_link_after',started)
        .order('overnight_link_after').order('received_at').order('id').limit(1);
      if (batch.error) throw batch.error;
      if (!batch.data?.length) return counts();
      for (const email of batch.data) {
        if (shouldContinue?.() === false) return { ...counts(), interrupted_for_schedule:true };
        const key = `${email.user_id}:${lower(email.mailbox_email)}`;
        const owner = email.overnight_link_user_id;
        const owners = currentOwners.get(key);
        let result;
        let failed = false;
        const verifiedOwner = owners?.size === 1 ? [...owners][0] : '';
        const trustedPokemon = retailerSender(email.from_text, 'pokemoncenter') &&
          ['confirmed','processing','shipped','delivered','canceled','refunded'].includes(
            detectRetailerEmailStatus('pokemoncenter',email.subject,email.body_text || '')
          ) && retailerOrderNumbers('pokemoncenter',email.subject,email.body_text,email.body_html).length === 1;
        try {
          const exact = exactIndex && email.order_ref_keys?.length
            ? await lookupExactArchiveTargets(supabase,{ ...email, verified_user_id:verifiedOwner }) : { hits:[], unsafe:false };
          const apply = target => saveParsedMessage(supabase, {
              user_id:target?.user_id || verifiedOwner || owner, archive_user_id:email.user_id, email:email.mailbox_email,
              ingestion_source:email.source_type || 'overnight_archive'
            }, {
              messageId:email.message_id, subject:email.subject, date:new Date(email.received_at),
              from:{text:email.from_text}, to:{text:email.to_text}, cc:{text:email.cc_text},
              text:email.body_text || '', html:email.body_html || '', _attachmentCount:email.attachment_count,
              ...(target ? { _platformOrderNumber:target.order_number, _platformSourceOrderId:target.source_order_id } : {})
            }, email.imap_uid, adjustCredits, confirmPendingAmazonCheckout, {
              ...email, _overnightPhysicalOwners:physicalOwners.get(lower(email.mailbox_email)) || new Set(),
              _overnightShouldContinue:shouldContinue, _exactArchiveOrder:target
            });
          if (exact.hits.length) {
            let savedAny = false;
            for (const target of exact.hits) {
              if (shouldContinue?.() === false) return { ...counts(), interrupted_for_schedule:true };
              result = await apply(target);
              if (result?.interrupted_for_schedule) return { ...counts(), interrupted_for_schedule:true };
              if (result?.saved) { savedAny = true; exactLinked++; }
            }
            result = { ...result, saved:savedAny };
          } else if ((verifiedOwner || trustedPokemon) && !exact.unsafe && shouldContinue?.() !== false) {
            result = await apply(null);
          } else unresolvedOwner++;
        } catch (error) {
          failed = true;
          console.error('[ORDER TRACKER NIGHTLY] Archive row replay failed:', email.id, error.message || error);
        }
        if (result?.interrupted_for_schedule) return { ...counts(), interrupted_for_schedule:true };
        const eventMs = Date.parse(email.received_at);
        const retryAmazon = verifiedOwner && !result?.saved && email.store === 'amazon' &&
          email.email_type === 'confirmed' && eventMs > recentMs;
        const retryUnmatched = (verifiedOwner || trustedPokemon) && result?.reason === 'not_a_platform_order' && eventMs > retrySince;
        const retryOwner = !verifiedOwner && !result?.saved && eventMs > retrySince;
        const keep = failed || retryAmazon || retryUnmatched || retryOwner;
        const changed = await supabase.from('email_messages').update({
          overnight_link_user_id:keep ? owner : null,
          overnight_link_after:new Date(Date.now() + (keep ? 8*60*60000 : 0)).toISOString()
        }).eq('id',email.id);
        if (changed.error) throw changed.error;
        processed++;
        if (result?.saved) linked++;
        if (keep) retry++;
      }
      if (shouldContinue?.() === false) break;
      if (processed % 50 === 0) {
        await releaseMailboxBatchMemory();
        console.log(`[ORDER TRACKER NIGHTLY] link_archive checkpoint: processed=${processed} linked=${linked} retry=${retry}.`);
      }
      await pauseBetweenNightlyMessages();
    }
    return { ...counts(), interrupted_for_schedule:true };
  } finally {
    lease.release();
  }
}

function pendingAmazonVerification(row = {}) {
  const metadata = row.metadata || {};
  const status = lower(row.status || metadata.confirmation_status);
  if (metadata.email_verified_at || Number(row.credits_charged || 0) > 0) return false;
  return status === 'pending_email_verification' || metadata.email_verification_required === true;
}

function amazonPendingRecheckJobView(job) {
  if (!job) return { status:'idle' };
  return {
    id:job.id,
    status:job.status,
    stage:job.stage || 'preparing',
    percent:Number(job.percent || 0),
    message:job.message || '',
    started_at:job.started_at || null,
    finished_at:job.finished_at || null,
    error:job.error || null,
    pending_found:Number(job.pending_found || 0),
    mailboxes_total:Number(job.mailboxes_total || 0),
    mailboxes_completed:Number(job.mailboxes_completed || 0),
    result:job.status === 'complete' ? (job.result || null) : null
  };
}

function amazonCheckoutMailboxCandidates(order = {}, trackedEmail = '') {
  const values = new Set();
  const add = value => {
    const email = lower(value);
    if (email && email.includes('@')) values.add(email);
  };
  const metadata = order.metadata || {};
  [
    trackedEmail,
    metadata.checkout_account_email,
    metadata.account_email,
    metadata.purchase_email,
    metadata.login_email,
    metadata.email,
    findNamedPayloadValue(order.raw_payload || {}, ['checkoutaccountemail','accountemail','purchaseemail','loginemail','email','account'])
  ].forEach(add);
  for (const email of findEmailValues(order.raw_payload || {})) add(email);
  for (const email of findEmailValues(metadata)) add(email);
  return values;
}

async function loadPendingAmazonVerificationOrders(supabase, options = {}) {
  const lookbackMs = Math.max(60 * 60 * 1000, Number(options.lookbackMs || AMAZON_PENDING_RECHECK_LOOKBACK_MS));
  const maxOrders = Math.max(1, Math.min(100, Number(options.maxOrders || AMAZON_PENDING_RECHECK_MAX_ORDERS)));
  const since = new Date(Date.now() - lookbackMs).toISOString();
  let query = supabase.from('orders')
    .select('id,user_id,site,status,credits_charged,created_at,external_order_id,metadata,raw_payload')
    .gte('created_at', since)
    .order('created_at', { ascending:true })
    .limit(1000);
  if (options.userId) query = query.eq('user_id', options.userId);
  const response = await query;
  if (response.error) throw response.error;
  const now = Date.now();
  const requestedOrderIds = new Set((Array.isArray(options.orderIds) ? options.orderIds : []).map(String).filter(Boolean));
  return (response.data || []).filter(order => {
    if (requestedOrderIds.size && !requestedOrderIds.has(String(order.id))) return false;
    if (normalizeStoreKey(order.site || order.metadata?.site || findNamedPayloadValue(order.raw_payload || {}, ['site','store'])) !== 'amazon') return false;
    if (!pendingAmazonVerification(order)) return false;
    if (options.ignoreCooldown === true) return true;
    const lastAttempt = new Date(order.metadata?.amazon_imap_recheck_last_at || 0).getTime();
    return !Number.isFinite(lastAttempt) || lastAttempt <= 0 || now - lastAttempt >= AMAZON_PENDING_RECHECK_COOLDOWN_MS;
  }).slice(0, maxOrders);
}

async function stampPendingAmazonRecheck(supabase, orders = [], detail = {}) {
  const attemptedAt = new Date().toISOString();
  for (const order of orders) {
    const metadata = {
      ...(order.metadata || {}),
      amazon_imap_recheck_last_at:attemptedAt,
      amazon_imap_recheck_attempts:Number(order.metadata?.amazon_imap_recheck_attempts || 0) + 1,
      amazon_imap_recheck_last_result:clean(detail.result || 'scanned').slice(0, 120),
      amazon_imap_recheck_last_error:detail.error ? clean(detail.error).slice(0, 500) : null
    };
    try {
      // Do not overwrite metadata if an overlapping IMAP pass finalized the checkout while this
      // audit stamp was being prepared. Matching the status observed at load time makes the write
      // safe for both pending rows and older ghost-marked rows.
      await supabase.from('orders').update({ metadata }).eq('id', order.id).eq('status', order.status);
    } catch (_) {}
  }
}

async function countPendingAmazonRecheckResults(supabase, sourceOrders = []) {
  const ids = sourceOrders.map(order => order.id).filter(Boolean);
  const current = [];
  for (let i = 0; i < ids.length; i += 100) {
    const response = await supabase.from('orders')
      .select('id,status,credits_charged,metadata')
      .in('id', ids.slice(i, i + 100));
    if (response.error) throw response.error;
    current.push(...(response.data || []));
  }
  const pending = current.filter(pendingAmazonVerification).length;
  return { confirmed:Math.max(0, ids.length - pending), pending };
}

async function runPendingAmazonVerificationRecheck(
  supabase,
  adjustCredits,
  confirmPendingAmazonCheckout,
  options = {}
) {
  const interrupted = { interrupted_for_schedule:true };
  if (options.shouldContinue?.() === false) return interrupted;
  const job = options.job || null;
  if (!job && amazonManualRecheckPriorityActive()) {
    console.log('[AMAZON IMAP RECHECK] Scheduled pending-order sweep yielded to a manual request before starting.');
    return { skipped:true, reason:'manual_amazon_recheck_priority' };
  }
  if (amazonPendingRecheckRunning && options.waitForExisting === true) {
    const waitStartedAt = Date.now();
    let lastWaitLogAt = 0;
    while (amazonPendingRecheckRunning && Date.now() - waitStartedAt < 20 * 60 * 1000) {
      if (job) {
        job.stage = 'waiting_for_amazon_recheck';
        job.percent = Math.max(4, Number(job.percent || 0));
        job.message = 'Another Amazon mailbox recheck is finishing; this manual request is next…';
      }
      if (Date.now() - lastWaitLogAt >= 15000) {
        console.log(`[AMAZON IMAP RECHECK] Manual job ${job?.id || 'unknown'} is waiting for the active Amazon recheck to yield.`);
        lastWaitLogAt = Date.now();
      }
      await waitMs(1000);
    }
  }
  if (amazonPendingRecheckRunning) return { skipped:true, reason:'amazon_recheck_running' };
  amazonPendingRecheckRunning = true;
  try {
    console.log(`[AMAZON IMAP RECHECK] START ${job ? `manual job=${job.id}` : 'scheduled sweep'} requested_orders=${Array.isArray(options.orderIds) && options.orderIds.length ? options.orderIds.join(',') : 'all-pending'}`);
    const pendingOrders = await loadPendingAmazonVerificationOrders(supabase, options);
    console.log(`[AMAZON IMAP RECHECK] ${job ? `Manual job ${job.id}` : 'Scheduled sweep'} found ${pendingOrders.length} pending Amazon checkout(s).`);
    if (job) {
      job.pending_found = pendingOrders.length;
      job.stage = 'mapping_mailboxes';
      job.percent = pendingOrders.length ? 8 : 100;
      job.message = pendingOrders.length
        ? `Found ${pendingOrders.length} pending Amazon checkout${pendingOrders.length === 1 ? '' : 's'}; locating the exact checkout mailboxes…`
        : 'No recent pending Amazon checkout needs another IMAP pass.';
    }
    if (!pendingOrders.length) return { pending_found:0, confirmed:0, still_pending:0, mailboxes_scanned:0, mailbox_failures:0, missing_mailbox:0, details:[] };
    if (!job && amazonManualRecheckPriorityActive()) {
      console.log('[AMAZON IMAP RECHECK] Scheduled pending-order sweep yielded to a manual request after loading pending orders.');
      return { skipped:true, reason:'manual_amazon_recheck_priority' };
    }

    const trackedEmailBySource = new Map();
    const sourceIds = pendingOrders.map(order => order.id).filter(Boolean);
    for (let i = 0; i < sourceIds.length; i += 100) {
      if (options.shouldContinue?.() === false) return interrupted;
      const response = await supabase.from('tracked_orders')
        .select('source_order_id,source_email')
        .in('source_order_id', sourceIds.slice(i, i + 100));
      if (!response.error) {
        for (const tracked of response.data || []) {
          if (tracked.source_order_id && tracked.source_email) trackedEmailBySource.set(String(tracked.source_order_id), lower(tracked.source_email));
        }
      }
    }
    if (job) {
      job.percent = 12;
      job.message = 'Loaded tracked-order email details; matching the checkout to a connected mailbox…';
    }
    if (!job && amazonManualRecheckPriorityActive()) {
      console.log('[AMAZON IMAP RECHECK] Scheduled pending-order sweep yielded to a manual request after loading tracked-order email details.');
      return { skipped:true, reason:'manual_amazon_recheck_priority' };
    }

    const groups = new Map();
    const unmapped = [];
    const ordersByUser = new Map();
    for (const order of pendingOrders) {
      const key = String(order.user_id || '');
      if (!ordersByUser.has(key)) ordersByUser.set(key, []);
      ordersByUser.get(key).push(order);
    }
    for (const [userId, userOrders] of ordersByUser.entries()) {
      if (options.shouldContinue?.() === false) return interrupted;
      if (!job && amazonManualRecheckPriorityActive()) {
        console.log('[AMAZON IMAP RECHECK] Scheduled pending-order sweep yielded to a manual request during mailbox mapping.');
        return { skipped:true, reason:'manual_amazon_recheck_priority' };
      }
      if (!userId) { unmapped.push(...userOrders); continue; }
      if (job) {
        job.percent = Math.max(14, Number(job.percent || 0));
        job.message = `Loading connected mailboxes for the pending Amazon checkout${pendingOrders.length === 1 ? '' : 's'}…`;
      }
      const accounts = await loadScanAccounts(supabase, userId);
      if (!job && amazonManualRecheckPriorityActive()) {
        console.log('[AMAZON IMAP RECHECK] Scheduled pending-order sweep yielded to a manual request after mailbox discovery.');
        return { skipped:true, reason:'manual_amazon_recheck_priority' };
      }
      const accountByEmail = new Map(accounts.map(account => [lower(account.email), account]));
      for (const order of userOrders) {
        const candidates = amazonCheckoutMailboxCandidates(order, trackedEmailBySource.get(String(order.id)) || '');
        const matchedEmails = [...candidates].filter(email => accountByEmail.has(email));
        if (!matchedEmails.length) {
          unmapped.push(order);
          continue;
        }
        for (const email of matchedEmails) {
          const key = `${userId}:${email}`;
          if (!groups.has(key)) groups.set(key, { userId, email, orders:[] });
          groups.get(key).orders.push(order);
        }
      }
    }

    if (job) {
      job.mailboxes_total = groups.size;
      job.stage = 'scanning';
      job.percent = groups.size ? 20 : 100;
      job.message = groups.size
        ? `Replaying ${groups.size} exact Amazon mailbox time window${groups.size === 1 ? '' : 's'}…`
        : 'The pending checkouts do not have a matching connected IMAP mailbox.';
    }
    console.log(`[AMAZON IMAP RECHECK] ${job ? `Manual job ${job.id}` : 'Scheduled sweep'} mapped ${groups.size} mailbox(es); ${unmapped.length} checkout(s) have no connected mailbox match.`);

    const details = [];
    let completed = 0;
    for (const group of groups.values()) {
      if (options.shouldContinue?.() === false) return interrupted;
      if (!job && amazonManualRecheckPriorityActive()) {
        console.log(`[AMAZON IMAP RECHECK] Scheduled pending-order sweep yielded after ${completed} mailbox(es) for a manual request.`);
        return { skipped:true, reason:'manual_amazon_recheck_priority', mailboxes_scanned:completed };
      }
      const earliest = Math.min(...group.orders.map(order => new Date(order.created_at || Date.now()).getTime()).filter(Number.isFinite));
      const replaySinceAt = new Date((Number.isFinite(earliest) ? earliest : Date.now()) - 15 * 60 * 1000).toISOString();
      let result;
      let lastEmailWorkerWaitLogAt = 0;
      try {
        if (job) {
          job.stage = 'waiting_for_email_worker';
          job.percent = Math.max(22, Number(job.percent || 0));
          job.message = `Waiting for the email worker, then checking Amazon mailbox ${completed + 1} of ${groups.size}…`;
        }
        console.log(`[AMAZON IMAP RECHECK] ${job ? `Manual job ${job.id}` : 'Scheduled sweep'} preparing mailbox ${completed + 1}/${groups.size}: ${group.email}.`);
        result = await scanAll(supabase, group.userId, adjustCredits, progress => {
          if (!job) return;
          job.stage = progress.phase === 'waiting_for_global_scan' ? 'waiting_for_email_worker' : 'scanning';
          const accountTotal = Math.max(1, Number(progress.accountTotal || groups.size || 1));
          const accountIndex = Math.max(0, Number(progress.accountIndex || 0));
          job.percent = Math.max(24, Math.min(90, 24 + Math.round((accountIndex / accountTotal) * 66)));
          job.message = progress.email
            ? `Checking Amazon mailbox ${completed + 1} of ${groups.size}: ${progress.email}`
            : `Connected to the email worker; starting Amazon mailbox ${completed + 1} of ${groups.size}…`;
        }, confirmPendingAmazonCheckout, {
          onlyMailboxEmails:[group.email],
          replaySinceAt,
          force:true,
          concurrency:1,
          maxMessagesPerMailbox:750,
          mailboxDeadlineMs:3 * 60 * 1000,
          markAmazonGhostCandidates:false,
          shouldContinue:options.shouldContinue,
          skipOrderSync:options.skipOrderSync,
          waitForEmailWork:options.waitForEmailWork === true,
          emailWorkWaitMs:20 * 60 * 1000,
          onEmailWorkWait:() => {
            if (job) {
              job.stage = 'waiting_for_email_worker';
              job.percent = Math.max(22, Number(job.percent || 0));
              job.message = 'The background IMAP batch is stopping at its next mailbox boundary; this Amazon mailbox is next…';
            }
            if (Date.now() - lastEmailWorkerWaitLogAt >= 15000) {
              console.log(`[AMAZON IMAP RECHECK] ${job ? `Manual job ${job.id}` : 'Scheduled sweep'} waiting for the email worker to release ${group.email}.`);
              lastEmailWorkerWaitLogAt = Date.now();
            }
          }
        });
        if (result?.interrupted_for_schedule || (result?.skipped && options.shouldContinue)) return result;
        const mailboxResult = Array.isArray(result?.results) ? result.results[0] : null;
        const error = mailboxResult?.error || (result?.skipped ? result.reason : '');
        details.push({
          mailbox:group.email,
          orders:group.orders.length,
          checked:Number(result?.checked || 0),
          linked:Number(result?.saved || 0),
          error:error || null
        });
        await stampPendingAmazonRecheck(supabase, group.orders, {
          result:error ? 'failed' : (result?.skipped ? 'deferred' : 'scanned'),
          error
        });
        console.log(`[AMAZON IMAP RECHECK] ${job ? `Manual job ${job.id}` : 'Scheduled sweep'} finished ${group.email}: checked=${Number(result?.checked || 0)} linked=${Number(result?.saved || 0)}${error ? ` error=${error}` : ''}.`);
      } catch (error) {
        details.push({ mailbox:group.email, orders:group.orders.length, checked:0, linked:0, error:error.message || String(error) });
        await stampPendingAmazonRecheck(supabase, group.orders, { result:'failed', error:error.message || String(error) });
        console.error(`[AMAZON IMAP RECHECK] ${job ? `Manual job ${job.id}` : 'Scheduled sweep'} failed ${group.email}:`, error.message || error);
      }
      completed++;
      if (job) {
        job.mailboxes_completed = completed;
        job.percent = 10 + Math.round((completed / Math.max(1, groups.size)) * 82);
        job.message = `Checked Amazon mailbox ${completed} of ${groups.size}; verifying which pending checkouts finalized…`;
      }
      await releaseMailboxBatchMemory();
    }

    if (!job && amazonManualRecheckPriorityActive()) {
      console.log(`[AMAZON IMAP RECHECK] Scheduled pending-order sweep yielded after ${completed} mailbox(es) for a manual request.`);
      return { skipped:true, reason:'manual_amazon_recheck_priority', mailboxes_scanned:completed };
    }

    if (unmapped.length) await stampPendingAmazonRecheck(supabase, unmapped, { result:'mailbox_not_connected' });
    const counts = await countPendingAmazonRecheckResults(supabase, pendingOrders);
    return {
      pending_found:pendingOrders.length,
      confirmed:counts.confirmed,
      still_pending:counts.pending,
      mailboxes_scanned:details.filter(detail => !detail.error).length,
      mailbox_failures:details.filter(detail => detail.error).length,
      missing_mailbox:unmapped.length,
      details
    };
  } finally {
    amazonPendingRecheckRunning = false;
  }
}

function startPendingAmazonRecheckJob(supabase, adjustCredits, confirmPendingAmazonCheckout, options = {}) {
  const orderIds = [...new Set((Array.isArray(options.orderIds) ? options.orderIds : []).map(String).filter(Boolean))];
  const key = orderIds.length ? `orders:${orderIds.sort().join(',')}` : 'all-pending';
  const current = [...amazonPendingRecheckJobs.values()].find(item => item.status === 'running' && item.key === key);
  if (current?.status === 'running') return current;
  const job = {
    id:crypto.randomUUID(),
    key,
    status:'running',
    stage:'preparing',
    percent:2,
    message:'Loading recent pending Amazon checkouts…',
    started_at:new Date().toISOString(),
    pending_found:0,
    mailboxes_total:0,
    mailboxes_completed:0
  };
  amazonPendingRecheckJobs.set(job.id, job);
  amazonManualRecheckPriority = { job_id:job.id, requested_at:Date.now() };
  console.log(`[AMAZON IMAP RECHECK] Manual request ${job.id} queued${orderIds.length ? ` for order ${orderIds.join(',')}` : ' for all pending Amazon orders'}.`);
  setImmediate(async () => {
    try {
      job.result = await runPendingAmazonVerificationRecheck(supabase, adjustCredits, confirmPendingAmazonCheckout, {
        job,
        ignoreCooldown:true,
        lookbackMs:72 * 60 * 60 * 1000,
        maxOrders:100,
        waitForEmailWork:true,
        waitForExisting:true,
        orderIds
      });
      job.status = 'complete';
      job.stage = 'complete';
      job.percent = 100;
      job.finished_at = new Date().toISOString();
      job.message = `Amazon recheck complete: ${job.result.confirmed || 0} checkout${Number(job.result.confirmed || 0) === 1 ? '' : 's'} confirmed; ${job.result.still_pending || 0} still waiting for a matching Amazon email.`;
    } catch (error) {
      job.status = 'error';
      job.stage = 'error';
      job.error = error.message || String(error);
      job.message = 'The pending Amazon recheck stopped before completion.';
      job.finished_at = new Date().toISOString();
      console.error(`[AMAZON IMAP RECHECK] Manual job ${job.id} stopped:`, error.message || error);
    } finally {
      if (amazonManualRecheckPriority?.job_id === job.id) amazonManualRecheckPriority = null;
    }
  });
  return job;
}

function scanJobView(job) {
  if (!job) return null;
  return {
    id: job.id, status: job.status, phase: job.phase, percent: job.percent,
    message: job.message, accountIndex: job.accountIndex, accountTotal: job.accountTotal,
    email: job.email || null, checked: job.checked || 0, total: job.total || 0,
    startedAt: job.startedAt, completedAt: job.completedAt || null,
    error: job.error || null, result: job.result || null
  };
}

function startUserScanJob(supabase, userId, adjustCredits, confirmPendingAmazonCheckout) {
  const current = userScanJobs.get(String(userId));
  if (current?.status === 'running') return current;
  const job = { id: `${userId}:${Date.now()}`, status: 'running', phase: 'starting', percent: 1, message: 'Preparing connected mailboxes…', accountIndex: 0, accountTotal: 0, checked: 0, total: 0, startedAt: new Date().toISOString() };
  userScanJobs.set(String(userId), job);
  Promise.resolve().then(async () => {
    try {
      const result = await scanAll(supabase, userId, adjustCredits, progress => {
        job.phase = progress.phase || 'scanning';
        job.accountIndex = Number(progress.accountIndex || 0);
        job.accountTotal = Number(progress.accountTotal || 0);
        job.email = progress.email || job.email;
        job.checked = Number(progress.checked || 0);
        job.total = Number(progress.total || 0);
        const accountFraction = job.accountTotal ? job.accountIndex / job.accountTotal : 0;
        const messageFraction = job.total ? Math.min(1, job.checked / job.total) : 0;
        job.percent = Math.max(2, Math.min(98, Math.round((accountFraction + (messageFraction / Math.max(1, job.accountTotal))) * 96)));
        job.message = job.email ? `Scanning ${job.email} (${Math.min(job.checked, job.total || job.checked)} of ${job.total || 'new'} messages)…` : 'Scanning connected mailboxes…';
      }, confirmPendingAmazonCheckout);
      job.status = 'complete'; job.phase = 'complete'; job.percent = 100; job.message = 'Email scan complete.'; job.completedAt = new Date().toISOString(); job.result = result;
    } catch (error) {
      job.status = 'failed'; job.phase = 'failed'; job.percent = 100; job.message = 'Email scan finished with an error.'; job.error = error.message; job.completedAt = new Date().toISOString();
    }
  });
  return job;
}

async function tcgToken() {
  const publicKey = clean(process.env.TCGPLAYER_PUBLIC_KEY);
  const privateKey = clean(process.env.TCGPLAYER_PRIVATE_KEY);
  if (!publicKey || !privateKey) throw new Error('TCGplayer API keys are not configured');
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: publicKey, client_secret: privateKey });
  const resp = await fetch('https://api.tcgplayer.com/token', { method: 'POST', headers: {'content-type':'application/x-www-form-urlencoded'}, body });
  if (!resp.ok) throw new Error(`TCGplayer authorization failed (${resp.status})`);
  return (await resp.json()).access_token;
}


async function persistVerifiedMailbox(supabase, userId, profileId, email, password) {
  const cleanProfileId = clean(profileId);
  if (!cleanProfileId) return { saved: false, reason: 'profile_id_missing' };

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('id,user_id,account_type')
    .eq('id', cleanProfileId)
    .eq('user_id', userId)
    .maybeSingle();
  if (profileError || !profile) return { saved: false, reason: 'profile_not_found' };

  // Always keep the legacy account row synchronized because every deployment has this table.
  const { data: existingRows, error: existingError } = await supabase
    .from('accounts')
    .select('id')
    .eq('profile_id', cleanProfileId)
    .limit(1);
  if (existingError) throw existingError;
  const payload = {
    profile_id: cleanProfileId,
    provider: clean(profile.account_type || 'target'),
    login_email: email,
    gmail_app_password: password
  };
  if (existingRows?.[0]?.id) {
    const { error } = await supabase.from('accounts').update(payload).eq('id', existingRows[0].id);
    if (error) throw error;
  } else {
    const { error } = await supabase.from('accounts').insert(payload);
    if (error) throw error;
  }

  // Keep the newer per-store credential row synchronized when that migration exists.
  try {
    const store = lower(profile.account_type || 'target') || 'target';
    const { data: existingCredential } = await supabase
      .from('profile_store_credentials')
      .select('id')
      .eq('profile_id', cleanProfileId)
      .eq('store', store)
      .maybeSingle();
    const credentialPayload = {
      profile_id: cleanProfileId,
      store,
      login_email: email,
      gmail_app_password: password
    };
    if (existingCredential?.id) await supabase.from('profile_store_credentials').update(credentialPayload).eq('id', existingCredential.id);
    else await supabase.from('profile_store_credentials').insert(credentialPayload);
  } catch (_) {
    // The legacy accounts row above remains the canonical fallback.
  }

  return { saved: true, profile_id: cleanProfileId };
}


function aycdConfig() {
  const baseUrl = clean(process.env.AYCD_INBOX_API_BASE_URL || process.env.AYCD_INBOX_API_URL).replace(/\/$/, '');
  const apiKey = clean(process.env.AYCD_INBOX_API_KEY);
  const searchPath = clean(process.env.AYCD_INBOX_SEARCH_PATH || '/mail/search');
  return {
    // AYCD's Inbox API key alone is intended for supported local AYCD clients. A Render service also
    // needs an externally reachable endpoint (UpLink/bridge). Never treat the key by itself as remote access.
    enabled: lower(process.env.AYCD_INBOX_ENABLED || 'false') === 'true' && !!baseUrl && !!apiKey,
    baseUrl,
    apiKey,
    searchPath: searchPath.startsWith('/') ? searchPath : `/${searchPath}`,
    timeoutMs: Math.max(5000, Number(process.env.AYCD_INBOX_TIMEOUT_MS || 30000)),
    maxResults: Math.max(25, Math.min(2000, Number(process.env.AYCD_INBOX_MAX_RESULTS || 500)))
  };
}

function aycdHeaders(apiKey) {
  return {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'Authorization': `Bearer ${apiKey}`,
    'X-API-Key': apiKey,
    'api-key': apiKey
  };
}

function normalizeAycdMessages(payload) {
  const source = Array.isArray(payload) ? payload
    : Array.isArray(payload?.messages) ? payload.messages
    : Array.isArray(payload?.emails) ? payload.emails
    : Array.isArray(payload?.data) ? payload.data
    : Array.isArray(payload?.results) ? payload.results
    : [];
  return source.map((m, index) => ({
    uid: clean(m.uid || m.id || m.message_id || m.messageId || `aycd-${index}`),
    subject: clean(m.subject || m.title),
    from: clean(m.from?.text || m.from || m.sender || m.sender_email || m.senderEmail),
    text: clean(m.text || m.body_text || m.bodyText || m.body || m.snippet),
    html: m.html || m.body_html || m.bodyHtml || null,
    messageId: clean(m.message_id || m.messageId || m.id),
    date: m.date || m.received_at || m.receivedAt || m.created_at || m.createdAt || new Date().toISOString(),
    mailboxEmail: lower(m.account_email || m.accountEmail || m.mailbox || m.email_account || '')
  })).filter(m => m.subject || m.text || m.html);
}

async function fetchAycdMessages(query = '') {
  const cfg = aycdConfig();
  if (!cfg.enabled) return { configured: false, messages: [] };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    const response = await fetch(`${cfg.baseUrl}${cfg.searchPath}`, {
      method: 'POST',
      headers: aycdHeaders(cfg.apiKey),
      body: JSON.stringify({ query, search: query, limit: cfg.maxResults, max_results: cfg.maxResults }),
      signal: controller.signal
    });
    const text = await response.text();
    let payload = {};
    try { payload = text ? JSON.parse(text) : {}; } catch (_) { payload = { raw: text }; }
    if (!response.ok) throw new Error(payload?.error || payload?.message || `AYCD Inbox API returned ${response.status}`);
    return { configured: true, messages: normalizeAycdMessages(payload), raw_count: Number(payload?.count || 0) };
  } finally {
    clearTimeout(timer);
  }
}

async function scanAycdForUser(supabase, userId, adjustCredits = null, confirmPendingAmazonCheckout = null) {
  const cfg = aycdConfig();
  if (!cfg.enabled) return { configured: false, checked: 0, matched: 0, ignored: 0 };
  const serviceOrders = await loadServiceOrders(supabase, userId);
  const refs = [...new Set(serviceOrders.flatMap(collectOrderRefs))].filter(Boolean);
  if (!refs.length) return { configured: true, checked: 0, matched: 0, ignored: 0 };
  // Keep the request broad enough for AYCD implementations that accept plain text search.
  const query = refs.slice(0, 250).join(' OR ');
  const result = await fetchAycdMessages(query);
  let matched = 0, ignored = 0;
  for (const m of result.messages) {
    const account = {
      user_id: userId,
      profile_id: null,
      email: m.mailboxEmail || 'aycd-inbox@connected.local',
      provider: { name: 'aycd', host: '', port: 0, secure: true }
    };
    const parsed = {
      subject: m.subject,
      from: { text: m.from },
      text: m.text,
      html: m.html,
      messageId: m.messageId,
      date: new Date(m.date)
    };
    const saved = await saveParsedMessage(supabase, account, parsed, m.uid, adjustCredits, confirmPendingAmazonCheckout);
    if (saved?.ignored) ignored += 1; else matched += 1;
  }
  return { configured: true, checked: result.messages.length, matched, ignored };
}

function registerOrderTracker({ app, supabase, auth, admin, adjustUserCredits, confirmPendingAmazonCheckout, recoverDiscordCheckout }) {
  registerUniversalOrderTracker({ app,supabase,auth });
  const { TIME_ZONE:ORDER_EMAIL_TIME_ZONE, createOvernightEmailTick } = require('./overnight-order-email');
  checkoutScanRuntime = async (userId, orderIds) => {
    // Show new checkout rows as they arrive, without scanning mail or reading every prior order.
    const accounts = await loadScanAccounts(supabase, userId);
    for (let offset = 0; offset < orderIds.length; offset += 100) {
      const result = await supabase.from('orders').select('*').eq('user_id', userId).in('id', orderIds.slice(offset, offset + 100));
      if (result.error) throw result.error;
      if (result.data?.length) await syncServiceOrders(supabase, userId, accounts, { serviceOrders:result.data });
    }
  };

  registerDiscordHistoryImport({
    app,
    supabase,
    auth,
    finalizeImportedOrders: async (userId, serviceOrders = []) => {
      if (!serviceOrders.length) return { tracker_orders:0, email_repair_queued:0 };
      const accounts = await loadScanAccounts(supabase, userId);
      await syncServiceOrders(supabase, userId, accounts, { serviceOrders });

      const tracked = [];
      const sourceIds = serviceOrders.map(order => order.id).filter(Boolean);
      for (let i = 0; i < sourceIds.length; i += 100) {
        const result = await supabase.from('tracked_orders')
          .select('id,source_order_id,source_email,order_number')
          .in('source_order_id', sourceIds.slice(i, i + 100));
        if (result.error) throw result.error;
        tracked.push(...(result.data || []));
      }

      const searchableSourceIds = new Set(serviceOrders
        .filter(order => order.metadata?.has_retailer_order_number === true)
        .map(order => String(order.id)));
      const repairIds = tracked.filter(order =>
        searchableSourceIds.has(String(order.source_order_id)) &&
        lower(order.source_email).includes('@') &&
        lower(order.source_email) !== 'waiting-for-imap@local' &&
        clean(order.order_number)
      ).map(order => String(order.id));

      // Exact historical IMAP searches can take a while. Finish the import immediately and repair
      // confirmation/shipping/delivery evidence in bounded background batches. Every batch is
      // idempotent, so a Render restart can be followed by the normal Reconcile button safely.
      if (repairIds.length) setImmediate(async () => {
        for (let i = 0; i < repairIds.length; i += 10) {
          try {
            await runHistoricalOrderEmailRepair(supabase, userId, adjustUserCredits, confirmPendingAmazonCheckout, {
              maxOrders:10,
              priorityOrderIds:repairIds.slice(i, i + 10),
              waitForEmailWork:true
            });
          } catch (error) {
            console.error('[DISCORD HISTORY] Exact historical email repair failed:', error.message || error);
          }
        }
      });

      return { tracker_orders:tracked.length, email_repair_queued:repairIds.length };
    }
  });

  registerDiscordCheckoutRecovery({
    app,
    supabase,
    auth,
    recoverDiscordCheckout
  });

  app.post('/admin/email-center/import-aycd-accounts', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only.' });
    try {
      const csvText = String(req.body?.csv || '');
      if (!csvText.trim()) return res.status(400).json({ error: 'Choose an AYCD CSV export first.' });
      if (Buffer.byteLength(csvText, 'utf8') > 8 * 1024 * 1024) return res.status(413).json({ error: 'CSV is too large for a single import.' });
      const records = parseCsvRecords(csvText);
      if (!records.length) return res.status(400).json({ error: 'No account rows were found in the CSV.' });
      const ownerMap = await buildMailboxOwnerMap(supabase);
      let imported = 0, ready = 0, placeholders = 0, matched = 0, ambiguous = 0, unsupported = 0;
      const errors = [];
      for (const record of records) {
        const email = lower(record.Username || record.Email || record.email);
        if (!email || !email.includes('@')) continue;
        const provider = clean(record.Provider || providerForEmail(email)?.name || '');
        const inferred = providerForEmail(email);
        const rawHost = clean(record.Host || inferred?.host || '');
        const rawPort = Number(record.Port || inferred?.port || 993) || 993;
        const rawSecure = record['Requires SSL'] === '' ? (inferred?.secure !== false) : !/^(false|0|no)$/i.test(clean(record['Requires SSL']));
        const refreshToken = clean(record['OAuth2 Refresh Token']);
        const clientId = clean(record['OAuth2 Client ID']);
        const clientSecret = clean(record['OAuth2 Client Secret']);
        const appPassword = clean(record['App Password']);
        const password = clean(record.Password);
        const loginType = clean(record['Login Type'] || record['IMAP Auth Method']);
        let authMethod = refreshToken && clientId ? 'oauth2' : (appPassword ? 'app_password' : (password ? 'password' : 'unsupported'));
        const p = lower(provider);
        // Outlook/Hotmail basic auth is no longer a dependable server-side path. Do not mark
        // a password-only Microsoft row ready; keep it visible as unsupported until OAuth exists.
        if (/outlook|hotmail|microsoft|live/.test(p) && authMethod === 'password') authMethod = 'unsupported';
        const isPlaceholder = authMethod === 'unsupported';
        const match = ownerMap.get(email) || { match_status:'unmatched', matched_user_id:null, matched_profile_id:null };
        const row = {
          imported_by_user_id: req.user_id,
          email, provider, category: clean(record.Category),
          imap_host: rawHost || null, imap_port: rawPort, imap_secure: rawSecure,
          folders: clean(record.Folders) || null, login_type: loginType || null, auth_method: authMethod,
          password_enc: password ? encrypt(password) : null,
          app_password_enc: appPassword ? encrypt(appPassword) : null,
          refresh_token_enc: refreshToken ? encrypt(refreshToken) : null,
          client_id_enc: clientId ? encrypt(clientId) : null,
          client_secret_enc: clientSecret ? encrypt(clientSecret) : null,
          mail_proxy_enc: clean(record['Mail Proxy']) ? encrypt(clean(record['Mail Proxy'])) : null,
          browser_proxy_enc: clean(record['Browser Proxy']) ? encrypt(clean(record['Browser Proxy'])) : null,
          is_enabled: !isPlaceholder, is_placeholder: isPlaceholder,
          status: isPlaceholder ? 'placeholder' : 'ready', last_error: null,
          matched_user_id: match.matched_user_id, matched_profile_id: match.matched_profile_id, match_status: match.match_status,
          updated_at: new Date().toISOString()
        };
        const result = await supabase.from('imported_mail_accounts').upsert(row, { onConflict:'imported_by_user_id,email' });
        if (result.error) { errors.push(`${email}: ${result.error.message}`); continue; }
        imported++; if (isPlaceholder) placeholders++; else ready++;
        if (match.match_status === 'matched') matched++; else if (match.match_status === 'ambiguous') ambiguous++;
        if (authMethod === 'unsupported') unsupported++;
      }
      res.json({ success:true, imported, ready, placeholders, matched, ambiguous, unsupported, errors:errors.slice(0,25), message:`Imported ${imported} AYCD account rows. ${ready} are ready for direct scanning.` });
    } catch (error) { res.status(500).json({ error:error.message }); }
  });

  app.get('/admin/email-center/imported-accounts', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only.' });
    const { data, error } = await supabase.from('imported_mail_accounts')
      .select('id,email,provider,category,auth_method,is_enabled,is_placeholder,status,last_error,last_test_at,last_scan_at,last_success_at,match_status,matched_user_id,matched_profile_id,created_at,updated_at')
      .eq('imported_by_user_id', req.user_id).order('email');
    if (error) return res.status(500).json({ error:error.message });
    const rows = data || [];
    const summary = rows.reduce((a,r) => { a.total++; a[r.status || 'unknown']=(a[r.status || 'unknown']||0)+1; if(r.is_enabled)a.enabled++; if(r.match_status==='matched')a.matched++; if(r.match_status==='ambiguous')a.ambiguous++; return a; }, {total:0,enabled:0,matched:0,ambiguous:0});
    res.json({ accounts:rows, summary });
  });

  app.post('/admin/email-center/imported-accounts/rematch', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only.' });
    try { res.json({ success:true, ...(await refreshImportedMailboxMatches(supabase, req.user_id)) }); }
    catch (error) { res.status(500).json({ error:error.message }); }
  });

  app.patch('/admin/email-center/imported-accounts/:id', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only.' });
    const patch = { updated_at:new Date().toISOString() };
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'is_enabled')) patch.is_enabled = !!req.body.is_enabled;
    const { data, error } = await supabase.from('imported_mail_accounts').update(patch).eq('id',req.params.id).eq('imported_by_user_id',req.user_id).select('id,email,is_enabled,status').maybeSingle();
    if (error) return res.status(500).json({error:error.message});
    res.json({success:true,account:data});
  });

  app.post('/admin/email-center/imported-accounts/:id/test', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error: 'Super admin only.' });
    try {
      const { data:row, error } = await supabase.from('imported_mail_accounts').select('*').eq('id',req.params.id).eq('imported_by_user_id',req.user_id).maybeSingle();
      if (error || !row) return res.status(404).json({error:error?.message || 'Imported account not found.'});
      const provider = providerFromImportedRow(row); if(!provider) return res.status(400).json({error:'No supported IMAP host is available for this row.'});
      const account = { user_id:row.matched_user_id||row.imported_by_user_id, archive_user_id:row.imported_by_user_id, profile_id:row.matched_profile_id||null, email:lower(row.email), provider, imported_account_id:row.id, auth_method:lower(row.auth_method), refresh_token_enc:row.refresh_token_enc, client_id_enc:row.client_id_enc, client_secret_enc:row.client_secret_enc, app_password_enc:row.app_password_enc, password_enc:row.password_enc, ingestion_source:'aycd_import' };
      const client = createGuardedImapFlow({ host:provider.host,port:provider.port,secure:provider.secure,auth:await imapAuthForAccount(supabase,account),logger:false,connectionTimeout:20000,greetingTimeout:20000,socketTimeout:30000 });
      await client.connect(); const lock=await client.getMailboxLock('INBOX'); let messages=0; try{messages=Number(client.mailbox?.exists||0);}finally{lock.release();} await client.logout();
      await supabase.from('imported_mail_accounts').update({status:'connected',last_error:null,last_test_at:new Date().toISOString(),updated_at:new Date().toISOString()}).eq('id',row.id);
      res.json({success:true,email:row.email,provider:provider.name,messages});
    } catch (error) {
      try { await supabase.from('imported_mail_accounts').update({status:'error',last_error:String(error.message||error).slice(0,1000),last_test_at:new Date().toISOString(),updated_at:new Date().toISOString()}).eq('id',req.params.id).eq('imported_by_user_id',req.user_id); } catch (_) {}
      res.status(400).json({error:error.message});
    }
  });
  app.post('/admin/email-center/imported-accounts/:id/rescan-history', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error:'Super admin only.' });
    try {
      const { data:row, error } = await supabase.from('imported_mail_accounts').select('*')
        .eq('id',req.params.id).eq('imported_by_user_id',req.user_id).maybeSingle();
      if (error || !row) return res.status(404).json({ error:error?.message || 'Imported account not found.' });
      const resetAt = new Date().toISOString();
      const reset = await supabase.from('imported_mail_accounts').update({
        folder_state:{}, last_scan_at:null, last_success_at:null, last_error:null, status:'ready', updated_at:resetAt
      }).eq('id',row.id);
      if (reset.error) throw reset.error;
      // Also clear the legacy scan checkpoint for the same mailbox if one exists.
      try {
        await supabase.from('imap_scan_accounts').update({ last_seen_uid:0, last_scan_at:null, last_success_at:null, last_error:null })
          .eq('email', lower(row.email));
      } catch (_) {}
      const provider = providerFromImportedRow(row);
      if (provider) {
        const account = { user_id:row.matched_user_id||row.imported_by_user_id, archive_user_id:row.imported_by_user_id,
          profile_id:row.matched_profile_id||null, email:lower(row.email), provider, imported_account_id:row.id,
          auth_method:lower(row.auth_method), refresh_token_enc:row.refresh_token_enc, client_id_enc:row.client_id_enc,
          client_secret_enc:row.client_secret_enc, app_password_enc:row.app_password_enc, password_enc:row.password_enc,
          folders:row.folders, folder_state:{}, ingestion_source:'aycd_import' };
        Promise.resolve().then(() => scanImportedAccount(supabase, account, adjustUserCredits, null, confirmPendingAmazonCheckout))
          .catch(err => console.error(`[DIRECT IMAP] History rescan failed ${row.email}:`, err.message || err));
      }
      res.status(202).json({ success:true, email:row.email, message:'Mailbox history checkpoint reset and rescan started.' });
    } catch (error) { res.status(500).json({ error:error.message }); }
  });

  app.post('/orders/imap-test', auth, async (req, res) => {
    const email = lower(req.body?.email);
    const provider = providerForEmail(email);
    const password = normalizeMailboxPassword(req.body?.password, provider?.name);
    if (!email || !provider) {
      return res.status(400).json({ error: 'Enter a supported Gmail, Outlook, Yahoo, or iCloud email address.' });
    }
    if (!password) {
      return res.status(400).json({ error: 'Enter the mailbox app password before testing.' });
    }

    const client = createGuardedImapFlow({
      host: provider.host,
      port: provider.port,
      secure: provider.secure,
      auth: { user: email, pass: password },
      logger: false,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 20000
    });

    try {
      await client.connect();
      const lock = await client.getMailboxLock('INBOX');
      let mailbox = null;
      try {
        mailbox = { name: client.mailbox?.path || 'INBOX', messages: Number(client.mailbox?.exists || 0) };
      } finally {
        lock.release();
      }
      await client.logout();
      const persisted = await persistVerifiedMailbox(supabase, req.user_id, req.body?.profile_id, email, password);
      if (persisted.saved) {
        // Register the verified mailbox immediately. Do not depend on a second discovery pass before
        // the Order Tracker page can display the connected account.
        await upsertScanState(supabase, {
          user_id: req.user_id,
          profile_id: persisted.profile_id,
          email,
          provider
        }, { is_enabled: true, last_error: null });
      }
      return res.json({
        success: true,
        provider: provider.name,
        email,
        mailbox,
        saved: persisted.saved,
        profile_id: persisted.profile_id || null,
        message: persisted.saved
          ? `IMAP connected and linked to this profile for ${email}.`
          : `IMAP connected successfully to ${email}. Save the profile, then test again to link it.`
      });
    } catch (err) {
      try { client.close(); } catch (_) {}
      const raw = String(err?.responseText || err?.message || 'IMAP connection failed');
      let message = raw;
      if (/authentication|auth|credentials|invalid|login failed/i.test(raw)) {
        message = provider.name === 'gmail'
          ? 'Gmail rejected the login. Confirm 2-Step Verification is enabled and use a 16-character Google App Password, not the normal Gmail password.'
          : `${provider.name} rejected the mailbox login. Confirm the email and app password are correct.`;
      } else if (/timeout|timed out/i.test(raw)) {
        message = 'The mailbox connection timed out. Try again in a moment.';
      }
      return res.status(400).json({ error: message, provider: provider.name });
    }
  });



  async function decorateTrackedOrdersWithEmails(userId, orders = [], allowGlobalPokemonLookup = false) {
    // Keep repaired entry rows for audit, but don't show them as purchases in Order Tracker.
    const possibleEntries = [...new Set(orders.filter(order => lower(order.store) === 'target'
      && order.source_order_id && Number(order.credits_spent || 0) === 0).map(order => order.source_order_id))];
    const entryIds = new Set();
    for (let i = 0; i < possibleEntries.length; i += 100) {
      const result = await supabase.from('orders').select('id')
        .eq('user_id', userId).in('id', possibleEntries.slice(i, i + 100))
        .not('metadata->>shikari_raffle_entry_corrected_at', 'is', null);
      if (!result.error) for (const order of result.data || []) entryIds.add(String(order.id));
    }
    if (entryIds.size) orders = orders.filter(order => !entryIds.has(String(order.source_order_id)));
    const ids = (orders || []).map(o => o.id).filter(Boolean);
    if (!ids.length) return orders || [];
    const emptyCounts = () => ({ total:0, confirmed:0, processing:0, shipped:0, delivered:0, canceled:0, refunded:0, unknown:0 });
    const counts = new Map(ids.map(id => [String(id), emptyCounts()]));
    const receivingMailboxes = new Map(ids.map(id => [String(id), new Set()]));
    const seenMessages = new Map(ids.map(id => [String(id), new Set()]));
    const addEmail = (orderId, email = {}, eventType = '') => {
      const id = String(orderId || '');
      const c = counts.get(id);
      if (!c) return;
      const t = lower(eventType || email.email_type || 'unknown');
      const candidateMailbox = lower(email.mailbox_email || '');
      const messageKey = clean(email.message_id) || clean(email.id) || `${t}|${candidateMailbox}|${clean(email.order_number)}`;
      const mailbox = messageKey.startsWith('manual-pdf:') ? '' : candidateMailbox;
      if (seenMessages.get(id).has(messageKey)) return;
      seenMessages.get(id).add(messageKey);
      c.total += 1;
      c[t] = (c[t] || 0) + 1;
      if (mailbox) receivingMailboxes.get(id).add(mailbox);
    };

    try {
      const { data, error } = await supabase.from('tracked_order_emails')
        .select('order_id,event_type,email_messages!inner(id,message_id,mailbox_email,email_type,order_number)')
        .in('order_id', ids);
      if (!error) {
        for (const row of data || []) {
          addEmail(row.order_id, row.email_messages || {}, row.event_type);
        }
      }
    } catch (_) {}
    // Always merge legacy links. The junction table can exist yet be empty for older rows, so a
    // successful junction query must not suppress linked_order_id records.
    try {
      const { data } = await supabase.from('email_messages')
        .select('id,message_id,linked_order_id,email_type,mailbox_email,order_number')
        .in('linked_order_id', ids);
      for (const row of data || []) addEmail(row.linked_order_id, row, row.email_type);
    } catch (_) {}

    // saveParsedMessage records a durable order event even when the optional Email Center row or
    // junction link cannot be created. Those events include the physical receiving mailbox and
    // Message-ID, so they are the authoritative fallback for "Actually received by" and buttons.
    try {
      for (let i = 0; i < ids.length; i += 100) {
        const result = await supabase.from('tracked_order_events')
          .select('id,order_id,status,event_at,subject,message_id,source_email')
          .in('order_id', ids.slice(i, i + 100));
        if (result.error) continue;
        for (const event of result.data || []) {
          addEmail(event.order_id, {
            id:`event:${event.id}`,
            message_id:event.message_id,
            mailbox_email:event.source_email,
            email_type:event.status
          }, event.status);
        }
      }
    } catch (_) {}

    // Super-admins may view exact-P-number Pokemon Center mail from the complete website archive.
    // This is also a read-time safety net for legacy receipt rows whose cross-user junction link
    // was deleted by an older profile-identity repair.
    if (allowGlobalPokemonLookup) {
      const refToOrderIds = new Map();
      const messageIdToOrderIds = new Map();
      for (const order of orders || []) {
        if (normalizeStoreKey(order.store || '') !== 'pokemoncenter') continue;
        const ref = normalizeOrderRef(order.order_number);
        if (!/^P\d{6,}$/i.test(ref)) continue;
        if (!refToOrderIds.has(ref)) refToOrderIds.set(ref, []);
        refToOrderIds.get(ref).push(String(order.id));
        const messageId = clean(order.last_message_id);
        if (messageId) {
          if (!messageIdToOrderIds.has(messageId)) messageIdToOrderIds.set(messageId, []);
          messageIdToOrderIds.get(messageId).push(String(order.id));
        }
      }
      const refs = [...refToOrderIds.keys()];
      for (let i = 0; i < refs.length; i += 75) {
        try {
          const result = await supabase.from('email_messages')
            .select('id,message_id,order_number,email_type,mailbox_email,store')
            .in('store', ['pokemon','pokemoncenter'])
            .in('order_number', refs.slice(i, i + 75));
          if (result.error) continue;
          for (const email of result.data || []) {
            for (const orderId of refToOrderIds.get(normalizeOrderRef(email.order_number)) || []) {
              addEmail(orderId, email, email.email_type);
            }
          }
        } catch (_) {}
      }
      // Legacy cleanup could clear both link tables after the tracker had already copied the
      // receipt body. last_message_id is a second exact pointer to the archived physical inbox.
      const messageIds = [...messageIdToOrderIds.keys()];
      for (let i = 0; i < messageIds.length; i += 75) {
        try {
          const result = await supabase.from('email_messages')
            .select('id,message_id,order_number,email_type,mailbox_email,store')
            .in('message_id', messageIds.slice(i, i + 75));
          if (result.error) continue;
          for (const email of result.data || []) {
            for (const orderId of messageIdToOrderIds.get(clean(email.message_id)) || []) {
              addEmail(orderId, email, email.email_type);
            }
          }
        } catch (_) {}
      }
    }
    const itemMap = new Map(ids.map(id => [String(id), []]));
    const shipmentMap = new Map(ids.map(id => [String(id), []]));
    const shippingZipByProfile = new Map();
    const profileIds = [...new Set((orders || []).map(order => order.profile_id).filter(Boolean).map(String))];
    // Pokemon Center's public order-details page needs only the P-order number and shipping ZIP.
    // Return that single address field with the user's own order; never expose the full address.
    try {
      for (let i = 0; i < profileIds.length; i += 100) {
        const r = await supabase.from('addresses').select('profile_id,zip').in('profile_id', profileIds.slice(i, i + 100));
        if (r.error) throw r.error;
        for (const row of r.data || []) {
          const zip = normalizeUsPostalCode(row.zip);
          if (zip && !shippingZipByProfile.has(String(row.profile_id))) shippingZipByProfile.set(String(row.profile_id), zip);
        }
      }
    } catch (_) { /* Optional enrichment; the UI can ask for the ZIP if an old order has no profile. */ }
    try {
      for (let i=0;i<ids.length;i+=100) {
        const r=await supabase.from('tracked_order_items').select('*').in('order_id',ids.slice(i,i+100)).order('created_at');
        if (r.error) throw r.error;
        for (const row of r.data||[]) (itemMap.get(String(row.order_id))||[]).push(row);
      }
      for (let i=0;i<ids.length;i+=100) {
        const r=await supabase.from('tracked_order_shipments').select('*').in('order_id',ids.slice(i,i+100)).order('created_at');
        if (r.error) throw r.error;
        for (const row of r.data||[]) {
          const trackingNumber = normalizeTrackingNumber(row.tracking_number);
          if (!trackingNumber) continue;
          (shipmentMap.get(String(row.order_id))||[]).push({
            ...row,
            tracking_number:trackingNumber,
            tracking_url:carrierTrackingUrl(row.carrier || detectCarrierFromTracking(trackingNumber), trackingNumber)
          });
        }
      }
    } catch (_) { /* item-level migration is optional until installed */ }
    return (orders || []).map(o => {
      const id = String(o.id);
      const emailCounts = counts.get(id) || emptyCounts();
      const mailboxes = [...(receivingMailboxes.get(id) || [])].sort();
      const expected = lower(o.source_email || '');
      const trackingNumber = normalizeTrackingNumber(o.tracking_number);
      return {
        ...o,
        shipping_zip:normalizeUsPostalCode(o.shipping_zip || shippingZipByProfile.get(String(o.profile_id || ''))) || null,
        tracking_number:trackingNumber || null,
        email_counts:emailCounts,
        has_linked_email:Number(emailCounts.total || 0) > 0,
        has_confirmation_email:Number(emailCounts.confirmed || 0) > 0 || hasLegacyConfirmationReceipt(o),
        actual_receiving_mailboxes:mailboxes,
        email_delivery_mismatch:Boolean(expected && mailboxes.some(mailbox => mailbox !== expected)),
        items:itemMap.get(id) || [],
        shipments:shipmentMap.get(id) || [],
        tracking_url:carrierTrackingUrl(o.carrier || detectCarrierFromTracking(trackingNumber), trackingNumber)
      };
    });
  }

  app.get('/orders/bootstrap', auth, async (req, res) => {
    // FAST READ-ONLY BOOTSTRAP: opening Order Tracker must never trigger mailbox scans or
    // rebuild tracked orders. Background/webhook workers keep tracked_orders current.
    const warnings = [];
    let states = [];
    try {
      // Page through the complete inventory. The old LIMIT 100 made an 800-mailbox account appear
      // to stop around the letter D even though the scanner knew about the remaining accounts.
      states = await fetchAllSupabaseRows(() => supabase.from('imap_scan_accounts')
        .select('email,provider,last_scan_at,last_success_at,last_error,scanned_through_at,is_enabled')
        .eq('user_id', req.user_id).eq('is_enabled', true).order('email', { ascending:true }), 500);
    } catch (error) { warnings.push(`Mailbox status: ${error.message}`); }

    let importedCount = 0;
    try {
      // Count only; do not send hundreds of imported credentials/status rows to the tracker page.
      const r = await supabase.from('imported_mail_accounts').select('id', { count:'exact', head:true })
        .eq('is_enabled', true).eq('is_placeholder', false)
        .or(`matched_user_id.eq.${req.user_id},imported_by_user_id.eq.${req.user_id}`);
      if (!r.error) importedCount = Number(r.count || 0);
    } catch (_) {}

    const accounts = states.map(state => ({ ...state, connected:true, credential_ready:true }));
    let orders = [];
    try {
      let result = await supabase.from('tracked_orders').select('*, tracked_order_events(*)')
        .eq('user_id', req.user_id).order('order_date', { ascending:false }).limit(1000);
      if (result.error) result = await supabase.from('tracked_orders').select('*')
        .eq('user_id', req.user_id).order('order_date', { ascending:false }).limit(1000);
      if (result.error) throw result.error;
      orders = await decorateTrackedOrdersWithEmails(req.user_id, result.data || [], req.role === 'super_admin');
    } catch (error) { warnings.push(`Tracked orders: ${error.message}`); }

    const summary = orders.reduce((a,o) => { a.total += Number(o.total || 0); a[o.status] = (a[o.status]||0)+1; return a; }, { total:0 });
    summary.success_rate = orders.length ? Math.round(((summary.confirmed || 0) + (summary.processing || 0) + (summary.shipped || 0) + (summary.delivered || 0)) / orders.length * 1000) / 10 : 0;
    return res.json({
      accounts,
      connected_count: Math.max(states.length, importedCount),
      orders,
      summary,
      warnings,
      partial: warnings.length > 0,
      background_scanning: process.env.IMAP_ORDER_TRACKER_ENABLED !== 'false',
      email_scan_schedule:{ time_zone:ORDER_EMAIL_TIME_ZONE, start:'00:00', end:'06:00' },
      aycd: { configured: req.role === 'super_admin', mode: 'local_unified_imap_bridge' },
      is_super_admin: req.role === 'super_admin'
    });
  });

  app.get('/orders/email-database-export', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error:'Super admin only.' });

    // This is the super-admin audit export requested for parser development. Imported mailbox mail
    // is intentionally archived under the importing super-admin user_id, even when a website
    // profile later owns a particular address. Export the complete collected archive for this
    // super-admin so unknown senders and unrecognized retailer templates are available for review.
    // Alert and order pages retain their ordinary per-user ownership checks; this route is the only
    // complete-archive view and remains super-admin-only.

    const pageSize = 200;
    const fetchPage = from => supabase.from('email_messages').select('*')
      .eq('user_id', req.user_id)
      .order('received_at', { ascending:true })
      .order('id', { ascending:true })
      .range(from, from + pageSize - 1);

    // Fetch once before sending download headers so a database/schema failure is returned as a
    // useful JSON error instead of a corrupt gzip file.
    let firstPage;
    try {
      const result = await fetchPage(0);
      if (result.error) throw result.error;
      firstPage = result.data || [];
    } catch (error) {
      return res.status(500).json({ error:`The collected email archive could not be exported: ${error.message}` });
    }

    const exportedAt = new Date().toISOString();
    const filename = `shore-shack-email-database-${exportedAt.replace(/[:.]/g, '-')}.jsonl.gz`;
    res.status(200);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const gzip = zlib.createGzip({ level:zlib.constants.Z_BEST_COMPRESSION });
    gzip.on('error', error => {
      console.error('[EMAIL DATABASE EXPORT]', error.message || error);
      if (!res.destroyed) res.destroy(error);
    });
    req.on('aborted', () => gzip.destroy());
    gzip.pipe(res);

    const writeJsonLine = async value => {
      if (!gzip.write(`${JSON.stringify(value)}\n`)) {
        await new Promise((resolve, reject) => {
          const onDrain = () => { gzip.off('error', onError); resolve(); };
          const onError = error => { gzip.off('drain', onDrain); reject(error); };
          gzip.once('drain', onDrain);
          gzip.once('error', onError);
        });
      }
    };
    const safeEmailRecord = row => ({
      record_type:'email',
      id:row.id || null,
      message_id:row.message_id || null,
      imap_uid:row.imap_uid ?? null,
      mailbox_email:lower(row.mailbox_email) || null,
      from_text:row.from_text || null,
      to_text:row.to_text || null,
      cc_text:row.cc_text || null,
      subject:row.subject || null,
      received_at:row.received_at || null,
      store:row.store || null,
      email_type:row.email_type || null,
      order_number:row.order_number || null,
      source_type:row.source_type || null,
      snippet:row.snippet || null,
      keep_forever:Boolean(row.keep_forever),
      is_order_related:Boolean(row.is_order_related),
      linked_order_id:row.linked_order_id || null,
      body_text:row.body_text || null,
      body_html:row.body_html || null,
      has_attachments:Boolean(row.has_attachments),
      attachment_count:Number(row.attachment_count || 0),
      created_at:row.created_at || null,
      updated_at:row.updated_at || null
    });

    let totalArchiveRows = 0;
    let exportedEmails = 0;
    const exportedMailboxes = new Set();
    try {
      await writeJsonLine({
        record_type:'export_manifest',
        format:'shore_shack_collected_email_jsonl',
        format_version:1,
        exported_at:exportedAt,
        scope:'signed_in_super_admin_complete_collected_email_archive',
        includes:['all recognized and unrecognized email types','message metadata','stored text body','stored HTML body','parsed retailer fields'],
        excludes:['attachment files','mailbox passwords','OAuth tokens']
      });

      let from = 0;
      let batch = firstPage;
      for (;;) {
        totalArchiveRows += batch.length;
        for (const row of batch) {
          const mailbox = lower(row.mailbox_email);
          await writeJsonLine(safeEmailRecord(row));
          exportedEmails++;
          if (mailbox) exportedMailboxes.add(mailbox);
        }
        if (batch.length < pageSize) break;
        from += pageSize;
        const next = await fetchPage(from);
        if (next.error) throw next.error;
        batch = next.data || [];
      }
      await writeJsonLine({
        record_type:'export_complete',
        exported_at:new Date().toISOString(),
        exported_emails:exportedEmails,
        exported_mailboxes:exportedMailboxes.size,
        scanned_archive_rows:totalArchiveRows
      });
      gzip.end();
    } catch (error) {
      console.error('[EMAIL DATABASE EXPORT]', error.message || error);
      gzip.destroy(error);
    }
  });

  app.get('/orders/email-index-export', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error:'Super admin only.' });

    // Human-readable companion to the complete JSONL.GZ parser archive. This deliberately omits
    // the large stored bodies so Excel can open and filter all collected messages on an ordinary
    // computer. The raw export above remains the complete source for parser development.
    const columns = 'received_at,mailbox_email,from_text,to_text,subject,store,email_type,order_number,linked_order_id,source_type,snippet,is_order_related,has_attachments,attachment_count';
    const pageSize = 500;
    const fetchPage = from => supabase.from('email_messages').select(columns)
      .eq('user_id', req.user_id)
      .order('received_at', { ascending:true })
      .order('id', { ascending:true })
      .range(from, from + pageSize - 1);

    let firstPage;
    try {
      const result = await fetchPage(0);
      if (result.error) throw result.error;
      firstPage = result.data || [];
    } catch (error) {
      return res.status(500).json({ error:`The readable email list could not be exported: ${error.message}` });
    }

    const exportedAt = new Date().toISOString();
    const filename = `shore-shack-email-list-${exportedAt.replace(/[:.]/g, '-')}.csv`;
    res.status(200);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const csvCell = value => {
      let text = value == null ? '' : String(value).replace(/\u0000/g, '');
      // Prevent spreadsheet formula injection from sender-controlled subjects or addresses.
      if (/^[=+\-@]/.test(text)) text = `'${text}`;
      return `"${text.replace(/"/g, '""')}"`;
    };
    const writeCsv = async line => {
      if (!res.write(line)) await new Promise(resolve => res.once('drain', resolve));
    };
    const headers = [
      'Received','Mailbox','From','To','Subject','Store','Email type','Order number',
      'Linked order ID','Source','Snippet','Order related','Has attachments','Attachment count'
    ];
    const rowValues = row => [
      row.received_at,row.mailbox_email,row.from_text,row.to_text,row.subject,row.store,
      row.email_type,row.order_number,row.linked_order_id,row.source_type,row.snippet,
      Boolean(row.is_order_related),Boolean(row.has_attachments),Number(row.attachment_count || 0)
    ];

    try {
      // UTF-8 BOM lets Windows Excel recognize addresses and subject characters correctly.
      await writeCsv(`\uFEFF${headers.map(csvCell).join(',')}\r\n`);
      let from = 0;
      let batch = firstPage;
      for (;;) {
        for (const row of batch) await writeCsv(`${rowValues(row).map(csvCell).join(',')}\r\n`);
        if (batch.length < pageSize) break;
        from += pageSize;
        const next = await fetchPage(from);
        if (next.error) throw next.error;
        batch = next.data || [];
      }
      res.end();
    } catch (error) {
      console.error('[EMAIL INDEX EXPORT]', error.message || error);
      if (!res.destroyed) res.destroy(error);
    }
  });

  app.get('/orders/account-alerts', auth, async (req, res) => {
    try {
      // Recover Target and Pokemon Center warnings archived by older builds, then list the user's
      // unresolved groups. Repeated reminders for one order/preorder stay grouped together.
      // Payment warnings follow the same privacy rule as tracked orders: every signed-in account,
      // including the super admin, sees only warnings owned by that website user.
      const sync = await syncRetailerPaymentAlertsFromArchive(supabase, req.user_id, false);
      const list = await listOpenRetailerPaymentAlerts(supabase, req.user_id, false);
      res.json({ success:true, ...list, archive_sync:sync });
    } catch (error) { res.status(500).json({ error:error.message || String(error) }); }
  });

  app.post('/orders/account-alerts/:id/resolve', auth, async (req, res) => {
    try {
      const foundQuery = supabase.from('retailer_account_alerts')
        .select('id,user_id,dedupe_key').eq('id', req.params.id).eq('user_id', req.user_id);
      const found = await foundQuery.maybeSingle();
      if (found.error) throw found.error;
      if (!found.data) return res.status(404).json({ error:'Payment alert not found.' });
      const now = new Date().toISOString();
      let update = supabase.from('retailer_account_alerts').update({ state:'resolved', resolved_at:now, updated_at:now })
        .eq('user_id', found.data.user_id);
      update = clean(found.data.dedupe_key) ? update.eq('dedupe_key', found.data.dedupe_key) : update.eq('id', found.data.id);
      const result = await update;
      if (result.error) throw result.error;
      res.json({ success:true, state:'resolved' });
    } catch (error) {
      if (optionalPaymentAlertSchemaMissing(error)) return res.status(503).json({ error:'Run the retailer payment-alert database migration first.' });
      res.status(500).json({ error:error.message || String(error) });
    }
  });

  app.get('/orders/account-alerts/:id/email', auth, async (req, res) => {
    try {
      const foundQuery = supabase.from('retailer_account_alerts').select('*')
        .eq('id', req.params.id).eq('user_id', req.user_id);
      const found = await foundQuery.maybeSingle();
      if (found.error) throw found.error;
      const alert = found.data;
      if (!alert) return res.status(404).send('Payment alert not found.');
      let email = null;
      if (alert.email_id) {
        const message = await supabase.from('email_messages').select('*')
          .eq('id', alert.email_id).maybeSingle();
        if (!message.error) email = message.data;
      }
      const body = email?.body_html
        ? sanitizeReceiptHtml(email.body_html)
        : `<pre>${htmlEscape(email?.body_text || email?.snippet || alert.body_excerpt || 'No stored email body is available.')}</pre>`;
      const store = normalizeStoreKey(alert.store);
      const retailerName = store === 'target' ? 'Target' : 'Pokémon Center';
      const actionUrl = safeRetailerPaymentUrl(alert.action_url, store);
      const helpText = store === 'target'
        ? 'Target placed this order on hold. Update its payment method before the displayed auto-cancel date.'
        : 'Pokémon Center did not include an order number in this email. The payment link can reveal the affected order.';
      res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEscape(retailerName)} payment action</title><style>body{font-family:Arial,sans-serif;max-width:980px;margin:28px auto;padding:18px;color:#172033}.notice{background:#fff1f2;border:2px solid #ef4444;border-radius:16px;padding:18px;margin-bottom:22px}.notice h1{margin:0 0 10px;color:#b91c1c}.meta{display:grid;gap:7px}.actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:15px}.action{display:inline-block;background:#b91c1c;color:white;text-decoration:none;border-radius:10px;padding:11px 15px;font-weight:700}.email{border-top:1px solid #cbd5e1;padding-top:20px;overflow-wrap:anywhere}pre{white-space:pre-wrap;font:14px/1.5 Arial,sans-serif}@media print{.actions{display:none}}</style></head><body><section class="notice"><h1>${htmlEscape(retailerName)} payment action required</h1><div class="meta"><div><b>Mailbox:</b> ${htmlEscape(alert.mailbox_email)}</div><div><b>Order / item:</b> ${htmlEscape(alert.product_hint)}</div><div><b>Update payment by:</b> ${htmlEscape(alert.deadline_text || 'Open the email for the deadline.')}</div><div><b>Warning received:</b> ${htmlEscape(alert.received_at || '')}</div></div><p>${htmlEscape(helpText)}</p><div class="actions">${actionUrl ? `<a class="action" href="${htmlEscape(actionUrl)}" target="_blank" rel="noopener noreferrer">Update payment on ${htmlEscape(retailerName)}</a>` : ''}<button onclick="print()">Print email</button></div></section><main class="email">${body}</main></body></html>`);
    } catch (error) {
      if (optionalPaymentAlertSchemaMissing(error)) return res.status(503).send('Run the retailer payment-alert database migration first.');
      res.status(500).send(htmlEscape(error.message || String(error)));
    }
  });


  function bridgeHash(value) {
    return crypto.createHash('sha256').update(String(value || '')).digest('hex');
  }
  async function getBridgeBySecret(secret) {
    const hash = bridgeHash(secret);
    const { data, error } = await supabase.from('aycd_bridge_devices').select('*').eq('device_secret_hash', hash).maybeSingle();
    if (error) throw error;
    return data;
  }
  async function loadAycdRecipientMap(userId) {
    const map = new Map();
    const { data: profiles, error: pe } = await supabase.from('profiles').select('id,user_id').eq('user_id', userId);
    if (pe) throw pe;
    const profileIds = (profiles || []).map(p => p.id);
    const profileById = new Map((profiles || []).map(p => [String(p.id), p]));
    const add = row => {
      const email = lower(row?.login_email || row?.email);
      const profile = profileById.get(String(row?.profile_id));
      if (email && profile && !map.has(email)) map.set(email, { profile_id: profile.id, email });
    };
    if (profileIds.length) {
      try {
        for (let i = 0; i < profileIds.length; i += 75) {
          const r = await supabase
            .from('profile_store_credentials')
            .select('profile_id,login_email,use_aycd_inbox')
            .in('profile_id', profileIds.slice(i, i + 75))
            .eq('use_aycd_inbox', true);
          if (r.error) throw r.error;
          for (const row of r.data || []) add(row);
        }
      } catch (_) {}
      // AYCD linkage is explicit. Legacy account rows are not included unless
      // the corresponding store credential has use_aycd_inbox enabled.
    }
    return map;
  }

  function aycdMessageRecipients(item = {}) {
    const out = new Set();
    const add = value => {
      if (!value) return;
      if (Array.isArray(value)) return value.forEach(add);
      for (const match of String(value).matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/ig)) out.add(lower(match[0]));
    };
    add(item.recipients); add(item.to); add(item.cc); add(item.deliveredTo); add(item.mailboxEmail);
    return [...out];
  }

  async function ingestAycdMessages(userId, messages) {
    const recipientMap = await loadAycdRecipientMap(userId);
    const fallbackAccount = {
      user_id: userId,
      profile_id: null,
      email: 'inbox@aycd.me',
      ingestion_source: 'aycd',
      provider: { name: 'aycd-unified-imap', host: '127.0.0.1', port: 0, secure: false }
    };
    // Do NOT synchronize the entire service-order history for every bridge upload chunk.
    // A large AYCD history import can send thousands of chunks; running syncServiceOrders()
    // before every one caused Render requests to exceed the proxy timeout and return 520.
    // saveParsedMessage() already synchronizes a specific platform order on demand when an
    // order-related email actually needs it. This keeps bulk email ingestion fast.
    let checked = 0, matched = 0, ignored = 0, linkedProfiles = 0;
    const results = [];
    for (const item of (Array.isArray(messages) ? messages : [])) {
      checked += 1;
      try {
        const directMailbox = lower(item.mailboxEmail);
        const linked = (directMailbox ? recipientMap.get(directMailbox) : null) || aycdMessageRecipients(item).map(email => recipientMap.get(email)).find(Boolean);
        const account = directMailbox
          ? { ...fallbackAccount, profile_id: linked?.profile_id || null, email: directMailbox, provider: { ...fallbackAccount.provider, name: 'aycd-direct-account' } }
          : (linked ? { ...fallbackAccount, profile_id: linked.profile_id, email: linked.email } : fallbackAccount);
        if (linked) linkedProfiles += 1;
        const parsed = {
          subject: clean(item.subject), from: { text: clean(item.from) },
          to: { text: clean(item.to) }, cc: { text: clean(item.cc) },
          text: clean(item.text), html: clean(item.html),
          date: item.date ? new Date(item.date) : new Date(),
          messageId: clean(item.messageId) || `aycd:${clean(item.uid) || checked}`
        };
        const result = await saveParsedMessage(supabase, account, parsed, item.uid || checked, adjustUserCredits, confirmPendingAmazonCheckout);
        if (result?.saved) matched += 1; else ignored += 1;
        results.push({ ...(result || { ignored: true }), source_email: account.email, profile_id: account.profile_id });
      } catch (error) { results.push({ error: error.message }); }
    }
    try { await upsertScanState(supabase, fallbackAccount, { is_enabled: true, last_scan_at: new Date().toISOString(), last_success_at: new Date().toISOString(), last_error: null }); } catch (_) {}
    return { checked, matched, ignored, linked_profiles: linkedProfiles, results };
  }

  app.post('/orders/aycd/pair/start', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error: 'Only the super admin can pair AYCD.' });
    try {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      await supabase.from('aycd_bridge_devices').delete().eq('user_id', req.user_id).eq('is_paired', false);
      const { error } = await supabase.from('aycd_bridge_devices').insert({ user_id: req.user_id, pair_code_hash: bridgeHash(code), pair_expires_at: expires, is_paired: false, status: 'waiting' });
      if (error) throw error;
      res.json({ code, expires_at: expires });
    } catch (error) { res.status(500).json({ error: error.message }); }
  });

  app.post('/orders/aycd/bridge/claim', async (req, res) => {
    try {
      const codeHash = bridgeHash(req.body?.code);
      const { data: row, error } = await supabase.from('aycd_bridge_devices').select('*').eq('pair_code_hash', codeHash).eq('is_paired', false).maybeSingle();
      if (error) throw error;
      if (!row || !row.pair_expires_at || new Date(row.pair_expires_at) < new Date()) return res.status(400).json({ error: 'Pairing code is invalid or expired.' });
      const secret = crypto.randomBytes(32).toString('hex');
      const { data: updated, error: ue } = await supabase.from('aycd_bridge_devices').update({
        device_secret_hash: bridgeHash(secret), device_name: clean(req.body?.device_name || 'AYCD laptop').slice(0,120), is_paired: true,
        status: 'online', last_seen_at: new Date().toISOString(), pair_code_hash: null, pair_expires_at: null
      }).eq('id', row.id).select().single();
      if (ue) throw ue;
      res.json({ success: true, device_id: updated.id, secret });
    } catch (error) { res.status(500).json({ error: error.message }); }
  });


  app.get('/orders/aycd/bridge/accounts', async (req, res) => {
    try {
      const secret = String(req.headers['x-aycd-bridge-secret'] || '');
      const row = await getBridgeBySecret(secret);
      if (!row) return res.status(401).json({ error: 'Bridge is not paired.' });

      const accounts = new Map();
      const add = (email, priority = 50, source = 'history') => {
        email = lower(email);
        if (!email || email === 'inbox@aycd.me' || !email.includes('@')) return;
        const existing = accounts.get(email);
        if (!existing || priority < existing.priority) accounts.set(email, { email, priority, source });
      };

      // Explicit AYCD profile credentials are highest priority because these accounts
      // are actively used for order verification.
      const { data: profiles } = await supabase.from('profiles').select('id').eq('user_id', row.user_id);
      const profileIds = (profiles || []).map(p => p.id);
      for (let i = 0; i < profileIds.length; i += 75) {
        try {
          const r = await supabase.from('profile_store_credentials')
            .select('login_email,use_aycd_inbox')
            .in('profile_id', profileIds.slice(i, i + 75))
            .eq('use_aycd_inbox', true);
          for (const item of r.data || []) add(item.login_email, 1, 'profile');
        } catch (_) {}
      }

      // Historical AYCD recipients let the bridge recover and directly scan accounts
      // that are exposed in AYCD but are not currently attached to a saved profile.
      try {
        let from = 0;
        while (true) {
          const r = await supabase.from('email_messages')
            .select('mailbox_email')
            .eq('user_id', row.user_id)
            .eq('source_type', 'aycd')
            .range(from, from + 999);
          if (r.error) throw r.error;
          for (const item of r.data || []) add(item.mailbox_email, 20, 'history');
          if (!r.data || r.data.length < 1000) break;
          from += 1000;
        }
      } catch (_) {}

      res.json({ success: true, accounts: [...accounts.values()].sort((a,b) => a.priority-b.priority || a.email.localeCompare(b.email)) });
    } catch (error) { res.status(500).json({ error: error.message }); }
  });

  app.post('/orders/aycd/bridge/poll', async (req, res) => {
    try {
      const secret = String(req.headers['x-aycd-bridge-secret'] || '');
      const row = await getBridgeBySecret(secret);
      if (!row) return res.status(401).json({ error: 'Bridge is not paired.' });
      const now = new Date().toISOString();
      await supabase.from('aycd_bridge_devices').update({ status: 'online', last_seen_at: now }).eq('id', row.id);
      res.json({ command: row.pending_command || null, command_id: row.command_id || null, payload: row.command_payload || null });
    } catch (error) { res.status(500).json({ error: error.message }); }
  });

  app.post('/orders/aycd/bridge/result', async (req, res) => {
    try {
      const secret = String(req.headers['x-aycd-bridge-secret'] || '');
      const row = await getBridgeBySecret(secret);
      if (!row) return res.status(401).json({ error: 'Bridge is not paired.' });
      if (req.body?.command_id && row.command_id && req.body.command_id !== row.command_id) {
        return res.status(409).json({ error: 'This AYCD scan command is no longer active.' });
      }

      const final = req.body?.final !== false;
      let chunkSummary = { checked: 0, matched: 0, ignored: 0 };
      if (req.body?.success && Array.isArray(req.body?.messages)) {
        chunkSummary = await ingestAycdMessages(row.user_id, req.body.messages);
      }

      const previous = (Number(req.body?.chunk_index || 0) > 0 && row.last_result && !row.last_result.error)
        ? row.last_result : { checked: 0, matched: 0, ignored: 0, linked_profiles: 0, chunks_received: 0 };
      const aggregate = {
        checked: Number(previous.checked || 0) + Number(chunkSummary.checked || 0),
        matched: Number(previous.matched || 0) + Number(chunkSummary.matched || 0),
        ignored: Number(previous.ignored || 0) + Number(chunkSummary.ignored || 0),
        linked_profiles: Number(previous.linked_profiles || 0) + Number(chunkSummary.linked_profiles || 0),
        progress: req.body?.scan_progress || previous.progress || null,
        chunks_received: Number(previous.chunks_received || 0) + 1,
        chunks_total: Number(req.body?.chunk_count || 1)
      };

      const update = {
        status: req.body?.success ? (final ? 'online' : 'uploading') : 'error',
        last_seen_at: new Date().toISOString(),
        last_error: req.body?.success ? null : clean(req.body?.error || 'AYCD scan failed').slice(0,1000),
        last_result: req.body?.success ? aggregate : { error: req.body?.error || null, checked: Number(req.body?.checked || 0) }
      };
      if (final || !req.body?.success) {
        update.pending_command = null;
        update.command_payload = null;
        update.command_id = null;
        if (req.body?.success) update.last_scan_at = new Date().toISOString();
      }
      await supabase.from('aycd_bridge_devices').update(update).eq('id', row.id);
      res.json({ success: true, summary: aggregate, final });
    } catch (error) { res.status(500).json({ error: error.message }); }
  });

  app.get('/orders/aycd/device-status', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error: 'Only the super admin can use AYCD.' });
    const { data, error } = await supabase.from('aycd_bridge_devices').select('*').eq('user_id', req.user_id).eq('is_paired', true).order('created_at',{ascending:false}).limit(1).maybeSingle();
    if (error) return res.status(500).json({ error: error.message });
    const online = !!(data?.last_seen_at && Date.now() - new Date(data.last_seen_at).getTime() < 30000);
    res.json({ paired: !!data, online, device: data ? { id:data.id, name:data.device_name, status:data.status, last_seen_at:data.last_seen_at, last_scan_at:data.last_scan_at, last_error:data.last_error, pending_command:data.pending_command, last_result:data.last_result } : null });
  });

  app.post('/orders/aycd/scan-request', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error: 'Only the super admin can use AYCD.' });
    const { data, error } = await supabase.from('aycd_bridge_devices').select('*').eq('user_id', req.user_id).eq('is_paired', true).order('created_at',{ascending:false}).limit(1).maybeSingle();
    if (error) return res.status(500).json({ error: error.message });
    if (!data) return res.status(400).json({ error: 'Pair the AYCD laptop first.' });
    const commandId = crypto.randomUUID();
    const { error: ue } = await supabase.from('aycd_bridge_devices').update({ pending_command:'scan', command_id:commandId, command_payload:{ lookbackDays:Number(req.body?.lookbackDays || 240) }, status:'scan_requested' }).eq('id', data.id);
    if (ue) return res.status(500).json({ error: ue.message });
    res.json({ success:true, command_id:commandId });
  });

  app.get('/orders/aycd-status', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error: 'Only the super admin can use AYCD Unified Inbox.' });
    res.json({ configured: true, mode: 'local_unified_imap_bridge', requires_local_helper: true });
  });

  // The AYCD IMAP server shown in Inbox binds to 127.0.0.1. Render cannot reach that loopback
  // address, so the bundled local helper scans AYCD on the laptop and submits parsed messages here.
  app.post('/orders/aycd-bridge-ingest', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error: 'Only the super admin can use AYCD Unified Inbox.' });
    try { res.json({ success: true, ...(await ingestAycdMessages(req.user_id, req.body?.messages || [])) }); }
    catch (error) { res.status(500).json({ error: error.message }); }
  });

  app.post('/orders/pokemon-center/one-time-mailbox-recovery', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error:'Only the super admin can run a one-time mailbox recovery.' });
    try {
      const result = await recoverPokemonCenterFromOneTimeMailbox(
        supabase,
        req.user_id,
        req.body?.email,
        req.body?.app_password,
        req.body?.order_numbers,
        adjustUserCredits,
        confirmPendingAmazonCheckout
      );
      res.json({
        success:true,
        ...result,
        message:result.matched_order_numbers.length
          ? `Recovered Pokemon Center email evidence for ${result.matched_order_numbers.join(', ')} from ${result.mailbox}. The one-time mailbox credential was not saved.`
          : `No requested Pokemon Center order email was found in ${result.mailbox}. The one-time mailbox credential was not saved.`
      });
    } catch (error) {
      res.status(400).json({ error:error.message || String(error) });
    }
  });

  app.post('/orders/reconcile-retailer-emails', auth, async (req, res) => {
    const reconcileKey = String(req.user_id);
    const existingReconcile = retailerReconcileJobs.get(reconcileKey);
    if (existingReconcile?.status === 'running') {
      return res.status(202).json({ success:true, job:retailerReconcileJobView(existingReconcile) });
    }
    let durableReconcile = null;
    let durableLoadError = null;
    try {
      durableReconcile = await loadDurableRetailerReconcileJob(supabase, req.user_id);
    } catch (error) {
      durableLoadError = error;
      console.warn('[RECONCILE CHECKPOINT LOAD]', error.message || error);
    }
    const resumeDurable = durableRetailerJobCanResume(durableReconcile);
    const priorCheckpoint = resumeDurable && durableReconcile.scan_checkpoint
      ? durableReconcile.scan_checkpoint
      : { completed_count:0, total_accounts:0, results_by_key:{} };
    const priorTargetCheckpoint = resumeDurable && durableReconcile.target_checkpoint
      ? durableReconcile.target_checkpoint
      : { completed_count:0, total_mailboxes:0, results_by_key:{} };
    const reconcileJob = {
      id:resumeDurable ? durableReconcile.id : crypto.randomUUID(),
      status:'running', stage:'starting', percent:resumeDurable ? Math.max(1, Number(durableReconcile.percent || 1)) : 1,
      message:resumeDurable
        ? `Resuming the saved reconciliation after ${Number(priorCheckpoint.completed_count || 0)} completed mailbox(es)…`
        : 'Preparing the complete retailer reconciliation…',
      started_at:resumeDurable ? durableReconcile.started_at : new Date().toISOString(),
      heartbeat_at:new Date().toISOString(),
      finished_at:null, result:null, error:null,
      stage_errors:Array.isArray(durableReconcile?.stage_errors) ? durableReconcile.stage_errors.slice(-100) : [],
      resumed_from_checkpoint:resumeDurable,
      target_checkpoint:{
        completed_count:Number(priorTargetCheckpoint.completed_count || 0),
        total_mailboxes:Number(priorTargetCheckpoint.total_mailboxes || 0),
        results_by_key:priorTargetCheckpoint.results_by_key && typeof priorTargetCheckpoint.results_by_key === 'object'
          ? { ...priorTargetCheckpoint.results_by_key }
          : {},
        updated_at:priorTargetCheckpoint.updated_at || null,
        repair_complete:false
      },
      scan_checkpoint:{
        completed_count:Number(priorCheckpoint.completed_count || 0),
        total_accounts:Number(priorCheckpoint.total_accounts || 0),
        results_by_key:priorCheckpoint.results_by_key && typeof priorCheckpoint.results_by_key === 'object'
          ? { ...priorCheckpoint.results_by_key }
          : {},
        updated_at:priorCheckpoint.updated_at || null,
        scan_complete:false
      }
    };
    if (durableLoadError) reconcileJob.stage_errors.push({ stage:'checkpoint_load', error:clean(durableLoadError.message || durableLoadError).slice(0,1000) });
    retailerReconcileJobs.set(reconcileKey, reconcileJob);
    try {
      await persistRetailerReconcileJob(supabase, req.user_id, reconcileJob);
    } catch (error) {
      reconcileJob.stage_errors.push({ stage:'checkpoint_start', error:clean(error.message || error).slice(0,1000) });
      console.warn('[RECONCILE CHECKPOINT START]', error.message || error);
    }
    // Return immediately. A full reconciliation can inspect hundreds of connected mailboxes and
    // legitimately run for several minutes; keeping the browser request open makes Render/the
    // browser eventually close the connection and surface a misleading "Failed to fetch" even
    // though the server is still working. The frontend polls the status endpoint below instead.
    res.status(202).json({ success:true, job:retailerReconcileJobView(reconcileJob) });
    setImmediate(async () => {
    let reconcileEmailLease = null;
    try {
      reconcileEmailLease = await acquireEmailHeavyWork(`retailer-reconcile:${reconcileJob.id}`, {
        wait:true,
        timeoutMs:60 * 60 * 1000,
        onWait:({ owner }) => updateRetailerReconcileJob(
          reconcileJob,
          'waiting_for_email_worker',
          Math.max(1, Number(reconcileJob.percent || 1)),
          `Waiting for the current email task (${owner || 'mailbox scan'}) to finish; saved checkpoints are unchanged…`
        )
      });
      if (!reconcileEmailLease) throw new Error('The email worker stayed busy for too long. The saved Target and mailbox checkpoints will resume on the next click.');
      const emailWorkToken = reconcileEmailLease.token;
      const recordStageError = (stage, error) => {
        const item = { stage, error:clean(error?.message || error).slice(0,1000) };
        reconcileJob.stage_errors.push(item);
        updateRetailerReconcileJob(reconcileJob, stage, reconcileJob.percent, `${stage} had a recoverable error; continuing with the other retailers.`);
      };
      updateRetailerReconcileJob(reconcileJob, 'preparing', 3, 'Loading saved retailer orders and archived email evidence…');
      await yieldReconcileTurn();
      // Reprocess the already-indexed retailer archive across ALL of this user's connected
      // mailboxes. This intentionally ignores the webhook's previously guessed purchase email.
      const maxMessages=Math.max(50,Math.min(1200,Number(req.body?.max_messages||600)));
      // Keep manual reconciliation inside Render's memory budget. Retailer MIME/HTML rows can be
      // very large, so never hydrate thousands of Target bodies in the same request as the global
      // Supreme mailbox scan. The normal background scanner continues catching up after this request.
      const targetManualLimit = Math.min(maxMessages, 120);
      const archiveColumns='id,user_id,mailbox_email,source_type,subject,from_text,to_text,cc_text,body_text,body_html,snippet,received_at,message_id,imap_uid,store,linked_order_id,email_type,order_number';

      // Repair Target first, before the complete 600+ mailbox pass. Exact Target order-number
      // searches ignore an advanced UID checkpoint and find confirmation, shipping-label,
      // arriving-today, delivered, and payment-needed messages in the order's own mailbox. This
      // keeps a long global scan from delaying the visible Target order updates the user clicked
      // Reconcile to recover. No other retailer is selected by this stage.
      let targetLifecycleOrders = [];
      let targetLifecycleRepair = null;
      const targetLifecycleAttemptedIds = new Set();
      try {
        const requestedTargetRepairs = Math.max(25, Math.min(500, Number(req.body?.target_repair_orders || 250)));
        targetLifecycleOrders = await targetOrdersNeedingLifecycleRepair(supabase, req.user_id, requestedTargetRepairs);
        updateRetailerReconcileJob(
          reconcileJob,
          'target_lifecycle_repair',
          4,
          `Searching the exact mailboxes for ${targetLifecycleOrders.length} incomplete Target order histor${targetLifecycleOrders.length === 1 ? 'y' : 'ies'}…`
        );
        await yieldReconcileTurn();
        if (targetLifecycleOrders.length) {
          const checkpointedTargetRepair = await runCheckpointedTargetRepair(
            supabase, req.user_id, targetLifecycleOrders, reconcileJob,
            adjustUserCredits, confirmPendingAmazonCheckout, emailWorkToken
          );
          targetLifecycleRepair = checkpointedTargetRepair.result;
          for (const orderId of checkpointedTargetRepair.attemptedIds) targetLifecycleAttemptedIds.add(String(orderId));
        }
      } catch (e) {
        console.warn('[TARGET LIFECYCLE PREFLIGHT REPAIR]', e.message || e);
        recordStageError('target_lifecycle_repair', e);
      }

      // Collect new mail from every connected account before retailer-specific replay begins.
      // Workers run in a small pool, each mailbox has a hard deadline, and this click performs one
      // bounded pass per mailbox. Saved UID checkpoints make another click resume any backlog.
      // saveParsedMessage archives unknown/unrecognized messages too, which makes the subsequent
      // super-admin export a complete parser-development snapshot rather than a retailer allowlist.
      let allEmailScan = { accounts:0, completed:0, successful:0, failed:0, checked:0, archived:0, saved:0, backlog_mailboxes:0, results:[] };
      try {
        const checkpointResults = reconcileJob.scan_checkpoint.results_by_key || {};
        let checkpointWriteLocked = false;
        const checkpointWriteWaiters = [];
        const acquireCheckpointWrite = async () => {
          if (checkpointWriteLocked) await new Promise(resolve => checkpointWriteWaiters.push(resolve));
          checkpointWriteLocked = true;
          return () => {
            const next = checkpointWriteWaiters.shift();
            if (next) next();
            else checkpointWriteLocked = false;
          };
        };
        const saveMailboxCheckpoint = async checkpoint => {
          const row = checkpoint.result || {};
          checkpointResults[checkpoint.checkpointKey] = {
            email:lower(row.email || checkpoint.account?.email),
            checked:Number(row.checked || 0),
            total:Number(row.total || 0),
            saved:Number(row.saved || 0),
            archived:Number(row.archived || 0),
            more_pending:Boolean(row.more_pending),
            passes:Number(row.passes || 1),
            error:row.error ? clean(row.error).slice(0,1000) : null
          };
          reconcileJob.scan_checkpoint = {
            ...reconcileJob.scan_checkpoint,
            completed_count:Object.keys(checkpointResults).length,
            total_accounts:Number(checkpoint.accountTotal || reconcileJob.scan_checkpoint.total_accounts || 0),
            results_by_key:checkpointResults,
            updated_at:new Date().toISOString(),
            scan_complete:false
          };
          const releaseCheckpointWrite = await acquireCheckpointWrite();
          try {
            await persistRetailerReconcileJob(supabase, req.user_id, reconcileJob);
          } finally {
            releaseCheckpointWrite();
          }
        };
        const resumedCount = Object.keys(checkpointResults).length;
        updateRetailerReconcileJob(
          reconcileJob,
          'all_email_scan',
          resumedCount ? Math.max(5, Number(reconcileJob.percent || 5)) : 5,
          resumedCount
            ? `Resuming the complete mailbox scan after ${resumedCount} saved mailbox checkpoint(s)…`
            : 'Collecting every new email from all connected mailboxes…'
        );
        allEmailScan = await scanAll(
          supabase,
          req.role === 'super_admin' ? null : req.user_id,
          adjustUserCredits,
          progress => {
            if (progress.phase === 'waiting_for_global_scan') {
              const saved = Object.keys(checkpointResults).length;
              updateRetailerReconcileJob(
                reconcileJob,
                'waiting_for_mailbox_scanner',
                Math.max(5, Number(reconcileJob.percent || 5)),
                `Waiting for the server's current mailbox scan to release the scanner · ${saved} mailbox checkpoint${saved === 1 ? '' : 's'} safely saved…`
              );
              return;
            }
            const total = Number(progress.accountTotal || 0);
            const done = Number(progress.accountIndex || 0);
            const percent = 5 + Math.round((done / Math.max(1, total)) * 40);
            updateRetailerReconcileJob(
              reconcileJob,
              'all_email_scan',
              Math.min(45, Math.max(Number(reconcileJob.percent || 0), percent)),
              `Collecting every new email · mailbox ${Math.min(done + (progress.accountComplete ? 0 : 1), total || done + 1)} of ${total || '?'}${progress.email ? ` · ${progress.email}` : ''}…`
            );
          },
          confirmPendingAmazonCheckout,
          {
            emailWorkToken,
            force:true,
            concurrency:FULL_EMAIL_SCAN_CONCURRENCY,
            maxMessagesPerMailbox:RECONCILE_MAX_MESSAGES_PER_MAILBOX,
            mailboxDeadlineMs:IMAP_ACCOUNT_SCAN_DEADLINE_MS,
            drainBacklog:false,
            maxPassesPerMailbox:1,
            allAccounts:req.role === 'super_admin',
            waitForGlobalScan:req.role === 'super_admin',
            memorySafeBatches:true,
            resumeCompletedKeys:Object.keys(checkpointResults),
            resumeResultsByKey:checkpointResults,
            onCheckpoint:saveMailboxCheckpoint
          }
        );
        reconcileJob.scan_checkpoint = {
          ...reconcileJob.scan_checkpoint,
          completed_count:Object.keys(checkpointResults).length,
          total_accounts:Number(allEmailScan.accounts || reconcileJob.scan_checkpoint.total_accounts || 0),
          results_by_key:checkpointResults,
          updated_at:new Date().toISOString(),
          scan_complete:true,
          summary:{
            completed:Number(allEmailScan.completed || 0),
            successful:Number(allEmailScan.successful || 0),
            failed:Number(allEmailScan.failed || 0),
            checked:Number(allEmailScan.checked || 0),
            archived:Number(allEmailScan.archived || 0),
            saved:Number(allEmailScan.saved || 0),
            backlog_mailboxes:Number(allEmailScan.backlog_mailboxes || 0)
          }
        };
        await persistRetailerReconcileJob(supabase, req.user_id, reconcileJob);
      } catch (e) {
        console.warn('[RECONCILE ALL EMAIL SCAN]', e.message || e);
        recordStageError('all_email_scan', e);
      }

      updateRetailerReconcileJob(reconcileJob, 'walmart_target', 50, 'Checking Walmart and Target archive evidence…');
      await yieldReconcileTurn();
      // Historical Walmart rows imported from Discord use a compact 15-digit reference. Load the
      // damaged cards first so their already-linked archive messages can be reclassified, while the
      // same IDs are also prioritized for an exact live IMAP lookup below.
      let walmartProblemOrders = [];
      try {
        walmartProblemOrders = await walmartOrdersNeedingRepair(supabase, req.user_id, 250);
      } catch (e) { console.warn('[WALMART PROBLEM ORDER QUERY]', e.message || e); recordStageError('walmart_orders', e); }
      let walmartArchiveRows = [];
      try {
        walmartArchiveRows = await fetchRecentEmailArchiveByStore(
          supabase, req.user_id, 'walmart', archiveColumns, Math.min(maxMessages, 240)
        );
      } catch (e) { console.warn('[WALMART CLASSIFIED ARCHIVE]', e.message || e); recordStageError('walmart_archive', e); }
      let walmartLinkedReplayRows = [];
      try {
        walmartLinkedReplayRows = await fetchLinkedRetailerArchiveForOrders(
          supabase, req.user_id, walmartProblemOrders.map(order => order.id), 'walmart', archiveColumns, 600
        );
      } catch (e) { console.warn('[WALMART LINKED ARCHIVE REPLAY]', e.message || e); recordStageError('walmart_linked_replay', e); }
      // Target can still use the normal classified archive path.
      let targetArchiveRows = [];
      try {
        targetArchiveRows = await fetchRecentEmailArchiveByStore(
          supabase, req.user_id, 'target', archiveColumns, targetManualLimit
        );
      } catch (e) { console.warn('[TARGET CLASSIFIED ARCHIVE]', e.message || e); recordStageError('target_archive', e); }
      let targetDeliveredReplayRows = [];
      try {
        targetDeliveredReplayRows = await fetchTargetDeliveredArchiveForStuckOrders(
          supabase, req.user_id, archiveColumns, 250
        );
      } catch (e) { console.warn('[TARGET DELIVERED ALIAS REPLAY]', e.message || e); recordStageError('target_delivery_replay', e); }

      let generalArchiveDiscovery = { rows:[], metadata_scanned:0, candidates_found:0 };
      try {
        updateRetailerReconcileJob(reconcileJob, 'archive_discovery', 53, 'Finding previously unknown retailer orders across the complete saved-email index…');
        generalArchiveDiscovery = await fetchGeneralRetailerArchiveCandidates(
          supabase, req.user_id, archiveColumns
        );
      } catch (e) {
        console.warn('[GENERAL RETAILER ARCHIVE DISCOVERY]', e.message || e);
        recordStageError('archive_discovery', e);
      }

      // Payment warnings are not always linked to an order. Rebuild both Target and Pokemon Center
      // payment-adjustment alerts directly from the durable archive before any long live-mailbox
      // search begins, so a later retailer failure cannot hide an already-received urgent warning.
      let paymentAlertSync = { checked:0, saved:0 };
      try {
        paymentAlertSync = await syncRetailerPaymentAlertsFromArchive(supabase, req.user_id, false);
      } catch (e) {
        console.warn('[RECONCILE PAYMENT ALERTS]', e.message || e);
        recordStageError('payment_alerts', e);
      }
      updateRetailerReconcileJob(reconcileJob, 'payment_alerts', 55, `Recovered ${paymentAlertSync.saved || 0} Target/Pokemon Center payment alert(s) from saved email.`);
      await yieldReconcileTurn();

      // The all-email scan above already inspected every connected mailbox and archived every new
      // message. Replay Pokemon Center from that fresh archive instead of opening every mailbox a
      // second time. The old global live search was the 25% freeze: with hundreds of accounts, one
      // slow IMAP connection could keep this stage open for hours.
      let pokemonArchiveRows = [];
      let pokemonArchiveDiscovery = { rows:[], metadata_scanned:0, candidates_found:0, since:null };
      let pokemonLiveDiscovery = {
        mailboxes_selected:allEmailScan.accounts || 0,
        mailboxes_checked:allEmailScan.successful || 0,
        mailbox_failures:allEmailScan.failed || 0,
        messages_found:allEmailScan.checked || 0,
        messages_processed:allEmailScan.checked || 0,
        messages_matched:0,
        messages_saved:allEmailScan.saved || 0,
        payment_alerts_found:0,
        payment_alerts_saved:paymentAlertSync.saved || 0,
        payment_alert_mailboxes:[],
        raw_source_order_numbers_recovered:0,
        matched_order_numbers:[],
        selected_mailboxes:(allEmailScan.results || []).map(row => row.email).filter(Boolean),
        mailbox_failure_details:(allEmailScan.results || []).filter(row => row.error).map(row => ({ email:row.email, error:row.error })),
        loader_diagnostics:allEmailScan.loader_diagnostics || {},
        debug:['Interactive reconcile uses the completed all-email mailbox scan; Pokemon Center messages are replayed from the resulting archive.']
      };
      try {
        updateRetailerReconcileJob(reconcileJob, 'pokemon_center_archive', 60, 'Replaying Pokemon Center confirmations, shipping updates, cancellations, and payment adjustments from the completed all-email scan…');
        const pokemonTrackerMeta = await supabase.from('tracked_orders')
          .select('id,user_id,source_order_id,store,order_number,status,order_date,created_at')
          .in('store',['pokemon','pokemoncenter'])
          .order('order_date',{ascending:false}).limit(2000);
        if (pokemonTrackerMeta.error) throw pokemonTrackerMeta.error;
        pokemonArchiveDiscovery = await fetchPokemonCenterArchiveCandidates(
          supabase, req.role === 'super_admin' ? null : req.user_id, archiveColumns, pokemonTrackerMeta.data || []
        );
        pokemonArchiveRows = pokemonArchiveDiscovery.rows || [];
      } catch (e) { console.warn('[POKEMON CENTER CLASSIFIED ARCHIVE]', e.message || e); recordStageError('pokemon_center', e); }
      updateRetailerReconcileJob(reconcileJob, 'pokemon_center_archive', 64, `Pokemon Center loaded ${pokemonArchiveRows.length} saved message(s) after the full ${allEmailScan.completed || 0}-mailbox scan.`);
      await yieldReconcileTurn();

      // Supreme reconciliation must search across every connected mailbox, not the purchase email
      // guessed from the webhook/profile. First scan only lightweight email metadata in the date
      // span of the Supreme checkouts, identify Supreme by sender/subject, then hydrate ONLY those
      // matching rows in small primary-key batches. This avoids both statement_timeout and the old
      // LIMIT 1000 bug that could completely miss Supreme mail on high-volume inbox accounts.
      updateRetailerReconcileJob(reconcileJob, 'supreme_live', 66, 'Checking Supreme mailboxes and saved receipt history…');
      await yieldReconcileTurn();
      let serviceOrdersForSupreme = [];
      try {
        serviceOrdersForSupreme = await loadServiceOrders(supabase, req.user_id);
      } catch (e) {
        console.warn('[SUPREME SERVICE ORDERS]', e.message || e);
        recordStageError('supreme_orders', e);
      }
      // The complete mailbox scan above has already archived Supreme messages from both direct and
      // imported accounts. Do not reconnect to the same 800 mailboxes here; hydrate only the small
      // set of archived rows that overlap active Supreme checkout windows.
      let supremeLive = {
        profile_mailboxes:allEmailScan.accounts || 0,
        owned_profiles:0,
        credential_rows:allEmailScan.accounts || 0,
        mailboxes_checked:allEmailScan.successful || 0,
        messages_found:allEmailScan.checked || 0,
        messages_saved:allEmailScan.saved || 0,
        failures:allEmailScan.failed || 0,
        debug:['Interactive reconcile uses the completed all-email scan; Supreme messages are hydrated from the resulting archive.']
      };

      let supremeDiscovery = { rows: [], metadata_scanned: 0, candidates_found: 0, windows: 0 };
      try {
        supremeDiscovery = await fetchSupremeArchiveCandidatesForOrders(
          supabase, req.user_id, serviceOrdersForSupreme, archiveColumns
        );
      } catch (e) {
        console.warn('[SUPREME METADATA DISCOVERY]', e.message || e);
        recordStageError('supreme_archive_discovery', e);
      }

      // Also retain already-classified Supreme rows as a fallback for very old orders outside the
      // active checkout windows. These rows are fetched by PK batches and therefore stay cheap.
      let supremeArchiveRows = [];
      try {
        supremeArchiveRows = await fetchRecentEmailArchiveByStore(
          supabase, req.user_id, 'supreme', archiveColumns, Math.min(maxMessages, 1500)
        );
      } catch (e) { console.warn('[SUPREME CLASSIFIED ARCHIVE]', e.message || e); recordStageError('supreme_archive', e); }

      updateRetailerReconcileJob(reconcileJob, 'archive_replay', 70, 'Replaying saved retailer receipts and lifecycle messages in bounded order…');
      await yieldReconcileTurn();

      const merged = new Map();
      for (const email of [...walmartArchiveRows, ...walmartLinkedReplayRows, ...targetArchiveRows, ...targetDeliveredReplayRows, ...pokemonArchiveRows, ...supremeArchiveRows, ...(supremeDiscovery.rows || []), ...(generalArchiveDiscovery.rows || [])]) {
        merged.set(String(email.id||email.message_id), email);
      }
      let checked=0,matched=0,ignored=0,failed=0;
      const pokemonDebug = [];
      const pokemonStats = {
        archive_rows: pokemonArchiveRows.length,
        metadata_scanned: pokemonArchiveDiscovery.metadata_scanned || 0,
        candidates_found: pokemonArchiveDiscovery.candidates_found || 0,
        archive_since: pokemonArchiveDiscovery.since || null,
        classified_rows: 0, with_order_number: 0,
        confirmations: 0, processing: 0, shipped: 0, delivered: 0, canceled: 0, unknown_status: 0,
        saved: 0, ignored: 0, not_platform_order: 0, no_order_number: 0, errors: 0
      };
      const retailerEmails=[...merged.values()].filter(email=>{
        const text=archivedRetailerReadableText(email);
        const storedStore = normalizeStoreKey(email.store || '');
        const detectedStore = normalizeStoreKey(detectStore(email.from_text||'',email.subject||'',text));
        return ['walmart','target','supreme','pokemoncenter'].includes(storedStore) ||
          ['walmart','target','supreme','pokemoncenter'].includes(detectedStore) ||
          ARCHIVE_RETAILER_REPLAY_STORES.has(storedStore) || ARCHIVE_RETAILER_REPLAY_STORES.has(detectedStore);
      }).sort((a,b)=>new Date(a.received_at||0)-new Date(b.received_at||0));
      let archiveOwnerMap = new Map();
      try { archiveOwnerMap = await buildRetailerPaymentAlertOwnerMap(supabase); }
      catch (e) { console.warn('[ARCHIVE RETAILER OWNER MAP]', e.message || e); recordStageError('archive_owner_map', e); }
      let supremeRebuild = null;
      try { supremeRebuild = await rebuildSupremeBatchAssignments(supabase, req.user_id, retailerEmails); }
      catch (e) { console.warn('[SUPREME BATCH REBUILD]', e.message || e); supremeRebuild = { error:e.message || String(e) }; recordStageError('supreme_assignments', e); }
      // The targeted repair below performs the live OAuth2/IMAP lookup first. Do not start the
      // broad background scan before it, because that could occupy the historical-repair guard
      // at the exact moment the user asks to repair a damaged order. A normal scan is queued after.
      if (req.role === 'super_admin') {
        try {
          const bridge = await supabase.from('aycd_bridge_devices').select('id,pending_command').eq('user_id',req.user_id).eq('is_paired',true).order('created_at',{ascending:false}).limit(1).maybeSingle();
          if (bridge.data?.id && !clean(bridge.data.pending_command)) {
            await supabase.from('aycd_bridge_devices').update({
              pending_command:'scan', command_id:crypto.randomUUID(),
              command_payload:{ lookbackDays:365, reason:'retailer_reconciliation' },
              status:'scan_requested', last_error:null
            }).eq('id',bridge.data.id);
          }
        } catch (_) {}
      }
      pokemonDebug.push(...(pokemonLiveDiscovery.debug || []));
      pokemonDebug.push(`Pokemon discovery: metadata_scanned=${pokemonStats.metadata_scanned} order_email_candidates=${pokemonStats.candidates_found} hydrated=${pokemonStats.archive_rows} since=${pokemonStats.archive_since||'-'}`);
      for(const email of retailerEmails){
        checked++;
        if (checked === 1 || checked % 25 === 0) {
          updateRetailerReconcileJob(
            reconcileJob,
            'archive_replay',
            Math.min(78, 70 + Math.round((checked / Math.max(1, retailerEmails.length)) * 8)),
            `Replaying saved retailer email ${checked} of ${retailerEmails.length}…`
          );
          await yieldReconcileTurn();
        }
        const archivedText = archivedRetailerReadableText(email);
        const storedStore = normalizeStoreKey(email.store || '');
        const inferredStore = normalizeStoreKey(detectStore(email.from_text||'', email.subject||'', archivedText));
        const detectedStore = ['walmart','target','supreme','pokemoncenter'].includes(storedStore) || ARCHIVE_RETAILER_REPLAY_STORES.has(storedStore) ? storedStore : inferredStore;
        const isPokemon = detectedStore === 'pokemoncenter' || detectedStore === 'pokemon';
        let pokemonContext = null;
        if (isPokemon) {
          pokemonStats.classified_rows++;
          const detectedStatus = detectStatus(email.subject||'', archivedText);
          const nums = extractOrderNumbers('pokemoncenter', email.subject||'', `${archivedText}\n${String(email.body_html || '')}`);
          const orderNo = nums[0] || '';
          if (orderNo) pokemonStats.with_order_number++; else pokemonStats.no_order_number++;
          if (detectedStatus === 'confirmed') pokemonStats.confirmations++;
          else if (detectedStatus === 'processing') pokemonStats.processing++;
          else if (detectedStatus === 'shipped') pokemonStats.shipped++;
          else if (detectedStatus === 'delivered') pokemonStats.delivered++;
          else if (detectedStatus === 'canceled' || detectedStatus === 'refunded') pokemonStats.canceled++;
          else pokemonStats.unknown_status++;
          pokemonContext = { orderNo, detectedStatus, subject: clean(email.subject||'').slice(0,140), mailbox: lower(email.mailbox_email), archivedStore: lower(email.store||'') || '-', archivedType: lower(email.email_type||'') || '-', archivedOrder: clean(email.order_number||'') || '-' };
        }
        try{
          // Preserve the archive row's actual receiving user while parsing. saveParsedMessage()
          // globally resolves Pokemon Center ownership from the exact P-number, then mirrors the
          // message to that webhook/profile owner. Using req.user_id here would hide the original
          // cross-user delivery and could create a duplicate under the clicking admin instead.
          const archiveOwnerUserId = email.user_id || req.user_id;
          const resolvedOwner = archivedRetailerPaymentAlertOwner(email, archiveOwnerMap);
          const canUseResolvedOwner = req.role === 'super_admin' || String(resolvedOwner.user_id || '') === String(req.user_id);
          const effectiveOwnerUserId = canUseResolvedOwner && resolvedOwner.user_id ? resolvedOwner.user_id : archiveOwnerUserId;
          const account={ user_id:effectiveOwnerUserId, archive_user_id:archiveOwnerUserId, profile_id:canUseResolvedOwner ? resolvedOwner.profile_id : null, email:lower(email.mailbox_email), provider:providerForEmail(email.mailbox_email)||{name:'archive'}, ingestion_source:email.source_type||'archive_reconcile' };
          const parsed={ subject:email.subject||'', from:{text:email.from_text||''}, to:{text:email.to_text||''}, cc:{text:email.cc_text||''}, text:archivedText, html:email.body_html||null, date:new Date(email.received_at||Date.now()), messageId:email.message_id };
          if (isPokemon && /^P\d{8,12}$/i.test(clean(email.order_number || ''))) parsed._pokemonCenterOrderNumber = clean(email.order_number).toUpperCase();
          const result=await saveParsedMessage(supabase,account,parsed,email.imap_uid||0,adjustUserCredits,confirmPendingAmazonCheckout);
          if(result?.saved)matched++; else ignored++;
          if (isPokemon) {
            if (result?.saved) pokemonStats.saved++; else pokemonStats.ignored++;
            if (result?.reason === 'not_a_platform_order') pokemonStats.not_platform_order++;
            if (pokemonDebug.length < 220) pokemonDebug.push(
              `Pokemon archive: order=${pokemonContext.orderNo||'-'} status=${pokemonContext.detectedStatus||'-'} result=${result?.saved?'SAVED':`IGNORED:${result?.reason||'unknown'}`} mailbox=${pokemonContext.mailbox||'-'} archived_store=${pokemonContext.archivedStore} archived_type=${pokemonContext.archivedType} archived_order=${pokemonContext.archivedOrder} subject=${JSON.stringify(pokemonContext.subject)}`
            );
          }
        }catch(e){
          failed++;
          if (isPokemon) { pokemonStats.errors++; if (pokemonDebug.length < 220) pokemonDebug.push(`Pokemon archive ERROR: order=${pokemonContext?.orderNo||'-'} status=${pokemonContext?.detectedStatus||'-'} ${e.message||e}`); }
          console.warn('[RECONCILE ARCHIVE]',email.id,e.message||e);
        }
      }

      // Add a compact snapshot of currently-visible Pokemon Center tracker rows. This makes the
      // reconcile result self-diagnosing: we can compare the P-number extracted from each email
      // with the exact order_number/source_order_id already displayed on Order Tracker.
      try {
        const trackerProbe = await supabase.from('tracked_orders')
          .select('id,user_id,source_order_id,store,order_number,status,raw_subject,last_message_id')
          .in('store',['pokemon','pokemoncenter'])
          .order('order_date',{ascending:false}).limit(160);
        if (trackerProbe.error) throw trackerProbe.error;
        pokemonDebug.push(`Pokemon tracker snapshot: ${(trackerProbe.data||[]).length} row(s)`);
        for (const row of (trackerProbe.data||[]).slice(0,120)) {
          pokemonDebug.push(`Pokemon tracker: order=${row.order_number||'-'} store=${row.store||'-'} status=${row.status||'-'} source_order_id=${row.source_order_id||'-'} user=${row.user_id||'-'} last_message=${row.last_message_id?'yes':'no'}`);
        }
      } catch (e) { pokemonDebug.push(`Pokemon tracker snapshot ERROR: ${e.message||e}`); }
      updateRetailerReconcileJob(reconcileJob, 'order_candidates', 80, 'Finding unresolved Amazon, Target, and Walmart orders for exact live-mailbox repair…');
      await yieldReconcileTurn();
      // Prioritize orders whose archived Target event is visibly the broken preheader-only copy.
      // These may be much older than the newest 100 orders and therefore must be named explicitly.
      // Build the repair set from the full Target archive, not only the newest maxMessages window.
      // Also include canceled Target orders: a cancellation may apply only to a filler item while the
      // main item shipped/delivered, which is exactly the case manual reconciliation must re-check live.
      // Count an order as damaged only when its CURRENT linked Target archive still lacks any
      // readable/full message body. Older broken preheader-only rows are intentionally retained for
      // audit history, so simply seeing one bad historical row must not make the same order appear
      // damaged forever after a later live IMAP repair saved a good MIME copy.
      const targetRowsForDamage = [];
      for (const email of retailerEmails) if (lower(email.store) === 'target' && email.linked_order_id) targetRowsForDamage.push(email);
      // Do not hydrate the complete historical Target MIME archive here. Some accounts contain
      // hundreds of megabytes of HTML, and asking PostgREST to JSON-encode/decode that archive in
      // one manual reconciliation can exhaust Render's Node heap. Damage detection is limited to
      // the small Target slice already loaded above; the ordinary background repair handles older
      // rows incrementally after this request returns.

      const targetByOrder = new Map();
      for (const email of targetRowsForDamage) {
        const id = String(email.linked_order_id || '');
        if (!id) continue;
        if (!targetByOrder.has(id)) targetByOrder.set(id, []);
        targetByOrder.get(id).push(email);
      }
      const damagedSet = new Set();
      const targetCandidateIds = [...targetByOrder.keys()];
      const targetStateById = new Map();
      for (let i = 0; i < targetCandidateIds.length; i += 100) {
        const tr = await supabase.from('tracked_orders')
          .select('id,status,reconciliation_status,reconciliation_note,last_status_at,updated_at')
          .eq('user_id', req.user_id).eq('store','target').in('id', targetCandidateIds.slice(i,i+100));
        if (!tr.error) for (const row of tr.data || []) targetStateById.set(String(row.id), row);
      }
      for (const [orderId, rows] of targetByOrder.entries()) {
        const hasBroken = rows.some(archivedTargetBodyNeedsRepair);
        const hasReadable = rows.some(row => !archivedTargetBodyNeedsRepair(row) && archivedRetailerReadableText(row).length >= 180);
        const state = targetStateById.get(String(orderId)) || {};
        const finalStatus = lower(state.status || '');
        const reconciliation = lower(state.reconciliation_status || '');
        // `main_item_missing` is a valid, completed Target outcome when the filler remained or the
        // intended item dropped out. Once a live MIME repair has produced a real final status, old
        // preheader-only archive rows are audit history and must not keep re-queueing this order.
        const resolved = ['confirmed','processing','shipped','delivered','canceled','refunded'].includes(finalStatus)
          && ['matched','main_item_missing','probable'].includes(reconciliation);
        if (hasBroken && !hasReadable && !resolved) damagedSet.add(orderId);
      }

      // Only unresolved canceled Target orders are candidates. A canceled order with item-level
      // reconciliation already recorded as matched/main_item_missing is complete and should never
      // be repeatedly re-fetched merely because an older damaged archive copy still exists.
      try {
        const canceled = await fetchAllSupabaseRows(() => supabase.from('tracked_orders')
          .select('id,reconciliation_status,reconciliation_note').eq('user_id',req.user_id).eq('store','target').eq('status','canceled'));
        for (const order of canceled) {
          const rs = lower(order.reconciliation_status || '');
          if (order.id && ['pending',''].includes(rs) && !targetByOrder.has(String(order.id))) damagedSet.add(String(order.id));
        }
      } catch (e) { console.warn('[RECONCILE CANCELED TARGET QUERY]', e.message || e); recordStageError('target_canceled_orders', e); }
      const damagedLinkedOrderIds = [...damagedSet];
      let unresolvedTargetOrders = [];
      try {
        unresolvedTargetOrders = await targetOrdersMissingConfirmation(supabase, req.user_id, 250);
      } catch (e) { console.warn('[RECONCILE TARGET CONFIRMATION QUERY]', e.message || e); recordStageError('target_orders', e); }
      let unresolvedAmazonOrders = [];
      try {
        unresolvedAmazonOrders = await amazonOrdersMissingConfirmation(supabase, req.user_id, 250);
      } catch (e) { console.warn('[RECONCILE AMAZON CONFIRMATION QUERY]', e.message || e); recordStageError('amazon_orders', e); }
      // Preserve the generic repair path for every other retailer already supported by the
      // parser (for example Macy's). The three high-volume stores below receive reserved slots,
      // while these waiting orders receive their own slots instead of being displaced when the
      // Amazon/Target/Walmart priority lists happen to fill the entire batch.
      let otherRetailerOrders = [];
      try {
        const otherResult = await supabase.from('tracked_orders')
          .select('id,store,status,order_number,order_date')
          .eq('user_id', req.user_id).eq('status', 'waiting_confirmation')
          .not('order_number', 'is', null).order('order_date', { ascending:false }).limit(150);
        if (otherResult.error) throw otherResult.error;
        otherRetailerOrders = (otherResult.data || []).filter(order =>
          !['amazon','walmart','target','pokemoncenter','supreme'].includes(normalizeStoreKey(order.store || ''))
        ).slice(0, 30);
      } catch (e) { console.warn('[RECONCILE OTHER RETAILER QUERY]', e.message || e); recordStageError('other_retailer_orders', e); }
      const targetPriorityOrderIds = [...new Set([
        ...unresolvedTargetOrders.map(order => String(order.id)).filter(id => !targetLifecycleAttemptedIds.has(id)),
        ...damagedLinkedOrderIds.map(String)
      ])].slice(0, 100);
      const amazonPriorityOrderIds = unresolvedAmazonOrders.map(order => String(order.id)).slice(0, 30);
      // Reserve capacity for each active repair class. Amazon gets the first slots because its
      // recovery may need a webhook-time search rather than an exact order number; Walmart and
      // Target retain their existing historical repair capacity.
      const retailerPriorityOrderIds = [...new Set([
        ...amazonPriorityOrderIds,
        ...walmartProblemOrders.slice(0,30).map(order => String(order.id)),
        ...targetPriorityOrderIds.slice(0,30),
        ...otherRetailerOrders.map(order => String(order.id))
      ])].slice(0, 120);
      let repair = null;
      try {
        updateRetailerReconcileJob(reconcileJob, 'live_order_repair', 84, `Searching live mailboxes for ${retailerPriorityOrderIds.length} unresolved Amazon, Walmart, and Target order(s)…`);
        await yieldReconcileTurn();
        const requested = Math.max(Number(req.body?.repair_orders || 20), retailerPriorityOrderIds.length);
        repair = await runHistoricalOrderEmailRepair(supabase, req.user_id, adjustUserCredits, confirmPendingAmazonCheckout, {
          maxOrders: Math.min(120, requested), forceLinked: true, priorityOrderIds: retailerPriorityOrderIds,
          emailWorkToken, waitForEmailWork:true
        });
      } catch (repairError) {
        console.warn('[RECONCILE TARGETED REPAIR]', repairError.message || repairError);
        recordStageError('live_order_repair', repairError);
      }
      // Do not immediately launch a second full-account scan. It would overlap with the retailer
      // repairs and recreate the same memory spike that caused Render to restart during reconcile.
      // The scheduled scanner continues from the saved checkpoints normally after this job.
      updateRetailerReconcileJob(reconcileJob, 'finishing', 96, 'Saving reconciliation results and mailbox checkpoints…');
      await yieldReconcileTurn();
      const result = {success:true,checked,matched,ignored,failed,payment_alert_sync:paymentAlertSync,walmart_problem_orders:walmartProblemOrders.length,walmart_archive_messages:walmartArchiveRows.length,walmart_linked_replay_messages:walmartLinkedReplayRows.length,walmart_targeted_archive_messages:repair?.walmart_archive_candidates||0,target_delivered_alias_replay_messages:targetDeliveredReplayRows.length,general_archive_discovery:{metadata_scanned:generalArchiveDiscovery.metadata_scanned||0,candidates_found:generalArchiveDiscovery.candidates_found||0},pokemon_archive_messages:pokemonArchiveRows.length,pokemon_live_discovery:pokemonLiveDiscovery,pokemon_stats:pokemonStats,pokemon_debug:pokemonDebug,supreme_rebuild:supremeRebuild,supreme_live:supremeLive,supreme_debug:[...(supremeLive?.debug||[]).slice(-120), ...serviceOrdersForSupreme.slice(0,40).map((o,i)=>`Service order ${i+1}: id=${o.id} site=${o.site||'-'} metadata.site=${o.metadata?.site||'-'} payload site/store=${extractNamedPayloadValue(o.raw_payload||{},['site','store'])||'-'} normalized=${normalizeStoreKey(o.site || o.metadata?.site || extractNamedPayloadValue(o.raw_payload||{},['site','store']))||'-'}`)],supreme_discovery:{metadata_scanned:supremeDiscovery?.metadata_scanned||0,candidates_found:supremeDiscovery?.candidates_found||0,windows:supremeDiscovery?.windows||0},damaged_target_orders:damagedLinkedOrderIds.length,unresolved_target_orders:unresolvedTargetOrders.length,target_priority_orders:targetPriorityOrderIds.length,unresolved_amazon_orders:unresolvedAmazonOrders.length,amazon_priority_orders:amazonPriorityOrderIds.length,other_retailer_priority_orders:otherRetailerOrders.length,retailer_priority_orders:retailerPriorityOrderIds.length,repair,message:`Scanned ${generalArchiveDiscovery.metadata_scanned||0} saved email metadata row(s) and replayed ${generalArchiveDiscovery.candidates_found||0} additional retailer lifecycle candidate(s). Searched ${amazonPriorityOrderIds.length} Amazon order(s) by exact order number plus their webhook-time window; replayed ${walmartLinkedReplayRows.length} already-linked Walmart message(s), recovered ${repair?.walmart_archive_candidates||0} exact previously-unlinked Walmart archive message(s), and prioritized ${Math.min(30,walmartProblemOrders.length)} Walmart order(s); replayed ${targetDeliveredReplayRows.length} linked Target delivery message(s); restored ${paymentAlertSync.saved||0} Target/Pokemon Center payment warning(s) from saved email; searched ${pokemonLiveDiscovery.mailboxes_checked||0} live website mailbox(es), matched ${pokemonLiveDiscovery.messages_matched||0} exact Pokemon Center lifecycle message(s), and saved ${pokemonLiveDiscovery.payment_alerts_saved||0} payment warning(s); replayed ${pokemonArchiveRows.length} Pokemon Center archive message(s); rebuilt ${supremeRebuild?.assigned||0} Supreme confirmation assignment(s); included ${otherRetailerOrders.length} other waiting retailer order(s); then included ${Math.min(30,targetPriorityOrderIds.length)} Target order(s) in the live repair queue.`};
      result.target_lifecycle_candidates = targetLifecycleOrders.length;
      result.target_lifecycle_repair = targetLifecycleRepair;
      result.message = `Target first searched ${targetLifecycleOrders.length} incomplete order histor${targetLifecycleOrders.length === 1 ? 'y' : 'ies'} by exact order number and linked ${targetLifecycleRepair?.matched_messages || 0} lifecycle message(s). ${result.message}`;
      result.all_email_scan = allEmailScan;
      result.message = `Completed ${allEmailScan.completed || 0} of ${allEmailScan.accounts || 0} connected mailbox scans, archived ${allEmailScan.archived || 0} collected message(s), and recorded ${allEmailScan.failed || 0} mailbox failure(s) without stopping the run. ${result.message}`;
      Object.assign(result, { stage_errors:reconcileJob.stage_errors.slice() });
      updateRetailerReconcileJob(reconcileJob, 'complete', 100, 'Retailer email reconciliation complete.');
      Object.assign(reconcileJob, { status:'complete', finished_at:new Date().toISOString(), result, error:null });
      await persistRetailerReconcileJob(supabase, req.user_id, reconcileJob);
    } catch(error){
      console.error('[RECONCILE RETAILER EMAILS]', error.message || error);
      updateRetailerReconcileJob(reconcileJob, 'error', 100, 'Retailer email reconciliation stopped because of a server error.');
      Object.assign(reconcileJob, { status:'error', finished_at:new Date().toISOString(), error:error.message || String(error) });
      try { await persistRetailerReconcileJob(supabase, req.user_id, reconcileJob); }
      catch (checkpointError) { console.warn('[RECONCILE CHECKPOINT ERROR]', checkpointError.message || checkpointError); }
    } finally {
      reconcileEmailLease?.release();
    }
    });
  });

  app.get('/orders/reconcile-retailer-emails/status', auth, async (req, res) => {
    const job = retailerReconcileJobs.get(String(req.user_id));
    if (job) return res.json({ job:retailerReconcileJobView(job) });
    try {
      const durable = await loadDurableRetailerReconcileJob(supabase, req.user_id);
      if (!durable) return res.json({ job:{ status:'idle' } });
      if (durable.status === 'running' && durableRetailerJobCanResume(durable)) {
        return res.json({ job:{
          ...retailerReconcileJobView(durable),
          status:'interrupted',
          message:`The server restarted after ${Number(durable.scan_checkpoint?.completed_count || 0)} mailbox(es). Reconnecting will continue from that checkpoint.`
        } });
      }
      return res.json({ job:retailerReconcileJobView(durable) });
    } catch (error) {
      console.warn('[RECONCILE CHECKPOINT STATUS]', error.message || error);
      return res.json({ job:{ status:'idle', checkpoint_error:error.message || String(error) } });
    }
  });

  app.post('/orders/check-tracking', auth, async (req,res)=>{
    try {
      const result=await checkEasyPostDelivered(supabase, req.user_id);
      res.json({success:true,...result});
    } catch(e){res.status(500).json({error:e.message||String(e)});}
  });

  app.post('/orders/amazon-pending-recheck/start', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error:'Super admin only.' });
    try {
      const orderId = clean(req.body?.order_id || '');
      const job = startPendingAmazonRecheckJob(supabase, adjustUserCredits, confirmPendingAmazonCheckout, {
        orderIds:orderId ? [orderId] : []
      });
      res.status(job.status === 'running' ? 202 : 200).json({ success:true, job:amazonPendingRecheckJobView(job) });
    } catch (error) {
      res.status(500).json({ error:error.message || String(error) });
    }
  });

  app.get('/orders/amazon-pending-recheck/status', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error:'Super admin only.' });
    const requestedId = clean(req.query?.job_id || '');
    const requested = requestedId ? amazonPendingRecheckJobs.get(requestedId) : null;
    const latest = requested || [...amazonPendingRecheckJobs.values()].sort((a,b) => new Date(b.started_at || 0) - new Date(a.started_at || 0))[0];
    res.json({ job:amazonPendingRecheckJobView(latest) });
  });

  app.post('/orders/scan/start', auth, async (req, res) => {
    try {
      const job = startUserScanJob(supabase, req.user_id, adjustUserCredits, confirmPendingAmazonCheckout);
      res.status(job.status === 'running' ? 202 : 200).json({ success: true, job: scanJobView(job) });
    } catch (error) { res.status(500).json({ error: error.message }); }
  });

  app.get('/orders/scan-progress', auth, async (req, res) => {
    const job = userScanJobs.get(String(req.user_id));
    res.json({ job: scanJobView(job) });
  });

  app.post('/orders/scan', auth, async (req, res) => {
    try { res.json({ success: true, ...(await scanAll(supabase, req.user_id, adjustUserCredits, null, confirmPendingAmazonCheckout)) }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.post('/orders/repair-historical-emails', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error:'Super admin only.' });
    try {
      // This is deliberately a targeted IMAP search by recovered checkout email + retailer
      // order number. It does NOT reset mailbox checkpoints or re-download every message.
      const maxOrders = Math.max(1, Math.min(100, Number(req.body?.max_orders || 50)));
      const result = await runHistoricalOrderEmailRepair(supabase, null, adjustUserCredits, confirmPendingAmazonCheckout, { maxOrders });
      res.json({ success:true, ...result });
    } catch (e) { res.status(500).json({ error:e.message }); }
  });

  app.get('/orders/scan-status', auth, async (req, res) => {
    try {
      const discovered = await loadScanAccounts(supabase, req.user_id);
      await syncServiceOrders(supabase, req.user_id, discovered);
      for (const account of discovered) {
        try { await upsertScanState(supabase, account, { is_enabled: true }); } catch (_) {}
      }

      let states = [];
      try {
        const stateResult = await supabase.from('imap_scan_accounts').select('*').eq('user_id', req.user_id).order('email');
        if (!stateResult.error) states = stateResult.data || [];
      } catch (_) {}
      const stateByEmail = new Map(states.map(row => [lower(row.email), row]));
      const accountsByEmail = new Map();
      for (const account of discovered) {
        accountsByEmail.set(account.email, {
          ...(stateByEmail.get(account.email) || {}),
          user_id: account.user_id,
          profile_id: account.profile_id,
          email: account.email,
          provider: account.provider.name,
          is_enabled: true,
          connected: true,
          credential_ready: true
        });
      }
      // A verified test should be visible immediately, even if a legacy credential lookup later fails.
      for (const state of states) {
        const email = lower(state.email);
        if (!email || accountsByEmail.has(email)) continue;
        accountsByEmail.set(email, {
          ...state,
          email,
          provider: state.provider || providerForEmail(email)?.name || 'imap',
          connected: true,
          credential_ready: false
        });
      }
      const accounts = [...accountsByEmail.values()];
      res.json({ accounts, connected_count: accounts.length });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/orders/tracked', auth, async (req, res) => {
    // Read only. Email scanning and service-order synchronization happen in background workers.
    let q = supabase.from('tracked_orders').select('*, tracked_order_events(*)')
      .eq('user_id', req.user_id).order('order_date', { ascending:false }).limit(1000);
    if (req.query.status) q = q.eq('status', clean(req.query.status));
    if (req.query.year) {
      const y = Number(req.query.year);
      q = q.gte('order_date', `${y}-01-01T00:00:00Z`).lt('order_date', `${y+1}-01-01T00:00:00Z`);
    }
    let { data, error } = await q;
    if (error && /relationship|schema cache/i.test(String(error.message || ''))) {
      q = supabase.from('tracked_orders').select('*').eq('user_id', req.user_id).order('order_date', { ascending:false }).limit(1000);
      if (req.query.status) q = q.eq('status', clean(req.query.status));
      if (req.query.year) { const y=Number(req.query.year); q=q.gte('order_date',`${y}-01-01T00:00:00Z`).lt('order_date',`${y+1}-01-01T00:00:00Z`); }
      ({data,error}=await q);
    }
    if (error) return res.status(500).json({ error:error.message });
    const orders = await decorateTrackedOrdersWithEmails(req.user_id, data || [], req.role === 'super_admin');
    const summary = orders.reduce((a,o) => { a.total += Number(o.total || 0); a[o.status]=(a[o.status]||0)+1; return a; }, {total:0});
    summary.success_rate = orders.length ? Math.round(((summary.confirmed || 0)+(summary.processing || 0)+(summary.shipped || 0)+(summary.delivered || 0))/orders.length*1000)/10 : 0;
    res.json({ orders, summary, background_scanning: process.env.IMAP_ORDER_TRACKER_ENABLED !== 'false' });
  });

  app.post('/orders/tracked/:id/upload-confirmation-pdf', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error:'Super admin only.' });
    let parser = null;
    try {
      const orderResult = await supabase.from('tracked_orders').select('*')
        .eq('id', req.params.id).eq('user_id', req.user_id).maybeSingle();
      if (orderResult.error) throw orderResult.error;
      const existing = orderResult.data;
      if (!existing) return res.status(404).json({ error:'Order not found.' });
      if (normalizeStoreKey(existing.store || '') !== 'pokemoncenter') {
        return res.status(400).json({ error:'Manual receipt PDF upload is currently available only for Pokemon Center orders.' });
      }
      const selectedOrderNumber = clean(existing.order_number).toUpperCase();
      if (!/^P\d{8,12}$/.test(selectedOrderNumber)) {
        return res.status(400).json({ error:'The selected order does not have a valid Pokemon Center P-order number.' });
      }

      const filename = clean(req.body?.filename || 'pokemon-center-order-details.pdf').slice(0, 240);
      const encoded = clean(req.body?.pdf_base64 || '').replace(/^data:application\/pdf;base64,/i, '');
      if (!encoded) return res.status(400).json({ error:'Choose a Pokemon Center order-details PDF first.' });
      const pdf = Buffer.from(encoded, 'base64');
      if (!pdf.length || pdf.subarray(0, 5).toString('ascii') !== '%PDF-') {
        return res.status(400).json({ error:'The selected file is not a valid PDF.' });
      }
      if (pdf.length > 5 * 1024 * 1024) {
        return res.status(413).json({ error:'The receipt PDF is too large. The maximum upload size is 5 MB.' });
      }

      parser = new PDFParse({ data:pdf });
      const extracted = await parser.getText();
      const receipt = parsePokemonCenterReceiptPdfText(extracted?.text || '');
      if (normalizeOrderRef(receipt.order_number) !== normalizeOrderRef(selectedOrderNumber)) {
        return res.status(409).json({
          error:`This PDF is for ${receipt.order_number}, but the selected order is ${selectedOrderNumber}. Nothing was changed.`,
          code:'order_number_mismatch',
          selected_order_number:selectedOrderNumber,
          receipt_order_number:receipt.order_number
        });
      }

      const now = new Date().toISOString();
      const messageId = `manual-pdf:${existing.id}`;
      const fingerprint = crypto.createHash('sha256').update(pdf).digest('hex');
      const productSummary = receipt.items.length === 1
        ? receipt.items[0].product_name
        : `${receipt.items[0].product_name} + ${receipt.items.length - 1} more`;
      const currentStatus = lower(existing.status || 'waiting_confirmation');
      const effectiveStatus = statusRank(currentStatus) > statusRank('confirmed') ? currentStatus : 'confirmed';
      const receiptText = `Pokemon Center order confirmation receipt (manually uploaded PDF)\n\n${receipt.text}`.slice(0, 250000);
      const patch = {
        status:effectiveStatus,
        order_number:receipt.order_number,
        order_date:receipt.order_date || existing.order_date || now,
        last_status_at:now,
        subtotal:receipt.subtotal,
        shipping:receipt.shipping,
        tax:receipt.tax,
        total:receipt.total,
        product_summary:clean(productSummary).slice(0, 500),
        receipt_text:receiptText,
        receipt_html:pokemonCenterManualReceiptHtml(receipt, filename),
        raw_subject:'Manually uploaded Pokemon Center order confirmation PDF',
        last_message_id:messageId,
        reconciliation_status:'matched',
        reconciliation_note:'Confirmed from a manually uploaded Pokemon Center order-details PDF.',
        updated_at:now
      };
      const updatedResult = await supabase.from('tracked_orders').update(patch)
        .eq('id', existing.id).eq('user_id', req.user_id).select().single();
      if (updatedResult.error) throw updatedResult.error;
      let updated = updatedResult.data;
      const items = await replacePokemonCenterItemsFromManualReceipt(supabase, updated, receipt);

      let serviceOrder = null;
      if (existing.source_order_id) {
        const sourceResult = await supabase.from('orders').select('*')
          .eq('id', existing.source_order_id).eq('user_id', req.user_id).maybeSingle();
        if (sourceResult.error) throw sourceResult.error;
        serviceOrder = sourceResult.data;
        if (serviceOrder) {
          const metadata = {
            ...(serviceOrder.metadata || {}),
            purchase_id:receipt.order_number,
            order_number:receipt.order_number,
            confirmation_status:'confirmed',
            imap_status:effectiveStatus,
            manual_confirmation_pdf:true,
            manual_confirmation_pdf_filename:filename,
            manual_confirmation_pdf_sha256:fingerprint,
            manual_confirmation_pdf_uploaded_at:now
          };
          const sourceUpdate = await supabase.from('orders').update({
            status:effectiveStatus,
            external_order_id:receipt.order_number,
            metadata
          }).eq('id', serviceOrder.id).eq('user_id', req.user_id).select().single();
          if (sourceUpdate.error) throw sourceUpdate.error;
          serviceOrder = sourceUpdate.data;
          await ensureInvestmentRow(supabase, updated, serviceOrder, !['canceled','refunded'].includes(effectiveStatus));
        }
      }

      const eventResult = await supabase.from('tracked_order_events').upsert({
        order_id:updated.id,
        user_id:req.user_id,
        status:'confirmed',
        event_at:now,
        subject:'Manually uploaded Pokemon Center order confirmation PDF',
        message_id:messageId,
        // Keep the database's ordinary event shape for installations where source_email is
        // required. Read-time decorators suppress this value for manual-pdf events so the UI does
        // not pretend the PDF was physically received by an inbox.
        source_email:existing.source_email || 'manual-pdf-upload@local',
        body_excerpt:`Manual PDF receipt for ${receipt.order_number}: ${productSummary}; total $${Number(receipt.total).toFixed(2)}.`
      }, { onConflict:'user_id,message_id' });
      if (eventResult.error) throw eventResult.error;

      const decorated = await decorateTrackedOrdersWithEmails(req.user_id, [updated], true);
      updated = decorated[0] || updated;
      return res.json({
        success:true,
        message:`Receipt attached. ${receipt.order_number} is confirmed with a total of $${Number(receipt.total).toFixed(2)}.`,
        order:updated,
        receipt:{
          order_number:receipt.order_number,
          retailer_status:receipt.retailer_status,
          subtotal:receipt.subtotal,
          shipping:receipt.shipping,
          tax:receipt.tax,
          total:receipt.total,
          items:items.length ? items : receipt.items,
          filename
        }
      });
    } catch (error) {
      console.error('[MANUAL POKEMON RECEIPT PDF]', error);
      return res.status(400).json({ error:error.message || 'The Pokemon Center receipt PDF could not be processed.' });
    } finally {
      if (parser) {
        try { await parser.destroy(); } catch (_) {}
      }
    }
  });

  app.post('/orders/tracked/:id/find-emails', auth, async (req, res) => {
    const orderResult = await supabase.from('tracked_orders')
      .select('id,user_id,profile_id,source_email,store,order_number,order_date,created_at')
      .eq('id', req.params.id)
      .eq('user_id', req.user_id)
      .maybeSingle();
    if (orderResult.error) return res.status(500).json({ error:orderResult.error.message });
    const order = orderResult.data;
    if (!order) return res.status(404).json({ error:'Order not found.' });
    if (!clean(order.order_number)) return res.status(400).json({ error:'This order does not have a retailer order number to search.' });
    const globalPokemonCenterSearch = req.role === 'super_admin' &&
      normalizeStoreKey(order.store || '') === 'pokemoncenter' &&
      /^P\d{6,}$/i.test(normalizeOrderRef(order.order_number));
    if (!globalPokemonCenterSearch && !lower(order.source_email).includes('@')) {
      return res.status(400).json({ error:'This order is not connected to a profile mailbox.' });
    }

    const key = `${req.user_id}:${order.id}`;
    const existing = orderEmailRepairJobs.get(key);
    if (existing?.status === 'running') {
      return res.status(202).json({ success:true, job_id:existing.id, status:existing.status });
    }

    const job = {
      id:crypto.randomUUID(), user_id:String(req.user_id), order_id:String(order.id),
      status:'running', started_at:new Date().toISOString(), finished_at:null, result:null, error:null
    };
    orderEmailRepairJobs.set(key, job);
    res.status(202).json({ success:true, job_id:job.id, status:job.status });

    setImmediate(async () => {
      try {
        let repair;
        if (globalPokemonCenterSearch) {
          const archive = await replayPokemonCenterArchiveForOrder(
            supabase, order, adjustUserCredits, confirmPendingAmazonCheckout
          );
          let confirmationLinked = await trackedOrderHasConfirmation(supabase, order.id);
          let live = {
            mailboxes_selected:0, mailboxes_checked:0, mailbox_failures:0,
            messages_found:0, messages_processed:0, messages_matched:0, messages_saved:0,
            matched_order_numbers:[], mailbox_matches:[], mailbox_failure_details:[]
          };
          if (!confirmationLinked) {
            // This call is restricted by the role gate above. It loads every website user's
            // connected mailbox, searches every relevant folder for this exact P-number, and
            // assigns a match to the webhook owner rather than the receiving mailbox owner.
            live = await findPokemonCenterOrderAcrossAllMailboxes(
              supabase, order, adjustUserCredits, confirmPendingAmazonCheckout
            );
            confirmationLinked = await trackedOrderHasConfirmation(supabase, order.id);
          }
          const receivingMailboxes = [...new Set([
            ...(archive.receiving_mailboxes || []),
            ...(live.receiving_mailboxes || []),
            ...(live.mailbox_matches || []).map(item => lower(item.receiving_mailbox)).filter(Boolean)
          ])].sort();
          const searchResult = confirmationLinked
            ? 'global_confirmation_linked'
            : (live.mailboxes_checked > 0
              ? (live.mailbox_failures > 0 ? 'global_partial_no_exact_match' : 'global_no_exact_match')
              : 'global_mailbox_search_failed');
          repair = {
            checked_orders:1,
            matched_messages:Number(archive.messages_saved || 0) + Number(live.messages_saved || 0),
            repaired_orders:confirmationLinked ? 1 : 0,
            global_search:true,
            exact_order_number:clean(order.order_number).toUpperCase(),
            archive,
            live,
            receiving_mailboxes:receivingMailboxes,
            details:[{
              tracked_order_id:order.id,
              order_number:clean(order.order_number).toUpperCase(),
              store:'pokemoncenter',
              result:searchResult,
              mailbox:'all connected website mailboxes',
              mailboxes_selected:live.mailboxes_selected || 0,
              mailboxes_checked:live.mailboxes_checked || 0,
              mailbox_failures:live.mailbox_failures || 0,
              receiving_mailboxes:receivingMailboxes,
              messages_found:Number(archive.messages_processed || 0) + Number(live.messages_found || 0),
              messages_processed:Number(archive.messages_processed || 0) + Number(live.messages_processed || 0),
              saved_messages:Number(archive.messages_saved || 0) + Number(live.messages_saved || 0)
            }]
          };
        } else {
          repair = await runHistoricalOrderEmailRepair(
            supabase, req.user_id, adjustUserCredits, confirmPendingAmazonCheckout,
            { maxOrders:1, forceLinked:true, priorityOrderIds:[order.id], waitForEmailWork:true }
          );
        }
        const confirmationLinked = await trackedOrderHasConfirmation(supabase, order.id);
        Object.assign(job, {
          status:'complete', finished_at:new Date().toISOString(),
          result:{ ...repair, confirmation_linked:confirmationLinked }, error:null
        });
      } catch (error) {
        Object.assign(job, { status:'error', finished_at:new Date().toISOString(), error:error.message || String(error) });
      }
    });
  });

  app.get('/orders/tracked/:id/find-emails/status', auth, async (req, res) => {
    const job = orderEmailRepairJobs.get(`${req.user_id}:${req.params.id}`);
    if (!job || (req.query.job_id && String(req.query.job_id) !== String(job.id))) {
      return res.json({ job:{ status:'idle' } });
    }
    res.json({ job:{
      id:job.id, status:job.status, started_at:job.started_at, finished_at:job.finished_at,
      error:job.error, result:job.status === 'complete' ? job.result : null
    } });
  });


  app.patch('/orders/tracked/:id', auth, async (req, res) => {
    const allowed = ['status','credits_spent','product_summary','total','subtotal','tax','shipping','tracking_number','carrier'];
    const patch = {}; for (const k of allowed) if (Object.prototype.hasOwnProperty.call(req.body || {}, k)) patch[k] = req.body[k];
    patch.updated_at = new Date().toISOString();
    const { data, error } = await supabase.from('tracked_orders').update(patch).eq('id', req.params.id).eq('user_id', req.user_id).select().single();
    if (error) return res.status(500).json({ error: error.message });

    // A manual status correction must immediately propagate to Investment Value too.
    // Canceled/refunded orders are kept for audit/order-history purposes, but are not
    // part of the user's live collection or portfolio totals.
    if (Object.prototype.hasOwnProperty.call(patch, 'status')) {
      const inactive = ['canceled','refunded'].includes(lower(data.status));
      const investmentPatch = {
        is_active: !inactive,
        canceled_at: inactive ? new Date().toISOString() : null,
        updated_at: new Date().toISOString()
      };
      await supabase.from('investment_products')
        .update(investmentPatch)
        .eq('user_id', req.user_id)
        .eq('order_id', data.id);
    }

    res.json({ order: data });
  });

  app.post('/orders/tracked/:id/mark-delivered', auth, async (req, res) => {
    const { data: existing, error: lookupError } = await supabase
      .from('tracked_orders')
      .select('id,status,store,source_order_id,order_number,last_message_id,receipt_html,receipt_text')
      .eq('id', req.params.id)
      .eq('user_id', req.user_id)
      .maybeSingle();
    if (lookupError) return res.status(500).json({ error: lookupError.message });
    if (!existing) return res.status(404).json({ error: 'Order not found' });
    const previousStatus = lower(existing.status);
    const isPokemonCenter = normalizeStoreKey(existing.store || '') === 'pokemoncenter';
    const allowed = previousStatus === 'shipped' ||
      (isPokemonCenter && ['confirmed','processing'].includes(previousStatus));
    if (!allowed) {
      return res.status(409).json({
        error:isPokemonCenter
          ? 'This Pokemon Center order must be confirmed, processing, or shipped before it can be manually marked delivered.'
          : 'Only shipped orders can be manually marked delivered.'
      });
    }
    // A manually uploaded Pokemon Center receipt counts as confirmation. A yellow waiting card
    // without any confirmation evidence cannot jump directly to delivered.
    const hasManualReceipt = clean(existing.last_message_id).startsWith('manual-pdf:') &&
      Boolean(clean(existing.receipt_html) || clean(existing.receipt_text));
    if (isPokemonCenter && previousStatus !== 'shipped' && !hasManualReceipt && !await trackedOrderHasConfirmation(supabase, existing.id)) {
      return res.status(409).json({ error:'Attach or find the Pokemon Center confirmation before marking this order delivered.' });
    }

    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('tracked_orders')
      .update({ status: 'delivered', last_status_at: now, updated_at: now })
      .eq('id', existing.id)
      .eq('user_id', req.user_id)
      .eq('status', existing.status)
      .select()
      .single();
    if (error) return res.status(500).json({ error: error.message });

    // A manual delivery confirmation means the user is confirming the entire order arrived.
    // Mark any known shipment rows delivered too so split-package orders do not continue to
    // appear partially in transit after the parent order is manually completed.
    await supabase.from('tracked_order_shipments')
      .update({ status: 'delivered', delivered_at: now, updated_at: now })
      .eq('order_id', existing.id)
      .neq('status', 'delivered');

    // Keep the source checkout in step and retain an audit marker. This metadata does not invent
    // an IMAP message or retailer delivery email.
    if (existing.source_order_id) {
      try {
        const sourceResult = await supabase.from('orders').select('id,metadata')
          .eq('id', existing.source_order_id).eq('user_id', req.user_id).maybeSingle();
        if (!sourceResult.error && sourceResult.data) {
          await supabase.from('orders').update({
            status:'delivered',
            metadata:{
              ...(sourceResult.data.metadata || {}),
              manual_delivery_confirmed:true,
              manual_delivery_confirmed_at:now,
              manual_delivery_confirmed_by:req.user_id,
              manual_delivery_previous_status:previousStatus
            }
          }).eq('id', sourceResult.data.id).eq('user_id', req.user_id);
        }
      } catch (_) {}
    }

    res.json({ order: data, manually_marked_delivered: true, previous_status:previousStatus });
  });

  app.delete('/orders/tracked/:id', auth, async (req, res) => {
    const trackedResult = await supabase.from('tracked_orders')
      .select('id,user_id,source_order_id,store,order_number')
      .eq('id', req.params.id)
      .eq('user_id', req.user_id)
      .maybeSingle();
    if (trackedResult.error) return res.status(500).json({ error:trackedResult.error.message });
    const tracked = trackedResult.data;
    if (!tracked) return res.status(404).json({ error:'Order not found.' });

    let sourceSuppressed = false;
    if (tracked.source_order_id) {
      const sourceResult = await supabase.from('orders')
        .select('id,user_id,metadata')
        .eq('id', tracked.source_order_id)
        .eq('user_id', req.user_id)
        .maybeSingle();
      if (sourceResult.error) return res.status(500).json({ error:sourceResult.error.message });
      if (sourceResult.data?.id) {
        const currentMetadata = sourceResult.data.metadata && typeof sourceResult.data.metadata === 'object' && !Array.isArray(sourceResult.data.metadata)
          ? sourceResult.data.metadata
          : {};
        const deletedAt = new Date().toISOString();
        const metadata = {
          ...currentMetadata,
          order_tracker_deleted:true,
          order_tracker_deleted_at:deletedAt,
          order_tracker_deleted_by:req.user_id,
          order_tracker_deleted_number:tracked.order_number || null,
          order_tracker_deleted_store:tracked.store || null
        };
        const sourceUpdate = await supabase.from('orders')
          .update({ metadata })
          .eq('id', sourceResult.data.id)
          .eq('user_id', req.user_id);
        if (sourceUpdate.error) return res.status(500).json({ error:`Could not permanently suppress this source order: ${sourceUpdate.error.message}` });
        sourceSuppressed = true;
      }
    }

    const { error } = await supabase.from('tracked_orders')
      .delete()
      .eq('id', tracked.id)
      .eq('user_id', req.user_id);
    if (error) return res.status(500).json({ error:error.message });
    orderEmailRepairJobs.delete(`${req.user_id}:${tracked.id}`);
    res.json({ success:true, permanent:true, source_suppressed:sourceSuppressed });
  });


  app.get('/orders/emails/:id', auth, async (req, res) => {
    const { data: order, error: orderError } = await supabase.from('tracked_orders').select('*').eq('id', req.params.id).eq('user_id', req.user_id).maybeSingle();
    if (orderError || !order) return res.status(404).send('Order not found');
    const requestedType = lower(req.query.type || 'all');
    const allowedTypes = new Set(['all','confirmed','processing','shipped','delivered','canceled','refunded']);
    const type = allowedTypes.has(requestedType) ? requestedType : 'all';
    let emails = [];
    try {
      const { data, error } = await supabase.from('tracked_order_emails')
        .select('event_type,event_at,email_messages(*)')
        .eq('order_id', order.id)
        .order('event_at', { ascending:true });
      if (!error) {
        emails = (data || []).map(row => ({ ...(row.email_messages || {}), event_type: row.event_type, event_at: row.event_at }))
          .filter(e => e.id);
      }
    } catch (_) {}
    // Merge legacy links even when one junction row exists; otherwise a partial junction can hide
    // the rest of an order's confirmation/shipping/delivery timeline.
    try {
      const { data } = await supabase.from('email_messages').select('*').eq('linked_order_id', order.id).order('received_at', { ascending:true });
      const merged = new Map();
      for (const email of [...emails, ...(data || [])]) {
        const key = clean(email.message_id) || clean(email.id) || `${lower(email.email_type || email.event_type)}|${lower(email.mailbox_email)}|${email.received_at || email.event_at || ''}`;
        if (!merged.has(key)) merged.set(key, email);
      }
      emails = [...merged.values()];
    } catch (_) {}

    // A Pokemon Center message may physically belong to another website user's mailbox. For a
    // super-admin viewing an owned tracker row, merge every archived lifecycle event with the same
    // exact P-number, regardless of mailbox owner. This also recovers legacy cross-user links that
    // an older profile-identity repair removed from the junction table.
    if (req.role === 'super_admin' && normalizeStoreKey(order.store || '') === 'pokemoncenter' && /^P\d{6,}$/i.test(clean(order.order_number || ''))) {
      try {
        const globalResult = await supabase.from('email_messages')
          .select('*')
          .in('store', ['pokemon','pokemoncenter'])
          .eq('order_number', order.order_number)
          .order('received_at', { ascending:true });
        let lastMessageRows = [];
        if (clean(order.last_message_id)) {
          const lastMessageResult = await supabase.from('email_messages')
            .select('*')
            .eq('message_id', order.last_message_id)
            .order('received_at', { ascending:true });
          if (!lastMessageResult.error) lastMessageRows = lastMessageResult.data || [];
        }
        if (!globalResult.error || lastMessageRows.length) {
          const merged = new Map();
          for (const email of [...emails, ...(globalResult.data || []), ...lastMessageRows]) {
            const key = clean(email.message_id) || clean(email.id) || `${lower(email.email_type || email.event_type)}|${lower(email.mailbox_email)}|${email.received_at || email.event_at || ''}`;
            if (!merged.has(key)) merged.set(key, email);
          }
          emails = [...merged.values()].sort((a,b) => new Date(a.received_at || a.event_at || 0) - new Date(b.received_at || b.event_at || 0));
        }
      } catch (_) {}
    }

    // tracked_order_events is written for every successfully matched message and retains the
    // physical mailbox even when Email Center storage/linking failed. Merge it last, enriching an
    // archived message when possible and synthesizing a viewable timeline card otherwise.
    try {
      const eventResult = await supabase.from('tracked_order_events')
        .select('id,status,event_at,subject,message_id,source_email,body_excerpt')
        .eq('order_id', order.id)
        .order('event_at', { ascending:true });
      if (!eventResult.error) {
        const merged = new Map();
        for (const email of emails) {
          const key = clean(email.message_id) || clean(email.id) || `${lower(email.email_type || email.event_type)}|${lower(email.mailbox_email)}|${email.received_at || email.event_at || ''}`;
          merged.set(key, email);
        }
        for (const event of eventResult.data || []) {
          const key = clean(event.message_id) || `event:${event.id}`;
          const prior = merged.get(key);
          if (prior) {
            merged.set(key, {
              ...prior,
              event_type:prior.event_type || event.status,
              event_at:prior.event_at || event.event_at,
              mailbox_email:prior.mailbox_email || event.source_email,
              subject:prior.subject || event.subject
            });
            continue;
          }
          const confirmationBodyAvailable = lower(event.status) === 'confirmed' && hasLegacyConfirmationReceipt(order);
          merged.set(key, {
            id:`event:${event.id}`,
            message_id:event.message_id,
            email_type:event.status || 'unknown',
            event_type:event.status || 'unknown',
            received_at:event.event_at,
            event_at:event.event_at,
            subject:event.subject || `${order.store} order update`,
            mailbox_email:clean(event.message_id).startsWith('manual-pdf:') ? null : lower(event.source_email),
            body_html:confirmationBodyAvailable ? order.receipt_html : null,
            body_text:confirmationBodyAvailable ? order.receipt_text : event.body_excerpt,
            snippet:event.body_excerpt,
            source_type:'tracked_order_event'
          });
        }
        emails = [...merged.values()].sort((a,b) => new Date(a.received_at || a.event_at || 0) - new Date(b.received_at || b.event_at || 0));
      }
    } catch (_) {}
    if (type !== 'all') emails = emails.filter(e => lower(e.event_type || e.email_type) === type);

    // Old records created before full email-body storage may only have the confirmation body on
    // tracked_orders. Keep that available rather than showing an empty page.
    if (!emails.length && (type === 'all' || type === 'confirmed') && hasLegacyConfirmationReceipt(order)) {
      emails = [{
        subject: order.raw_subject || `${order.store} order confirmation`,
        received_at: order.order_date,
        email_type: 'confirmed', event_type: 'confirmed', mailbox_email: null,
        body_html: order.receipt_html, body_text: order.receipt_text,
        snippet: order.receipt_text, legacy_receipt_only:true
      }];
    }

    const labelMap = { confirmed:'Confirmed receipt', processing:'Processing update', shipped:'Shipping / tracking confirmation', delivered:'Delivered confirmation', canceled:'Cancellation', refunded:'Refund confirmation', all:'All order emails' };
    const actualMailboxes = [...new Set(emails.map(e => lower(e.mailbox_email)).filter(Boolean))].sort();
    const cards = emails.map((e, i) => {
      const eventType = lower(e.event_type || e.email_type || 'unknown');
      const body = e.body_html || (e.body_text ? `<pre>${htmlEscape(e.body_text)}</pre>` : `<pre>${htmlEscape(e.snippet || 'Full body was not stored for this older message. Re-scanning this mailbox will backfill it.')}</pre>`);
      return `<section class="email-card"><div class="email-meta"><span class="email-type email-${htmlEscape(eventType)}">${htmlEscape(labelMap[eventType] || eventType)}</span><h2>${htmlEscape(e.subject || 'Order email')}</h2><div><b>Actually received by:</b> ${htmlEscape(e.mailbox_email || 'Not recorded (legacy saved receipt)')}</div><div><b>Received:</b> ${htmlEscape(e.received_at || e.event_at || '')}</div></div><div class="email-body">${body}</div></section>`;
    }).join('');
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>${htmlEscape(labelMap[type])} — ${htmlEscape(order.order_number)}</title><style>body{font-family:Arial,sans-serif;max-width:980px;margin:28px auto;padding:18px;color:#111827;background:#f3f6fb}.top{position:sticky;top:0;background:#f3f6fb;padding:8px 0 14px;z-index:3}.identity{background:#fff7d6;border:1px solid #f4c430;border-radius:12px;padding:11px 14px;margin-top:10px;line-height:1.5}.email-card{background:white;border:1px solid #dbe3ef;border-radius:16px;padding:18px;margin:14px 0}.email-meta{border-bottom:1px solid #e5e7eb;padding-bottom:12px;margin-bottom:16px}.email-meta h2{margin:8px 0}.email-type{display:inline-block;padding:5px 9px;border-radius:999px;background:#e2e8f0;font-weight:700;font-size:12px}.email-confirmed{background:#dbeafe}.email-shipped{background:#1e3a8a;color:white}.email-delivered{background:#dcfce7}.email-canceled,.email-refunded{background:#fee2e2}.email-body{overflow-wrap:anywhere}.email-body img{max-width:100%;height:auto}pre{white-space:pre-wrap;overflow-wrap:anywhere}@media print{.top{position:static}.top button{display:none}.email-card{break-inside:avoid}}</style></head><body><div class="top"><button onclick="print()">Print / Save as PDF</button> <b>${htmlEscape(order.store.toUpperCase())} · ${htmlEscape(order.order_number)}</b> — ${htmlEscape(labelMap[type])} (${emails.length})<div class="identity"><div><b>Expected profile email (webhook owner):</b> ${htmlEscape(order.source_email || 'Not recorded')}</div><div><b>Actually received by:</b> ${htmlEscape(actualMailboxes.join(', ') || 'Not recorded yet')}</div></div></div>${cards || '<section class="email-card">No matching email has been linked to this order yet.</section>'}</body></html>`);
  });

  app.get('/orders/receipt/:id', auth, async (req, res) => {
    const { data, error } = await supabase.from('tracked_orders').select('*').eq('id', req.params.id).eq('user_id', req.user_id).maybeSingle();
    if (error || !data) return res.status(404).send('Receipt not found');
    if (normalizeStoreKey(data.store || '') === 'pokemoncenter' && !hasLegacyConfirmationReceipt(data)) return res.status(404).send('No confirmation receipt is linked to this order yet.');
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>Receipt ${htmlEscape(data.order_number)}</title><style>body{font-family:Arial,sans-serif;max-width:900px;margin:32px auto;padding:20px}.head{border-bottom:2px solid #111;padding-bottom:12px;margin-bottom:20px}.meta{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.receipt{margin-top:24px;border-top:1px solid #ccc;padding-top:18px}@media print{button{display:none}}</style></head><body><button onclick="print()">Print receipt</button><div class="head"><h1>${htmlEscape(data.store)} receipt</h1><div class="meta"><div><b>Order:</b> ${htmlEscape(data.order_number)}</div><div><b>Status:</b> ${htmlEscape(data.status)}</div><div><b>Date:</b> ${htmlEscape(data.order_date || '')}</div><div><b>Total:</b> $${Number(data.total || 0).toFixed(2)}</div></div></div><div class="receipt">${data.receipt_html || `<pre>${htmlEscape(data.receipt_text || 'No email receipt body stored.')}</pre>`}</div></body></html>`);
  });

  app.get('/orders/tax-export', auth, async (req, res) => {
    const year = Number(req.query.year || new Date().getFullYear());
    const { data, error } = await supabase.from('tracked_orders').select('*').eq('user_id', req.user_id)
      .gte('order_date', `${year}-01-01T00:00:00Z`).lt('order_date', `${year+1}-01-01T00:00:00Z`)
      .in('status', ['confirmed','processing','shipped','delivered']).order('order_date');
    if (error) return res.status(500).send(error.message);
    const rows = data || [];
    const total = rows.reduce((s,o)=>s+Number(o.total||0)+Number(o.credits_spent||0),0);
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>${year} Order Receipts</title><style>body{font-family:Arial,sans-serif;margin:28px}table{width:100%;border-collapse:collapse}th,td{padding:8px;border-bottom:1px solid #ddd;text-align:left}.receipt{page-break-before:always}.no-print{margin-bottom:16px}.missing{padding:12px;background:#fff7d6;border:1px solid #f4c430}@media print{.no-print{display:none}}</style></head><body><div class="no-print"><button onclick="print()">Print / Save as PDF</button></div><h1>${year} Successful Order Receipt Archive</h1><p>${rows.length} orders • Combined purchase + credits: $${total.toFixed(2)}</p><table><thead><tr><th>Date</th><th>Store</th><th>Order</th><th>Status</th><th>Purchase</th><th>Credits</th></tr></thead><tbody>${rows.map(o=>`<tr><td>${htmlEscape((o.order_date||'').slice(0,10))}</td><td>${htmlEscape(o.store)}</td><td>${htmlEscape(o.order_number)}</td><td>${htmlEscape(o.status)}</td><td>$${Number(o.total||0).toFixed(2)}</td><td>$${Number(o.credits_spent||0).toFixed(2)}</td></tr>`).join('')}</tbody></table>${rows.map(o=>{const validReceipt=normalizeStoreKey(o.store||'')!=='pokemoncenter'||hasLegacyConfirmationReceipt(o);return `<section class="receipt"><h2>${htmlEscape(o.store)} — ${htmlEscape(o.order_number)}</h2>${validReceipt ? (o.receipt_html || `<pre>${htmlEscape(o.receipt_text || '')}</pre>`) : '<p class="missing">No confirmation receipt is linked to this order yet. Shipping or delivery emails are not used as tax receipts.</p>'}</section>`}).join('')}</body></html>`);
  });

  // Super-admin Email Center: lightweight AYCD/direct-IMAP metadata, manual linking, and retention cleanup.
  app.get('/admin/email-center', auth, async (req, res) => {
    if (req.role !== 'super_admin') return res.status(403).json({ error:'Super admin only.' });
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.max(10, Math.min(200, Number(req.query.limit || 75)));
    const from = (page - 1) * limit, to = from + limit - 1;
    let q = supabase.from('email_messages').select('*', { count:'exact' }).eq('user_id', req.user_id);
    // Hidden mailboxes remain indexed and continue updating orders, but are excluded from the Email Center view.
    try {
      const { data: hiddenRows } = await supabase.from('email_center_hidden_mailboxes').select('mailbox_email').eq('user_id', req.user_id).eq('is_hidden', true);
      const hidden = (hiddenRows || []).map(r => lower(r.mailbox_email)).filter(Boolean);
      if (hidden.length) {
        const encoded = `(${hidden.map(v => `"${String(v).replace(/"/g,'')}"`).join(',')})`;
        q = q.not('mailbox_email', 'in', encoded);
      }
    } catch (_) {}
    if (req.query.type && req.query.type !== 'all') q = q.eq('email_type', clean(req.query.type));
    if (req.query.store && req.query.store !== 'all') q = q.eq('store', clean(req.query.store));
    if (req.query.mailbox && req.query.mailbox !== 'all') q = q.eq('mailbox_email', lower(req.query.mailbox));
    if (req.query.source && req.query.source !== 'all') q = q.eq('source_type', clean(req.query.source));
    if (req.query.linked === 'yes') q = q.not('linked_order_id','is',null);
    if (req.query.linked === 'no') q = q.is('linked_order_id',null);
    const term = clean(req.query.q);
    if (term) q = q.or(`subject.ilike.%${term.replace(/[,%]/g,'')}%,from_text.ilike.%${term.replace(/[,%]/g,'')}%,mailbox_email.ilike.%${term.replace(/[,%]/g,'')}%,order_number.ilike.%${term.replace(/[,%]/g,'')}%,snippet.ilike.%${term.replace(/[,%]/g,'')}%`);
    const { data, error, count } = await q.order('received_at',{ascending:false}).range(from,to);
    if (error) return res.status(500).json({error:error.message});
    // Supabase returns at most 1,000 rows per request by default. The Email Center can
    // contain 10k+ AYCD messages, so build summary counts in paged reads instead of
    // silently stopping at 1,000.
    const summary={total:0,linked:0,kept:0};
    for(let offset=0;;offset+=1000){
      const sr=await supabase.from('email_messages').select('email_type,linked_order_id,keep_forever').eq('user_id',req.user_id).range(offset,offset+999);
      if(sr.error) return res.status(500).json({error:sr.error.message});
      for(const e of sr.data||[]){summary.total++;summary[e.email_type]=(summary[e.email_type]||0)+1;if(e.linked_order_id)summary.linked++;if(e.keep_forever)summary.kept++;}
      if(!sr.data || sr.data.length<1000) break;
    }
    res.json({emails:data||[],count:count||0,page,limit,summary});
  });

  app.get('/admin/email-center/mailboxes', auth, async (req,res)=>{
    if(req.role!=='super_admin') return res.status(403).json({error:'Super admin only.'});
    try{
      const rows=[];
      for(let offset=0;;offset+=1000){
        const r=await supabase.from('email_messages').select('mailbox_email,source_type,received_at').eq('user_id',req.user_id).range(offset,offset+999);
        if(r.error) throw r.error;
        rows.push(...(r.data||[]));
        if(!r.data || r.data.length<1000) break;
      }
      let hiddenRows=[];
      try{const r=await supabase.from('email_center_hidden_mailboxes').select('mailbox_email,is_hidden').eq('user_id',req.user_id);hiddenRows=r.data||[];}catch(_){}
      const hidden=new Set(hiddenRows.filter(r=>r.is_hidden).map(r=>lower(r.mailbox_email)));
      const map=new Map();
      for(const row of rows||[]){
        const email=lower(row.mailbox_email)||'inbox@aycd.me';
        const source=clean(row.source_type)||'legacy';
        const key=`${source}:${email}`;
        const current=map.get(key)||{mailbox_email:email,source_type:source,count:0,last_received_at:null,hidden:hidden.has(email)};
        current.count++;
        if(!current.last_received_at || String(row.received_at||'')>String(current.last_received_at||'')) current.last_received_at=row.received_at;
        map.set(key,current);
      }
      // Include configured direct IMAP accounts even if they have no indexed messages yet.
      try{
        const accounts=await loadScanAccounts(supabase,req.user_id);
        for(const account of accounts||[]){
          const email=lower(account.email); if(!email) continue;
          const key=`direct_imap:${email}`;
          if(!map.has(key)) map.set(key,{mailbox_email:email,source_type:'direct_imap',count:0,last_received_at:null,hidden:hidden.has(email)});
        }
      }catch(_){}
      const aycdKey='aycd:inbox@aycd.me';
      if(!map.has(aycdKey)) map.set(aycdKey,{mailbox_email:'inbox@aycd.me',source_type:'aycd',count:0,last_received_at:null,hidden:hidden.has('inbox@aycd.me')});
      const mailboxes=[...map.values()].sort((a,b)=>String(a.source_type).localeCompare(String(b.source_type))||String(a.mailbox_email).localeCompare(String(b.mailbox_email)));
      res.json({mailboxes});
    }catch(error){res.status(500).json({error:error.message});}
  });

  app.get('/admin/email-center/orders', auth, async (req,res)=>{
    if(req.role!=='super_admin') return res.status(403).json({error:'Super admin only.'});
    const term=clean(req.query.q); let q=supabase.from('tracked_orders').select('id,store,order_number,status,product_summary,source_email,order_date').eq('user_id',req.user_id);
    if(term) q=q.or(`order_number.ilike.%${term.replace(/[,%]/g,'')}%,product_summary.ilike.%${term.replace(/[,%]/g,'')}%,source_email.ilike.%${term.replace(/[,%]/g,'')}%`);
    const {data,error}=await q.order('order_date',{ascending:false}).limit(100); if(error)return res.status(500).json({error:error.message}); res.json({orders:data||[]});
  });

  app.post('/admin/email-center/:id/link', auth, async (req,res)=>{
    if(req.role!=='super_admin') return res.status(403).json({error:'Super admin only.'});
    const {data:email,error:ee}=await supabase.from('email_messages').select('*').eq('id',req.params.id).eq('user_id',req.user_id).maybeSingle();
    if(ee||!email)return res.status(404).json({error:ee?.message||'Email not found'});
    const {data:order,error:oe}=await supabase.from('tracked_orders').select('*').eq('id',req.body?.order_id).eq('user_id',req.user_id).maybeSingle();
    if(oe||!order)return res.status(404).json({error:oe?.message||'Order not found'});
    const status=['confirmed','processing','shipped','delivered','canceled','refunded'].includes(email.email_type)?email.email_type:order.status;
    const patch={linked_order_id:order.id,is_order_related:true,keep_forever:true,order_number:email.order_number||order.order_number,updated_at:new Date().toISOString()};
    await supabase.from('email_messages').update(patch).eq('id',email.id);
    if(status!==order.status) await supabase.from('tracked_orders').update({status,last_status_at:email.received_at||new Date().toISOString(),updated_at:new Date().toISOString()}).eq('id',order.id);
    res.json({success:true,status});
  });

  app.post('/admin/email-center/:id/unlink', auth, async (req,res)=>{
    if(req.role!=='super_admin') return res.status(403).json({error:'Super admin only.'});
    const {error}=await supabase.from('email_messages').update({linked_order_id:null,updated_at:new Date().toISOString()}).eq('id',req.params.id).eq('user_id',req.user_id);
    if(error)return res.status(500).json({error:error.message});res.json({success:true});
  });

  app.post('/admin/email-center/cleanup', auth, async (req,res)=>{
    if(req.role!=='super_admin') return res.status(403).json({error:'Super admin only.'});
    const days=Math.max(0,Math.min(3650,Number(req.body?.older_than_days||30)));
    const cutoff=new Date(Date.now()-days*86400000).toISOString();
    let q=supabase.from('email_messages').delete({count:'exact'}).eq('user_id',req.user_id).eq('keep_forever',false).is('linked_order_id',null);
    if(days>0) q=q.lt('received_at',cutoff);
    const {error,count}=await q; if(error)return res.status(500).json({error:error.message});res.json({success:true,deleted:count||0});
  });


  app.get('/admin/email-center/maintenance', auth, async (req,res)=>{
    if(req.role!=='super_admin') return res.status(403).json({error:'Super admin only.'});
    try{
      const {data:messages,error}=await supabase.from('email_messages').select('mailbox_email,is_order_related,keep_forever,linked_order_id').eq('user_id',req.user_id);
      if(error) throw error;
      let hiddenRows=[];
      try{const r=await supabase.from('email_center_hidden_mailboxes').select('mailbox_email,is_hidden').eq('user_id',req.user_id);hiddenRows=r.data||[];}catch(_){ }
      const hiddenSet=new Set(hiddenRows.filter(r=>r.is_hidden).map(r=>lower(r.mailbox_email)));
      const byMailbox=new Map();
      let total=0,orderRelated=0,temporary=0,linked=0;
      for(const m of messages||[]){
        total++;
        if(m.is_order_related||m.keep_forever) orderRelated++; else temporary++;
        if(m.linked_order_id) linked++;
        const key=lower(m.mailbox_email)||'aycd unified inbox';
        const row=byMailbox.get(key)||{mailbox_email:key,count:0,order_related:0,temporary:0,hidden:hiddenSet.has(key)};
        row.count++; if(m.is_order_related||m.keep_forever) row.order_related++; else row.temporary++;
        byMailbox.set(key,row);
      }
      let bridge=null;
      try{const r=await supabase.from('aycd_bridge_devices').select('id,device_name,status,last_seen_at,last_scan_at,last_error,pending_command').eq('user_id',req.user_id).eq('is_paired',true).order('created_at',{ascending:false}).limit(1).maybeSingle();bridge=r.data||null;}catch(_){ }
      res.json({summary:{total,order_related:orderRelated,temporary,linked},mailboxes:[...byMailbox.values()].sort((a,b)=>b.count-a.count),bridge});
    }catch(error){res.status(500).json({error:error.message});}
  });

  app.post('/admin/email-center/clear-all', auth, async (req,res)=>{
    if(req.role!=='super_admin') return res.status(403).json({error:'Super admin only.'});
    const {error,count}=await supabase.from('email_messages').delete({count:'exact'}).eq('user_id',req.user_id);
    if(error)return res.status(500).json({error:error.message});
    res.json({success:true,deleted:count||0});
  });

  app.post('/admin/email-center/clear-non-order', auth, async (req,res)=>{
    if(req.role!=='super_admin') return res.status(403).json({error:'Super admin only.'});
    const {error,count}=await supabase.from('email_messages').delete({count:'exact'}).eq('user_id',req.user_id).eq('is_order_related',false).eq('keep_forever',false).is('linked_order_id',null);
    if(error)return res.status(500).json({error:error.message});
    res.json({success:true,deleted:count||0});
  });

  app.post('/admin/email-center/mailbox-visibility', auth, async (req,res)=>{
    if(req.role!=='super_admin') return res.status(403).json({error:'Super admin only.'});
    const mailbox=lower(req.body?.mailbox_email);
    if(!mailbox)return res.status(400).json({error:'Mailbox email is required.'});
    const row={user_id:req.user_id,mailbox_email:mailbox,is_hidden:!!req.body?.hidden,updated_at:new Date().toISOString()};
    const {error}=await supabase.from('email_center_hidden_mailboxes').upsert(row,{onConflict:'user_id,mailbox_email'});
    if(error)return res.status(500).json({error:error.message});
    res.json({success:true,mailbox_email:mailbox,hidden:row.is_hidden});
  });

  app.post('/admin/email-center/reset-aycd', auth, async (req,res)=>{
    if(req.role!=='super_admin') return res.status(403).json({error:'Super admin only.'});
    const {data,error}=await supabase.from('aycd_bridge_devices').select('*').eq('user_id',req.user_id).eq('is_paired',true).order('created_at',{ascending:false}).limit(1).maybeSingle();
    if(error)return res.status(500).json({error:error.message});
    if(!data)return res.status(400).json({error:'No paired AYCD bridge was found.'});
    const commandId=crypto.randomUUID();
    const {error:ue}=await supabase.from('aycd_bridge_devices').update({pending_command:'reset_checkpoint',command_id:commandId,command_payload:{requested_at:new Date().toISOString()},status:'reset_requested',last_error:null}).eq('id',data.id);
    if(ue)return res.status(500).json({error:ue.message});
    res.json({success:true,command_id:commandId,message:'Reset requested. Keep the local AYCD bridge open until it confirms the checkpoint was cleared.'});
  });

  app.post('/admin/email-center/backfill-order-events', auth, async (req,res)=>{
    if(req.role!=='super_admin') return res.status(403).json({error:'Super admin only.'});
    const {data:events,error}=await supabase.from('tracked_order_events').select('*,tracked_orders(store,order_number)').eq('user_id',req.user_id).order('event_at',{ascending:true});
    if(error)return res.status(500).json({error:error.message}); let saved=0;
    for(const e of events||[]){const row={user_id:req.user_id,message_id:e.message_id||`event:${e.id}`,mailbox_email:lower(e.source_email),from_text:'',to_text:lower(e.source_email),subject:clean(e.subject),received_at:e.event_at,email_type:e.status||'unknown',store:e.tracked_orders?.store||'unknown',order_number:e.tracked_orders?.order_number||null,snippet:clean(e.body_excerpt).slice(0,600),linked_order_id:e.order_id,is_order_related:true,keep_forever:true,updated_at:new Date().toISOString()};const r=await supabase.from('email_messages').upsert(row,{onConflict:'user_id,message_id'});if(!r.error)saved++;}
    res.json({success:true,saved});
  });

  app.get('/investment', auth, async (req, res) => {
    // Keep canceled/refunded purchases in the database for audit/history, but never
    // return them as part of the active investment collection. Legacy/manual rows
    // may have is_active=NULL, so NULL is treated as active for compatibility.
    const { data, error } = await supabase.from('investment_products').select('*').eq('user_id', req.user_id).or('is_active.is.null,is_active.eq.true').order('created_at', { ascending:false });
    if (error) return res.status(500).json({ error: error.message });
    const items = data || [];
    const summary = items.reduce((a,i)=>{ const q=Number(i.quantity||1); a.purchase+=Number(i.purchase_price||0); a.credits+=Number(i.credits_value||0); a.market+=Number(i.market_price||0)*q; return a; },{purchase:0,credits:0,market:0});
    summary.invested = summary.purchase + summary.credits; summary.gain = summary.market - summary.invested; summary.roi = summary.invested ? summary.gain/summary.invested*100 : 0;
    res.json({ items, summary, tcgplayer_configured: !!(process.env.TCGPLAYER_PUBLIC_KEY && process.env.TCGPLAYER_PRIVATE_KEY) });
  });

  app.post('/investment', auth, async (req, res) => {
    const row = { user_id:req.user_id, product_name:clean(req.body.product_name), store:clean(req.body.store), order_number:clean(req.body.order_number), sku:clean(req.body.sku)||null, category:clean(req.body.category)||null, upc:clean(req.body.upc)||null, condition:clean(req.body.condition)||'sealed', quantity:Number(req.body.quantity||1), purchase_price:Number(req.body.purchase_price||0), credits_value:Number(req.body.credits_value||0), market_price:req.body.market_price===''?null:Number(req.body.market_price), market_source:clean(req.body.market_source)||'manual', tcgplayer_product_id:req.body.tcgplayer_product_id||null, tcgplayer_sku:req.body.tcgplayer_sku||null, image_url:clean(req.body.image_url)||null };
    if (!row.product_name) return res.status(400).json({ error:'Product name is required' });
    const { data,error }=await supabase.from('investment_products').insert(row).select().single(); if(error)return res.status(500).json({error:error.message}); res.json({item:data});
  });

  app.patch('/investment/:id', auth, async (req,res)=>{
    const allowed=['product_name','store','order_number','sku','category','upc','condition','quantity','purchase_price','credits_value','market_price','market_source','tcgplayer_product_id','tcgplayer_sku','image_url']; const patch={updated_at:new Date().toISOString()};
    for(const k of allowed) if(Object.prototype.hasOwnProperty.call(req.body||{},k)) patch[k]=req.body[k]===''?null:req.body[k];
    if(Object.prototype.hasOwnProperty.call(patch,'market_price')) patch.market_updated_at=new Date().toISOString();
    const {data,error}=await supabase.from('investment_products').update(patch).eq('id',req.params.id).eq('user_id',req.user_id).select().single(); if(error)return res.status(500).json({error:error.message}); res.json({item:data});
  });

  app.delete('/investment/:id', auth, async (req,res)=>{ const {error}=await supabase.from('investment_products').delete().eq('id',req.params.id).eq('user_id',req.user_id); if(error)return res.status(500).json({error:error.message}); res.json({success:true}); });

  app.post('/investment/refresh-tcgplayer', auth, async (req,res)=>{
    try {
      const { data: items, error } = await supabase.from('investment_products').select('*').eq('user_id', req.user_id).or('tcgplayer_sku.not.is.null,tcgplayer_product_id.not.is.null');
      if(error) throw error; const token=await tcgToken(); let updated=0;
      for(const item of items||[]){
        let url=''; if(item.tcgplayer_sku) url=`https://api.tcgplayer.com/pricing/marketprices/${item.tcgplayer_sku}`; else if(item.tcgplayer_product_id) url=`https://api.tcgplayer.com/pricing/product/${item.tcgplayer_product_id}`; else continue;
        const r=await fetch(url,{headers:{Authorization:`bearer ${token}`,Accept:'application/json'}}); if(!r.ok) continue; const j=await r.json(); const result=(j.results||[])[0]; const price=result?.marketPrice ?? result?.lowPrice ?? null; if(price==null) continue;
        await supabase.from('investment_products').update({market_price:Number(price),market_source:'TCGplayer',market_updated_at:new Date().toISOString(),updated_at:new Date().toISOString()}).eq('id',item.id).eq('user_id',req.user_id); updated++;
      }
      res.json({success:true,updated});
    } catch(e){res.status(500).json({error:e.message});}
  });

  if (process.env.IMAP_ORDER_TRACKER_ENABLED !== 'false') {
    const tick = createOvernightEmailTick(supabase, {
      archive_mailboxes:options => scanAll(supabase, null, null, null, null, {
        ...options, archiveOnly:true, skipOrderSync:true, allAccounts:true, force:true,
        markAmazonGhostCandidates:false, serialNightly:true, drainBacklog:false, concurrency:1
      }),
      link_archive:options => linkOvernightArchivedEmails(supabase, adjustUserCredits, confirmPendingAmazonCheckout, options)
    });
    console.log('[ORDER TRACKER NIGHTLY] Automatic mailbox scans scheduled once daily, midnight–6:00 a.m. America/New_York.');
    setEmailResumeHandler(tick);
    setTimeout(tick, 30000).unref?.();
    setInterval(tick, SCAN_INTERVAL_MS).unref?.();
  }
  if (clean(process.env.EASYPOST_API_KEY)) {
    setTimeout(() => checkEasyPostDelivered(supabase).catch(e => console.error('Initial tracking verification failed:', e.message)), 60000);
    setInterval(() => checkEasyPostDelivered(supabase).catch(e => console.error('Scheduled tracking verification failed:', e.message)), Math.max(15 * 60 * 1000, Number(process.env.TRACKING_SCAN_INTERVAL_MS || 30 * 60 * 1000)));
  }
}

module.exports = { registerOrderTracker, scanAll, notifyCheckoutForOrderTracker };
