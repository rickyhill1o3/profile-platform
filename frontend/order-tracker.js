const API=location.hostname==='localhost'||location.hostname==='127.0.0.1'?'http://localhost:3000':'https://profile-platform.onrender.com';
const token=localStorage.getItem('token');
if(!token) location.href='login.html';
const headers={'Authorization':`Bearer ${token}`,'Content-Type':'application/json'};
let allOrders=[];
let retailerPaymentAlerts=[];
let isSuperAdmin=false;
function showUniversalTrackerLink(isAllowed){const link=document.getElementById('universalTrackerLink');if(link)link.hidden=!isAllowed}
let discordHistoryJobId='';
let discordHistoryPreview=null;
let discordRecoveryJobId='';
let discordRecoveryPreview=null;
const $=id=>document.getElementById(id);
function logout(){localStorage.removeItem('token');location.href='login.html'}
function money(n){return `$${Number(n||0).toFixed(2)}`}
function orderHeadlineValue(o){const s=String(o.status||'').toLowerCase();if(s==='canceled')return 'Canceled';if(s==='refunded')return 'Refunded';return money(o.total)}
function esc(v){return String(v||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function initYears(){const s=$('yearFilter'),y=new Date().getFullYear();s.innerHTML='<option value="">All years</option>';for(let i=y;i>=y-7;i--)s.innerHTML+=`<option value="${i}">${i}</option>`}
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function api(path,opt={}){
  const {retryNetwork=false,timeoutMs=45000,...requestOptions}=opt;
  const method=String(requestOptions.method||'GET').toUpperCase();
  // A full retailer reconciliation intentionally continues in the backend for several minutes.
  // Render may briefly recycle the web process while the browser is polling, so give only this
  // job/status pair a longer reconnect window instead of turning a transient outage into the old
  // misleading "Failed to fetch" result.
  const isRetailerReconcile=String(path||'').startsWith('/orders/reconcile-retailer-emails');
  const maxAttempts=isRetailerReconcile?12:((retryNetwork||method==='GET')?3:1);
  let lastError=null;
  for(let attempt=1;attempt<=maxAttempts;attempt++){
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),Math.max(5000,Number(timeoutMs)||45000));
    try{
      const r=await fetch(API+path,{...requestOptions,signal:controller.signal,headers:{...headers,...(requestOptions.headers||{})}});
      if(r.status===401){logout();return}
      const j=await r.json().catch(()=>({}));
      if(!r.ok){
        const error=new Error(j.error||`Request failed (${r.status})`);
        error.status=r.status;
        error.details=j;
        if([502,503,504].includes(r.status)&&attempt<maxAttempts){lastError=error;await wait(Math.min(10000,750*attempt));continue}
        throw error;
      }
      return j;
    }catch(error){
      lastError=error;
      const retryable=error?.name==='AbortError'||error instanceof TypeError||/failed to fetch|network/i.test(String(error?.message||''));
      if(retryable&&attempt<maxAttempts){await wait(Math.min(10000,750*attempt));continue}
      if(retryable)throw new Error(error?.name==='AbortError'?'The order-tracker server took too long to respond. The search may still be running; wait a moment and try again.':'The order-tracker server could not be reached. Your search was not discarded; wait a moment and try again.');
      throw error;
    }finally{clearTimeout(timeout)}
  }
  throw lastError||new Error('The order-tracker request could not be completed.');
}
function setProgress(percent,stage,detail=''){const p=Math.max(0,Math.min(100,Number(percent)||0));$('scanProgressBar').style.width=`${p}%`;$('scanPercent').textContent=`${Math.round(p)}%`;if(stage)$('scanStage').textContent=stage;if(detail)$('scanDetail').textContent=detail}
function showWarning(text){$('scanWarning').hidden=!text;$('scanWarning').textContent=text||''}
function renderAccounts(accounts=[]){const el=$('scanAccounts');el.innerHTML=accounts.length?accounts.map(a=>`<div class="mail-account"><div class="mail-ok">✓ ${esc(a.email)}</div><div>${esc(a.provider||'IMAP')} · ${a.last_success_at?'Last scan '+new Date(a.last_success_at).toLocaleString():'Ready for first scan'}</div>${a.scanned_through_at?`<div class="subtle-text">Scanned through ${new Date(a.scanned_through_at).toLocaleString()}</div>`:''}${a.last_error?`<div class="mail-error">${esc(a.last_error)}</div>`:''}</div>`).join(''):'<p class="subtle-text">No supported IMAP/app password was found in saved profiles.</p>'}
function paymentAlertRetailer(a){return String(a?.store||'').toLowerCase()==='target'?'Target':'Pokémon Center'}
function paymentAlertHelp(a){return paymentAlertRetailer(a)==='Target'?`Order payment must be updated before Target auto-cancels it${a.deadline_text?` on ${esc(a.deadline_text)}`:''}.`:`<b>No order number was included.</b> If you placed more than one matching preorder, check every order in ${esc(a.mailbox_email||'this mailbox')}.`}
function showRetailerPaymentAlertFailure(message){
  const center=$('pokemonPaymentAlertCenter'),list=$('pokemonPaymentAlertList'),count=$('pokemonPaymentAlertCount'),heading=$('pokemonPaymentAlertHeading');
  if(!center||!list||!count)return;
  center.hidden=false;count.textContent='!';
  if(heading)heading.textContent='Payment alerts need attention';
  list.innerHTML=`<article class="payment-alert-card"><h3>The payment-warning feed could not load</h3><p class="payment-alert-help">${esc(message||'Refresh the page or contact the website administrator.')}</p></article>`;
}
function renderRetailerPaymentAlerts(){
  const center=$('pokemonPaymentAlertCenter'),list=$('pokemonPaymentAlertList'),count=$('pokemonPaymentAlertCount');
  if(!center||!list||!count)return;
  const wasHidden=center.hidden;
  center.hidden=!retailerPaymentAlerts.length;
  count.textContent=String(retailerPaymentAlerts.length);
  const heading=$('pokemonPaymentAlertHeading');if(heading)heading.textContent='Payment information needs attention';
  document.title=retailerPaymentAlerts.length?`(${retailerPaymentAlerts.length}) Payment action required · Order Tracker`:'Order Tracker';
  list.innerHTML=retailerPaymentAlerts.map(a=>`<article class="payment-alert-card"><p class="eyebrow">${esc(paymentAlertRetailer(a))}</p><h3>${esc(a.product_hint||'Order payment needs attention')}</h3><div class="payment-alert-meta"><div><small>Received by mailbox</small><b>${esc(a.mailbox_email||'Unknown mailbox')}</b></div><div><small>Update payment by</small><b>${esc(a.deadline_text||'Open the email for the deadline')}</b></div><div><small>Warning received</small><b>${a.received_at?new Date(a.received_at).toLocaleString():'—'}</b>${Number(a.reminder_count||1)>1?`<br><small>${Number(a.reminder_count)} reminders received</small>`:''}</div></div><p class="payment-alert-help">${paymentAlertHelp(a)}</p><div class="payment-alert-actions">${a.action_url?`<a class="btn payment-alert-primary" href="${esc(a.action_url)}" target="_blank" rel="noopener noreferrer">Update payment on ${esc(paymentAlertRetailer(a))}</a>`:''}<button class="btn" onclick="openPaymentAlertEmail('${esc(a.id)}')">View payment email</button><button class="btn" onclick="resolvePaymentAlert('${esc(a.id)}')">Mark fixed — payment updated</button></div></article>`).join('');
  if(wasHidden&&retailerPaymentAlerts.length)requestAnimationFrame(()=>center.focus({preventScroll:false}));
}
function notifyNewRetailerPaymentAlerts(alerts=[]){
  let seen=[];try{seen=JSON.parse(sessionStorage.getItem('retailerPaymentAlertIds')||'[]')}catch(_){}
  const known=new Set(Array.isArray(seen)?seen:[]);
  const fresh=alerts.filter(a=>a?.id&&!known.has(String(a.id)));
  if(fresh.length&&typeof Notification!=='undefined'&&Notification.permission==='granted'){
    const first=fresh[0];
    new Notification(`${paymentAlertRetailer(first)} payment action required`,{body:`${first.mailbox_email||'Mailbox'} · ${first.product_hint||'Order payment needs attention'}`});
  }
  try{sessionStorage.setItem('retailerPaymentAlertIds',JSON.stringify(alerts.map(a=>String(a.id)).filter(Boolean)))}catch(_){}
}
async function loadRetailerPaymentAlerts(){
  try{
    const j=await api('/orders/account-alerts');
    if(j.migration_required){
      const message='The retailer payment-alert database migration must be installed before warnings can be displayed.';
      showRetailerPaymentAlertFailure(message);showWarning(message);return j;
    }
    retailerPaymentAlerts=Array.isArray(j.alerts)?j.alerts:[];
    notifyNewRetailerPaymentAlerts(retailerPaymentAlerts);
    renderRetailerPaymentAlerts();
    return j;
  }catch(error){
    showRetailerPaymentAlertFailure(error.message);
    throw error;
  }
}
async function openPaymentAlertEmail(id){
  const r=await fetch(`${API}/orders/account-alerts/${encodeURIComponent(id)}/email`,{headers:{Authorization:`Bearer ${token}`}});
  if(!r.ok){alert((await r.text().catch(()=>''))||'The payment email could not be opened.');return}
  const html=await r.text();const w=window.open('','_blank');w.document.open();w.document.write(html);w.document.close();
}
async function resolvePaymentAlert(id){
  if(!confirm('Only dismiss this warning after the payment information has been updated or the retailer order has been canceled. Continue?'))return;
  try{await api(`/orders/account-alerts/${encodeURIComponent(id)}/resolve`,{method:'POST',body:'{}'});await loadRetailerPaymentAlerts()}catch(error){alert(error.message||'The payment warning could not be resolved.')}
}
function applyOrders(orders=[],summary={}){allOrders=orders;render();$('countAll').textContent=allOrders.length;$('countActive').textContent=(summary.confirmed||0)+(summary.processing||0);$('countSuccess').textContent=(summary.shipped||0)+(summary.delivered||0);$('countCanceled').textContent=(summary.canceled||0)+(summary.refunded||0);$('successRate').textContent=`${Number(summary.success_rate||0).toFixed(1)}%`}
async function bootstrap(){const j=await api('/orders/bootstrap');isSuperAdmin=Boolean(j.is_super_admin);showUniversalTrackerLink(isSuperAdmin);renderAccounts(j.accounts||[]);applyOrders(j.orders||[],j.summary||{});try{await loadRetailerPaymentAlerts()}catch(error){showWarning(error.message)}$('scanMessage').textContent=`${j.connected_count||0} connected mailbox${Number(j.connected_count||0)===1?'':'es'}. Scans continue from the last saved IMAP UID, so previously checked messages are not searched again.`;if(Array.isArray(j.warnings)&&j.warnings.length)showWarning(`Some optional data could not be refreshed: ${j.warnings.join(' | ')}`);if(j.is_super_admin){$('aycdPanel').hidden=false;$('oneTimePokemonPanel').hidden=false;$('discordRecoveryPanel').hidden=false;$('discordHistoryPanel').hidden=false;$('exportEmailIndex').hidden=false;$('exportEmailDatabase').hidden=false;refreshAycdStatus();loadDiscordRecoveryConfig();loadDiscordHistoryConfig()}return j}
async function loadOrders(){const qs=new URLSearchParams();if($('statusFilter').value)qs.set('status',$('statusFilter').value);if($('yearFilter').value)qs.set('year',$('yearFilter').value);const [j]=await Promise.all([api('/orders/tracked?'+qs),loadRetailerPaymentAlerts().catch(()=>null)]);applyOrders(j.orders||[],j.summary||{})}
function isPokemonCenterOrder(o){const store=String(o.store||'').toLowerCase().replace(/[^a-z0-9]/g,'');return store==='pokemon'||store==='pokemoncenter'}
function hasPokemonConfirmationEmail(o){const c=o.email_counts||{};return Boolean(o.has_confirmation_email)||Number(c.confirmed||0)>0||(String(o.last_message_id||'').startsWith('manual-pdf:')&&Boolean(o.receipt_html||o.receipt_text))}
function normalizePokemonPostalCode(value){const match=String(value||'').match(/(?:^|\D)(\d{5})(?:-\d{4})?(?:\D|$)/);return match?match[1]:''}
function pokemonCenterOrderUrl(o,postalOverride=''){
  if(!isPokemonCenterOrder(o))return '';
  const orderNumber=String(o.order_number||'').trim().toUpperCase();
  const postalCode=normalizePokemonPostalCode(postalOverride||o.shipping_zip);
  if(!/^P\d{6,12}$/.test(orderNumber)||!postalCode)return '';
  return `https://www.pokemoncenter.com/orders/${encodeURIComponent(orderNumber)}?postalCode=${encodeURIComponent(postalCode)}`
}
function openPokemonCenterOrder(id){
  const o=allOrders.find(order=>String(order.id)===String(id));if(!o)return;
  let postalCode=normalizePokemonPostalCode(o.shipping_zip);
  if(!postalCode)postalCode=normalizePokemonPostalCode(prompt('Enter the 5-digit shipping ZIP for this Pokemon Center order:','')||'');
  const url=pokemonCenterOrderUrl(o,postalCode);
  if(!url){alert('A valid Pokemon Center P-order number and 5-digit shipping ZIP are required.');return}
  const win=window.open(url,'_blank');if(win)win.opener=null
}
function canManuallyMarkDelivered(o){
  const status=String(o.status||'').toLowerCase();
  return status==='shipped'||(isPokemonCenterOrder(o)&&['confirmed','processing'].includes(status)&&hasPokemonConfirmationEmail(o))
}
function pokemonCenterOrderButtons(o){
  if(!isPokemonCenterOrder(o)||!/^P\d{6,12}$/i.test(String(o.order_number||'').trim()))return '';
  const url=pokemonCenterOrderUrl(o);
  const view=url
    ? `<a class="btn" href="${esc(url)}" target="_blank" rel="noopener noreferrer">View Pokémon Center confirmation</a>`
    : `<button class="btn" onclick="openPokemonCenterOrder('${o.id}')">View Pokémon Center confirmation</button>`;
  const status=String(o.status||'').toLowerCase();
  return view+(['confirmed','processing'].includes(status)&&hasPokemonConfirmationEmail(o)?`<button class="btn" onclick="markDelivered('${o.id}')">Mark delivered</button>`:'')
}
function displayOrderStatus(o){const s=String(o.status||'waiting_confirmation').toLowerCase();if(isPokemonCenterOrder(o)&&['confirmed','processing','waiting_confirmation'].includes(s)&&!hasPokemonConfirmationEmail(o))return 'waiting_confirmation';return s}
function statusCardClass(o){const s=displayOrderStatus(o);if(s==='canceled'||s==='refunded')return 'order-canceled';if(s==='delivered')return 'order-delivered';if(s==='shipped')return 'order-shipped';if(s==='confirmed'||s==='processing')return 'order-confirmed';return 'order-waiting'}
function emailButtons(o){const c=o.email_counts||{};const buttons=[];const hasConfirmation=hasPokemonConfirmationEmail(o)||(!isPokemonCenterOrder(o)&&Boolean(o.receipt_html||o.receipt_text));const total=Math.max(Number(c.total||0),hasConfirmation?1:0);if(hasConfirmation)buttons.push(`<button class="btn" onclick="openOrderEmails('${o.id}','confirmed')">View confirmed receipt</button>`);if(Number(c.shipped||0)>0)buttons.push(`<button class="btn" onclick="openOrderEmails('${o.id}','shipped')">View tracking confirmation</button>`);if(Number(c.delivered||0)>0)buttons.push(`<button class="btn" onclick="openOrderEmails('${o.id}','delivered')">View delivered confirmation</button>`);if(Number(c.canceled||0)>0)buttons.push(`<button class="btn" onclick="openOrderEmails('${o.id}','canceled')">View cancellation</button>`);else if(Number(c.refunded||0)>0)buttons.push(`<button class="btn" onclick="openOrderEmails('${o.id}','refunded')">View refund confirmation</button>`);if(total>0)buttons.push(`<button class="btn" onclick="openOrderEmails('${o.id}','all')">View all order emails (${total})</button>`);if(!hasConfirmation){buttons.push(`<button class="btn" onclick="findOrderEmails('${o.id}',this)">Find confirmation email</button>`);if(isSuperAdmin&&isPokemonCenterOrder(o))buttons.push(`<button class="btn" onclick="choosePokemonReceiptPdf('${o.id}',this)">Upload order receipt PDF</button>`)}return buttons.join('')+pokemonCenterOrderButtons(o)}

