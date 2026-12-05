import * as api from './api.js?v=20261202-staff-sites';
import { createSiteProtectionSettings } from './site-protection.js?v=20261201-multisite';
import { startOrderRealtime } from './order-realtime.js?v=20261112-orders';
import {statuses,dateKey,normalizePhone,csv,ordersInDateRange} from './model.js?v=20261202-order-site';
const $=s=>document.querySelector(s),esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const employeeEntry=document.body.dataset.entry==='staff';
const orderDownloadButton=$('#export');
const siteProtection = createSiteProtectionSettings(document, api);
let orders=[];let page=1,view='orders',selected=new Set(),activeId=null,toastTimer,listMode='all',displayIds=new Map();let pageSize=Number($('#page-size').value);
let currentRole=null;
let deletedOrders=[];
let deletedLoading=false;
let deletedLoadError='';
const changingDeletedOrders=new Set();
let staffAccounts=[];
const noteDrafts=new Map();
const expandedNotes=new Set();
const highlightedOrders=new Set();
let highlightTimer;
let orderLoadQueue=Promise.resolve();
let stopOrderRealtime;
let connectedOnce=false;
const isAdmin=()=>currentRole==='admin';
const canViewDeletedOrders=()=>isAdmin()||currentRole==='staff';
const viewingDeletedOrders=()=>canViewDeletedOrders()&&listMode==='deleted';
const staffTrash=()=>viewingDeletedOrders()&&currentRole==='staff';
const listOrders=()=>viewingDeletedOrders()?deletedOrders:orders;
const unknownOrderSite='@unrecorded';
const staffOrderSites=new Map([['1','站点 1'],['2','站点 2']]);
const orderSiteSelect=$('#order-site');
const canFilterOrderSite=()=>isAdmin()||currentRole==='staff';
function orderSiteValue(order){
  if(isAdmin())return order.siteHost||unknownOrderSite;
  const number=String(order.siteNumber);
  return staffOrderSites.has(number)?number:unknownOrderSite;
}
function orderSiteLabel(order){
  if(isAdmin())return order.siteHost||'未记录';
  return staffOrderSites.get(orderSiteValue(order))||'站点未记录';
}
function renderOrderSiteBadge(order){
  if(!canFilterOrderSite())return '';
  const prefix=isAdmin()?'站点 · ':'';
  return `<span class="source-chip">${prefix}${esc(orderSiteLabel(order))}</span>`;
}
function renderOrderSiteFilter(){
  orderSiteSelect.hidden=!canFilterOrderSite();
  if(!canFilterOrderSite())return;
  const sites=isAdmin()
    ?[...new Set(listOrders().map(order=>order.siteHost).filter(Boolean))].sort().map(site=>[site,site])
    :[...staffOrderSites];
  const value=orderSiteSelect.value;
  const choices=[['','全部站点'],...sites,[unknownOrderSite,'站点未记录']];
  const options=orderSiteSelect.options;
  if(options.length===choices.length&&choices.every(([key],index)=>options[index].value===key))return;
  orderSiteSelect.innerHTML=choices.map(([key,label])=>`<option value="${esc(key)}">${esc(label)}</option>`).join('');
  orderSiteSelect.value=choices.some(([key])=>key===value)?value:'';
}
function ordersInSelectedScope(){
  const dateOrders=ordersInDateRange(listOrders(),$('#from').value,$('#to').value);
  const site=canFilterOrderSite()?orderSiteSelect.value:'';
  return site?dateOrders.filter(order=>orderSiteValue(order)===site):dateOrders;
}
const ordersLabel=()=>currentRole==='staff'?'我的订单':'全部订单';
const time=d=>new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Taipei',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(d));
function makeDisplayIds(rows){const map=new Map(),counts=new Map();[...rows].sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.id.localeCompare(b.id)).forEach(o=>{const day=dateKey(o.createdAt),next=(counts.get(day)||0)+1;counts.set(day,next);map.set(o.id,`NK-${day.replaceAll('-','')}-${String(next).padStart(3,'0')}`);});return map;}
const displayId=o=>o.displayId||displayIds.get(o.id)||o.id;
function staffFeedback(message,error=false){
  $('#staff-feedback').textContent=message;
  $('#staff-feedback').classList.toggle('error',error);
}
function renderStaff(){
  $('#staff-list').innerHTML=staffAccounts.length?staffAccounts.map(account=>`
    <div class="staff-row">
      <div><strong>${esc(account.email)}</strong><small>${account.enabled?'已启用':'已停用'}</small></div>
      <button type="button" data-staff-id="${esc(account.id)}">${account.enabled?'停用':'启用'}</button>
    </div>`).join(''):'<p class="muted">暂无员工账号。</p>';
}
async function refreshStaff(){
  staffAccounts=await api.loadStaff();
  renderStaff();
}
$('#staff-list').onclick=async event=>{
  const button=event.target.closest('[data-staff-id]');
  const account=staffAccounts.find(item=>item.id===button?.dataset.staffId);
  if(!isAdmin()||!account)return;
  button.disabled=true;
  try{
    await api.setStaffEnabled(account.id,!account.enabled);
    await refreshStaff();
    staffFeedback(account.enabled?'员工账号已停用。':'员工账号已启用。');
  }catch(error){staffFeedback(error.message,true);}
  finally{button.disabled=false;}
};
function assignmentForm(order){
  if(!isAdmin())return '';
  const options=staffAccounts.filter(account=>account.enabled||account.id===order.assignedStaffId);
  return `<form id="assignment-form" class="detail-section">
    <h3>订单分配</h3>
    <div class="assignment-row">
      <label for="order-assignee">处理员工<select id="order-assignee" data-saved-assignee="${esc(order.assignedStaffId||'')}">
        <option value="">未分配</option>
        ${options.map(account=>`<option value="${esc(account.id)}" ${order.assignedStaffId===account.id?'selected':''}>
          ${esc(account.email)}${account.enabled?'':'（已停用）'}
        </option>`).join('')}
      </select></label>
      <button type="submit" ${options.length?'':'disabled'}>保存分配</button>
    </div>
  </form>`;
}
function bindAssignment(order){
  const form=$('#assignment-form');
  if(!form)return;
  form.onsubmit=async event=>{
    event.preventDefault();
    const button=form.querySelector('button');
    const staffId=$('#order-assignee').value;
    if(staffId===(order.assignedStaffId||''))return;
    button.disabled=true;
    try{
      await api.assignOrder(order.id,staffId);
      await applyOrderChanges({ids:[order.id]});
      toast('订单分配已保存');
    }catch(error){toast(error.message);}
    finally{button.disabled=false;}
  };
}
function activityActor(log){
  if(!log.actor)return '';
  const staff=staffAccounts.find(account=>account.id===log.actor);
  return staff?.email||'账号 '+log.actor;
}
function setTodayFilter(){const today=dateKey(Date.now());$('#from').value=today;$('#to').value=today;
document.querySelectorAll('[data-days]').forEach(b=>b.classList.toggle('chosen',b.dataset.days==='0'));page=1;listMode='all';
document.querySelectorAll('[data-list]').forEach(b=>b.classList.toggle('active',b.dataset.list==='all'));selected.clear();}
function toast(t){$('#toast').textContent=t;$('#toast').classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').classList.remove('show'),2800);}

function enqueueOrderLoad(task){
  const result=orderLoadQueue.then(task);
  orderLoadQueue=result.catch(()=>{});
  return result;
}

function setOrderLiveState(state){
  if(state==='live')connectedOnce=true;
  const current=state==='connecting'&&connectedOnce?'reconnecting':state;
  const labels={connecting:'正在连接',live:'实时同步',offline:'同步已断开',reconnecting:'正在重连'};
  $('#order-live-state').dataset.state=current;
  $('#order-live-label').textContent=labels[current]||labels.offline;
}

function markOrdersSynced(){
  const status=$('#order-sync-time');
  status.textContent='已同步 '+time(Date.now());
  status.hidden=false;
}

function renderUpdatedOrders(changedIds){
  displayIds=isAdmin()?makeDisplayIds(orders):new Map();
  const allowedIds=new Set(orders.map(order=>order.id));
  for(const id of selected)if(!allowedIds.has(id))selected.delete(id);
  for(const id of noteDrafts.keys())if(!allowedIds.has(id))noteDrafts.delete(id);
  for(const id of expandedNotes)if(!allowedIds.has(id))expandedNotes.delete(id);
  render();
  if(!$('#detail').open||!activeId||(changedIds&&!changedIds.has(activeId)))return;
  if(allowedIds.has(activeId))openDetail(activeId,true);
  else $('#detail').close();
}

function reloadOrders(){
  return enqueueOrderLoad(async()=>{
    orders=await api.loadOrders(currentRole);
    if(viewingDeletedOrders())await readDeletedOrders();
    renderUpdatedOrders();
    markOrdersSynced();
  });
}

function applyOrderChanges({ids,newIds=[]}){
  if(!ids.length)return Promise.resolve();
  return enqueueOrderLoad(async()=>{
    const updates=await api.loadChangedOrders(currentRole,ids);
    const current=new Map(orders.map(order=>[order.id,order]));
    const added=new Set(newIds);
    const incoming=updates.filter(order=>added.has(order.id)&&!current.has(order.id));
    for(const id of ids)current.delete(id);
    for(const order of updates)current.set(order.id,order);
    orders=[...current.values()];
    if(incoming.length){
      for(const order of incoming)highlightedOrders.add(order.id);
      clearTimeout(highlightTimer);
      highlightTimer=setTimeout(()=>{
        highlightedOrders.clear();
        $('#rows').querySelectorAll('.is-new-order').forEach(row=>row.classList.remove('is-new-order'));
      },7000);
      toast('收到 '+incoming.length+' 笔新订单');
    }
    if(viewingDeletedOrders())await readDeletedOrders();
    renderUpdatedOrders(new Set(ids));
    markOrdersSynced();
  });
}

async function readDeletedOrders(){
  try{
    deletedOrders=await api.loadDeletedOrders(currentRole);
    deletedLoadError='';
  }catch(error){
    deletedLoadError=error.message||'读取已删除订单失败，请点刷新重试。';
  }
}

function openDeletedOrders(){
  if(deletedLoading)return;
  deletedLoading=true;
  render();
  void enqueueOrderLoad(readDeletedOrders).finally(()=>{
    deletedLoading=false;
    render();
  });
}

function selectedOrderIds(){
  return orders.filter(order=>selected.has(order.id)).map(order=>order.id);
}

async function saveTrashChange(ids,deleted,save){
  const changedIds=new Set(ids);
  ids.forEach(id=>changingDeletedOrders.add(id));
  render();
  try{
    await save();
    await enqueueOrderLoad(()=>{
      if(deleted)orders=orders.filter(order=>!changedIds.has(order.id));
      else deletedOrders=deletedOrders.filter(order=>!changedIds.has(order.id));
      renderUpdatedOrders(changedIds);
    });
    const success=deleted?'已将 '+ids.length+' 笔订单移入「已删除订单」':'订单已恢复';
    try{
      await applyOrderChanges({ids});
      toast(success);
    }catch{
      toast(success+'，列表同步失败');
    }
  }catch(error){
    toast(error.message||(deleted?'删除失败，请重试':'恢复失败，请重试'));
  }finally{
    ids.forEach(id=>changingDeletedOrders.delete(id));
    render();
  }
}

async function changeOrderDeleted(id,deleted){
  if(!isAdmin()||changingDeletedOrders.has(id))return;
  const current=(deleted?orders:deletedOrders).find(order=>order.id===id);
  if(!current)return;
  if(deleted&&!window.confirm('将订单 '+displayId(current)+' 移入「已删除订单」？之后可以恢复。'))return;
  await saveTrashChange([id],deleted,()=>api.setOrderDeleted(id,deleted));
}

async function deleteSelectedOrders(){
  if(!isAdmin()||viewingDeletedOrders())return;
  const ids=selectedOrderIds();
  if(!ids.length||ids.some(id=>changingDeletedOrders.has(id)))return;
  if(!window.confirm('将已勾选的 '+ids.length+' 笔订单移入「已删除订单」？之后可以恢复。'))return;
  await saveTrashChange(ids,true,()=>api.deleteOrders(ids));
}

async function connectOrderRealtime(role){
  setOrderLiveState('connecting');
  try{
    stopOrderRealtime?.();
    const session=await api.realtimeSession();
    stopOrderRealtime=startOrderRealtime({...session,role,applyChanges:applyOrderChanges,syncOrders:reloadOrders,setStatus:setOrderLiveState});
  }catch{setOrderLiveState('offline');}
}

const countryNames=new Intl.DisplayNames(['zh-CN'],{type:'region',fallback:'none'});
function orderLocation(order){
  const country=String(order.ipCountry??'').trim();
  const city=String(order.ipCity??'').trim();
  const countryName=/^[A-Z]{2}$/i.test(country)
    ?(country.toUpperCase()==='TW'?'台湾':countryNames.of(country.toUpperCase())||country)
    :country;
  return [...new Set([countryName,city].filter(Boolean))].join(' · ');
}

function noteInputFocus(scope){
  const input=document.activeElement;
  if(!input?.dataset.noteInput||input.dataset.noteScope!==scope)return null;
  return {id:input.dataset.noteInput,start:input.selectionStart,end:input.selectionEnd,
    direction:input.selectionDirection,scroll:input.scrollTop};
}

function focusNoteInput(scope,id,position){
  const container=$(scope==='detail'?'#detail-body':'#rows');
  const input=[...container.querySelectorAll('[data-note-input]')].find(field=>field.dataset.noteInput===id);
  if(!input)return;
  input.focus({preventScroll:true});
  if(position){
    input.setSelectionRange(position.start,position.end,position.direction);
    input.scrollTop=position.scroll;
  }else input.setSelectionRange(input.value.length,input.value.length);
}

function notePanel(order,scope='list'){
  const saved=order.notes||'';
  const draft=noteDrafts.get(order.id);
  const id=esc(order.id);
  const textId='order-note-'+scope+'-'+id;
  const expanded=scope==='detail'||expandedNotes.has(order.id);
  const conflict=draft&&!draft.saving&&draft.expected!==saved;
  const editor=draft
    ? '<div class="order-note-editor">'+
      '<textarea data-note-input="'+id+'" data-note-scope="'+scope+'" aria-label="订单备注" maxlength="2000" rows="3" placeholder="例如：收货地址、方便联系的时间" '+(draft.saving?'readonly':'')+'>'+esc(draft.value)+'</textarea>'+
      (conflict?'<div class="order-note-conflict"><strong>当前已保存的备注</strong><p class="order-note-text">'+esc(saved||'暂无备注')+'</p><button type="button" data-note-rebase="'+id+'" data-note-scope="'+scope+'">保留草稿并继续编辑</button></div>':'')+
      (draft.error||conflict?'<p class="order-note-error" role="status">'+esc(conflict?'这笔备注已有更新，请先核对当前内容。':draft.error)+'</p>':'')+
      '<div class="order-note-actions">'+
      '<button type="button" class="primary" data-note-save="'+id+'" data-note-scope="'+scope+'" '+(draft.saving||conflict||draft.value===saved?'disabled':'')+'>'+(draft.saving?'保存中…':'保存备注')+'</button>'+
      '<button type="button" data-note-cancel="'+id+'" data-note-scope="'+scope+'" '+(draft.saving?'disabled':'')+'>取消</button></div></div>'
    : '<p id="'+textId+'" class="order-note-text'+(!expanded?' is-collapsed':'')+(!saved?' is-empty':'')+'" data-note-preview>'+esc(saved||'暂无备注')+'</p>'+
      (saved&&scope==='list'?'<button type="button" class="note-expand" data-note-expand="'+id+'" aria-expanded="'+expanded+'" aria-controls="'+textId+'" '+(expanded?'':'hidden')+'>'+(expanded?'收起':'展开')+'</button>':'');
  return '<section class="order-note" aria-label="订单备注"><div class="order-note-heading"><strong>订单备注</strong>'+
    (draft?'':'<button type="button" class="note-edit" data-note-edit="'+id+'" data-note-scope="'+scope+'">'+(saved?'编辑':'写备注')+'</button>')+
    '</div>'+editor+'</section>';
}

function showExpandableNotes(){
  $('#rows').querySelectorAll('[data-note-expand]').forEach(button=>{
    const preview=document.getElementById(button.getAttribute('aria-controls'));
    button.hidden=button.getAttribute('aria-expanded')==='false'&&(!preview||preview.scrollHeight<=preview.clientHeight+1);
  });
}

function updateNoteUI(id,scope,focus=false){
  render();
  if($('#detail').open&&activeId===id)openDetail(id,true);
  if(focus)focusNoteInput(scope,id);
}

async function saveInlineNote(id,scope){
  const draft=noteDrafts.get(id);
  const order=orders.find(item=>item.id===id);
  if(!draft||!order||draft.saving||draft.expected!==(order.notes||'')||draft.value===(order.notes||''))return;
  const savedValue=draft.value;
  draft.saving=true;
  draft.error='';
  updateNoteUI(id,scope);
  try{
    await api.saveNote(id,savedValue,draft.expected);
  }catch(error){
    draft.saving=false;
    draft.error=error.message;
    if(error.code==='PT409'){
      try{await applyOrderChanges({ids:[id]});}catch{}
    }
    updateNoteUI(id,scope);
    return;
  }
  const current=orders.find(item=>item.id===id);
  if(current)current.notes=savedValue;
  noteDrafts.delete(id);
  updateNoteUI(id,scope);
  try{
    await applyOrderChanges({ids:[id]});
    toast('备注已保存');
  }catch{toast('备注已保存，列表同步失败');}
}

function bindNoteActions(){
  document.addEventListener('input',event=>{
    const input=event.target;
    const id=input.dataset.noteInput;
    const draft=noteDrafts.get(id);
    const saved=orders.find(item=>item.id===id)?.notes||'';
    if(!draft)return;
    draft.value=input.value;
    const save=input.closest('.order-note').querySelector('[data-note-save]');
    save.disabled=draft.saving||draft.expected!==saved||draft.value===saved;
  });
  document.addEventListener('click',event=>{
    const button=event.target.closest('[data-note-edit],[data-note-expand],[data-note-save],[data-note-cancel],[data-note-rebase]');
    if(!button)return;
    const {noteEdit,noteExpand,noteSave,noteCancel,noteRebase,noteScope='list'}=button.dataset;
    const id=noteEdit||noteExpand||noteSave||noteCancel||noteRebase;
    const order=orders.find(item=>item.id===id);
    if(!order)return;
    const draft=noteDrafts.get(id);
    if(noteSave){void saveInlineNote(id,noteScope);return;}
    if(noteEdit)noteDrafts.set(id,{value:order.notes||'',expected:order.notes||'',error:'',saving:false});
    if(noteCancel)noteDrafts.delete(id);
    if(noteRebase&&draft){
      draft.expected=order.notes||'';
      draft.error='';
    }
    if(noteExpand){
      if(expandedNotes.has(id))expandedNotes.delete(id);
      else expandedNotes.add(id);
    }
    updateNoteUI(id,noteScope,Boolean(noteEdit||noteRebase));
  });
  window.addEventListener('resize',showExpandableNotes);
}

function filtered(dateOrders=ordersInSelectedScope()){const q=$('#search').value.trim().toLowerCase();return dateOrders.filter(o=>(listMode==='all'||viewingDeletedOrders()||(listMode==='pending'?['new','contacted'].includes(o.status):o.status==='completed'))&&(!q||[o.name,o.phone,o.id,displayId(o),normalizePhone(o.phone)].some(v=>String(v??'').toLowerCase().includes(q))||(/[0-9]/.test(q)&&normalizePhone(o.phone).includes(normalizePhone(q))))&&(!$('#status').value||o.status===$('#status').value)&&(!$('#source').value||o.source===$('#source').value)&&(!$('#ad-id').value.trim()||String(o.adId||'').toLowerCase().includes($('#ad-id').value.trim().toLowerCase()))&&($('#duplicate').value!=='yes'||o.isDuplicate)&&($('#duplicate').value!=='no'||!o.isDuplicate)).sort((a,b)=>viewingDeletedOrders()?b.deletedAt.localeCompare(a.deletedAt)||a.id.localeCompare(b.id):b.createdAt.localeCompare(a.createdAt));}
function renderOrderRow(order){
  const id=esc(order.id);
  const deleted=Boolean(order.deletedAt);
  if(deleted&&!isAdmin()){
    return `<article class="order-row is-deleted" data-order="${id}">
      <div class="order-summary">
        <div class="order-title"><strong class="short-id">${esc(displayId(order))}</strong>${renderOrderSiteBadge(order)}</div>
        <div class="order-meta">
          <span>${esc(order.product)} × ${esc(order.quantity)}</span>
          <span>金额 <strong>NT$ ${order.price.toLocaleString()}</strong></span>
          <span class="status ${esc(order.status)}">${esc(statuses[order.status])}</span>
        </div>
        <div class="order-date"><span>下单时间 · ${dateKey(order.createdAt)} ${time(order.createdAt)}</span>
          <span>删除时间 · ${dateKey(order.deletedAt)} ${time(order.deletedAt)}</span>
        </div>
      </div>
    </article>`;
  }
  const location=orderLocation(order);
  const busy=changingDeletedOrders.has(order.id)?'disabled':'';
  const reasons=['重粉','电话错误','无法联系','无购买意愿','其他'];
  const duplicateReasons=[...new Set(order.matches.map(match=>match.reason))].join(' / ');
  const statusText=statuses[order.status]+(order.status==='invalid'&&order.invalidReason?' · '+order.invalidReason:'');
  const quickStatuses=['contacted','confirmed','shipped','completed'].map(status=>
    `<button data-status="${status}" data-id="${id}" class="quick-status${order.status===status?' is-current':''}" aria-pressed="${order.status===status}">${statuses[status]}</button>`).join('');
  return `<article class="order-row${deleted?' is-deleted':highlightedOrders.has(order.id)?' is-new-order':''}" data-order="${id}">
    ${deleted?'':`<input class="order-check" type="checkbox" data-select="${id}" aria-label="选择 ${id}" ${selected.has(order.id)?'checked':''} ${isAdmin()?'':'hidden'}>`}
    <div class="order-summary">
      <div class="order-title">
        <span class="short-id">${esc(displayId(order))}</span>${deleted?`<span class="customer">${esc(order.name)}</span>`:`<button class="customer" data-detail="${id}">${esc(order.name)}</button>`}
        <span class="badge ${order.isDuplicate?'dup':'fresh'}" title="${esc(duplicateReasons)}">${order.isDuplicate?'重粉':'新客户'}</span>
        <span class="source-chip">${esc(order.source)}</span><span class="ad-chip">广告 ID：${esc(order.adId||'未记录')}</span>
        ${renderOrderSiteBadge(order)}
      </div>
      <div class="order-meta">
        <span>电话 <strong class="mono">${esc(order.phone)}</strong></span><span>${esc(order.product)} × ${order.quantity}</span>
        <span>金额 <strong>NT$ ${order.price.toLocaleString()}</strong></span><span class="status ${esc(order.status)}">${esc(statusText)}</span>
      </div>
      <div class="order-date"><span>${dateKey(order.createdAt)} ${time(order.createdAt)}</span>
        ${location?`<span class="order-location">IP 地区 · ${esc(location)}</span>`:''}
      </div>
      ${deleted?`<div class="order-date">删除时间 · ${dateKey(order.deletedAt)} ${time(order.deletedAt)}</div>`:notePanel(order)}
    </div>
    <div class="row-actions">
      ${deleted?`<div class="order-trash-actions"><button type="button" class="order-trash-control order-trash-restore" data-restore-order="${id}" ${busy}>恢复订单</button></div>`:`
      <div class="status-actions">${quickStatuses}
        <select class="invalid-reason" data-reason="${id}" aria-label="${id} 无效原因">
          <option value="">无效原因</option>${reasons.map(reason=>`<option ${order.invalidReason===reason?'selected':''}>${reason}</option>`).join('')}
        </select>
        <button data-invalid="${id}" class="quick-status${order.status==='invalid'?' is-current invalid-active':''}">无效</button>
      </div>
      <div class="utility-actions">
        <select class="other-status" data-other-status="${id}" aria-label="${id} 其他状态"><option value="">其他状态</option><option value="new">待联系</option><option value="cancelled">已取消</option></select>
        <button class="copy-order" data-copy="${id}">一键复制</button><button class="detail-button" data-detail="${id}">详情</button>
        ${isAdmin()?`<div class="order-trash-actions"><button type="button" class="order-trash-control" data-trash-order="${id}" ${busy}>删除订单</button></div>`:''}
      </div>`}
    </div>
  </article>`;
}

function render(){
  const from=$('#from').value;
  const to=$('#to').value;
  const trash=viewingDeletedOrders();
  const limited=staffTrash();
  const search=$('#search');
  search.placeholder=limited?'搜索订单编号':'搜索姓名、电话或订单编号';
  search.setAttribute('aria-label',limited?'搜索订单编号':'搜索订单');
  for(const id of ['ad-id','source','duplicate'])$('#'+id).hidden=limited;
  renderOrderSiteFilter();
  const dateOrders=ordersInSelectedScope();
  const all=filtered(dateOrders);
  $('#list-title').firstChild.textContent=(trash?'已删除订单':ordersLabel())+' ';
  $('#stats').hidden=trash;
  $('.export-tools').hidden=trash||!isAdmin();
  if(orderDownloadButton)orderDownloadButton.hidden=trash||!isAdmin();
  const pages=Math.max(1,Math.ceil(all.length/pageSize));
  page=Math.max(1,Math.min(page,pages));
  const rows=all.slice((page-1)*pageSize,page*pageSize);
  const today=dateKey(Date.now());
  const isToday=from===today&&to===today;
  const hasRange=!!(from||to);
  const orderLabel=isToday?'今日订单':hasRange?'区间订单':'全部订单';
  const dateScope=isToday?'今日':hasRange?'所选日期内':'';
  const orderDetail=dateScope+(orderSiteSelect.value?'所选站点的订单':isAdmin()?'收到的全部订单':'分配给我的订单');
  const stats=[
    [orderLabel,dateOrders.length,orderDetail,'▤'],
    ['待联系',dateOrders.filter(order=>order.status==='new').length,'及时联系，把握每次机会','◷'],
    ['首次提交',dateOrders.filter(order=>!order.isDuplicate).length,'独立客户首次下单','↗'],
    ['已确认',dateOrders.filter(order=>order.status==='confirmed').length,'已确认的客户订单','✓'],
    ['已完成',dateOrders.filter(order=>order.status==='completed').length,'订单跟进已完成','✓']
  ];
  $('#nav-total').textContent=orders.length;
  $('#stats').innerHTML=stats.map(([label,total,detail,icon],index)=>
    `<div class="stat ${index===3?'stat-dup':''}"><span class="stat-label">${label}</span><span class="stat-symbol">${icon}</span><b>${String(total).padStart(2,'0')}</b><small>${detail}</small></div>`).join('');
  $('#result-count').textContent=all.length;
  const focus=noteInputFocus('list');
  $('#rows').innerHTML=rows.map(renderOrderRow).join('');
  showExpandableNotes();
  if(focus)focusNoteInput('list',focus.id,focus);
  $('#empty').hidden=!!all.length;
  if(trash&&(deletedLoading||deletedLoadError)){
    $('#empty b').textContent=deletedLoading?'正在读取已删除订单…':'读取已删除订单失败';
    $('#empty p').textContent=deletedLoading?'':'请点「刷新订单」重试。';
    $('#empty-clear').hidden=true;
  }else{
    const hasOrders=listOrders().length>0;
    $('#empty b').textContent=hasOrders?'没有符合条件的订单':trash?'暂无已删除订单':'暂无订单';
    $('#empty p').textContent=hasOrders?'试着调整搜索内容或清除筛选。'
      :trash?(limited?'分配给你的已删除订单会显示在这里。':'移入此分类的订单可在这里恢复。'):isAdmin()?'客户提交订单后将显示在这里。':'分配给你的订单会显示在这里。';
    $('#empty-clear').hidden=!hasOrders;
  }
  $('#page-label').textContent=`共 ${all.length} 笔${all.length?` · 显示 ${(page-1)*pageSize+1}–${Math.min(page*pageSize,all.length)} 笔`:''}`;
  $('#page-number').textContent=`${page} / ${pages}`;
  $('#prev').disabled=page===1;
  $('#next').disabled=page===pages;
  const selectedIds=isAdmin()&&!trash?selectedOrderIds():[];
  $('#selected-label').textContent=selectedIds.length?`已选择 ${selectedIds.length} 笔`:'未勾选时，下载目前筛选结果';
  $('#delete-selected').disabled=!selectedIds.length||selectedIds.some(id=>changingDeletedOrders.has(id));
  $('#select-page').checked=!!rows.length&&rows.every(order=>selected.has(order.id));
  $('#select-page').indeterminate=rows.some(order=>selected.has(order.id))&&!$('#select-page').checked;
}
function clear(){for(const id of ['search','ad-id','status','duplicate','source','order-site','from','to'])$('#'+id).value='';
document.querySelectorAll('[data-days]').forEach(b=>b.classList.toggle('chosen',b.dataset.days==='all'));page=1;listMode=viewingDeletedOrders()?'deleted':'all';
document.querySelectorAll('[data-list]').forEach(b=>b.classList.toggle('active',b.dataset.list===listMode));selected.clear();render();}
function duplicateDetails(order){
  if(!isAdmin())return '';
  const matches=order.matches.map(match=>{
    const previous=orders.find(item=>item.id===match.id);
    return `<div class="match-item"><button data-detail="${esc(match.id)}">${esc(displayId({id:match.id}))} ↗</button>
      · ${esc(match.reason)}重复<p>${esc(previous?.name)} · ${previous?dateKey(previous.createdAt)+' '+time(previous.createdAt):''}</p></div>`;
  }).join('');
  return `<div class="detail-section"><h3>重粉比对${order.matches.length?` · ${order.matches.length} 笔历史纪录`:''}</h3>
    ${matches||'<p class="muted">提交时没有相同姓名或电话的历史订单。</p>'}</div>`;
}

function activityDetails(order){
  if(!isAdmin())return '';
  const logs=order.logs.slice().reverse().map(log=>
    `<div class="log">${esc(log.text)}<br>${dateKey(log.at)} ${time(log.at)}${log.actor?' · '+esc(activityActor(log)):''}</div>`).join('');
  return `<div class="detail-section"><h3>操作纪录</h3>${logs||'<p class="muted">尚无跟进修改纪录。</p>'}</div>`;
}

function openDetail(id,preserve=false){
  const order=orders.find(item=>item.id===id);
  if(!order)return;
  const focus=preserve?noteInputFocus('detail'):null;
  const previousStatus=preserve?$('#detail-status'):null;
  const statusDraft=previousStatus&&previousStatus.value!==previousStatus.dataset.savedStatus?previousStatus.value:null;
  const previousAssignee=preserve?$('#order-assignee'):null;
  const assignmentDraft=previousAssignee&&previousAssignee.value!==previousAssignee.dataset.savedAssignee?previousAssignee.value:null;
  activeId=id;
  $('#detail-body').innerHTML=`
    <div class="dialog-heading"><div><p class="eyebrow">订单信息</p><h2>订单详情</h2></div><button class="icon-button" data-close="detail" aria-label="关闭详情">×</button></div>
    <div class="detail-identity"><span class="avatar">${esc(order.name.slice(0,1))}</span><div><h2>${esc(order.name)}</h2><p>${esc(displayId(order))}</p></div></div>
    <span class="badge ${order.isDuplicate?'dup':'fresh'}">${order.isDuplicate?'重粉订单':'首次提交'}</span>
    <dl>
      <dt>手机号码</dt><dd>${esc(order.phone)} <button class="detail-button" id="copy-phone">复制</button></dd>
      <dt>下单时间</dt><dd>${dateKey(order.createdAt)} ${time(order.createdAt)}</dd>
      <dt>商品</dt><dd>${esc(order.product)} × ${order.quantity}</dd>
      <dt>订单金额</dt><dd>NT$ ${order.price.toLocaleString()}</dd>
      <dt>来源</dt><dd>${esc(order.source)}</dd><dt>广告来源 ID</dt><dd>${esc(order.adId||'未记录')}</dd>
      ${canFilterOrderSite()?`<dt>下单站点</dt><dd>${esc(orderSiteLabel(order))}</dd>`:''}
      <dt>IP 地区</dt><dd>${esc(orderLocation(order)||'未识别')} <a class="geo-credit" href="https://db-ip.com/" target="_blank" rel="noopener noreferrer">DB-IP</a></dd>
      ${isAdmin()?`<dt>下单 IP</dt><dd class="mono">${esc(order.ip||'未记录')}</dd><dt>下单设备</dt><dd>${esc(order.device||'未记录')}</dd>`:''}
    </dl>
    ${assignmentForm(order)}
    ${duplicateDetails(order)}
    <div class="detail-section">${notePanel(order,'detail')}</div>
    <form id="detail-form" class="detail-section">
      <h3>跟进管理</h3><label for="detail-status">订单状态</label>
      <select id="detail-status" aria-label="订单状态" data-saved-status="${esc(order.status)}">${Object.entries(statuses).map(([value,label])=>
        `<option value="${value}" ${value===(statusDraft??order.status)?'selected':''}>${label}</option>`).join('')}</select>
      <button class="primary full">保存状态</button>
    </form>
    ${activityDetails(order)}`;
  bindAssignment(order);
  if(assignmentDraft!==null){
    const assignee=$('#order-assignee');
    if(assignee&&[...assignee.options].some(option=>option.value===assignmentDraft))assignee.value=assignmentDraft;
  }
  if(!$('#detail').open)$('#detail').showModal();
  if(focus)focusNoteInput('detail',id,focus);
  $('#detail-form').onsubmit=event=>{
    event.preventDefault();
    const status=$('#detail-status').value;
    if(status==='invalid'&&!order.invalidReason){toast('请先在订单列表选择无效原因');return;}
    void updateStatus(id,status,status==='invalid'?order.invalidReason:'');
  };
  $('#copy-phone').onclick=async()=>{
    try{await navigator.clipboard.writeText(order.phone);toast('电话已复制');}
    catch{toast('无法存取剪贴板，请手动选择电话复制。');}
  };
}
$('#today').textContent=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Taipei',month:'long',day:'numeric',weekday:'long'}).format(Date.now());Object.entries(statuses).forEach(([v,l])=>$('#status').add(new Option(l,v)));
document.addEventListener('click',e=>{
const trashButton=e.target.closest('[data-trash-order],[data-restore-order]');
if(trashButton){
  const deleted=trashButton.hasAttribute('data-trash-order');
  void changeOrderDeleted(trashButton.dataset.trashOrder||trashButton.dataset.restoreOrder,deleted);
  return;
}
const statusButton=e.target.closest('[data-status]');if(statusButton)updateStatus(statusButton.dataset.id,statusButton.dataset.status);const invalid=e.target.closest('[data-invalid]');if(invalid){const reason=invalid.closest('.order-row').querySelector('[data-reason]').value;if(!reason){toast('请先选择无效原因');return;}updateStatus(invalid.dataset.invalid,'invalid',reason);}const copy=e.target.closest('[data-copy]');if(copy){const o=orders.find(x=>x.id===copy.dataset.copy);copyText(`订单编号：${displayId(o)}\n下单时间：${dateKey(o.createdAt)} ${time(o.createdAt)}\n商品：${o.product} × ${o.quantity}\n订单金额：NT$ ${o.price.toLocaleString()}\n姓名：${o.name}\n电话：${o.phone}`);}const tab=e.target.closest('[data-list]');if(tab){if(tab.dataset.list==='deleted'&&!canViewDeletedOrders())return;listMode=tab.dataset.list;page=1;selected.clear();
document.querySelectorAll('[data-list]').forEach(b=>b.classList.toggle('active',b===tab));
if(viewingDeletedOrders()){clear();openDeletedOrders();}
else {if(listMode==='all')setTodayFilter();render();}}const close=e.target.closest('[data-close]');if(close)$('#'+close.dataset.close).close();const detail=e.target.closest('[data-detail]');if(detail)openDetail(detail.dataset.detail);const nav=e.target.closest('[data-view]');if(nav&&(nav.dataset.view==='orders'||isAdmin())){view=nav.dataset.view;
document.querySelectorAll('[data-view]').forEach(b=>b.classList.toggle('active',b===nav));$('#orders-view').hidden=view==='settings';$('#settings-view').hidden=view!=='settings';$('#crumb').textContent=view==='settings'?'系统设置':ordersLabel();$('#page-title').textContent='订单工作台';$('#list-title').firstChild.textContent=ordersLabel()+' ';listMode='all';clear();if(view==='settings'){siteProtection.open();void loadPixelSettings();refreshStaff().catch(error=>staffFeedback(error.message,true));}else{setTodayFilter();render();}}const quick=e.target.closest('[data-days]');if(quick){const d=quick.dataset.days;const now=new Date();const end=dateKey(now);let start=end;if(d!=='all'){now.setDate(now.getDate()-(d==='1'?1:d==='7'?6:0));start=dateKey(now);}$('#from').value=d==='all'?'':start;$('#to').value=d==='all'?'':d==='1'?start:end;
document.querySelectorAll('[data-days]').forEach(b=>b.classList.toggle('chosen',b===quick));page=1;selected.clear();render();}});
for(const id of ['search','ad-id','status','duplicate','source','order-site','from','to'])$('#'+id).addEventListener(['search','ad-id'].includes(id)?'input':'change',()=>{page=1;selected.clear();if(['from','to'].includes(id))document.querySelectorAll('[data-days]').forEach(b=>b.classList.remove('chosen'));render();});
$('#rows').onchange=e=>{if(e.target.dataset.otherStatus&&e.target.value){updateStatus(e.target.dataset.otherStatus,e.target.value);return;}const id=e.target.dataset.select;if(id){e.target.checked?selected.add(id):selected.delete(id);render();}};$('#select-page').onchange=e=>{filtered().slice((page-1)*pageSize,page*pageSize).forEach(o=>e.target.checked?selected.add(o.id):selected.delete(o.id));render();};$('#page-size').onchange=event=>{
  pageSize=Number(event.target.value);
  page=1;
  render();
};
$('#delete-selected').onclick=deleteSelectedOrders;
$('#prev').onclick=()=>{page--;render();};$('#next').onclick=()=>{page++;render();};$('#clear').onclick=clear;$('#empty-clear').onclick=clear;$('#refresh').onclick=refreshOrdersManually;
if(orderDownloadButton)orderDownloadButton.onclick=()=>{
  if(!isAdmin()||viewingDeletedOrders())return;
  const rows=selected.size?orders.filter(order=>selected.has(order.id)):filtered();
  if(!rows.length){toast('目前没有可下载的订单');return;}
  const link=document.createElement('a');
  const url=URL.createObjectURL(new Blob([csv(rows)],{type:'text/csv;charset=utf-8'}));
  link.href=url;
  link.download=`NK-orders-${dateKey(Date.now())}.csv`;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
  toast(`已下载 ${rows.length} 笔订单`);
};
render();



function setRefreshButton(busy){
  const button=$('#refresh');
  button.disabled=busy;
  button.setAttribute('aria-busy',String(busy));
  $('#order-refresh-label').textContent=busy?'同步中…':'刷新订单';
}

async function refreshOrdersManually(){
  if($('#refresh').disabled)return;
  setRefreshButton(true);
  try{
    await reloadOrders();
    toast(viewingDeletedOrders()&&deletedLoadError?'已删除订单同步失败，请重试':'订单已同步');
  }catch{toast('同步失败，请重试');}
  finally{setRefreshButton(false);}
}

let savingOrder=false;
async function updateStatus(id,status,reason=''){
  if(savingOrder)return;
  const order=orders.find(item=>item.id===id);
  if(!order||!statuses[status])return;
  if(order.status===status&&(order.invalidReason||'')===reason){toast('当前已是此状态');return;}
  savingOrder=true;
  try{
    await api.saveStatus(id,status,reason);
  }catch(error){
    toast(error.message);
    savingOrder=false;
    return;
  }
  const current=orders.find(item=>item.id===id);
  if(current){
    current.status=status;
    current.invalidReason=reason;
    renderUpdatedOrders(new Set([id]));
  }
  try{
    await applyOrderChanges({ids:[id]});
    toast('已保存 '+statuses[status]);
  }catch{toast('状态已保存，列表同步失败');}
  finally{savingOrder=false;}
}
async function copyText(text){try{await navigator.clipboard.writeText(text);toast('客户信息已复制');}catch{toast('复制未成功，请在详情中手动复制。');}}

const pixelPlatforms={facebook:'FB',tiktok:'TikTok'};
const pixelSites={ateliser:'旧站',intaglios:'新站'};
const pixelProducts={emperor:'帝皇鹿精丸',lyw:'龙阳丸'};
const pixelScope=(site,product)=>site+':'+product;
const pixelDrafts=new Map(Object.keys(pixelSites).flatMap(site=>Object.keys(pixelProducts).map(product=>[pixelScope(site,product),{
  value:null,loading:false,saving:false,dirty:false,error:false,feedback:''
}])));
let pixelSite='ateliser';
let pixelProduct='emperor';
const pixelState=()=>pixelDrafts.get(pixelScope(pixelSite,pixelProduct));
const pixelSaving=()=>[...pixelDrafts.values()].some(state=>state.saving);
const selectedPixelScope=(site,product)=>site===pixelSite&&product===pixelProduct;

function checkedPixelConfig(config,site,product){
  if(config?.site!==site||config?.product!==product){
    throw Error('像素设置与所选站点或商品不一致，请重新加载。');
  }
  const value={};
  for(const platform of Object.keys(pixelPlatforms)){
    if(!Array.isArray(config[platform])||config[platform].some(item=>
      !item||typeof item.id!=='string'||typeof item.enabled!=='boolean')){
      throw Error('像素设置返回格式错误。');
    }
    value[platform]=config[platform].map(item=>({id:item.id,enabled:item.enabled}));
  }
  return value;
}

function renderPixelControls(){
  const state=pixelState();
  const saving=pixelSaving();
  const siteSelect=$('#pixel-site');
  if(siteSelect){
    siteSelect.value=pixelSite;
    siteSelect.disabled=saving;
    for(const option of siteSelect.options){
      const dirty=Object.keys(pixelProducts).some(product=>pixelDrafts.get(pixelScope(option.value,product))?.dirty);
      option.textContent=pixelSites[option.value]+(dirty?'（有未保存）':'');
    }
  }
  for(const button of $('#pixel-settings').querySelectorAll('[data-pixel-product]')){
    const product=button.dataset.pixelProduct;
    button.setAttribute('aria-pressed',String(product===pixelProduct));
    button.disabled=saving;
    button.querySelector('[data-pixel-draft]').hidden=!pixelDrafts.get(pixelScope(pixelSite,product)).dirty;
  }
  const scopeLabel=pixelSites[pixelSite]+' · '+pixelProducts[pixelProduct];
  const scopeHint=$('#pixel-scope-hint');
  if(scopeHint)scopeHint.textContent='当前配置：'+scopeLabel;
  $('#pixel-fields').setAttribute('aria-label',scopeLabel+'的像素');
  $('#pixel-fields').disabled=!state.value||state.loading||saving;
  $('#retry-pixel-settings').hidden=Boolean(state.value)||!state.error;
  $('#retry-pixel-settings').disabled=state.loading||saving;
  $('#save-settings').disabled=!state.value||!state.dirty||state.loading||saving;
  $('#save-settings').textContent=state.saving?'保存中…':'保存像素设置';
  const feedback=$('#settings-feedback');
  feedback.textContent=state.feedback;
  feedback.classList.toggle('error',state.error);
}

function renderPixels(){
  const {value,loading}=pixelState();
  for(const [platform,label] of Object.entries(pixelPlatforms)){
    const list=$('#'+platform+'-pixels');
    if(!value?.[platform]?.length){
      const hint=loading?'正在加载…':value?'暂无像素':'像素未加载';
      list.innerHTML=`<div class="pixel-empty">${hint}</div>`;
      continue;
    }
    list.innerHTML=value[platform].map((item,index)=>`
      <div class="pixel-row">
        <div class="pixel-fields">
          <label>像素 ID
            <input data-pixel-platform="${platform}" data-pixel-index="${index}"
              aria-label="${label} 像素 ID ${index+1}" placeholder="输入${label}像素 ID"
              value="${esc(item.id)}" maxlength="100" autocomplete="off">
          </label>
        </div>
        <label class="pixel-toggle">
          <input type="checkbox" data-pixel-toggle="${platform}" data-pixel-index="${index}" ${item.enabled?'checked':''}>启用
        </label>
        <button type="button" data-delete-pixel="${platform}" data-pixel-index="${index}"
          class="delete-pixel" aria-label="删除 ${label} 像素 ${index+1}">删除</button>
      </div>`).join('');
  }
  renderPixelControls();
}

async function loadPixelSettings(product=pixelProduct,site=pixelSite){
  if(!isAdmin())return;
  const state=pixelDrafts.get(pixelScope(site,product));
  if(!state||state.value||state.loading||state.saving)return;
  Object.assign(state,{value:null,dirty:false,loading:true,error:false,feedback:'正在加载像素设置…'});
  if(selectedPixelScope(site,product))renderPixels();
  try{
    const config=await api.loadSettings(product,site);
    Object.assign(state,{value:checkedPixelConfig(config,site,product),dirty:false,feedback:''});
  }catch(error){
    Object.assign(state,{value:null,dirty:false,error:true,feedback:error.message||'无法加载像素设置，请重试。'});
  }finally{
    state.loading=false;
    if(selectedPixelScope(site,product))renderPixels();
  }
}

function pixelSettingsChanged(){
  Object.assign(pixelState(),{dirty:true,error:false,feedback:'有未保存的修改'});
  renderPixelControls();
}

const pixelSettingsPanel=$('#pixel-settings');
pixelSettingsPanel.addEventListener('click',event=>{
  if(!isAdmin())return;
  const button=event.target.closest('button');
  if(!button)return;
  const {pixelProduct:product,addPixel,deletePixel,pixelIndex}=button.dataset;
  if(product&&Object.hasOwn(pixelProducts,product)){
    if(pixelSaving())return;
    pixelProduct=product;
    renderPixels();
    void loadPixelSettings();
    return;
  }
  const state=pixelState();
  if(!state.value||state.loading||pixelSaving())return;
  if(addPixel&&Object.hasOwn(pixelPlatforms,addPixel)){
    state.value[addPixel].push({id:'',enabled:true});
  }else if(deletePixel&&Object.hasOwn(pixelPlatforms,deletePixel)){
    state.value[deletePixel].splice(Number(pixelIndex),1);
  }else return;
  pixelSettingsChanged();
  renderPixels();
  if(addPixel)Array.from($('#'+addPixel+'-pixels').querySelectorAll('[data-pixel-platform]')).at(-1)?.focus();
});

pixelSettingsPanel.addEventListener('input',event=>{
  const {pixelPlatform,pixelIndex}=event.target.dataset;
  const state=pixelState();
  if(!isAdmin()||!Object.hasOwn(pixelPlatforms,pixelPlatform)||!state.value||state.loading||pixelSaving())return;
  const item=state.value[pixelPlatform][Number(pixelIndex)];
  if(!item)return;
  item.id=event.target.value;
  pixelSettingsChanged();
});

pixelSettingsPanel.addEventListener('change',event=>{
  if(event.target===$('#pixel-site')){
    const site=event.target.value;
    if(!isAdmin()||!Object.hasOwn(pixelSites,site)||pixelSaving()){
      event.target.value=pixelSite;
      return;
    }
    pixelSite=site;
    renderPixels();
    void loadPixelSettings();
    return;
  }
  const {pixelToggle,pixelIndex}=event.target.dataset;
  const state=pixelState();
  if(!isAdmin()||!Object.hasOwn(pixelPlatforms,pixelToggle)||!state.value||state.loading||pixelSaving())return;
  const item=state.value[pixelToggle][Number(pixelIndex)];
  if(!item)return;
  item.enabled=event.target.checked;
  pixelSettingsChanged();
});

$('#retry-pixel-settings').onclick=()=>loadPixelSettings();
$('#save-settings').onclick=async()=>{
  const site=pixelSite;
  const product=pixelProduct;
  const state=pixelDrafts.get(pixelScope(site,product));
  if(!isAdmin()||!state.value||!state.dirty||state.loading||pixelSaving())return;
  const saved={};
  for(const [platform,label] of Object.entries(pixelPlatforms)){
    const seen=new Set();
    saved[platform]=[];
    for(const item of state.value[platform]){
      const id=item.id.trim();
      const format=platform==='facebook'?/^\d+$/:/^[A-Za-z0-9]+$/;
      if(!format.test(id)||seen.has(id)){
        state.error=true;
        state.feedback=seen.has(id)?`${label} 像素 ID 重复，请检查。`:`请填写有效的 ${label} 像素 ID，或删除空白配置。`;
        renderPixelControls();
        return;
      }
      seen.add(id);
      saved[platform].push({id,enabled:item.enabled});
    }
  }
  Object.assign(state,{saving:true,error:false,feedback:'正在保存像素设置…'});
  renderPixelControls();
  try{
    await api.saveSettings(saved,product,site);
    const confirmed=checkedPixelConfig(await api.loadSettings(product,site),site,product);
    if(JSON.stringify(confirmed)!==JSON.stringify(saved))throw Error('保存结果与提交内容不一致，请重新核对。');
    Object.assign(state,{value:confirmed,dirty:false,feedback:'像素设置已保存'});
    toast(pixelSites[site]+' · '+pixelProducts[product]+'像素设置已保存');
  }catch(error){
    state.error=true;
    state.feedback=error.message||'保存像素设置失败，请重试。';
  }finally{
    state.saving=false;
    if(selectedPixelScope(site,product))renderPixels();
    else renderPixelControls();
  }
};

async function enterWorkspace(role){
  if(employeeEntry&&role!=='staff')throw Error('此入口供订单处理员工使用。管理员请返回后台首页。');
  currentRole=role;
  document.body.dataset.role=role;
  $('[data-view="settings"]').hidden=!isAdmin();
  const deletedTab=$('[data-list="deleted"]');
  if(deletedTab)deletedTab.hidden=!canViewDeletedOrders();
  $('#role-avatar').textContent=isAdmin()?'管':'员';
  $('#role-label').textContent=isAdmin()?'管理员':'订单处理';
  $('#orders-nav-label').textContent=ordersLabel();
  $('#crumb').textContent=ordersLabel();
  $('#list-title').firstChild.textContent=ordersLabel()+' ';
  $('[data-list="all"]').textContent=ordersLabel();
  if(isAdmin()){
    staffAccounts=await api.loadStaff();
    renderStaff();
  }
  setTodayFilter();
  await reloadOrders();
  document.body.classList.remove('locked');
  $('#auth-panel').hidden=true;
  void connectOrderRealtime(role);
}
$('#login-form').onsubmit=async e=>{e.preventDefault();$('#send-login').disabled=true;try{await api.passwordLogin($('#login-email').value.trim(),$('#login-password').value);$('#login-password').value='';const role=await api.restoreLogin();if(role)await enterWorkspace(role);}catch(error){$('#login-message').textContent=error.message;}finally{$('#send-login').disabled=false;}};
bindNoteActions();
$('#logout').onclick=async()=>{
  stopOrderRealtime?.();
  try{await api.signOut();}
  finally{location.reload();}
};
(async()=>{if(!api.configured()){$('#login-message').textContent='后台已部署，数据库正在初始化，完成后即可登录。';$('#send-login').disabled=true;return;}try{const role=await api.restoreLogin();if(role)await enterWorkspace(role);else $('#login-message').textContent=employeeEntry?'请使用已启用的员工账号登录。':'请使用已授权的后台账号登录。';}catch(error){$('#login-message').textContent=error.message;}})();
