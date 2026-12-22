'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { simpleParser } = require('mailparser');

const filename = path.resolve(__dirname,'../order-tracker.js');
const requireTracker = createRequire(filename);
function hooks(stubs = '') {
  const module = {exports:{}};
  vm.runInNewContext(fs.readFileSync(filename,'utf8') + '\n' + stubs +
    '\nmodule.exports.fixture={readableEmailText,extractCostcoOrderAmounts,costcoReceiptProductSummary,costcoFinancialPatch,costcoMessageForOrder,replayCostcoArchiveForOrder,saveParsedMessage};',
  { module,require:name=>name==='./encryption' ? {} : requireTracker(name),
    process,Buffer,URL,console,setTimeout,clearTimeout },{filename});
  return module.exports.fixture;
}
const { readableEmailText,extractCostcoOrderAmounts,costcoReceiptProductSummary,costcoFinancialPatch,costcoMessageForOrder } = hooks();
const ref = '1341112222';
const mailbox = 'buyer@example.test';
const official = 'Costco <costco@orders.costco.com>';
const subject = `Your Costco.com order ${ref} is confirmed!`;
const title = 'Collectible Figure Collection 2-pack';
const receipt = `<table><tr><td>Order Number</td><td>${ref}</td></tr>
<tr><td>${title}</td></tr><tr><td>Item</td><td>2007498</td></tr>
<tr><td>Subtotal</td><td>$50.99</td></tr><tr><td>Shipping &amp; Handling</td><td>$11.08</td></tr>
<tr><td>Estimated Tax</td><td>$4.19</td></tr><tr><td>Total</td><td>$66.26</td></tr></table>`;
const native = value => JSON.parse(JSON.stringify(value));

test('Costco reads the HTML order summary even when its longer plain part is actually table source', () => {
  const text = readableEmailText({from:{text:official},text:'<table><td>bogus</td></table>'.repeat(200),html:receipt});
  const amounts = extractCostcoOrderAmounts(text,'confirmed');
  assert.deepEqual(native(amounts),{subtotal:50.99,tax:4.19,shipping:11.08,total:66.26});
  assert.equal(costcoReceiptProductSummary({product_summary:'<td>table fragments</td>'},{},text,ref),title);
  assert.equal(costcoMessageForOrder({from:official,subject,text,html:receipt},ref),true);
  assert.equal(costcoMessageForOrder({from:'Costco <orders@somewhere.test>',subject,text},ref),false);
  assert.equal(costcoMessageForOrder({from:official,subject,text:text+'\nOrder Number: 1341113333'},ref),false);
});

test('a Costco package or shipping total cannot overwrite the overall purchase total', () => {
  const existing = {subtotal:50.99,tax:4.19,shipping:11.08,total:66.26};
  const packageText = 'Subtotal $25.00\nTax $1.75\nShipment Total $26.75\nTotal $26.75';
  for(const status of ['shipped','delivered','canceled']) {
    assert.deepEqual(native(costcoFinancialPatch(existing,extractCostcoOrderAmounts(packageText,status))),existing);
  }
  assert.equal(extractCostcoOrderAmounts('Subtotal $50.99\nShipment Total $26.75','confirmed').total,null);
  assert.equal(extractCostcoOrderAmounts('Total $24.00\nGrand Total $34.00','confirmed').total,null);
});

