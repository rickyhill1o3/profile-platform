'use strict';
const $ = id => document.getElementById(id);
const API = ['localhost','127.0.0.1'].includes(location.hostname) ? 'http://localhost:3000' : 'https://profile-platform.onrender.com';
const token = localStorage.getItem('token');
const text = (element,value) => { element.textContent = value || ''; return element; };
const make = (tag,value,css) => {
  const node = text(document.createElement(tag), value);
  if (css) node.className = css;
  return node;
};
const format = value => {
  const date = new Date(value || '');
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
};
const label = status => String(status || 'Unknown').replace(/_/g,' ');

async function api(path) {
  const response = await fetch(API + path,{ headers:{ Authorization:`Bearer ${token}` }, cache:'no-store' });
  const payload = await response.json().catch(()=>({}));
  if (!response.ok) throw new Error(payload.error || 'The tracker could not be loaded.');
  return payload;
}

let page = 1;
let request = 0;
let emailRequest = 0;

async function loadOrders(wantedPage) {
  const generation = ++request;
  const search = new URLSearchParams({
    page:String(wantedPage), user_id:$('universalOwner').value,
    order_number:$('universalNumber').value.trim(), status:$('universalStatus').value,
    missing:$('universalMissing').checked ? '1' : '0'
  });
  text($('universalMessage'),'Loading orders…');
  $('universalTable').hidden = true;
  $('universalPages').hidden = true;
  try {
    const result = await api('/orders/universal?' + search);
    if (generation !== request) return;
    page = result.page;
    $('universalRows').replaceChildren(...result.orders.map(order => {
      const row = make('tr');
      const reference = make('td');
      reference.append(make('div',`${String(order.store || 'Retailer').toUpperCase()} · ${order.order_number || 'No retailer order number'}`,'order-ref'),
        make('div',order.product_summary || 'Product details unavailable'),make('span',format(order.order_date),'updated'));
      const owner = make('td',order.owner?.email || order.user_id);
      if (order.owner?.discord_display_name) owner.append(make('span',order.owner.discord_display_name,'updated'));
      const status = make('td');
      status.append(make('span',label(order.status),'badge'),make('span',`Updated: ${format(order.last_status_at)}`,'updated'));
      const evidence = make('td');
      const button = make('button','Review emails','btn');
      button.addEventListener('click',()=>loadEvidence(order));
      evidence.append(button,make('span',order.last_message_id ? 'Update recorded' : 'No matched email recorded','updated'));
      row.append(reference,owner,status,evidence);
      return row;
    }));
    $('universalTable').hidden = result.orders.length === 0;
    text($('universalMessage'),result.orders.length ? `${result.orders.length} orders on this page` : 'No orders match these filters.');
    $('universalPages').hidden = page === 1 && !result.has_more;
    $('universalBack').disabled = page <= 1;
    $('universalNext').disabled = !result.has_more;
    text($('universalPage'),`Page ${page}`);
  } catch (error) {
    if (generation === request) text($('universalMessage'),error.message);
  }
}

async function loadEvidence(order) {
  const generation = ++emailRequest;
  text($('evidenceTitle'),`Email evidence · ${order.order_number || 'Order'}`);
  text($('evidenceMessage'),'Looking up archived and linked emails…');
  $('evidenceRows').replaceChildren();
  if (!$('universalDialog').open) $('universalDialog').showModal();
  try {
    const result = await api(`/orders/universal/${encodeURIComponent(order.id)}/email-evidence`);
    if (generation !== emailRequest) return;
    $('evidenceRows').replaceChildren(...result.emails.map(email => {
      const row = make('article',null,'email-card');
      const linked = email.state === 'linked';
      row.append(make('span',linked ? 'Linked' : 'In archive · not linked',linked ? 'badge' : 'badge warn'),
        make('div',email.subject || 'Order email','order-ref'),
        make('span',`${label(email.type)} · ${format(email.received_at)} · ${email.mailbox || 'Mailbox not recorded'}`,'updated'));
      return row;
    }));
    text($('evidenceMessage'),result.truncated ? 'Showing the most recent email evidence.' :
      result.emails.length ? '' : result.exact_reference_ready ? 'No matching email is currently in the indexed archive.' :
        'The tracker does not have an indexed retailer order number for this order yet.');
  } catch (error) {
    if (generation === emailRequest) text($('evidenceMessage'),error.message);
  }
}

$('universalFilters').addEventListener('submit',event=>{ event.preventDefault(); loadOrders(1); });
$('universalBack').onclick = ()=>loadOrders(page - 1);
$('universalNext').onclick = ()=>loadOrders(page + 1);
(async () => {
  if (!token) { location.href = 'login.html'; return; }
  try {
    const result = await api('/orders/universal/users');
    for (const user of result.users) {
      const option = make('option',user.discord_display_name ? `${user.email} · ${user.discord_display_name}` : user.email);
      option.value = user.id;
      $('universalOwner').append(option);
    }
    $('universalView').hidden = false;
    await loadOrders(1);
  } catch (error) { text($('universalMessage'),error.message); }
})();
