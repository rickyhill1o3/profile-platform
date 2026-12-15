'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { simpleParser } = require('mailparser');
const { exactArchiveKeys, lookupExactArchiveTargets, retailerOrderNumbers } = require('../order-email-reference-index');

const trackerPath = path.resolve(__dirname,'../order-tracker.js');
const src = fs.readFileSync(trackerPath,'utf8');
const moduleStub = { exports:{} };
const requireTracker = createRequire(trackerPath);
vm.runInNewContext(src + '\nmodule.exports.fixture = { detectStore, detectRetailerEmailStatus, extractOrderNumbers, readableEmailText, findPokemonCenterServiceOrderGlobally, olderEmailAdvancesFulfillment, keepTargetItemStatus };',
  { require:(name) => name === './encryption' ? {} : requireTracker(name), module:moduleStub, process, Buffer, URL, console, setTimeout, clearTimeout }, { filename:trackerPath });
const { detectStore, detectRetailerEmailStatus, extractOrderNumbers, readableEmailText, findPokemonCenterServiceOrderGlobally,
  olderEmailAdvancesFulfillment, keepTargetItemStatus } = moduleStub.exports.fixture;
function emailFacts(from, subject, text, html='') {
  const store = detectStore(from,subject,text);
  const status = detectRetailerEmailStatus(store,subject,text);
  const keys = exactArchiveKeys({ store,status,from,subject,text,html });
  return { store,status,keys };
}

test('Costco shipping links and generic cancellation identify the order, never tracking or fulfillment ID', () => {
  const from = 'Costco <updates@logistics.costco.com>';
  const order = '1341500000';
  const html = `<a href="https://shipmenttracking.costco.com/us/odn/${order}?l=en&amp;fid=2222222222">Track package</a>`;
  const cases = [
    [from, 'Update: Your Costco shipment is on its way', html, 'shipped'],
    [from, 'Your Costco shipment is out for delivery', html, 'shipped'],
    ['notice@trx.costco.com', 'Cancellation Notification', `Order Number:${order}\nReason: Cancelled Order`, 'canceled'],
    ['notice@orders.costco.com', `Your Costco.com order ${order} was delivered!`, '', 'delivered'],
    ['notice@orders.costco.com', `Your Costco.com order ${order} is confirmed!`, '', 'confirmed']
  ];
  for (const [sender,subject,text,status] of cases) {
    assert.deepEqual(emailFacts(sender,subject,text),{ store:'costco',status,keys:[`costco:${order}`] });
    assert.deepEqual([...extractOrderNumbers('costco',subject,text)],[order]);
  }
  assert.deepEqual(emailFacts(from, 'Your Costco shipment is on its way','Tracking: 12345678901234').keys,[]);
  assert.deepEqual(retailerOrderNumbers('costco','Your Costco shipment is on its way','','https://shipmenttracking.costco.com.other.test/us/odn/1341500000'),[]);
});

test('Target extracts exact references from order-detail links, not order endings or tracking numbers', () => {
  const from = 'Target <no-reply@oe.target.com>';
  const subject = 'Your order ending in 1234 was canceled';
  const text = 'Tracking number: 9222323334334344';
  const html = '<a href="https://www.target.com/orders/details?src=notification&amp;orderId=912003955281234">See order</a>';
  assert.deepEqual(emailFacts(from,subject,text,html).keys,['target:912003955281234']);
  assert.deepEqual(emailFacts(from,subject,text).keys,[]);
});

test('a recovered delivery advances a confirmed card; old confirmations, shipping or cancellations cannot regress delivered items', () => {
  assert.equal(olderEmailAdvancesFulfillment('target','delivered','confirmed'),true);
  assert.equal(olderEmailAdvancesFulfillment('target','shipped','delivered'),false);
  assert.equal(olderEmailAdvancesFulfillment('target','delivered','canceled'),false);
  assert.equal(olderEmailAdvancesFulfillment('costco','canceled','delivered'),false);
  const item = { id:'line',status:'delivered',last_event_at:'2026-12-14T21:30:00Z' };
  assert.equal(keepTargetItemStatus(item,'confirmed','2026-12-15T01:30:00Z'),true);
  assert.equal(keepTargetItemStatus(item,'shipped','2026-12-14T20:30:00Z'),true);
  assert.equal(keepTargetItemStatus(item,'canceled','2026-12-14T20:30:00Z'),true);
  assert.equal(keepTargetItemStatus({ ...item,status:'missing' },'delivered','2026-12-15T01:30:00Z'),false);
});

function trackerDb(rows) {
  return { from(table) {
    assert.equal(table,'tracked_orders');
    let values = rows;
    const query = {
      select:() => query, eq(_key,ref) { values=values.filter(row => row.order_number === ref); return query; },
      in(_key,stores) { values=values.filter(row => stores.includes(row.store)); return query; },
      limit:async () => ({ data:values })
    };
    return query;
  } };
}

