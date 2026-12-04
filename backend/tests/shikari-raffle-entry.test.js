const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { readShikariTargetRaffleEntry, lookupShikariRaffleProducts, raffleProductName, buildRaffleEntryDiscordMessage } = require('../shikari-raffle-entry');
const { checkoutEventIsSuccessful } = require('../release-success-recap');
const load = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

function webhook({ title = 'Joined Drawing', email = 'sample@example.test', site = 'Target', bot = 'Shikari' } = {}) {
  return { embeds:[{
    title, author:{ name:bot },
    timestamp:'2026-12-02T02:03:32.609275+00:00',
    fields:[{ name:'Site', value:site }, { name:'Profile', value:'Test profile' },
      { name:'Account', value:`||${email}:test-password||` }, { name:'Proxy', value:'test-proxy' }],
    description:'[**TCIN: 1012850573**](https://www.target.com/p/-/A-1012850573)\nEntered. Drawing on Dec 2 at 11:00 AM'
  }] };
}

function futureDrawing(overrides = {}) {
  const payload = webhook({ title:'Entered Future Drawing', ...overrides });
  payload.embeds[0].timestamp = '2026-12-04T07:57:45.868037+00:00';
  payload.embeds[0].thumbnail = null;
  payload.embeds[0].description = '[**TCIN: 95173527**](https://www.target.com/p/-/A-95173527)';
  return payload;
}

test('only the two exact Shikari Target entry titles are classified as entries', () => {
  const entry = readShikariTargetRaffleEntry(webhook());
  assert.equal(entry.sku, '1012850573');
  assert.equal(entry.account, 'sample@example.test');
  assert.equal(entry.drawing, 'Dec 2 at 11:00 AM');
  const future = readShikariTargetRaffleEntry(futureDrawing());
  assert.equal(future.sku, '95173527');
  assert.equal(future.futureDrawing, true);
  assert.equal(future.drawing, '');
  assert.equal(future.account, 'sample@example.test');
  for (const payload of [webhook({ title:'Successful Checkout!' }), webhook({ title:'Won Drawing' }),
    futureDrawing({ title:'Successful Checkout!' }), futureDrawing({ title:'Future Drawing Won' }),
    webhook({ site:'Walmart' }), futureDrawing({ site:'Walmart' }), futureDrawing({ bot:'Another bot' })]) {
    assert.equal(readShikariTargetRaffleEntry(payload), null);
  }
});

test('Discord entry uses a targeted ping and never includes credentials', () => {
  const entry = readShikariTargetRaffleEntry(webhook());
  for (const includeSensitive of [false, true]) {
    const msg = buildRaffleEntryDiscordMessage(entry, {
      discordHandle:'123456789012345678', productName:'Real Catalog Product',
      productImageUrl:'https://example.test/mewtwo.png', includeSensitive
    });
    assert.equal(msg.content, 'Thank you <@123456789012345678> for entering the raffle with The Shore Shack!');
    assert.deepEqual(msg.allowed_mentions, { parse:[], users:['123456789012345678'] });
    assert.equal(msg.embeds[0].description, 'Real Catalog Product');
    assert.equal(msg.embeds[0].thumbnail.url, 'https://example.test/mewtwo.png');
    assert.equal(msg.embeds[0].fields.find(field => field.name === 'Credits charged').value, '0');
    const json = JSON.stringify(msg);
    assert.doesNotMatch(json, /test-password|test-proxy|Checkout Time|Order ID/);
    assert.equal(json.includes('sample@example.test'), includeSensitive);
  }
});

test('new and historical raffle entries are excluded from checkout recap', () => {
  assert.equal(checkoutEventIsSuccessful({ type:'checkout', status:'processed', site:'target', payload:webhook() }), false);
  assert.equal(checkoutEventIsSuccessful({ type:'raffle_entry', status:'raffle_entered', site:'target', payload:webhook() }), false);
  assert.equal(checkoutEventIsSuccessful({ type:'checkout', status:'processed', site:'target', payload:webhook({ title:'Successful Checkout!' }) }), true);
  assert.equal(checkoutEventIsSuccessful({ type:'checkout', status:'processed', site:'target', payload:futureDrawing() }), false);
  assert.equal(checkoutEventIsSuccessful({ type:'checkout', status:'processed', site:'target', payload:futureDrawing({ title:'Successful Checkout!' }) }), true);
});

