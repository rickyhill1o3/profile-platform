const assert = require('node:assert/strict');
const { test } = require('node:test');
const { exactArchiveKeys, keyForOrder, lookupExactArchiveTargets, selectExactArchiveTarget } = require('../order-email-reference-index');
const { registerUniversalOrderTracker, superAdmin } = require('../universal-order-tracker');

const mailbox = 'extra@example.test';
const member = '3f61527d-0de4-40ef-ae39-effffac90103';
const target = {
  id:'tracker-a',user_id:member,source_order_id:'order-a',store:'target',
  order_number:'912003977443596',source_email:'member@example.test'
};
const targetMail = {
  user_id:'importer',mailbox_email:mailbox,from_text:'Target <orders@oe.target.com>',
  order_ref_keys:[keyForOrder(target)]
};
const trackerQuery = (tracked, source) => ({ from(table) {
  let ref;
  return {
    select() { return this; }, eq(column,value) { if (column === 'retailer_ref_normalized') ref = value; return this; },
    in(column,values) {
      if (table === 'orders') return Promise.resolve({ data:source.filter(row=>values.includes(row.id)) });
      return this;
    },
    async limit(max) {
      assert.equal(max,21);
      return { data:tracked.filter(row=>keyForOrder(row).endsWith(':' + ref)) };
    }
  };
} });

test('indexes complete order numbers, not merely digit strings or an apparent retailer name', () => {
  assert.deepEqual(exactArchiveKeys({
    store:'target',status:'shipped',from:targetMail.from_text,subject:'Items from order #912003977443596 shipped',
    text:'Tracking number 123456789012345678; SKU 1234567890'
  }),['target:912003977443596']);
  assert.deepEqual(exactArchiveKeys({
    store:'target',status:'confirmed',from:'target.com <orders@not-target.test>',
    subject:'Order #912003977443596'
  }),[]);
  assert.deepEqual(exactArchiveKeys({
    store:'target',status:'delivered',from:targetMail.from_text,subject:'Your order was delivered',
    text:'Tracking 912003977443596'
  }),[]);
  assert.deepEqual(exactArchiveKeys({
    store:'costco',status:'confirmed',from:'orders@costco.com',subject:'Order Number: 1341500610'
  }),['costco:1341500610']);
  assert.deepEqual(exactArchiveKeys({
    store:'walmart',status:'shipped',from:'order@walmart.com',subject:'Order number 1234567-12345678'
  }),['walmart:123456712345678']);
  assert.deepEqual(exactArchiveKeys({
    store:'amazon',status:'confirmed',from:'order@amazon.com',subject:'Ordered 1 item: Building Toys',
    parsedNumbers:['106-1111111-2222222'],text:'Amazon order 106-1111111-2222222'
  }),['amazon:10611111112222222']);
  assert.deepEqual(exactArchiveKeys({
    store:'pokemoncenter',status:'delivered',from:'orders@pokemoncenter.com',html:'https://www.pokemoncenter.com/orders/P0043120190'
  }),['pokemoncenter:P0043120190']);
});

test('a shared Target inbox links to the original order owner despite a stale profile email', async () => {
  const { hits, unsafe } = await lookupExactArchiveTargets(
    trackerQuery([target],[{ id:'order-a',user_id:member,checkout_mailbox:mailbox }]),targetMail
  );
  assert.equal(hits[0].user_id,member);
  assert.equal(hits[0].checkout_mailbox,mailbox);
  assert.equal(unsafe,false);
  for (const data of [
    [{ id:'order-a',user_id:member,checkout_mailbox:'different@example.test' }],
    [{ id:'order-a',user_id:'not-the-tracker-owner',checkout_mailbox:mailbox }],
    [{ id:'order-a',user_id:member,checkout_mailbox:null }]
  ]) {
    assert.deepEqual(await lookupExactArchiveTargets(trackerQuery([target],data),targetMail),{ hits:[], unsafe:true });
  }
});

test('duplicate order references and mixed-owner emails do not expose another user’s receipt', async () => {
  const duplicate = { ...target,id:'tracker-b',user_id:'different-owner',source_order_id:'order-b' };
  const source = [{ id:'order-a',user_id:member,checkout_mailbox:mailbox },
    { id:'order-b',user_id:'different-owner',checkout_mailbox:mailbox }];
  assert.deepEqual(await lookupExactArchiveTargets(trackerQuery([target,duplicate],source),targetMail),
    { hits:[], unsafe:true });
  const differentOrder = { ...duplicate,order_number:'912003977443597' };
  const mixed = { ...targetMail,order_ref_keys:[keyForOrder(target),keyForOrder(differentOrder)] };
  assert.deepEqual(await lookupExactArchiveTargets(trackerQuery([target,differentOrder],source),mixed),
    { hits:[], unsafe:true });
});

test('Pokémon Center exact references may use a different receiving inbox only if unique', () => {
  const pokemon = { ...target, store:'pokemoncenter',order_number:'P0043120190' };
  assert.equal(selectExactArchiveTarget([pokemon],targetMail,keyForOrder(pokemon)),pokemon);
  assert.equal(selectExactArchiveTarget([pokemon,{...pokemon,id:'another'}],targetMail,keyForOrder(pokemon)),null);
});

test('every universal endpoint checks super-admin authorization before its database handler', () => {
  const registered = [];
  const auth = ()=>{};
  registerUniversalOrderTracker({ app:{ get:(...args)=>registered.push(args) },auth,supabase:null });
  assert.equal(registered.length,3);
  for (const [path,authenticate,authorize] of registered) {
    assert.match(path,/^\/orders\/universal/);
    assert.equal(authenticate,auth);
    assert.equal(authorize,superAdmin);
    for (const req of [{ role:'user' }, { role:'admin',query:{role:'super_admin'} },{ role:'super_admin',currentUser:{ revoked:true } }]) {
      let status;
      authorize(req,{status(code){ status = code; return this; },json(){}},()=>assert.fail('unauthorized access'));
      assert.equal(status,403);
    }
    let allowed = false;
    authorize({role:'super_admin'},{set(name,value){assert.equal(name,'Cache-Control');assert.match(value,/no-store/)}},()=>{ allowed = true; });
    assert.equal(allowed,true);
  }
});