function renderItems(o){
  const items=Array.isArray(o.items)?o.items:[]; if(!items.length)return '';
  return `<div class="order-items">${items.map(i=>`<div class="order-item-row"><div><b>${esc(i.product_name||'Item')}</b>${i.size?`<small>Size: ${esc(i.size)}</small>`:''}${i.style?`<small>Style: ${esc(i.style)}</small>`:''}<small>Qty: ${esc(i.quantity||1)}${i.price!=null?` · Price: ${money(i.price)}`:''}</small></div><span class="item-role ${i.role==='main'?'item-main':i.role==='filler'?'item-filler':''}">${esc(i.role||'item')}</span><span class="item-status">${esc(i.status||'confirmed')}</span></div>`).join('')}</div>`
}
function renderShipments(o){
  const ships=Array.isArray(o.shipments)?o.shipments:[]; if(!ships.length)return '';
  return `<div class="shipments">${ships.map(s=>`<div class="shipment-row"><b>${esc(s.status||'shipped')}</b> · ${esc(s.carrier||'carrier')} · ${esc(s.tracking_number||'')}${s.tracking_url?` · <a class="tracking-link" href="${esc(s.tracking_url)}" target="_blank" rel="noopener">Track package</a>`:''}</div>`).join('')}</div>`
}
function renderReconciliation(o){
  if(!o.reconciliation_status&&!o.reconciliation_note)return '';
  const label=o.reconciliation_status==='main_item_missing'?'Main item missing':o.reconciliation_status==='matched'?'Item-level matched':o.reconciliation_status==='probable'?'Probable email match':o.reconciliation_status;
  return `<div class="item-level-note"><b>${esc(label||'Reconciliation')}</b>${o.reconciliation_score!=null?` · score ${Number(o.reconciliation_score).toFixed(1)}`:''}${o.reconciliation_note?`<br>${esc(o.reconciliation_note)}`:''}</div>`
}
function renderEmailIdentity(o){
  const actual=Array.isArray(o.actual_receiving_mailboxes)?o.actual_receiving_mailboxes.filter(Boolean):[];
  return `<p class="order-email"><b>Expected profile email (webhook owner):</b> ${esc(o.source_email||'Not linked yet')}<br><b>Actually received by:</b> ${esc(actual.join(', ')||'Not found yet')}${o.email_delivery_mismatch?' · different inbox':''}</p>`
}
function render(){const q=$('searchOrders').value.toLowerCase();const selectedStatus=$('statusFilter').value;const selectedYear=$('yearFilter').value;const rows=allOrders.filter(o=>{const shownStatus=displayOrderStatus(o);const matchesSearch=`${o.store} ${o.order_number} ${o.product_summary} ${o.source_email||''} ${(o.actual_receiving_mailboxes||[]).join(' ')} ${(o.items||[]).map(i=>i.product_name).join(' ')}`.toLowerCase().includes(q);const matchesStatus=!selectedStatus||shownStatus===selectedStatus;const matchesYear=!selectedYear||String(new Date(o.order_date||0).getFullYear())===selectedYear;return matchesSearch&&matchesStatus&&matchesYear});$('ordersList').innerHTML=rows.length?rows.map(o=>{const shownStatus=displayOrderStatus(o);const missingPokemonConfirmation=isPokemonCenterOrder(o)&&['waiting_confirmation','confirmed','processing'].includes(String(o.status||'').toLowerCase())&&!hasPokemonConfirmationEmail(o);return `<article class="order-card ${statusCardClass(o)}"><div class="order-head"><div><span class="status-pill status-${esc(shownStatus)}">${esc(shownStatus)}</span>${missingPokemonConfirmation?'<span class="email-missing-pill">No confirmation email linked</span>':(!o.has_linked_email&&!['shipped','delivered'].includes(String(o.status||''))?'<span class="email-missing-pill">No retailer email linked</span>':'')}<h3>${esc(o.store).toUpperCase()} · ${esc(o.order_number)}</h3><p>${esc(o.product_summary||'Product details will improve as receipt emails are parsed.')}</p>${renderEmailIdentity(o)}</div><strong>${esc(orderHeadlineValue(o))}</strong></div>${renderReconciliation(o)}${renderItems(o)}${renderShipments(o)}<div class="order-meta"><div><small>Order date</small><br><b>${o.order_date?new Date(o.order_date).toLocaleDateString():'—'}</b></div><div><small>Tracking</small><br><b>${esc((o.shipments||[]).length?`${o.shipments.length} package${o.shipments.length===1?'':'s'}`:(o.tracking_number||'—'))}</b>${!((o.shipments||[]).length)&&o.tracking_url?`<br><a class="tracking-link" href="${esc(o.tracking_url)}" target="_blank" rel="noopener">Track package</a>`:''}</div><div><small>${(['canceled','refunded'].includes(String(o.status||'').toLowerCase())&&o.credits_refunded)?'Credits refunded':'Credits spent'}</small><br><b>${(['canceled','refunded'].includes(String(o.status||'').toLowerCase())&&o.credits_refunded)?`Refunded ${money(o.credits_spent)}`:money(o.credits_spent)}</b></div><div><small>Last update</small><br><b>${o.last_status_at?new Date(o.last_status_at).toLocaleString():'—'}</b></div></div><div class="order-actions">${emailButtons(o)}${String(o.status||'').toLowerCase()==='shipped'?`<button class="btn" onclick="markDelivered('${o.id}')">Mark as delivered</button>`:''}<button class="btn" onclick="editOrder('${o.id}')">Edit</button><button class="btn btn-danger" onclick="deleteOrder('${o.id}')">Delete</button></div></article>`}).join(''):'<section class="tracker-panel"><p>No tracked orders match this view yet.</p></section>'}
async function openOrderEmails(id,type='all'){const r=await fetch(`${API}/orders/emails/${id}?type=${encodeURIComponent(type)}`,{headers:{Authorization:`Bearer ${token}`}});if(!r.ok){alert('Order emails could not be opened');return}const html=await r.text();const w=window.open('','_blank');w.document.open();w.document.write(html);w.document.close()}
async function findOrderEmails(id,button){
  const original=button?.textContent||'Find order emails';
  const selectedOrder=allOrders.find(order=>String(order.id)===String(id));
  if(button){button.disabled=true;button.textContent=isPokemonCenterOrder(selectedOrder||{})?'Searching all mailboxes…':'Searching mailbox…'}
  try{
    let start=await api(`/orders/tracked/${id}/find-emails`,{method:'POST',body:'{}',retryNetwork:true});
    let jobId=start.job_id||'';
    let restartCount=0;
    const started=Date.now();
    while(true){
      await wait(1500);
      const status=await api(`/orders/tracked/${id}/find-emails/status?job_id=${encodeURIComponent(jobId)}`);
      const job=status?.job||{};
      if(job.status==='complete'){
        await loadOrders();
        const result=job.result||{};
        if(result.confirmation_linked){
          const receiving=(result.receiving_mailboxes||[]).filter(Boolean);
          alert(receiving.length
            ? `The confirmation email was found in ${receiving.join(', ')} and linked to the correct website order owner.`
            : 'The confirmation email was found and linked to this order.');
          return
        }
        const detail=(result.details||[]).find(item=>String(item.tracked_order_id)===String(id))||(result.details||[])[0]||{};
        const messages={
          mailbox_not_connected:'The profile mailbox is no longer connected. Reconnect its IMAP/app password, then try again.',
          mailbox_connection_failed:'The mailbox is connected in the profile, but authentication or the IMAP connection failed. Re-test that mailbox connection and try again.',
          no_live_message_found:'The connected mailbox was searched by order number and the retailer checkout-time window, but no matching live message was returned.',
          imap_search_failed:'The mailbox connected, but its IMAP search failed. Check the diagnostic log and mailbox credentials.',
          archive_mime_processed:'A matching archived email was reprocessed, but it was not recognized as a confirmation. Export that email as EML for parser review.',
          live_message_found_not_linked:'A matching message was fetched, but it did not parse/link as a retailer email. Download the EML for parser review.',
          message_processing_failed:'A matching message was found, but parsing or saving it failed. Check the server log for this order number.',
          global_no_exact_match:'Every connected website mailbox was searched for this exact Pokémon Center order number, but no matching confirmation email was found.',
          global_partial_no_exact_match:'Every reachable website mailbox was searched for this exact Pokémon Center order number, but no matching confirmation email was found. Some mailboxes could not be reached.',
          global_mailbox_search_failed:'The website-wide Pokémon Center search could not connect to any mailbox. Check the mailbox failure details and credentials.'
        };
        const failureCount=Number(detail.mailbox_failures||0);
        const diagnostic=detail.error?`\n\nMailbox detail: ${detail.error}`:(failureCount?`\n\n${failureCount} mailbox${failureCount===1?'':'es'} could not be searched because of connection or credential errors.`:'');
        alert((messages[detail.result]||`Mailbox search completed, but no confirmation was linked (${detail.result||'no matching result'}).`)+diagnostic);
        return;
      }
      if(job.status==='error')throw new Error(job.error||'Mailbox search failed');
      if(job.status==='idle'&&restartCount<1){
        restartCount++;
        start=await api(`/orders/tracked/${id}/find-emails`,{method:'POST',body:'{}',retryNetwork:true});
        jobId=start.job_id||'';
        continue;
      }
      if(job.status==='idle')throw new Error('The mailbox search was interrupted by a server restart. Please run it once more.');
      if(Date.now()-started>10*60*1000)throw new Error('The mailbox search is still running. Refresh the page in a few minutes to see any linked email.');
    }
  }catch(error){alert(error.message||'Could not search this order mailbox')}
  finally{if(button?.isConnected){button.disabled=false;button.textContent=original}}
}
async function receiptPdfBase64(file){
  const bytes=new Uint8Array(await file.arrayBuffer());
  let binary='';
  for(let offset=0;offset<bytes.length;offset+=0x8000)binary+=String.fromCharCode(...bytes.subarray(offset,offset+0x8000));
  return btoa(binary)
}
function choosePokemonReceiptPdf(id,button){
  const order=allOrders.find(item=>String(item.id)===String(id));
  if(!order||!isPokemonCenterOrder(order))return;
  const input=document.createElement('input');
  input.type='file';
  input.accept='.pdf,application/pdf';
  input.hidden=true;
  document.body.appendChild(input);
  input.onchange=async()=>{
    const file=input.files?.[0];
    input.remove();
    if(!file)return;
    if(!/\.pdf$/i.test(file.name)&&file.type!=='application/pdf'){alert('Choose the Pokemon Center order-details PDF.');return}
    if(file.size>5*1024*1024){alert('The receipt PDF is too large. The maximum upload size is 5 MB.');return}
    const original=button?.textContent||'Upload order receipt PDF';
    if(button){button.disabled=true;button.textContent='Reading receipt PDF…'}
    try{
      const result=await api(`/orders/tracked/${encodeURIComponent(id)}/upload-confirmation-pdf`,{
        method:'POST',timeoutMs:90000,
        body:JSON.stringify({filename:file.name,pdf_base64:await receiptPdfBase64(file)})
      });
      await loadOrders();
      const receipt=result.receipt||{};
      alert(result.message||`Receipt attached. ${receipt.order_number||order.order_number} is confirmed with a total of ${money(receipt.total)}.`)
    }catch(error){
      if(error.details?.code==='order_number_mismatch'){
        alert(`This PDF is for ${error.details.receipt_order_number}, but the selected order is ${error.details.selected_order_number}. Nothing was changed.`)
      }else alert(error.message||'The Pokemon Center receipt PDF could not be attached.')
    }finally{
      if(button?.isConnected){button.disabled=false;button.textContent=original}
    }
  };
  input.oncancel=()=>input.remove();
  input.click()
}
async function openReceipt(id){return openOrderEmails(id,'confirmed')}
async function editOrder(id){const o=allOrders.find(x=>x.id===id);const status=prompt('Status: waiting_confirmation, confirmed, processing, shipped, delivered, canceled, refunded',o.status);if(!status)return;const credits=prompt('Credits spent for this order',o.credits_spent||0);await api('/orders/tracked/'+id,{method:'PATCH',body:JSON.stringify({status,credits_spent:Number(credits||0)})});loadOrders()}
async function markDelivered(id){
  const o=allOrders.find(x=>x.id===id);
  if(!o||!canManuallyMarkDelivered(o))return;
  const question=isPokemonCenterOrder(o)
    ? 'Mark this entire Pokemon Center order as delivered manually? Use this only after you have confirmed the package was delivered. This does not create a fake IMAP email.'
    : 'Mark this shipped order as delivered? This will also mark all known packages for the order as delivered.';
  if(!confirm(question))return;
  try{
    await api('/orders/tracked/'+id+'/mark-delivered',{method:'POST',body:'{}'});
    await loadOrders();
  }catch(e){alert(e.message||'Could not mark this order delivered')}
}
async function deleteOrder(id){if(!confirm('Permanently remove this order from Order Tracker? It will not be recreated by the background Discord/webhook sync.'))return;try{await api('/orders/tracked/'+id,{method:'DELETE'});await loadOrders()}catch(error){alert(error.message||'The order could not be permanently deleted')}}
async function runAutomaticScan(){
  // Opening the tracker only loads saved records; it never starts a mailbox scan.
  setProgress(35,'Loading saved orders…','Reading the latest tracked order records. No mailbox scan is required to open this page.');
  const first=await bootstrap();
  $('scanMessage').textContent=first.background_scanning === false
    ? 'Automatic email scans are disabled. You can still run a manual recheck.'
    : 'Automatic email checks run once nightly between midnight and 6:00 a.m. Eastern. Orders can appear before their retailer emails are checked. Manual rechecks are available anytime.';
  setProgress(100,'Order tracker ready','Saved orders loaded.');
}

