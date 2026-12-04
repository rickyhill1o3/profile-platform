const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseRetailEmail } = require('../retailer-reconciliation');

function loadTestHooks() {
  const filename = path.join(__dirname, '..', 'order-tracker.js');
  const source = fs.readFileSync(filename, 'utf8').replace(
    /module\.exports = \{ registerOrderTracker, scanAll, notifyCheckoutForOrderTracker \};\s*$/,
    'module.exports = { __test: { detectStatus, extractOrderNumbers, extractAmounts, targetOrdersMissingConfirmation, targetOrdersNeedingLifecycleRepair, targetLifecycleNeedsRepair, rawMessageContainsOrderNumber, resolveExactProfileMailbox, resolveHistoricalDiscordMailboxIdentity, archivedTargetCancellationMatchesOrder } };'
  );
  const module = { exports:{} };
  const sandbox = {
    module, exports:module.exports, Buffer, URLSearchParams, process, console,
    fetch:async () => { throw new Error('Unexpected network request'); },
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate,
    require(id) {
      if (id === 'imapflow') return { ImapFlow:class {} };
      if (id === 'mailparser') return { simpleParser:async () => ({}) };
      if (id === 'cheerio') return { load:() => { throw new Error('Unexpected HTML parse'); } };
      if (id === './encryption') return { encrypt:value => value, decrypt:value => value };
      if (id === './discord-history-import') return { registerDiscordHistoryImport:() => {} };
      if (id === './discord-checkout-recovery') return { registerDiscordCheckoutRecovery:() => {} };
      if (id === './retailer-reconciliation') return {
        parseRetailEmail:() => ({}), expectedWebhookItems:() => [], matchScore:() => 0,
        mainItemMatch:() => false, deriveOverallStatus:() => 'unknown',
        parseSupremeWebhookCheckoutAt:() => null, norm:value => String(value || '')
      };
      return id === './astral-order-ownership' ? require('../astral-order-ownership') : require(id);
    }
  };
  vm.runInNewContext(source, sandbox, { filename });
  return module.exports.__test;
}

class Query {
  constructor(database, table) {
    this.database = database;
    this.table = table;
    this.filters = [];
    this.rangeStart = 0;
    this.rangeEnd = null;
  }
  select() { return this; }
  eq(column, value) { this.filters.push(row => String(row[column]) === String(value)); return this; }
  in(column, values) { const set = new Set(values.map(String)); this.filters.push(row => set.has(String(row[column]))); return this; }
  not(column, operator) { if (operator === 'is') this.filters.push(row => row[column] != null); return this; }
  order() { return this; }
  limit(count) { this.rangeEnd = this.rangeStart + Number(count) - 1; return this; }
  range(start, end) { this.rangeStart = start; this.rangeEnd = end; return this; }
  execute() {
    const rows = (this.database[this.table] || []).filter(row => this.filters.every(fn => fn(row)));
    const end = this.rangeEnd == null ? rows.length : this.rangeEnd + 1;
    return { data:rows.slice(this.rangeStart, end), error:null };
  }
  then(resolve, reject) { return Promise.resolve(this.execute()).then(resolve, reject); }
}

function fakeSupabase(database) {
  return { from:table => new Query(database, table) };
}