test('entry fingerprints separate accounts and coalesce retry timestamps', () => {
  const source = load('server.js');
  const code = source.slice(source.indexOf('function buildCheckoutDedupeFingerprint('), source.indexOf('async function findRecentDuplicateCheckoutLog('));
  const build = vm.runInNewContext(code + ';buildCheckoutDedupeFingerprint', { crypto, readShikariTargetRaffleEntry });
  const original = webhook();
  const retry = webhook();
  retry.embeds[0].timestamp = '2026-12-02T02:04:32Z';
  assert.equal(build(original), build(retry));
  assert.notEqual(build(original), build(webhook({ email:'second@example.test' })));
});

for (const payload of [webhook(), futureDrawing()]) test(`authenticated order endpoint accepts "${payload.embeds[0].title}" without creating an order or charging credits`, async () => {
  const source = load('server.js');
  const code = source.slice(source.indexOf('app.post(["/webhooks/orders"'), source.indexOf('app.get("/admin/credits/users"'));
  const jobs = [], updates = [], messages = [];
  let handler;
  const sku = readShikariTargetRaffleEntry(payload).sku;
  vm.runInNewContext(code, {
    app:{ post(paths, callback) { handler = callback; } }, console:{ log() {}, error() {} },
    getActiveInboundWebhook:async () => null, validateInboundWebhookToken:async () => true,
    readShikariTargetRaffleEntry,
    normalizeIncomingOrderPayload:() => assert.fail('raffle entry used the checkout parser'),
    classifyCheckoutWebhookType:() => assert.fail('raffle entry used the checkout classifier'),
    buildCheckoutDedupeFingerprint:() => 'entry',
    claimInboundWebhook:() => ({ duplicate:false }), releaseInboundWebhook() {},
    enqueueWebhookJob:job => jobs.push(job), getIndexedCheckoutItems:() => [],
    appendWebhookLogEntry:async data => { updates.push(data); return { id:'event-1' }; },
    updateWebhookLogEntry:async (_, data) => { updates.push(data); },
    isSupabaseHealthy:async () => true, enrichCheckoutProductFromStoredCatalog:async data => data,
    findUserForWebhook:async () => ({ id:'test-user' }),
    supabase:{}, lookupShikariRaffleProducts:async () => new Map([[sku, {
      name:'Catalog Product', imageUrl:'https://example.test/product.png'
    }]]),
    sendCheckoutDiscordNotificationsForPayload:async (_, user, info) => { messages.push({ user, info }); return [{ success:true }]; },
    recordSuccessfulCheckout:async () => assert.fail('raffle entry went down the checkout path')
  });
  const response = { status(code) { this.code = code; return this; }, end() {} };
  await handler({ params:{}, query:{}, body:payload, originalUrl:'/webhooks/orders' }, response);
  assert.equal(response.code, 204);
  await jobs[0]();
  assert.equal(updates[0].type, 'raffle_entry');
  assert.equal(updates.at(-1).status, 'raffle_entered');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].info.credits_charged, 0);
  assert.equal(updates.at(-1).product, 'Catalog Product');
  assert.equal(updates.at(-1).parsed_items[0].image, 'https://example.test/product.png');
});

test('an older recorded checkout is ignored when resending a raffle entry', async () => {
  const source = load('server.js');
  const start = source.indexOf('async function sendCheckoutDiscordNotificationsForPayload(');
  const stop = source.indexOf('async function sendUnmatchedCheckoutDiscordNotification(');
  const buildStart = source.indexOf('async function buildCheckoutDiscordBody(');
  const buildStop = source.indexOf('async function sendDiscordWebhookToTarget(');
  const code = source.slice(start, stop) + source.slice(buildStart, buildStop);
  let result;
  const globals = {
    readShikariTargetRaffleEntry, raffleProductName, buildRaffleEntryDiscordMessage,
    normalizeIncomingOrderPayload:() => assert.fail('raffle used the old checkout path'),
    supabase:{}, lookupShikariRaffleProducts:async () => new Map([['1012850573', {
      name:'Mewtwo figure collection', imageUrl:'https://example.test/mewtwo.png'
    }]]),
    sendCheckoutDiscordNotifications:async order => {
      assert.equal(order.credits_charged, 0);
      result = JSON.parse(await embed({ order, discordHandle:'123456789012345678' }));
    }
  };
  const [send, embed] = vm.runInNewContext(code + ';[sendCheckoutDiscordNotificationsForPayload, buildCheckoutDiscordBody]', globals);
  const payload = webhook();
  await send(payload, { id:'matched-user' }, {
    order:{ raw_payload:payload, credits_charged:10, status:'waiting_confirmation', product_name:'TCIN: 1012850573' }
  });
  assert.equal(result.embeds[0].title, 'Raffle Entered • Target');
  assert.equal(result.embeds[0].description, 'Mewtwo figure collection');
  assert.equal(result.embeds[0].thumbnail.url, 'https://example.test/mewtwo.png');
  assert.doesNotMatch(JSON.stringify(result), /CHECKING OUT|Awaiting Email Confirmation/);
});