async function refreshAycdStatus(){
  try{
    const j=await api('/orders/aycd/device-status');
    const status=$('aycdBridgeStatus');
    if(!j.paired){status.textContent='Not paired';status.className='status-pill status-canceled';$('aycdMessage').textContent='Generate a pairing code, then enter it in the local bridge page on the AYCD laptop.';return}
    if(j.online){status.textContent='Online';status.className='status-pill status-confirmed'}else{status.textContent='Offline';status.className='status-pill status-canceled'}
    const d=j.device||{};
    $('aycdMessage').textContent=`${d.name||'AYCD laptop'} · ${j.online?'connected now':'last seen '+(d.last_seen_at?new Date(d.last_seen_at).toLocaleString():'never')}${d.last_scan_at?' · last scan '+new Date(d.last_scan_at).toLocaleString():''}${d.last_error?' · '+d.last_error:''}`;
    $('scanAycd').disabled=!j.online || !!d.pending_command;
    if(d.pending_command) $('scanAycd').textContent='Scan requested…'; else $('scanAycd').textContent='Scan AYCD now';
  }catch(e){$('aycdMessage').textContent=e.message}
}
$('pairAycd').onclick=async()=>{try{const j=await api('/orders/aycd/pair/start',{method:'POST',body:'{}'});$('aycdPairCode').textContent=j.code;$('aycdPairBox').hidden=false;$('aycdMessage').textContent='Open http://127.0.0.1:43821 on the AYCD laptop and enter this code. It expires in 10 minutes.';}catch(e){$('aycdMessage').textContent=e.message}};
$('scanAycd').onclick=async()=>{try{await api('/orders/aycd/scan-request',{method:'POST',body:JSON.stringify({lookbackDays:Number($('aycdLookback').value||240)})});$('aycdMessage').textContent='AYCD scan requested. The laptop helper will begin within a few seconds.';await refreshAycdStatus()}catch(e){$('aycdMessage').textContent=e.message}};
$('refreshAycd').onclick=refreshAycdStatus;
setInterval(()=>{if(!$('aycdPanel').hidden)refreshAycdStatus()},10000);
if($('runOneTimePokemonRecovery')) $('runOneTimePokemonRecovery').onclick=async()=>{
  const button=$('runOneTimePokemonRecovery');
  const email=String($('oneTimePokemonEmail').value||'').trim();
  let appPassword=String($('oneTimePokemonPassword').value||'');
  const orderNumbers=String($('oneTimePokemonOrders').value||'').trim();
  const result=$('oneTimePokemonResult');
  if(!email||!appPassword||!orderNumbers){result.textContent='Enter the mailbox email, app password, and at least one P-order number.';return}
  button.disabled=true;
  button.textContent='Searching one mailbox…';
  result.textContent='Connecting securely and searching only for the requested P-order numbers…';
  // Clear the visible password immediately. The request payload is never written to localStorage.
  $('oneTimePokemonPassword').value='';
  try{
    const j=await api('/orders/pokemon-center/one-time-mailbox-recovery',{
      method:'POST',
      body:JSON.stringify({email,app_password:appPassword,order_numbers:orderNumbers})
    });
    const events=Array.isArray(j.matched_events)?j.matched_events:[];
    const lines=[j.message||'One-time recovery finished.'];
    if(events.length)lines.push(...events.map(item=>`${item.order_number} · ${item.event_type} · ${item.receiving_mailbox} · ${item.result}`));
    if(Array.isArray(j.not_found)&&j.not_found.length)lines.push(`Not found in this mailbox: ${j.not_found.join(', ')}`);
    if(Array.isArray(j.missing_platform_orders)&&j.missing_platform_orders.length)lines.push(`Not recognized as website Pokemon Center orders: ${j.missing_platform_orders.join(', ')}`);
    lines.push('Credential saved: No');
    result.textContent=lines.join('\n');
    await loadOrders();
  }catch(e){
    result.textContent=e.message||'One-time mailbox recovery failed.';
  }finally{
    appPassword='';
    $('oneTimePokemonPassword').value='';
    button.disabled=false;
    button.textContent='Recover these order emails';
  }
};

