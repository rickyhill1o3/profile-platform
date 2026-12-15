'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { simpleParser } = require('mailparser');
const { exactArchiveKeys, lookupExactArchiveTargets, selectExactArchiveTarget } = require('../order-email-reference-index');
const { parseRetailEmail, parseSupremeCheckoutAt } = require('../retailer-reconciliation');
const { selectSupremeReceiptCheckout } = require('../supreme-receipt-matching');

const filename = path.resolve(__dirname,'../order-tracker.js');
const source = fs.readFileSync(filename,'utf8');
const moduleStub = { exports:{} };
const requireTracker = createRequire(filename);
vm.runInNewContext(source + '\nmodule.exports.fixture={detectStore,detectRetailerEmailStatus,readableEmailText,resolveArchivedSupremeCheckout,requeueSupremeArchiveFulfillment};',
  { require: name=>name==='./encryption' ? {} : requireTracker(name), module:moduleStub,
    process,Buffer,URL,console,setTimeout,clearTimeout },{filename});
const {detectStore,detectRetailerEmailStatus,readableEmailText,resolveArchivedSupremeCheckout,requeueSupremeArchiveFulfillment} = moduleStub.exports.fixture;

const ref = '5199991112223';
const mailbox = 'buyer@example.test';
const member = { user_id:'member',email:mailbox };
const from = 'Supreme <orders@supremenewyork.com>';
const exactBody = `Order ${ref}\nBox Logo Hooded Sweatshirt\nStyle: White\nSize: Large\nQuantity: 1\nPrice: $168`;
const item = { product_name:'Box Logo Hooded Sweatshirt',style:'White',size:'Large',quantity:1,price:168 };
const receipt = { order_number:ref,retailer_checkout_at:'2026-12-03T16:00:00Z',items:[item] };
const field = (name,value)=>({name,value});
const candidate = (id, changes = {}) => ({
  id,external_order_id:'wh_'+id,user_id:member.user_id,site:'supreme',
  metadata:{checkout_account_email:mailbox},created_at:'2026-12-03T16:00:12Z',...changes,
  raw_payload:{embeds:[{fields:[
    field('Product 1 - Name',item.product_name),field('Product 1 - Size',changes.size || item.size),
    field('Product 1 - Style',changes.style || item.style),field('Product 1 - Price','168'),
    field('Product 1 - Quantity','1')
  ]}]}
});

test('Supreme uses the explicitly zoned receipt date and recognizes an exact order ID, not a carrier number', () => {
  const subject = 'online shop order has been shipped';
  assert.equal(parseSupremeCheckoutAt('Dec 03 2026 at 11:00\nsuccessfully submitted on Dec 03 2026 at\n11:00 EST'), '2026-12-03T16:00:00.000Z');
  assert.equal(parseSupremeCheckoutAt('Aug 20 2026 at 11:00 EDT'), '2026-08-20T15:00:00.000Z');
  assert.equal(parseSupremeCheckoutAt('Dec 03 2026 at 11:00'), '2026-12-03T16:00:00.000Z');
  assert.equal(detectStore(from,subject,exactBody),'supreme');
  assert.equal(detectRetailerEmailStatus('supreme',subject,exactBody),'shipped');
  assert.deepEqual(exactArchiveKeys({store:'supreme',status:'shipped',from,subject,text:exactBody+'\nTracking number 123456789012'}),['supreme:'+ref]);
  assert.deepEqual(exactArchiveKeys({store:'supreme',status:'shipped',from:'Supreme <orders@other.test>',subject,text:exactBody}),[]);
});

test('Supreme confirms only a unique compatible checkout under the verified mailbox owner', () => {
  const good = candidate('good');
  const wrongStyle = candidate('wrong-style',{style:'Black'});
  const wrongAccount = candidate('wrong-account',{metadata:{checkout_account_email:'another@example.test'}});
  const wrongSize = candidate('wrong-size',{size:'Small'});
  const differentOwner = candidate('different-owner',{user_id:'someone-else'});
  const assigned = candidate('assigned',{metadata:{order_number:'5199991112224'}});
  assert.equal(selectSupremeReceiptCheckout([good,wrongStyle,wrongAccount,wrongSize,differentOwner,assigned],[],receipt,member),good);
  assert.equal(selectSupremeReceiptCheckout([good,candidate('tied')],[],receipt,member),null);
  assert.equal(selectSupremeReceiptCheckout([good],[{source_order_id:good.id,order_number:'5199991112224'}],receipt,member),null);
  assert.equal(selectSupremeReceiptCheckout([good],[],{...receipt,items:[]},member),null);
});