test('three Pokémon Center receipts in one inbox resolve independently to the original member, admin, and super-admin owners', async () => {
  const ownership = ['member','admin','super-admin'].map((user_id,i) => ({
    id:`track-${i}`,user_id,source_order_id:`checkout-${i}`,store:'pokemoncenter',
    source_email:`expected-${i}@example.test`,order_number:`P000000123${i}`
  }));
  const from = 'Pokémon Center <info@em.pokemon.com>';
  const subject = 'Thank you for shopping at PokemonCenter.com!';
  for (const row of ownership) {
    const facts = emailFacts(from,subject,`Order Number:\n${row.order_number}`);
    assert.equal(facts.status,'confirmed');
    const result = await lookupExactArchiveTargets(trackerDb(ownership),{
      from_text:from,user_id:'different-inbox-owner',mailbox_email:'shared@example.test',order_ref_keys:facts.keys
    });
    assert.deepEqual(result,{hits:[row],unsafe:false});
  }
  assert.deepEqual(emailFacts('pokemoncenter.com <bot@foo.test>',subject,'Order Number P0000001230').keys,[]);
  assert.deepEqual(await lookupExactArchiveTargets(trackerDb(ownership),{
    from_text:from,user_id:'different-inbox-owner',mailbox_email:'shared@example.test',
    order_ref_keys:ownership.map(row => 'pokemoncenter:' + row.order_number)
  }),{hits:[],unsafe:true});
});

test('a Pokémon Center receipt can find an older order by exact metadata even if there is no tracker row yet', async () => {
  const calls = [];
  const source = { id:'legacy-order',user_id:'other-member',site:'pokemon',metadata:{ order_number:'P0000001230' } };
  const db = { from(table) {
    const query = {
      select:() => query, eq(key,value) { calls.push([table,key,value]); return query; }, order:() => query,
      in:() => query, or(value) { calls.push([table,'metadata',value]); return query; },
      async limit() { return { data:calls.at(-1)[1] === 'metadata' ? [source] : [] }; }
    };
    return query;
  } };
  assert.equal(await findPokemonCenterServiceOrderGlobally(db,'P0000001230',{ allowRecentScan:false }),source);
  assert.equal(calls.length,3);
});

const sampleDir = process.env.ORDER_TRACKER_SAMPLE_DIR;
test('all supplied Costco emails resolve to the intended status and exactly one order number', { skip:!sampleDir }, async () => {
  let checked = 0;
  const totals = {};
  for (const name of fs.readdirSync(sampleDir).filter(name => /(?:Costco|^Cancellation Notification).*\.eml$/i.test(name))) {
    const msg = await simpleParser(fs.readFileSync(path.join(sampleDir,name)));
    const expectedRef = name.match(/\b\d{10}\b/)?.[0] ||
      (name.startsWith('Cancellation') ? msg.text?.match(/Order Number:\s*(\d{10})/)?.[1]
        : msg.html?.match(/shipmenttracking\.costco\.com\/us\/odn\/(\d{10})\?/)?.[1]);
    assert.ok(expectedRef,'sample is missing an explicit reference');
    const expectedStatus = /confirmed/i.test(name) ? 'confirmed' : /cancel/i.test(name) ? 'canceled' : /delivered/i.test(name) ? 'delivered' : 'shipped';
    const text = readableEmailText(msg);
    const facts = emailFacts(msg.from.text,msg.subject,text,msg.html || '');
    assert.deepEqual(facts,{ store:'costco',status:expectedStatus,keys:[`costco:${expectedRef}`] });
    assert.deepEqual([...extractOrderNumbers('costco',msg.subject,`${text}\n${msg.html || ''}`)],[expectedRef]);
    totals[facts.status] = (totals[facts.status] || 0) + 1;
    checked++;
  }
  assert.equal(checked,18);
  assert.deepEqual(totals,{ confirmed:7,canceled:6,shipped:4,delivered:1 });
});

test('the three supplied receipt PDFs have three separate Pokémon Center order IDs', { skip:!sampleDir }, () => {
  const from = 'Pokémon Center <info@em.pokemon.com>';
  const subject = 'Thank you for shopping at PokemonCenter.com!';
  const refs = [0,1,2].map(i => {
    const text = execFileSync('pdftotext',
      ['-layout',path.join(sampleDir,`Thank_you_for_shopping_at_PokemonCentercom_${i}.pdf`),'-'],{encoding:'utf8'});
    const expected = text.match(/\bP\d{8,12}\b/)?.[0];
    assert.ok(expected);
    const facts = emailFacts(from,subject,text);
    assert.deepEqual(facts,{store:'pokemoncenter',status:'confirmed',keys:['pokemoncenter:'+expected]});
    return expected;
  });
  assert.equal(new Set(refs).size,3);
});