function setDiscordRecoveryStatus(text,{error=false,progress=null}={}){
  const status=$('discordRecoveryStatus');
  if(status){status.textContent=String(text||'');status.className=`discord-history-status${error?' error':''}`}
  if(progress!=null&&$('discordRecoveryProgressBar'))$('discordRecoveryProgressBar').style.width=`${Math.max(0,Math.min(100,Number(progress)||0))}%`;
}

function setAmazonPendingRecheckStatus(text,{error=false}={}){
  const status=$('amazonPendingRecheckStatus');
  if(status){status.textContent=String(text||'');status.className=`discord-history-status${error?' error':''}`}
}

async function pollAmazonPendingRecheck(jobId){
  const started=Date.now();
  while(true){
    await wait(1800);
    const response=await api(`/orders/amazon-pending-recheck/status?job_id=${encodeURIComponent(jobId)}`);
    const job=response.job||{};
    if(job.status==='error')throw new Error(job.error||'The Amazon IMAP recheck failed.');
    setAmazonPendingRecheckStatus(job.message||'Checking pending Amazon mailboxes…');
    if(job.status==='complete')return job;
    if(job.status==='idle')throw new Error('The Amazon recheck job was lost after the server restarted. Click the button again to resume safely.');
    if(Date.now()-started>30*60*1000)throw new Error('The Amazon recheck is still waiting on an IMAP mailbox. Refresh this page to reconnect to its status.');
  }
}