test('Supreme archive index honors verified mailbox ownership, not the identity of an importer', async () => {
  const order = { id:'tracker',source_order_id:'order',store:'supreme',order_number:ref,user_id:member.user_id,checkout_mailbox:mailbox };
  const email = {user_id:'importer',verified_user_id:member.user_id,mailbox_email:mailbox,from_text:from,order_ref_keys:['supreme:'+ref]};
  assert.equal(selectExactArchiveTarget([order],email,'supreme:'+ref),order);
  assert.equal(selectExactArchiveTarget([order],{...email,verified_user_id:'another'},'supreme:'+ref),null);
  assert.equal(selectExactArchiveTarget([order],{...email,mailbox_email:'another@example.test'},'supreme:'+ref),null);
  assert.deepEqual(await lookupExactArchiveTargets({from:()=>assert.fail('ambiguous receipt reached database')},
    {...email,order_ref_keys:[...email.order_ref_keys,'supreme:5199991112224']}),{hits:[],unsafe:true});
});

test('shipment cannot use a dated fuzzy match; after confirmation it finds only the assigned order number', async () => {
  const good = candidate('good');
  const results = { direct:[], window:[good] };
  const calls = [];
  const db = {from(table) {
    let mode = '';
    const q = {select:()=>q,eq:()=>q,ilike:()=>q,in:async()=>({data:[]}),
      or:()=>{mode='direct';return q;},
      gte:()=>{mode='window';return q;},lte:()=>q,
      async limit() { calls.push(mode);return {data:results[mode]}; }};
    assert.ok(['orders','tracked_orders'].includes(table));
    return q;
  }};
  assert.equal(await resolveArchivedSupremeCheckout(db,member,receipt,'shipped'),null);
  assert.deepEqual(calls,['direct']);
  assert.equal(await resolveArchivedSupremeCheckout(db,member,receipt,'confirmed'),good);
  assert.deepEqual(calls,['direct','direct','window']);
  results.direct = [{...good,external_order_id:ref}];
  assert.equal(await resolveArchivedSupremeCheckout(db,member,receipt,'shipped'),results.direct[0]);
  assert.equal(await resolveArchivedSupremeCheckout(db,member,receipt,'shipped',()=>false),null);
});

test('confirming an older Supreme order requeues only matching unlinked shipment mail from the same inbox', async () => {
  const events = [];
  const db = {from(table) {
    assert.equal(table,'email_messages');
    const q = {select:()=>q,eq:(key,value)=>{events.push([key,value]);return q;},
      contains:(key,value)=>{events.push([key,[...value]]);return q;},in:()=>q,is:()=>q,order:()=>q,
      limit:async()=>({data:[{id:'shipping-email'}]}),
      update:(patch)=>{events.push([patch.overnight_link_user_id,patch.overnight_link_after]);return q;}};
    return q;
  }};
  await requeueSupremeArchiveFulfillment(db,{user_id:'archive'},member,ref,'2026-08-20T15:02:00Z',()=>true);
  assert.deepEqual(events,[['user_id','archive'],['mailbox_email',mailbox],['store','supreme'],
    ['order_ref_keys',['supreme:'+ref]],['member','2026-08-20T15:02:00Z']]);
});

const sampleDir=process.env.ORDER_TRACKER_SAMPLE_DIR;
test('four original Supreme emails produce two exact confirmation/shipment pairs, correct time zones, and UPS numbers', {skip:!sampleDir}, async()=>{
  const pairs=new Map();
  for(const name of fs.readdirSync(sampleDir).filter(s=>/^online shop order.*\.eml$/.test(s))) {
    const msg=await simpleParser(fs.readFileSync(path.join(sampleDir,name)));
    const expected=msg.text.match(/^Order (\d{6,20})\s*$/m)?.[1];
    assert.ok(expected);
    const body=readableEmailText(msg);
    assert.equal(detectStore(msg.from.text,msg.subject,body),'supreme');
    const status=detectRetailerEmailStatus('supreme',msg.subject,body);
    const keys=exactArchiveKeys({store:'supreme',status,from:msg.from.text,subject:msg.subject,text:body,html:msg.html});
    assert.deepEqual(keys,['supreme:'+expected]);
    const parsed=parseRetailEmail('supreme',status,msg.subject,body);
    assert.equal(parsed.items.length,1);
    if(status==='shipped') assert.equal(/^1Z[A-Z0-9]{16}$/.test(parsed.tracking_number),true,'shipment must have a UPS tracking number');
    if(!pairs.has(expected))pairs.set(expected,[]);
    pairs.get(expected).push({status,checkout:parsed.retailer_checkout_at});
  }
  assert.equal(pairs.size,2);
  const times=[];
  for(const list of pairs.values()){
    assert.deepEqual(list.map(x=>x.status).sort(),['confirmed','shipped']);
    assert.equal(list[0].checkout,list[1].checkout);
    times.push(list[0].checkout);
  }
  assert.deepEqual(times.sort(),['2026-08-20T15:00:00.000Z','2026-12-03T16:00:00.000Z']);
});