test('display data merges a catalog name and storefront image for the same Target SKU', async () => {
  const sku = '1012850573';
  const data = {
    catalog_products:[{ sku, product_name:'TCIN: 1012850573', image_url:'file:///tmp/invalid' }],
    master_product_catalog:[{ sku, product_name:'Catalog name' }],
    storefront_products:[{ primary_sku:sku, title:'Alternate name', image_url:'https://example.test/target.png' }]
  };
  const calls = [];
  const supabase = { from(table) {
    return {
      select() { return this; },
      eq(column,value) { calls.push([table,column,value]); return this; },
      in() { return { data:data[table] }; }
    };
  } };
  const products = await lookupShikariRaffleProducts(supabase, [sku]);
  assert.deepEqual(products.get(sku), { name:'Catalog name', imageUrl:'https://example.test/target.png' });
  assert.deepEqual(calls.map(call => call[2]), ['target','target','target']);
});

test('homepage relabels old pings, keeps checkout counts separate, and exposes no account data', async () => {
  const source = load('success-network.js');
  const code = source.slice(source.indexOf("  app.get('/public/checkout-success-feed'"), source.indexOf('  if (token) setTimeout(() => ensureClient'));
  const row = { site:'target', sku:'1012850573', type:'checkout', status:'processed', created_at:'2026-12-02T02:03:00Z' };
  const rows = [
    { ...row, id:'entry-1', product:'TCIN: 1012850573', payload:webhook() },
    { ...row, id:'entry-2', product:'Catalog Product', type:'raffle_entry', status:'raffle_entered', payload:webhook({ email:'second@example.test' }) },
    { ...row, id:'entry-retry', product:'Catalog Product', type:'raffle_entry', status:'raffle_entered', payload:webhook() },
    { ...row, id:'checkout-1', product:'Catalog Product', payload:webhook({ title:'Successful Checkout!' }) },
    { ...row, id:'future-1', sku:'95173527', created_at:'2026-12-04T07:58:00Z', product:'Erika Collection', payload:futureDrawing() }
  ];
  let handler, output;
  const supabase = { from(table) {
    const data = table === 'webhook_events' ? rows : table === 'catalog_products'
      ? [{ site:'target', sku:'1012850573', product_name:'Catalog Product', image_url:'https://example.test/image.png' },
        { site:'target', sku:'95173527', product_name:'Erika Collection', image_url:'https://example.test/erika.png' }] : [];
    return { select() { return this; }, order() { return this; }, limit() { return { data }; },
      in() { return { data }; }, eq() { return this; }, maybeSingle() { return {}; } };
  } };
  vm.runInNewContext(code, {
    app:{ get(_, callback) { handler = callback; } }, supabase, cleanText:value => String(value || ''),
    readShikariTargetRaffleEntry, lookupShikariRaffleProducts, raffleProductName, isAstralActivity:() => false,
    loadAstralCheckoutActivity:async () => [], removeDuplicateAstralActivity:data => data
  });
  await handler({}, { set() {}, json(data) { output = data; } });
  const entry = output.find(item => item.activity_type === 'raffle_entry' && item.sku === '1012850573');
  assert.equal(entry.raffle_entry_count, 2);
  assert.equal(entry.checkout_count, 0);
  assert.equal(entry.product, 'Catalog Product');
  assert.equal(entry.image, 'https://example.test/image.png');
  const future = output.find(item => item.activity_type === 'raffle_entry' && item.sku === '95173527');
  assert.equal(future.raffle_entry_count, 1);
  assert.equal(future.checkout_count, 0);
  assert.equal(future.image, 'https://example.test/erika.png');
  assert.equal(output.find(item => item.activity_type === 'checkout').checkout_count, 1);
  assert.doesNotMatch(JSON.stringify(output), /example\.test.*password|@example\.test|test-password|test-proxy/);
});