if($('recheckPendingAmazon'))$('recheckPendingAmazon').onclick=async()=>{
  const button=$('recheckPendingAmazon');
  if(!confirm('Recheck the exact mailbox/time window for every recent pending Amazon checkout? Confirmed emails will charge the saved catalog credit cost once and publish the checkout. Unmatched orders stay private and uncharged.'))return;
  button.disabled=true;button.textContent='Starting Amazon IMAP recheck…';
  try{
    const response=await api('/orders/amazon-pending-recheck/start',{method:'POST',body:'{}'});
    const jobId=response.job?.id;
    if(!jobId)throw new Error('The server did not return an Amazon recheck job ID.');
    const job=await pollAmazonPendingRecheck(jobId);
    const result=job.result||{};
    setAmazonPendingRecheckStatus(`Complete: ${result.confirmed||0} confirmed and published; ${result.still_pending||0} still waiting; ${result.mailbox_failures||0} mailbox failure(s); ${result.missing_mailbox||0} checkout mailbox connection(s) missing.`,{error:Number(result.mailbox_failures||0)>0||Number(result.missing_mailbox||0)>0});
    await loadOrders();
  }catch(error){setAmazonPendingRecheckStatus(error.message||'The Amazon IMAP recheck failed.',{error:true})}
  finally{button.disabled=false;button.textContent='Recheck all pending Amazon IMAP'}
};

function localDatetimeValue(date){
  const value=new Date(date);
  const local=new Date(value.getTime()-value.getTimezoneOffset()*60000);
  return local.toISOString().slice(0,16);
}

function discordRecoveryChannels(){
  return String($('discordRecoveryChannels').value||'').split(/[\s,]+/).map(value=>value.trim()).filter(Boolean);
}

async function loadDiscordRecoveryConfig(){
  if(!$('discordRecoveryPanel'))return;
  if(!$('discordRecoveryStart').value)$('discordRecoveryStart').value=localDatetimeValue(Date.now()-24*60*60*1000);
  if(!$('discordRecoveryEnd').value)$('discordRecoveryEnd').value=localDatetimeValue(Date.now()+2*60*1000);
  try{
    const config=await api('/orders/discord-checkout-recovery/config');
    if(Array.isArray(config.saved_channels)&&config.saved_channels.length&&!String($('discordRecoveryChannels').value||'').trim())$('discordRecoveryChannels').value=config.saved_channels.join('\n');
    $('discordRecoveryAuto').checked=config.auto_enabled===true;
    if(!config.token_configured){
      $('previewDiscordRecovery').disabled=true;$('saveDiscordRecovery').disabled=true;
      setDiscordRecoveryStatus('The existing history checker token is not available on Render. Restore DISCORD_HISTORY_BOT_TOKEN before using recovery.',{error:true,progress:0});
      return;
    }
    $('previewDiscordRecovery').disabled=false;$('saveDiscordRecovery').disabled=false;
    const auto=config.auto_enabled?'Automatic safety net is ON.':'Automatic safety net is off.';
    const last=config.last_auto_run?.at?` Last automatic check: ${new Date(config.last_auto_run.at).toLocaleString()} (${config.last_auto_run.status||'complete'}).`:'';
    setDiscordRecoveryStatus(`Existing history checker bot is ready. Choose the incident time range and preview first. ${auto}${last}`,{progress:0});
  }catch(error){setDiscordRecoveryStatus(error.message||'Could not load history checker Amazon recovery.',{error:true,progress:0})}
}

function renderDiscordRecoveryPreview(result={}){
  discordRecoveryPreview=result;
  const reports=Array.isArray(result.channels)?result.channels:[];
  const channelLines=reports.map(report=>`${report.channel?.guild_name||'Discord'} / #${report.channel?.name||report.channel?.id||'-'}: ${Number(report.messages_scanned||0).toLocaleString()} messages scanned, ${Number(report.checkout_matches||0).toLocaleString()} Amazon successes`);
  const warnings=[];
  if(result.message_content_warning)warnings.push('Discord returned empty webhook embeds. Enable Message Content Intent for the existing history checker bot, then preview again.');
  if(result.truncated)warnings.push('A channel reached the recovery scan limit. Shorten the time range or raise DISCORD_CHECKOUT_RECOVERY_MAX_MESSAGES_PER_CHANNEL.');
  if(Number(result.missing_account_email||0)>0)warnings.push(`${result.missing_account_email} checkout(s) have no Account/Email field and cannot be safely assigned to a user.`);
  $('discordRecoverySummary').textContent=[
    `Range: ${new Date(result.start_at).toLocaleString()} through ${new Date(result.end_at).toLocaleString()}`,
    `Messages scanned: ${Number(result.messages_scanned||0).toLocaleString()}`,
    `Amazon successful-checkout embeds: ${Number(result.supported_checkouts||0).toLocaleString()}`,
    `Missed checkouts ready to recover: ${Number(result.importable||0).toLocaleString()}`,
    `Astral checkouts ready to count on the homepage and recap: ${Number(result.astral_activity_ready||0).toLocaleString()}`,
    `Already recorded / duplicate: ${Number(result.duplicates||0).toLocaleString()}`,
    `Skipped because ownership is unsafe: ${Number(result.unsafe||0).toLocaleString()}`,
    ...channelLines,
    ...warnings.map(warning=>`Warning: ${warning}`)
  ].join('\n');
  const entries=Array.isArray(result.entries)?result.entries:[];
  $('discordRecoveryRows').innerHTML=entries.length?entries.map(entry=>`<tr class="${['recover','recover_astral','count_activity'].includes(entry.action)?'':'skip-row'}"><td>${esc(new Date(entry.checkout_at).toLocaleString())}</td><td>${esc(entry.guild_name||'Discord')} / #${esc(entry.channel_name||'-')}</td><td>${esc(entry.checkout_account_email||(entry.activity_group?`Astral group: ${entry.activity_group}`:'Missing'))}${entry.astral_sender_id?`<br>Sender ID: ${esc(entry.astral_sender_id)}`:''}</td><td>${esc(entry.retailer_order_number||entry.order_number||'-')}</td><td>${esc(entry.sku||'-')}<br>${esc(entry.product_name||'-')}</td><td>${esc(entry.quantity||1)}</td><td>${entry.action==='recover_astral'?'Recover under mapped user':entry.action==='recover'?'Recover as pending':entry.action==='count_activity'?'Count only — no verified mapping':`Skip · ${esc(entry.duplicate_reason||'already exists')}`}</td></tr>`).join(''):'<tr><td colspan="7">No direct-to-Discord Amazon successful checkout embeds were found in this range.</td></tr>';
  $('discordRecoveryResults').hidden=false;
  $('importDiscordRecovery').disabled=Number(result.importable||0)+Number(result.astral_activity_ready||0)<1;
}

async function pollDiscordRecoveryJob(jobId,readyStates){
  const wanted=new Set(readyStates);const started=Date.now();
  while(true){
    await wait(1500);
    const response=await api(`/orders/discord-checkout-recovery/status?job_id=${encodeURIComponent(jobId)}`);
    const job=response.job||{};
    if(job.status==='idle')throw new Error('The checkout recovery job was lost after the server restarted. Run Preview again.');
    if(job.status==='error')throw new Error(job.error||'History checker checkout recovery failed.');
    const progress=job.phase==='recovering'?90:Math.min(82,12+Math.log10(Number(job.messages_scanned||0)+1)*18);
    setDiscordRecoveryStatus(job.progress_message||'Working…',{progress});
    if(job.result&&job.status==='preview_ready')renderDiscordRecoveryPreview(job.result);
    if(wanted.has(job.status))return job;
    if(Date.now()-started>30*60*1000)throw new Error('Checkout recovery is still running after 30 minutes. Refresh and check the Render logs before retrying.');
  }
}

if($('saveDiscordRecovery'))$('saveDiscordRecovery').onclick=async()=>{
  const button=$('saveDiscordRecovery'),channels=discordRecoveryChannels();
  if(!channels.length){setDiscordRecoveryStatus('Paste the private super-admin checkout channel ID first.',{error:true,progress:0});return}
  button.disabled=true;
  try{
    const saved=await api('/orders/discord-checkout-recovery/config',{method:'POST',body:JSON.stringify({channels,auto_enabled:$('discordRecoveryAuto').checked})});
    setDiscordRecoveryStatus(`Saved for the existing history checker bot. Automatic safety net is ${saved.auto_enabled?'ON':'off'}.`,{progress:0});
  }catch(error){setDiscordRecoveryStatus(error.message||'Could not save checkout recovery settings.',{error:true,progress:0})}
  finally{button.disabled=false}
};

if($('previewDiscordRecovery'))$('previewDiscordRecovery').onclick=async()=>{
  const button=$('previewDiscordRecovery'),channels=discordRecoveryChannels();
  if(!channels.length){setDiscordRecoveryStatus('Paste the private super-admin checkout channel ID first.',{error:true,progress:0});return}
  const startValue=$('discordRecoveryStart').value,endValue=$('discordRecoveryEnd').value;
  if(!startValue||!endValue){setDiscordRecoveryStatus('Choose both the checkout start and end time.',{error:true,progress:0});return}
  button.disabled=true;$('importDiscordRecovery').disabled=true;$('discordRecoveryResults').hidden=true;discordRecoveryPreview=null;discordRecoveryJobId='';
  try{
    setDiscordRecoveryStatus('The existing history checker bot is reading the private checkout channel…',{progress:5});
    const response=await api('/orders/discord-checkout-recovery/preview',{method:'POST',body:JSON.stringify({channels,start_at:new Date(startValue).toISOString(),end_at:new Date(endValue).toISOString()})});
    discordRecoveryJobId=response.job?.id||'';
    if(!discordRecoveryJobId)throw new Error('The server did not return a checkout recovery job ID.');
    const job=await pollDiscordRecoveryJob(discordRecoveryJobId,['preview_ready']);
    renderDiscordRecoveryPreview(job.result||{});
    setDiscordRecoveryStatus(job.progress_message||'Preview ready. Review the rows, then recover them.',{progress:85});
  }catch(error){setDiscordRecoveryStatus(error.message||'Checkout recovery preview failed.',{error:true,progress:0})}
  finally{button.disabled=false}
};