(async () => {
  const { detectStatus, extractOrderNumbers, extractAmounts, targetOrdersMissingConfirmation, targetOrdersNeedingLifecycleRepair, targetLifecycleNeedsRepair, rawMessageContainsOrderNumber, resolveExactProfileMailbox, resolveHistoricalDiscordMailboxIdentity, archivedTargetCancellationMatchesOrder } = loadTestHooks();

  assert.strictEqual(detectStatus("Thanks for shopping with us! Here's your order #102003237489716.", ''), 'confirmed');
  assert.strictEqual(detectStatus('Get ready for something special! An item from order #102003237489716 is about to ship.', ''), 'shipped');
  assert.strictEqual(detectStatus('Your order arrives today! Order #102003237489716', ''), 'shipped');
  assert.strictEqual(detectStatus('Items have arrived from order #912003685973236!', ''), 'delivered');
  assert.strictEqual(detectStatus('Please update your payment soon. Order #912003760814819.', "We're holding your order for now."), 'payment_needed');
  assert.strictEqual(detectStatus("You've successfully canceled items from your order ending in 0776.", ''), 'canceled');

  const cancellationText = `
    Order #912003956322631
    Your items have been canceled
    As you requested, we have canceled the items below from your order #912003956322631.
    Canceled items
    Pokémon Trading Card Game: Mega Forces Tin - Darkrai ex Qty: 2
  `;
  const parsedCancellation = parseRetailEmail(
    'target',
    'canceled',
    "You've successfully canceled items from your order ending in 2631.",
    cancellationText
  );
  assert.strictEqual(parsedCancellation.order_number, '912003956322631');
  assert.strictEqual(parsedCancellation.items.length, 1, 'inline Target Qty text must produce a cancellation item');
  assert.strictEqual(parsedCancellation.items[0].quantity, 2);
  assert.match(parsedCancellation.items[0].product_name, /Mega Forces Tin - Darkrai ex/);
  assert.ok(parsedCancellation.cancellation_text.includes('Your items have been canceled'));
  assert.strictEqual(archivedTargetCancellationMatchesOrder(
    { order_number:'912003956322631' },
    {
      email_type:'canceled', order_number:'912003956322631',
      subject:"You've successfully canceled items from your order ending in 2631.",
      body_text:cancellationText
    }
  ), true, 'an exact linked Target cancellation must be eligible for projection repair');
  assert.strictEqual(archivedTargetCancellationMatchesOrder(
    { order_number:'912003956322632' },
    {
      email_type:'canceled', order_number:'912003956322631',
      subject:"You've successfully canceled items from your order ending in 2631.",
      body_text:cancellationText
    }
  ), false, 'a cancellation for another Target order must never be replayed onto this tracker card');

  const shippedReceipt = parseRetailEmail(
    'target',
    'shipped',
    'Get ready for something special! Items from order #912003685973236 are about to ship.',
    'Order #912003685973236\nShipping label created\nUnited Parcel Service Tracking # 1ZWY0657YW00367490'
  );
  assert.strictEqual(shippedReceipt.order_number, '912003685973236');
  assert.strictEqual(shippedReceipt.tracking_number, '1ZWY0657YW00367490');

  assert.deepStrictEqual(
    Array.from(extractOrderNumbers('target', 'Your order arrives today! Order #102003237489716', '')),
    ['102003237489716']
  );
  assert.strictEqual(extractAmounts('Order total $24.53').total, 24.53);
  assert.strictEqual(extractAmounts('Total $53.35').total, 53.35);
  assert.strictEqual(rawMessageContainsOrderNumber(
    '102003259010776',
    { subject:"Thanks for shopping with us! Here's your order #:102003259010776." },
    Buffer.from('unrelated body')
  ), true);
  assert.strictEqual(rawMessageContainsOrderNumber(
    '102003259010776',
    { subject:'Target order update' },
    Buffer.from('Content-Type: text/html\r\n\r\nOrder #102003259010776')
  ), true);
  assert.strictEqual(rawMessageContainsOrderNumber(
    '102003259010776',
    { subject:"You've successfully canceled items from your order ending in 0776." },
    Buffer.from('Your cancellation is complete.')
  ), false);

  const discordSource = {
    user_id:'admin', source:'discord_history', site:'target',
    metadata:{
      discord_history_import:true,
      profile_name:'Ricky Chase',
      checkout_account_email:'rickyhill1o5@hotmail.com'
    }
  };
  const identityIndex = {
    profiles:[
      { id:'bina-profile', user_id:'admin', profile_name:'Ricky Chase', account_type:'target' },
      { id:'ricky-profile', user_id:'admin', profile_name:'Ricky Current', account_type:'target' }
    ],
    credentials:new Map([
      ['bina-profile', [{ email:'bina.enid0794@hotmail.com', store:'target' }]],
      ['ricky-profile', [{ email:'rickyhill1o5@hotmail.com', store:'target' }]]
    ])
  };
  assert.strictEqual(resolveExactProfileMailbox(discordSource, identityIndex).email, 'bina.enid0794@hotmail.com');
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(resolveHistoricalDiscordMailboxIdentity(discordSource, identityIndex))),
    {
      email:'rickyhill1o5@hotmail.com', profile_id:'ricky-profile',
      profile_name:'Ricky Current', evidence:'discord_checkout_account'
    }
  );

  const database = {
    tracked_orders:[
      { id:'missing-old', user_id:'admin', store:'target', order_number:'102003237489716', status:'waiting_confirmation', total:0, order_date:'2026-01-30T00:00:00Z' },
      { id:'already-confirmed', user_id:'admin', store:'target', order_number:'102003259010776', status:'delivered', total:53.35, order_date:'2026-02-20T00:00:00Z' },
      { id:'other-user', user_id:'other', store:'target', order_number:'102003250324566', status:'waiting_confirmation', total:0, order_date:'2026-02-03T00:00:00Z' }
    ],
    tracked_order_emails:[{ order_id:'already-confirmed', event_type:'confirmed' }]
  };
  const missing = await targetOrdersMissingConfirmation(fakeSupabase(database), 'admin', 100);
  assert.deepStrictEqual(Array.from(missing, row => row.id), ['missing-old']);

  assert.strictEqual(targetLifecycleNeedsRepair({ status:'delivered' }, ['confirmed','shipped','delivered']), true, 'a delivered Target card with only three lifecycle emails must be rechecked for the arriving-today message');
  assert.strictEqual(targetLifecycleNeedsRepair({ status:'delivered' }, ['confirmed','shipped','shipped','delivered']), false, 'the complete four-message Target lifecycle must not be requeued');
  assert.strictEqual(targetLifecycleNeedsRepair({ status:'canceled' }, ['confirmed','canceled']), false, 'Target cancellation behavior is unchanged');

  database.tracked_orders.push(
    { id:'stale-confirmed', user_id:'admin', store:'target', order_number:'912003685973236', status:'confirmed', total:36.49, order_date:'2026-08-18T00:00:00Z' },
    { id:'linked-cancel-still-blue', user_id:'admin', store:'target', order_number:'912003956322631', status:'confirmed', total:53.35, order_date:'2026-11-13T00:00:00Z' },
    { id:'thin-delivered', user_id:'admin', store:'target', order_number:'912003802827778', status:'delivered', total:149.43, order_date:'2026-10-09T00:00:00Z' },
    { id:'complete-delivered', user_id:'admin', store:'target', order_number:'912003685973237', status:'delivered', total:36.49, order_date:'2026-08-18T00:00:00Z' },
    { id:'amazon-stale', user_id:'admin', store:'amazon', order_number:'113-1234567-1234567', status:'confirmed', total:45, order_date:'2026-08-18T00:00:00Z' }
  );
  database.tracked_order_emails.push(
    { order_id:'stale-confirmed', event_type:'confirmed' },
    { order_id:'linked-cancel-still-blue', event_type:'confirmed' },
    { order_id:'linked-cancel-still-blue', event_type:'processing' },
    { order_id:'linked-cancel-still-blue', event_type:'shipped' },
    { order_id:'linked-cancel-still-blue', event_type:'canceled' },
    { order_id:'thin-delivered', event_type:'confirmed' },
    { order_id:'thin-delivered', event_type:'delivered' },
    { order_id:'complete-delivered', event_type:'confirmed' },
    { order_id:'complete-delivered', event_type:'shipped' },
    { order_id:'complete-delivered', event_type:'shipped' },
    { order_id:'complete-delivered', event_type:'delivered' }
  );
  const lifecycle = await targetOrdersNeedingLifecycleRepair(fakeSupabase(database), 'admin', 100);
  assert.deepStrictEqual(Array.from(lifecycle, row => row.id), ['missing-old','already-confirmed','stale-confirmed','linked-cancel-still-blue','thin-delivered']);

  const trackerSource = fs.readFileSync(path.join(__dirname, '..', 'order-tracker.js'), 'utf8');
  const targetPreflight = trackerSource.indexOf("'target_lifecycle_repair'");
  const globalMailboxPass = trackerSource.indexOf("'all_email_scan'", targetPreflight);
  assert.ok(targetPreflight > 0 && globalMailboxPass > targetPreflight, 'Target exact-order repair must run before the long global mailbox pass');
  assert.match(trackerSource, /onlyStore:'target'/, 'the early repair stage must not select Amazon, Pokemon Center, Walmart, Best Buy, or another store');
  assert.match(trackerSource, /target_lifecycle_repair:targetLifecycleRepair|result\.target_lifecycle_repair = targetLifecycleRepair/, 'Target repair diagnostics must be returned to the Order Tracker');
  assert.match(trackerSource, /const priorTargetCheckpoint = resumeDurable && durableReconcile\.target_checkpoint/, 'Target mailbox progress must load from the durable reconciliation checkpoint');
  assert.match(trackerSource, /await persistRetailerReconcileJob\(supabase, userId, reconcileJob\);\s*await releaseMailboxBatchMemory\(\);/, 'Target repair must persist and release memory after every mailbox');
  assert.match(trackerSource, /const parsed = await parseMailboxMessage\(rawSource\);/, 'historical repair must discard attachment buffers through the memory-safe parser');
  assert.doesNotMatch(trackerSource, /allowConcurrent\s*:\s*true/, 'no Target or retailer repair may bypass the single-flight email worker');
  assert.match(trackerSource, /repairLinkedTargetCancellationStatuses/, 'background IMAP cycles must repair linked Target cancellation projections');
  assert.match(trackerSource, /\[TARGET CANCELLATION REPAIR\]/, 'Target cancellation backfill must report its result in Render logs');
  assert.match(trackerSource, /_platformSourceOrderId/, 'linked cancellation replay must retain the exact source checkout identity');
  assert.match(trackerSource, /ledgerAlreadyRefunded/, 'a replay after a partial restart must not issue the same credit refund twice');

  console.log('Target historical email repair tests passed');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