test('the saved Costco receipt repairs a delivered card without downgrading it or refunding anything', async () => {
  const {saveParsedMessage} = hooks('ensureInvestmentRow = async () => {}; linkOrderEmail = async () => {};');
  const order = {id:'card',source_order_id:'source',user_id:'member',source_email:mailbox,
    store:'costco',order_number:ref,status:'delivered',tracking_number:'1Z1111111111111111',
    total:0,last_message_id:'delivered',last_status_at:'2026-12-18T18:15:52Z',
    raw_subject:subject,receipt_text:'<table>broken</table>',product_summary:'<table>broken</table>'};
  const source = {id:'source',user_id:'member',site:'costco',external_order_id:ref,status:'delivered',
    product_name:title,metadata:{checkout_account_email:mailbox}};
  const changes = {};
  const db = {from(table){
    let update;
    const q = { eq:()=>q,select:()=>q,is:()=>q,
      async maybeSingle(){return {data:table==='orders' ? source : order};},
      update(patch){update=patch;changes[table]=patch;return q;},
      async single(){return {data:{...order,...update}};},
      async upsert(){return {error:null};}};
    return q;
  }};
  const saved = await saveParsedMessage(db,{user_id:'member',email:mailbox},
    {messageId:'confirmed',subject,from:{text:official},text:'<table></table>',html:receipt,date:new Date('2026-12-16T23:00:00Z')},
    1,()=>assert.fail('should not change credits'),null,
    {id:'receipt',user_id:'member',linked_order_id:'card',store:'costco',_exactArchiveOrder:order});
  assert.equal(saved.saved,true);
  assert.equal(changes.tracked_orders.status,'delivered');
  assert.equal(changes.tracked_orders.last_message_id,'delivered');
  assert.equal(changes.tracked_orders.tracking_number,order.tracking_number);
  assert.equal(changes.tracked_orders.total,66.26);
  assert.equal(changes.tracked_orders.product_summary,title);
  assert.equal(changes.orders.status,'delivered');
});

test('targeted Costco archive replay scopes by verified owner and mailbox and refuses a different order link', async () => {
  const {replayCostcoArchiveForOrder} = hooks(`saveParsedMessage = async (_db,account,parsed,_uid,_credits,_pending,row) => {
    if (account.email !== 'buyer@example.test' || account.user_id !== 'member' ||
        parsed.messageId !== 'good' || row._exactArchiveOrder.id !== 'card') throw new Error('wrong archive target');
    return {saved:true};
  };`);
  const order = {id:'card',source_order_id:'source',user_id:'member',source_email:'stale@example.test',store:'costco',order_number:ref};
  const source = {id:'source',user_id:'member',site:'costco',metadata:{checkout_account_email:mailbox}};
  const email = {id:'mail',user_id:'member',mailbox_email:mailbox,from_text:official,subject,body_html:receipt,
    received_at:'2026-12-16T23:00:00Z',message_id:'good'};
  const filters = [];
  const db = {from(table) {
    const q = {select:()=>q,eq:(key,value)=>{filters.push([table,key,value]);return q;},
      or:()=>q,order:()=>q,maybeSingle:async()=>({data:source}),
      limit:async()=>({data:[email,{...email,linked_order_id:'wrong-order',message_id:'no'},
        {...email,from_text:'different@untrusted.test',message_id:'no'}]})};
    return q;
  }};
  const replay = await replayCostcoArchiveForOrder(db,order);
  assert.deepEqual(native(replay),{found:1,processed:1,saved:1,errors:[],mailbox});
  assert.ok(filters.some(([table,key,value])=>table==='email_messages' && key==='user_id' && value==='member'));
  assert.ok(filters.some(([table,key,value])=>table==='email_messages' && key==='mailbox_email' && value===mailbox));
});

const examples = process.env.ORDER_TRACKER_SAMPLE_DIR;
test('original Costco confirmations have financial summaries in rendered MIME, and the PDF confirms $66.26', {skip:!examples},async()=>{
  let checked=0;
  for(const name of fs.readdirSync(examples).filter(name=>/^Your Costco\.com order \d+ is confirmed!\.eml$/i.test(name))) {
    const parsed = await simpleParser(fs.readFileSync(path.join(examples,name)));
    const text=readableEmailText(parsed);
    const amounts=extractCostcoOrderAmounts(text,'confirmed');
    assert.ok(amounts.subtotal>0 && amounts.total>0 && amounts.tax>=0 && amounts.shipping>=0);
    checked++;
  }
  assert.ok(checked>=7);
  const pdf=execFileSync('pdftotext',['-f','2','-l','3','-layout',path.join(examples,'costco.pdf'),'-'],{encoding:'utf8'});
  assert.deepEqual(native(extractCostcoOrderAmounts(pdf,'confirmed')),{subtotal:50.99,tax:4.19,shipping:11.08,total:66.26});
  assert.match(costcoReceiptProductSummary({product_summary:'<td>junk</td>'},{},pdf,ref),/Figure Collection/);
});