if($('importDiscordRecovery'))$('importDiscordRecovery').onclick=async()=>{
  const count=Number(discordRecoveryPreview?.importable||0);
  const activityCount=Number(discordRecoveryPreview?.astral_activity_ready||0);
  if(!discordRecoveryJobId||count+activityCount<1)return;
  const confirmLines=[count?`Recover ${count} pending Amazon order(s). Email verification runs overnight, or you can recheck pending Amazon mailboxes manually.`:'',activityCount?`Count ${activityCount} Astral checkout(s) on the homepage and in the recap. This does not create orders, charge credits or send Discord notifications.`:''];
  if(!confirm(confirmLines.filter(Boolean).join('\n\n')))return;
  const button=$('importDiscordRecovery');button.disabled=true;$('previewDiscordRecovery').disabled=true;
  try{
    setDiscordRecoveryStatus('Saving Astral counts and recovering eligible Amazon orders…',{progress:90});
    await api('/orders/discord-checkout-recovery/import',{method:'POST',body:JSON.stringify({job_id:discordRecoveryJobId})});
    const job=await pollDiscordRecoveryJob(discordRecoveryJobId,['complete']);
    const result=job.import_result||{};
    const failed=Array.isArray(result.failures)?result.failures.slice(0,5).map(row=>row.error).filter(Boolean):[];
    setDiscordRecoveryStatus(`Counted ${result.astral_activity_added||0} Astral checkout(s). Recovered ${result.recovered_orders||0} order(s) awaiting email verification, skipped ${result.duplicates_skipped||0} duplicate(s), and ${result.failed_orders||0} failed.${failed.length?'\n'+failed.join('\n'):''}`,{error:Number(result.failed_orders||0)>0,progress:100});
    $('importDiscordRecovery').disabled=true;
    await wait(7000);await loadOrders();
  }catch(error){setDiscordRecoveryStatus(error.message||'Checkout recovery failed.',{error:true,progress:0});button.disabled=false}
  finally{$('previewDiscordRecovery').disabled=false}
};

function setDiscordHistoryStatus(text,{error=false,progress=null}={}){
  const status=$('discordHistoryStatus');
  if(status){status.textContent=String(text||'');status.className=`discord-history-status${error?' error':''}`}
  if(progress!=null&&$('discordHistoryProgressBar'))$('discordHistoryProgressBar').style.width=`${Math.max(0,Math.min(100,Number(progress)||0))}%`;
}

async function loadDiscordHistoryConfig(){
  try{
    const config=await api('/orders/discord-history/config');
    if(config.enabled===false){
      $('discordHistoryPanel').hidden=true;
      return;
    }
    if(Array.isArray(config.saved_channels)&&config.saved_channels.length&&!String($('discordHistoryChannels').value||'').trim())$('discordHistoryChannels').value=config.saved_channels.join('\n');
    const invite=$('discordHistoryInvite');
    if(config.invite_url){invite.href=config.invite_url;invite.hidden=false}else invite.hidden=true;
    if(!config.token_configured){
      $('previewDiscordHistory').disabled=true;
      setDiscordHistoryStatus('Add DISCORD_HISTORY_BOT_TOKEN (or reuse DISCORD_BOT_TOKEN) in Render before previewing Discord history.',{error:true,progress:0});
    }else{
      $('previewDiscordHistory').disabled=false;
      setDiscordHistoryStatus('Ready. Paste both checkout channel IDs and run Preview. No order is created during preview.',{progress:0});
    }
  }catch(error){setDiscordHistoryStatus(error.message||'Could not load Discord importer status.',{error:true,progress:0})}
}

function renderDiscordHistoryPreview(result={}){
  discordHistoryPreview=result;
  const reports=Array.isArray(result.channels)?result.channels:[];
  const channelLines=reports.map(report=>{
    const channel=report.channel||{};
    return `${channel.guild_name||'Discord'} / #${channel.name||channel.id||'-'}: ${Number(report.messages_scanned||0).toLocaleString()} scanned, ${Number(report.checkout_matches||0).toLocaleString()} supported checkouts${report.truncated?' (channel limit reached)':''}`;
  });
  const warnings=[];
  if(result.message_content_warning)warnings.push('Discord returned empty webhook embeds. Enable Message Content Intent, then preview again.');
  if(result.truncated)warnings.push('At least one channel reached the safety scan limit. Imported messages remain duplicate-safe, so you can raise DISCORD_HISTORY_MAX_MESSAGES_PER_CHANNEL and preview again if older orders are missing.');
  if(Number(result.missing_retailer_order_number||0)>0)warnings.push(`${result.missing_retailer_order_number} checkout(s) do not expose a retailer order ID; they will use a stable Discord reference until email reconciliation can replace it.`);
  $('discordHistorySummary').textContent=[
    `Hard cutoff: ${result.cutoff_label||'April 18, 2026 at 2:07 PM Eastern'}`,
    `Messages scanned: ${Number(result.messages_scanned||0).toLocaleString()}`,
    `Supported checkout embeds: ${Number(result.supported_checkouts||0).toLocaleString()}`,
    `New orders ready to import: ${Number(result.importable||0).toLocaleString()}`,
    `Existing/duplicate orders that will be skipped: ${Number(result.duplicates||0).toLocaleString()}`,
    ...channelLines,
    ...warnings.map(warning=>`Warning: ${warning}`)
  ].join('\n');
  const entries=Array.isArray(result.entries)?result.entries:[];
  $('discordHistoryRows').innerHTML=entries.length?entries.map(entry=>`<tr class="${entry.action==='import'?'':'skip-row'}"><td>${esc(new Date(entry.checkout_at).toLocaleString())}</td><td>${esc(entry.guild_name||'Discord')} / #${esc(entry.channel_name||'-')}</td><td>${esc(entry.store)}</td><td>${esc(entry.retailer_order_number||entry.order_number)}${entry.retailer_order_number?'':' (Discord reference)'}</td><td>${esc(entry.checkout_account_email||'Not in embed')}</td><td>${esc(entry.product_name||'-')} · Qty ${esc(entry.quantity||1)}</td><td>${entry.action==='import'?'Import':`Skip · ${esc(entry.duplicate_reason||'already exists')}`}</td></tr>`).join(''):'<tr><td colspan="7">No supported successful-checkout embeds were found before the cutoff.</td></tr>';
  $('discordHistoryResults').hidden=false;
  $('importDiscordHistory').disabled=Number(result.importable||0)<1;
}

async function pollDiscordHistoryJob(jobId,readyStates){
  const wanted=new Set(readyStates);
  const started=Date.now();
  while(true){
    await new Promise(resolve=>setTimeout(resolve,1500));
    const response=await api(`/orders/discord-history/status?job_id=${encodeURIComponent(jobId)}`);
    const job=response.job||{};
    if(job.status==='idle')throw new Error('The Discord history job was lost after the server restarted. Run Preview again.');
    if(job.status==='error')throw new Error(job.error||'Discord history job failed.');
    const runningProgress=job.phase==='importing'||job.phase==='building_order_tracker'?90:Math.min(82,12+Math.log10(Number(job.messages_scanned||0)+1)*18);
    setDiscordHistoryStatus(job.progress_message||'Working…',{progress:runningProgress});
    if(job.result&&job.status==='preview_ready')renderDiscordHistoryPreview(job.result);
    if(wanted.has(job.status))return job;
    if(Date.now()-started>90*60*1000)throw new Error('Discord history is still running after 90 minutes. Refresh and check the Render logs before retrying.');
  }
}

if($('previewDiscordHistory'))$('previewDiscordHistory').onclick=async()=>{
  const button=$('previewDiscordHistory');
  const channels=String($('discordHistoryChannels').value||'').split(/[\s,]+/).map(value=>value.trim()).filter(Boolean);
  if(!channels.length){setDiscordHistoryStatus('Paste at least one Discord checkout channel ID.',{error:true,progress:0});return}
  button.disabled=true;$('importDiscordHistory').disabled=true;$('discordHistoryResults').hidden=true;discordHistoryPreview=null;discordHistoryJobId='';
  try{
    setDiscordHistoryStatus('Starting read-only Discord history preview…',{progress:5});
    const response=await api('/orders/discord-history/preview',{method:'POST',body:JSON.stringify({channels})});
    discordHistoryJobId=response.job?.id||'';
    if(!discordHistoryJobId)throw new Error('The server did not return a Discord preview job ID.');
    const job=await pollDiscordHistoryJob(discordHistoryJobId,['preview_ready']);
    renderDiscordHistoryPreview(job.result||{});
    setDiscordHistoryStatus(job.progress_message||'Preview ready. Review the duplicate report, then import.',{progress:85});
  }catch(error){setDiscordHistoryStatus(error.message||'Discord preview failed.',{error:true,progress:0})}
  finally{button.disabled=false}
};

if($('importDiscordHistory'))$('importDiscordHistory').onclick=async()=>{
  const count=Number(discordHistoryPreview?.importable||0);
  if(!discordHistoryJobId||count<1)return;
  if(!confirm(`Import ${count} pre-website Discord order${count===1?'':'s'} into your super-admin Order Tracker? Existing orders will be checked again and skipped.`))return;
  const button=$('importDiscordHistory');button.disabled=true;$('previewDiscordHistory').disabled=true;
  try{
    setDiscordHistoryStatus('Importing approved historical orders…',{progress:88});
    await api('/orders/discord-history/import',{method:'POST',body:JSON.stringify({job_id:discordHistoryJobId})});
    const job=await pollDiscordHistoryJob(discordHistoryJobId,['complete']);
    const result=job.import_result||{};
    setDiscordHistoryStatus(`Import complete. Added ${result.imported_orders||0} order(s), created ${result.tracker_orders||0} tracker record(s), skipped ${result.duplicate_orders_skipped||0} duplicate(s), and queued ${result.email_repair_queued||0} exact historical email search(es). No credits were charged.${Number(result.failed_orders||0)?` ${result.failed_orders} order(s) failed; check Render logs.`:''}`,{progress:100});
    $('importDiscordHistory').disabled=true;
    await loadOrders();
  }catch(error){setDiscordHistoryStatus(error.message||'Discord import failed.',{error:true,progress:0});button.disabled=false}
  finally{$('previewDiscordHistory').disabled=false}
};

$('printYear').onclick=async()=>{const y=$('yearFilter').value||new Date().getFullYear();const r=await fetch(`${API}/orders/tax-export?year=${y}`,{headers:{Authorization:`Bearer ${token}`}});if(!r.ok){alert('Annual receipt archive could not be opened');return}const html=await r.text();const w=window.open('','_blank');w.document.open();w.document.write(html);w.document.close()};

function showReconcileDiagnostics(text){
  const modal=$('reconcileDiagModal'), log=$('reconcileDiagLog');
  if(!modal||!log){alert(text);return}
  log.textContent=String(text||'');
  modal.hidden=false;
  log.scrollTop=0;
}
if($('closeReconcileDiag')) $('closeReconcileDiag').onclick=()=>{$('reconcileDiagModal').hidden=true};
if($('reconcileDiagModal')) $('reconcileDiagModal').onclick=e=>{if(e.target===$('reconcileDiagModal')) $('reconcileDiagModal').hidden=true};
if($('copyReconcileDiag')) $('copyReconcileDiag').onclick=async()=>{const text=$('reconcileDiagLog')?.textContent||'';try{await navigator.clipboard.writeText(text);$('copyReconcileDiag').textContent='Copied';setTimeout(()=>{$('copyReconcileDiag').textContent='Copy complete log'},1500)}catch(_){alert('Could not copy the log automatically. Select the text in the log and copy it manually.')}};
if($('downloadReconcileDiag')) $('downloadReconcileDiag').onclick=()=>{const text=$('reconcileDiagLog')?.textContent||'';const blob=new Blob([text],{type:'text/plain;charset=utf-8'});const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`retailer-reconcile-${new Date().toISOString().replace(/[:.]/g,'-')}.log.txt`;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000)};

async function exportCollectedEmailDatabase(){
  const button=$('exportEmailDatabase');
  const old=button.textContent;
  button.disabled=true;button.textContent='Building secure export…';
  try{
    const response=await fetch(`${API}/orders/email-database-export`,{headers:{Authorization:`Bearer ${token}`}});
    if(response.status===401){logout();return}
    if(!response.ok){const data=await response.json().catch(()=>({}));throw new Error(data.error||`Export failed (${response.status})`)}
    const blob=await response.blob();
    const disposition=response.headers.get('content-disposition')||'';
    const filename=disposition.match(/filename="?([^";]+)"?/i)?.[1]||`shore-shack-email-database-${new Date().toISOString().replace(/[:.]/g,'-')}.jsonl.gz`;
    const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),5000);
    button.textContent='Export downloaded';setTimeout(()=>{button.textContent=old},2500);
  }catch(error){button.textContent=old;alert(error.message||'The collected email database could not be exported.')}finally{button.disabled=false}
}
if($('exportEmailDatabase')) $('exportEmailDatabase').onclick=exportCollectedEmailDatabase;

async function exportReadableEmailIndex(){
  const button=$('exportEmailIndex');
  const old=button.textContent;
  button.disabled=true;button.textContent='Building readable list…';
  try{
    const response=await fetch(`${API}/orders/email-index-export`,{headers:{Authorization:`Bearer ${token}`}});
    if(response.status===401){logout();return}
    if(!response.ok){const data=await response.json().catch(()=>({}));throw new Error(data.error||`Export failed (${response.status})`)}
    const blob=await response.blob();
    const disposition=response.headers.get('content-disposition')||'';
    const filename=disposition.match(/filename="?([^";]+)"?/i)?.[1]||`shore-shack-email-list-${new Date().toISOString().replace(/[:.]/g,'-')}.csv`;
    const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),5000);
    button.textContent='Readable list downloaded';setTimeout(()=>{button.textContent=old},2500);
  }catch(error){button.textContent=old;alert(error.message||'The readable email list could not be exported.')}finally{button.disabled=false}
}
if($('exportEmailIndex')) $('exportEmailIndex').onclick=exportReadableEmailIndex;

if($('checkTracking')) $('checkTracking').onclick=async()=>{const b=$('checkTracking');const old=b.textContent;b.disabled=true;b.textContent='Checking tracking…';try{const j=await api('/orders/check-tracking',{method:'POST',body:'{}'});alert(j.disabled?'Tracking verification is not enabled yet. Add EASYPOST_API_KEY to Render, then this button and the automatic background checker will work.':`Tracking check complete. Checked ${j.checked||0} package(s); ${j.delivered_shipments||0} package(s) delivered; ${j.delivered_orders||0} order(s) marked delivered.`);await loadOrders()}catch(e){alert(e.message||'Tracking check failed')}finally{b.disabled=false;b.textContent=old}};

$('reconcileRetailer').onclick=async()=>{const b=$('reconcileRetailer');const exportButton=$('exportEmailDatabase');const readableButton=$('exportEmailIndex');const old=b.textContent;b.disabled=true;if(exportButton)exportButton.disabled=true;if(readableButton)readableButton.disabled=true;b.textContent='Reconciling…';try{let j=await api('/orders/reconcile-retailer-emails',{method:'POST',body:JSON.stringify({max_messages:600,repair_orders:100}),retryNetwork:true,timeoutMs:20000});if(j?.job){const started=Date.now();let reconnectCount=0;while(true){await wait(2500);const status=await api('/orders/reconcile-retailer-emails/status',{retryNetwork:true,timeoutMs:15000});const job=status?.job||{};if(job.message)b.textContent=`${Math.round(Number(job.percent||0))}% · ${job.message}`;if(job.status==='complete'){j=job.result||{};break}const resumable=['idle','interrupted'].includes(job.status)||(job.status==='error'&&Number(job.resumed_mailboxes||0)>0);if(resumable&&reconnectCount<8){reconnectCount++;b.textContent=`Reconnecting · continuing after ${Number(job.resumed_mailboxes||0)} saved mailbox${Number(job.resumed_mailboxes||0)===1?'':'es'}…`;await wait(Math.min(10000,1000*reconnectCount));j=await api('/orders/reconcile-retailer-emails',{method:'POST',body:JSON.stringify({max_messages:600,repair_orders:100}),retryNetwork:true,timeoutMs:20000});continue}if(job.status==='error')throw new Error(job.error||'Retailer reconciliation failed');if(resumable)throw new Error(`The server restarted repeatedly. ${Number(job.resumed_mailboxes||0)} mailbox checkpoint(s) are saved; click Reconcile retailer emails again to continue from there.`);if(Date.now()-started>90*60*1000)throw new Error('Retailer reconciliation is still running after 90 minutes. Refresh the page to reconnect to its saved status.')}}const r=j.repair||{};const details=Array.isArray(r.details)?r.details:[];const priority=details.filter(x=>x.result!=='mailbox_not_connected');const detailText=priority.length?`

Live repair details:
${priority.map(x=>{const itemBits=[];if(x.main_item_status)itemBits.push(`main=${x.main_item_status}`);if(x.filler_item_status)itemBits.push(`filler=${x.filler_item_status}`);if(x.final_order_status)itemBits.push(`final=${x.final_order_status}`);return `${x.store||'retailer'} ${x.order_number||'-'} · ${x.mailbox||'-'} · found ${x.messages_found||0}, processed ${x.messages_processed||0}, saved ${x.saved_messages||0} · ${x.result||'-'}${itemBits.length?` · ${itemBits.join(', ')}`:''}`}).join('\n')}`:'';const missing=details.filter(x=>x.result==='mailbox_not_connected');const missingText=missing.length?`

Mailbox not connected (${missing.length}):
${missing.map(x=>`${x.order_number||'-'} · ${x.mailbox||'-'}`).join('\n')}`:'';showReconcileDiagnostics(`${j.message}
Archive matched: ${j.matched}
Archive ignored: ${j.ignored}
Failed: ${j.failed}
Connected mailboxes selected for full scan: ${j.all_email_scan?.accounts||0}
Mailbox scans completed: ${j.all_email_scan?.completed||0}
Mailbox scans restored from this run's saved checkpoint: ${j.all_email_scan?.resumed_mailboxes||0}
Mailbox scans successful: ${j.all_email_scan?.successful||0}
Mailbox scan failures: ${j.all_email_scan?.failed||0}
New messages inspected: ${j.all_email_scan?.checked||0}
All messages archived (recognized and unrecognized): ${j.all_email_scan?.archived||0}
Order/lifecycle messages linked: ${j.all_email_scan?.saved||0}
Mailboxes with more messages saved for the next reconcile pass: ${j.all_email_scan?.backlog_mailboxes||0}
Failed mailbox list:
${(j.all_email_scan?.results||[]).filter(x=>x.error).map(x=>`${x.email||'-'} · ${x.error}`).join('\n')||'None'}
Saved Target/Pokemon Center payment alerts rebuilt: ${j.payment_alert_sync?.saved||0}
Target order histories selected for exact IMAP repair: ${j.target_lifecycle_candidates||0}
Target lifecycle messages found and linked: ${j.target_lifecycle_repair?.matched_messages||0}
Target orders repaired: ${j.target_lifecycle_repair?.repaired_orders||0}
Target mailbox connection failures: ${j.target_lifecycle_repair?.mailbox_failures||0}
Recoverable stage errors: ${(j.stage_errors||[]).length}
${(j.stage_errors||[]).map(x=>`${x.stage||'stage'} · ${x.error||'unknown error'}`).join('\n')||'None'}
Supreme user-owned mailboxes selected: ${j.supreme_live?.profile_mailboxes||0}
Supreme mailboxes checked live: ${j.supreme_live?.mailboxes_checked||0}
Supreme live messages found: ${j.supreme_live?.messages_found||0}
Supreme live messages saved: ${j.supreme_live?.messages_saved||0}
Supreme live mailbox failures: ${j.supreme_live?.failures||0}
Supreme metadata scanned: ${j.supreme_discovery?.metadata_scanned||0}
Pokemon Center archive messages replayed: ${j.pokemon_archive_messages||0}
Pokemon Center source scan mailboxes selected: ${j.pokemon_live_discovery?.mailboxes_selected||0}
Pokemon Center source scan mailboxes completed: ${j.pokemon_live_discovery?.mailboxes_checked||0}
Pokemon Center source scan mailbox failures: ${j.pokemon_live_discovery?.mailbox_failures||0}
Pokemon Center global loader scope: ${j.pokemon_live_discovery?.loader_diagnostics?.scope||'-'}
Website profiles loaded across all pages: ${j.pokemon_live_discovery?.loader_diagnostics?.profiles_loaded??'-'}
Verified mailbox states loaded across all pages: ${j.pokemon_live_discovery?.loader_diagnostics?.verified_states_loaded??'-'}
Current credential rows loaded: ${j.pokemon_live_discovery?.loader_diagnostics?.current_credential_rows??'-'}
Legacy credential rows loaded: ${j.pokemon_live_discovery?.loader_diagnostics?.legacy_credential_rows??'-'}
Usable direct mailbox credentials: ${j.pokemon_live_discovery?.loader_diagnostics?.usable_direct_mailboxes??'-'}
Imported mailbox credentials loaded: ${j.pokemon_live_discovery?.loader_diagnostics?.imported_mailboxes_loaded??'-'}
Pokemon Center live lifecycle candidates: ${j.pokemon_live_discovery?.messages_found||0}
Pokemon Center live exact P-number matches: ${j.pokemon_live_discovery?.messages_matched||0}
Pokemon Center live messages saved/linked: ${j.pokemon_live_discovery?.messages_saved||0}
Pokemon Center payment warnings found live: ${j.pokemon_live_discovery?.payment_alerts_found||0}
Pokemon Center payment warnings saved: ${j.pokemon_live_discovery?.payment_alerts_saved||0}
Pokemon Center payment-warning mailboxes: ${(j.pokemon_live_discovery?.payment_alert_mailboxes||[]).join(', ')||'-'}
Pokemon Center P-numbers recovered from raw email source: ${j.pokemon_live_discovery?.raw_source_order_numbers_recovered||0}
Pokemon Center live matched P-numbers: ${(j.pokemon_live_discovery?.matched_order_numbers||[]).join(', ')||'-'}
Pokemon Center actual receiving mailbox matches:
${(j.pokemon_live_discovery?.mailbox_matches||[]).map(x=>`${x.order_number||'-'} · ${x.event_type||'-'} · ${x.receiving_mailbox||'-'}`).join('\n')||'-'}
Pokemon Center mailbox connection failures:
${(j.pokemon_live_discovery?.mailbox_failure_details||[]).map(x=>`${x.email||'-'} · ${x.error||'connection failed'}`).join('\n')||'-'}
Pokemon Center selected physical mailboxes (search this list to verify a specific account was included):
${(j.pokemon_live_discovery?.selected_mailboxes||[]).join('\n')||'-'}
Pokemon Center metadata scanned: ${j.pokemon_stats?.metadata_scanned||0}
Pokemon Center order-email candidates found: ${j.pokemon_stats?.candidates_found||0}
Pokemon Center archive scan since: ${j.pokemon_stats?.archive_since||'-'}
Pokemon Center rows classified: ${j.pokemon_stats?.classified_rows||0}
Pokemon Center rows with P-order number: ${j.pokemon_stats?.with_order_number||0}
Pokemon Center confirmations detected: ${j.pokemon_stats?.confirmations||0}
Pokemon Center processing updates detected: ${j.pokemon_stats?.processing||0}
Pokemon Center shipped detected: ${j.pokemon_stats?.shipped||0}
Pokemon Center delivered detected: ${j.pokemon_stats?.delivered||0}
Pokemon Center rows saved/linked: ${j.pokemon_stats?.saved||0}
Pokemon Center rows ignored: ${j.pokemon_stats?.ignored||0}
Pokemon Center not-platform-order: ${j.pokemon_stats?.not_platform_order||0}
Pokemon Center missing order number: ${j.pokemon_stats?.no_order_number||0}
Pokemon Center errors: ${j.pokemon_stats?.errors||0}
Supreme emails discovered: ${j.supreme_discovery?.candidates_found||0}
Supreme confirmations parsed: ${j.supreme_rebuild?.confirmations||0}
Supreme order numbers parsed: ${j.supreme_rebuild?.parsed_order_numbers||0}
Supreme webhook orders: ${j.supreme_rebuild?.supreme_webhook_orders||0}
Supreme candidate pairs: ${j.supreme_rebuild?.candidate_pairs||0}
Supreme assignments rebuilt: ${j.supreme_rebuild?.assigned||0}
Amazon orders missing confirmation found: ${j.unresolved_amazon_orders||0}
Amazon webhook-time searches prioritized: ${j.amazon_priority_orders||0}
Target orders missing confirmation prioritized: ${j.target_priority_orders||j.damaged_target_orders||0}
Other waiting retailer orders prioritized: ${j.other_retailer_priority_orders||0}
Live mailbox orders checked: ${r.checked_orders||0}
Live MIME messages matched: ${r.matched_messages||0}
Orders repaired: ${r.repaired_orders||0}
Mailbox failures: ${r.mailbox_failures||0}

========== COMPLETE POKEMON CENTER DIAGNOSTIC LOG ==========
${(j.pokemon_debug||[]).join('\n') || 'No Pokemon Center diagnostic lines returned.'}
========== END POKEMON CENTER DIAGNOSTIC LOG ==========

========== COMPLETE SUPREME DIAGNOSTIC LOG ==========
${(j.supreme_debug||[]).join('\n') || 'No Supreme diagnostic lines returned.'}
========== END SUPREME DIAGNOSTIC LOG ==========
${r.concurrent_with_background_repair?`\nManual repair ran alongside an existing background repair.`:''}${r.skipped?`
Repair skipped: ${r.reason||'no candidates'}`:''}${detailText}${missingText}\n\nYour readable email list and complete collected-email parser archive are ready. Close this log, then choose the export you need.`);if(readableButton){readableButton.textContent='Export readable email list';readableButton.classList.add('btn-primary')}await loadOrders()}catch(e){alert(e.message)}finally{b.disabled=false;b.textContent=old;if(exportButton)exportButton.disabled=false;if(readableButton)readableButton.disabled=false}};
$('refreshOrders').onclick=loadOrders;$('statusFilter').onchange=()=>{render();loadOrders().catch(e=>showWarning(e.message));};$('yearFilter').onchange=()=>{render();loadOrders().catch(e=>showWarning(e.message));};$('searchOrders').oninput=render;
initYears();
runAutomaticScan().catch(async e=>{showWarning(e.message);try{await bootstrap()}catch(_){}setProgress(100,'Order tracker loaded with saved data','The automatic mailbox scan could not finish, but your existing orders are available.')}).finally(()=>{setTimeout(()=>{$('scanOverlay').hidden=true;$('trackerApp').hidden=false},350)});
setInterval(()=>loadRetailerPaymentAlerts().catch(()=>{}),60000);
