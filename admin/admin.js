import { projectQuoteWithSupplements, projectReceivedAmount, projectArticleItems, projectUnitCount, supplementOrders } from './project-supplements.js?v=20261218-supplements1';
import { setupInvoiceBatch } from './invoice-batch.js?v=20261206-invoice-batch1';
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

import { setupCrmWorkspace } from './crm-workspace.js?v=20261205-stripe-notifications1';

import { prepareGalleryPhoto } from './gallery-photo.js';
import { setupPromotions } from './promotions-workspace.js?v=20261130-codes1';
import { setupReviews } from './reviews-workspace.js?v=20261218-review-photos1';
import { setupInvoicing, setupInvoiceTest } from './invoicing.js?v=20261128-download';

const config = window.LOVE_COMMERCE_CONFIG || {};
const loginCard = document.getElementById('login-card');
const mfaCard = document.getElementById('mfa-card');
const authShell = document.getElementById('auth-shell');
const app = document.getElementById('admin-app');
const drawer = document.getElementById('detail-drawer');
let unifiedEditorController = null;
const backdrop = document.getElementById('drawer-backdrop');
let currentView = 'orders';

// Modo de privacidade visual apenas para os totais das duas listas.
const orderPrivacyWorkspace=document.getElementById('admin-orders-workspace');
const orderPrivacyButton=document.getElementById('order-values-toggle');
function setOrderValuesVisible(visible){
  orderPrivacyWorkspace.classList.toggle('order-values-hidden',!visible);
  orderPrivacyButton.setAttribute('aria-pressed',String(visible));
  const label=visible?'Ocultar totais':'Mostrar totais';
  orderPrivacyButton.title=label;
  orderPrivacyButton.setAttribute('aria-label',label);
}
orderPrivacyButton.addEventListener('click',()=>setOrderValuesVisible(orderPrivacyWorkspace.classList.contains('order-values-hidden')));
setOrderValuesVisible(false);
function privateOrderMoney(cents,currency='eur'){
  return '<span class="order-private-money"><span class="order-money-actual">'+esc(money(cents,currency))+'</span><span class="order-money-mask" aria-label="Valor oculto">•••• €</span></span>';
}

let searchTerm = '';
let statusFilter = '';
let channelFilter = '';
let testFilter = 'real';
const selectedTestOrders = new Set();
const selectedDraftOrders = new Set();
const ORDER_LABELS = {draft:'Rascunho',awaiting_payment:'A aguardar pagamento',confirmed:'Confirmada',review:'Em análise',awaiting_details:'A aguardar detalhes',production:'Em produção',ready_to_ship:'Pronta para enviar',shipped:'Enviada',completed:'Concluída',cancelled:'Cancelada'};
const QUOTE_LABELS = {draft:'Rascunho',sent:'Enviado',approved:'Aprovado',paid:'Pago',expired:'Expirado',cancelled:'Cancelado'};
const PROJECT_FULFILLMENT_STATES = ['draft','confirmed','review','awaiting_details','production','ready_to_ship','shipped','completed','cancelled'];
const PROJECT_LABELS = {draft:'Rascunho',submitted:'Recebido',in_review:'Em análise',awaiting_details:'A aguardar detalhes',quoted:'Orçamentado',approved:'Aprovado',payment_pending:'A aguardar pagamento',paid:'Pago',production:'Em produção',completed:'Concluído',declined:'Recusado',archived:'Arquivado'};
function updateStatusOptions() {
  const labels = currentView === 'orders' ? ORDER_LABELS : Object.fromEntries(PROJECT_FULFILLMENT_STATES.map(value => [value, ORDER_LABELS[value]]));
  const select = document.getElementById('admin-status');
  select.innerHTML = '<option value="">Todos os estados</option>' + Object.entries(labels).map(([value,label]) => `<option value="${value}">${label}</option>`).join('');
  select.value = statusFilter;
}
document.getElementById('admin-status').addEventListener('change', event => { statusFilter = event.target.value; renderFilteredRows(); });
document.getElementById('admin-channel').addEventListener('change', event => { channelFilter = event.target.value; renderFilteredRows(); });
document.getElementById('admin-tests').addEventListener('change', event => { testFilter = event.target.value; loadView(); });
let currentRows = [];
function filterRows(rows) {
  const q = searchTerm.trim().toLocaleLowerCase('pt-PT');
  return rows.filter(row => (!reviewFilter || reviewState(row) === reviewFilter) && (currentView !== 'orders' || ((testFilter === 'all' || Boolean(row.is_test) === (testFilter === 'test')) && (!channelFilter || row.sales_channel === channelFilter))) && (!statusFilter || (currentView === 'orders' ? row.order_status : row.fulfillment_status) === statusFilter) && (!q || [row.order_number,row.project_number,row.customer_name,row.customer_email,row.customer_phone,row.customer_nif,row.nif,row.sales_channel,row.order_status,row.fulfillment_status,row.payment_status,row.delivery_tracking_code,row.project_type].some(value => String(value || '').toLocaleLowerCase('pt-PT').includes(q))));
}
document.getElementById('crm-global-search').addEventListener('input', event => { searchTerm = event.target.value; renderFilteredRows(); });
function renderFilteredRows() { if (currentView === 'orders') renderOrderRows(currentRows); else renderProjectRows(currentRows); }


/* Avaliações por encomenda: a API administrativa valida conclusão e unicidade. */
let linkedReviewRows = [], linkedReviewsAvailable = false;
const reviewLinksThisSession = new Map();
let reviewFilter = '';
const reviewFilterLabel = document.createElement('label');
reviewFilterLabel.textContent = 'Avaliação';
reviewFilterLabel.innerHTML += '<select id="admin-review-filter"><option value="">Todas</option><option value="request">Avaliações por solicitar</option><option value="generated">Link gerado, por enviar</option><option value="sent">Convite enviado</option><option value="received">Avaliação recebida</option></select>';
document.getElementById('admin-status').closest('label').after(reviewFilterLabel);
document.getElementById('admin-review-filter').addEventListener('change',e=>{reviewFilter=e.target.value;renderFilteredRows();});
async function linkedReviewApi(action,extra={}) {
  const {data:{session}}=await supabase.auth.getSession();
  if(!session) throw Error('A sessão terminou. Volta a entrar no CRM.');
  const res=await fetch(config.supabaseUrl+'/functions/v1/customer-reviews',{
    method:'POST',headers:{'Content-Type':'application/json',apikey:config.supabaseAnonKey,Authorization:'Bearer '+session.access_token},
    body:JSON.stringify({action,...extra})
  });
  const result=await res.json().catch(()=>({}));
  if(!res.ok) throw Error(result.message||'Não foi possível concluir a operação.');
  return result;
}
async function refreshLinkedReviews(){
  try{
    const response=await linkedReviewApi('list');
    linkedReviewRows=Array.isArray(response.data)?response.data:[];
    linkedReviewsAvailable=linkedReviewRows.length<250;
  }catch(error){linkedReviewsAvailable=false;console.warn('Estado das avaliações indisponível:',error);}
}
function associatedReview(row){
  const isProject=!!row.project_number&&!row.manual_personalized&&!row.order_number;
  const projectId=isProject?row.id:row.project_request_id;
  const orderIds=isProject?(row.orders||[]).map(o=>o.id).filter(Boolean):[row.id];
  const match=linkedReviewRows.find(r=>(r.order_id&&orderIds.includes(r.order_id))||(projectId&&r.project_request_id===projectId));
  return match?.parent_invitation_id?linkedReviewRows.find(r=>r.id===match.parent_invitation_id)||match:match;
}
function linkedReviewGroup(invite){
  if(!invite)return [];
  const rootId=invite.parent_invitation_id||invite.id;
  return linkedReviewRows.filter(r=>r.id===rootId||r.parent_invitation_id===rootId);
}
function hasReviewResponse(invite){
  return Array.isArray(invite?.customer_reviews)?invite.customer_reviews.length>0:!!invite?.customer_reviews;
}
function completedForReview(row){
  return !row.is_test&&(row.order_status||row.fulfillment_status)==='completed';
}
function reviewState(row){
  if(!completedForReview(row))return '';
  const invite=associatedReview(row);
  if(!invite)return linkedReviewsAvailable?'request':'unknown';
  const group=linkedReviewGroup(invite);
  return group.length&&group.every(hasReviewResponse)?'received':invite.sent_at||group.some(hasReviewResponse)?'sent':'generated';
}
const reviewStateLabels={request:'Avaliação por solicitar',generated:'Link gerado · por enviar',sent:'Convite enviado',received:'Avaliação recebida',unknown:'Avaliação por confirmar'};
function reviewStatusHtml(row){
  const state=reviewState(row);
  if(!state)return '—';
  const color=state==='request'?'#e8b52d':state==='unknown'?'#9c949a':'#30965b';
  const label=reviewStateLabels[state];
  return '<span role="img" aria-label="'+esc(label)+'" title="'+esc(label)+'" style="display:inline-block;width:11px;height:11px;border-radius:50%;background:'+color+';vertical-align:middle"></span>';
}
function projectListPaymentAmounts(row){
  if(row.manual_personalized)return paymentAmounts(row);
  const linked=[...(row.orders||[])].sort((a,b)=>Date.parse(b.created_at||0)-Date.parse(a.created_at||0));
  const order=linked.find(o=>['paid','partially_refunded','refunded'].includes(o.payment_status));
  if(order){
    if(['partially_refunded','refunded'].includes(order.payment_status))return {feeAmount:null,netAmount:null};
    return paymentAmounts(order);
  }
  // An unlinked project has a recorded receipt but no payment fee/net metadata.
  return {feeAmount:null,netAmount:null};
}
function reviewPanelHtml(row){
  return completedForReview(row)?'<div class="detail-section" id="linked-review-panel"><h3>Avaliação da encomenda</h3><p>A carregar estado…</p></div>':'';
}
function reviewMessage(name,url,template='recent'){
  const first=String(name||'').trim().split(/\s+/)[0];
  const greeting=(first?'Olá, '+first+'!':'Olá!')+' 🥰';
  const body=template==='older'?"Já passou algum tempinho desde a sua encomenda, mas adoraria saber se gostou e como foi a sua experiência com a Love Essences. 🤍\n\nSe tiver um minutinho, pode deixar a sua avaliação aqui:":"Espero que esteja tudo bem consigo e que tenha gostado da sua encomenda tanto quanto eu gostei de a preparar!\n\nGostava muito de saber como foi a sua experiência com a Love Essences. Se tiver um minutinho para partilhar a sua opinião, ficaria de coração cheio! 🤍";
  const closing=template==='older'?'Muito obrigada, mais uma vez, pela confiança no meu trabalho! ✨':'Muito obrigada, mais uma vez, pelo carinho e pela confiança no meu trabalho. ✨';
  return [greeting,body,url,closing].join('\n\n');
}
async function bindLinkedReview(row,kind){
  const panel=document.getElementById('linked-review-panel');
  if(!panel)return;
  await refreshLinkedReviews();
  if(!panel.isConnected)return;
  let selectedTemplate='recent';
  const render=()=>{
    if(!panel.isConnected)return;
    const invite=associatedReview(row), state=reviewState(row);
    const url=invite&&reviewLinksThisSession.get(invite.id);
    panel.innerHTML='<h3>Avaliação da encomenda</h3><p><strong>'+esc(reviewStateLabels[state]||'Estado por confirmar')+'</strong></p><p class="error" data-review-error role="alert"></p>';
    const feedback=panel.querySelector('[data-review-error]');
    const add=(label,fn)=>{const b=document.createElement('button');b.type='button';b.className='secondary';b.textContent=label;b.style.marginRight='.4rem';b.style.marginTop='.4rem';b.onclick=async()=>{b.disabled=true;feedback.textContent='';try{await fn(b);}catch(e){if(feedback.isConnected)feedback.textContent=e.message||'Não foi possível concluir a operação.';}finally{if(b.isConnected)b.disabled=false;}};panel.append(b);return b;};
    if(state==='unknown'){add('Atualizar estado',async()=>{await refreshLinkedReviews();render();});return;}
    if(invite)add('Editar convite / adicionar artigos',async()=>{document.querySelector('.tabs button[data-view="reviews"]').click();await reviewsWorkspace.openInvitation(invite.parent_invitation_id||invite.id);});
    if(state==='received')return;
    if(!invite){
      const possible=linkedReviewRows.some(r=>!r.parent_invitation_id&&!r.order_id&&!r.project_request_id&&row.customer_name&&String(r.customer_name||'').trim().toLowerCase()===String(row.customer_name).trim().toLowerCase());
      if(possible){const note=document.createElement('p');note.textContent='Já existe um convite manual com este nome. Confirma na área de avaliações antes de criar outro.';panel.append(note);}
      const name=document.createElement('input');name.placeholder='Nome da cliente';name.maxLength=100;name.value=row.customer_name||'';name.setAttribute('aria-label','Nome da cliente');name.required=true;
      if(!row.customer_name)panel.append(name);
      const channel=document.createElement('select');channel.setAttribute('aria-label','Canal de envio');
      for(const [v,l] of [['instagram','Instagram'],['whatsapp','WhatsApp'],['website','Site'],['other','Outro']]){const opt=document.createElement('option');opt.value=v;opt.textContent=l;channel.append(opt);}
      channel.value=['instagram','whatsapp','website','other'].includes(row.sales_channel)?row.sales_channel:'instagram';
      panel.append(channel);
      add('Gerar link de avaliação',async()=>{
        if(possible&&!window.confirm('Existe um convite manual com este nome. Confirmas que é para uma encomenda diferente?'))return;
        if(!name.value.trim())throw Error('Indica o nome da cliente.');
        const response=await linkedReviewApi('create',{customerName:name.value.trim(),channel:channel.value,...(kind==='project'?{projectRequestId:row.id}:{orderId:row.id})});
        reviewLinksThisSession.set(response.id,response.url);
        await refreshLinkedReviews();render();renderFilteredRows();
      });
      return;
    }
    if(url){
      const link=document.createElement('p');link.className='reviews-link';link.textContent=url;link.style.overflowWrap='anywhere';panel.append(link);
      const copy=async(value,b)=>{try{await navigator.clipboard.writeText(value);b.textContent='Copiado!';}catch{window.prompt('Copia o texto:',value);}};
      add('Copiar link',b=>copy(url,b));
      const templateLabel=document.createElement('label');templateLabel.textContent='Mensagem de avaliação';templateLabel.style.display='block';templateLabel.style.marginTop='.75rem';
      const templateSelect=document.createElement('select');templateSelect.setAttribute('aria-label','Mensagem de avaliação');
      for(const [v,l] of [['recent','Encomenda recente'],['older','Encomenda antiga']]){const opt=document.createElement('option');opt.value=v;opt.textContent=l;templateSelect.append(opt);}
      templateSelect.value=selectedTemplate;templateLabel.append(templateSelect);panel.append(templateLabel);
      const preview=document.createElement('textarea');preview.readOnly=true;preview.rows=10;preview.style.width='100%';preview.setAttribute('aria-label','Pré-visualização da mensagem de avaliação');panel.append(preview);
      const message=()=>reviewMessage(invite.customer_name||row.customer_name,url,selectedTemplate);
      add('Copiar mensagem',b=>copy(message(),b));
      const wa=document.createElement('a');wa.className='secondary';wa.target='_blank';wa.rel='noopener noreferrer';
      let phone=String(row.customer_phone||'').replace(/\D/g,'');if(phone.length===9)phone='351'+phone;else if(phone.startsWith('00'))phone=phone.slice(2);
      const updateMessage=()=>{preview.value=message();wa.href='https://wa.me/'+(phone.length>=10&&phone.length<=15?phone:'')+'?text='+encodeURIComponent(message());};
      templateSelect.addEventListener('change',()=>{selectedTemplate=templateSelect.value;updateMessage();});updateMessage();
      wa.textContent='Abrir WhatsApp';wa.style.display='inline-block';wa.style.margin='.4rem';panel.append(wa);
      if(!invite.sent_at&&!linkedReviewGroup(invite).some(hasReviewResponse)){
        const recipient=String(row.customer_email||'').trim();
        if(recipient){
          add('Enviar email',async()=>{
            if(!window.confirm('Enviar a mensagem de avaliação para '+recipient+'?'))return;
            const token=new URL(url).searchParams.get('convite');
            if(!token)throw Error('O link de avaliação é inválido.');
            await linkedReviewApi('send_email',{invitationId:invite.id,token,template:selectedTemplate,recipient});
            // Only mark sent following successful confirmation by the server.
            invite.sent_at=new Date().toISOString();
            await refreshLinkedReviews();render();renderFilteredRows();
            if(panel.isConnected){const note=document.createElement('p');note.setAttribute('role','status');note.textContent='Email enviado com sucesso!';panel.append(note);}
          });
        }else{
          const note=document.createElement('p');note.textContent='Para enviar por email, adiciona primeiro o endereço da cliente à encomenda.';panel.append(note);
        }
      }
    }else{
      const note=document.createElement('p');note.textContent='O link foi apresentado no momento da criação e não fica guardado em texto simples. Consulta a mensagem original, se já o copiaste.';panel.append(note);
    }
    if(!invite.sent_at)add('Marcar convite como enviado',async()=>{await linkedReviewApi('mark_sent',{invitationId:invite.id});await refreshLinkedReviews();render();renderFilteredRows();});
  };
  render();
}

let pendingFactorId = null;
let pendingChallengeId = null;

if (!config.enabled || !config.supabaseUrl || !config.supabaseAnonKey) {
  document.getElementById('login-error').textContent = 'Configura primeiro o projeto Supabase de desenvolvimento em commerce-config.js.';
  document.querySelector('#login-form button').disabled = true;
}

const supabase = createClient(config.supabaseUrl || 'https://invalid.supabase.co', config.supabaseAnonKey || 'invalid', { auth: { persistSession: true, autoRefreshToken: true } });

/* Recuperar a autenticação logo no arranque. A área administrativa tem
   vários módulos opcionais e um erro num deles não deve impedir a sessão. */
let sessionBootPromise = null;
function restoreAdminSession() {
  if (sessionBootPromise) return sessionBootPromise;
  sessionBootPromise = (async () => {
    const loginError = document.getElementById('login-error');
    try {
      const { data, error } = await supabase.auth.getSession();
      if (error) throw error;
      if (data?.session) await ensureMfa();
    } catch (error) {
      console.error('Não foi possível restaurar a sessão administrativa:', error);
      loginError.textContent = 'Não foi possível recuperar a sessão. Atualiza a página; se continuar, entra novamente.';
    }
  })();
  return sessionBootPromise;
}
// A recuperação é acionada após a instalação de todos os eventos do CRM.

// Inicializar de imediato o acesso à alteração de palavra-passe, sem depender do carregamento das encomendas.
document.getElementById('password-settings-button')?.addEventListener('click', () => {
  const dialog = document.getElementById('password-modal');
  const form = document.getElementById('password-form');
  const feedback = document.getElementById('password-feedback');
  if (!dialog || !form || !feedback) return;
  form.reset();
  feedback.textContent = '';
  feedback.classList.remove('is-success');
  dialog.hidden = false;
  form.elements.newPassword.focus();
});

function money(cents, currency = 'eur') { return new Intl.NumberFormat('pt-PT', { style: 'currency', currency: currency.toUpperCase() }).format((Number(cents) || 0) / 100); }
// Encomendas manuais não têm registo Stripe: quando estão pagas e não há taxas,
// o líquido recebido corresponde ao total da encomenda. Nunca assumir que
// um pagamento Stripe sem dados de taxas tem o mesmo líquido que o bruto.
function paymentAmounts(order) {
  const payment = order.payments?.[0] || {};
  const manualPaid = order.payment_provider === 'manual' && order.payment_status === 'paid';
  const manualPartial = order.payment_provider === 'manual' && order.payment_status === 'unpaid' && Number(order.manual_received_amount || 0) > 0;
  return {
    payment,
    grossAmount: payment.gross_amount ?? order.total_amount,
    feeAmount: payment.processing_fee_amount ?? (manualPaid || manualPartial ? 0 : null),
    netAmount: payment.net_amount ?? (manualPaid ? order.total_amount : manualPartial ? order.manual_received_amount : null)
  };
}
function isNewOrder(order) { return !order.admin_seen_at && order.order_status !== 'completed'; }
function isDeletableDraft(order) {
  return !order.is_test && order.order_status === 'draft' && order.payment_status === 'unpaid' && !order.paid_at && !Number(order.manual_received_amount || 0);
}
function isNewProject(project) { return !project.admin_seen_at && project.fulfillment_status !== 'completed'; }
function projectPaymentStage(project) {
  const quote = projectQuoteWithSupplements(project);
  if (!quote) return 'no_quote';
  const total = Number(quote.total_amount || 0);
  const received = projectReceivedAmount(project);
  if (total === 0) return 'no_quote';
  if (received >= total) return 'paid';
  if (received === 0) return 'unpaid';
  if (Math.abs(received * 2 - total) <= 1) return 'half_paid';
  return 'partially_paid';
}
function projectPaymentBadge(project) {
  const stage = projectPaymentStage(project);
  return stage === 'no_quote'
    ? '<span class="badge no_quote">Sem orçamento</span>'
    : badge(stage);
}
function orderReceivedAmount(order) {
  return order.payment_provider === 'manual'
    ? (order.payment_status === 'paid' ? Number(order.total_amount || 0) : Number(order.manual_received_amount || 0))
    : (order.payment_status === 'paid' ? Number(order.payments?.[0]?.gross_amount ?? order.total_amount) : 0);
}
function orderPaymentStage(order) {
  if (order.payment_provider === 'manual' && order.payment_status === 'unpaid') {
    const received = Number(order.manual_received_amount || 0);
    const total = Number(order.total_amount || 0);
    if (received > 0 && received < total) return Math.abs(received * 2 - total) <= 1 ? 'half_paid' : 'partially_paid';
  }
  return order.payment_status;
}
function orderPaymentBadge(order) {
  return badge(orderPaymentStage(order));
}
function paymentStatusDot(row, project=false) {
  const state=project && !row.manual_personalized ? projectPaymentStage(row) : orderPaymentStage(row);
  const labels={paid:'Pago',unpaid:'Por pagar',half_paid:'50% pago',partially_paid:'Pago parcialmente',deposit_paid:'Sinal recebido',no_quote:'Sem orçamento',processing:'Pagamento em processamento',failed:'Pagamento falhado',cancelled:'Pagamento cancelado',refunded:'Reembolsado',partially_refunded:'Parcialmente reembolsado'};
  const partial=['half_paid','partially_paid','deposit_paid'].includes(state);
  const color=state==='paid'?'#30965b':partial?'#e8b52d':['unpaid','failed'].includes(state)?'#d34b55':'#9c949a';
  const label=labels[state]||'Estado do pagamento por confirmar';
  const description=row.payment_needs_confirmation ? label+' · Valor anterior por confirmar' : label;
  if(state==='no_quote')return '<span title="'+esc(description)+'" aria-label="'+esc(description)+'">—</span>';
  return '<span role="img" aria-label="'+esc(description)+'" title="'+esc(description)+'" style="display:inline-block;width:11px;height:11px;border-radius:50%;background:'+color+';vertical-align:middle"></span>';
}
function date(value) { return value ? new Intl.DateTimeFormat('pt-PT', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value)) : '—'; }
function esc(value) { return String(value == null ? '' : value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char])); }
function badge(value) { const labels = {...ORDER_LABELS,...PROJECT_LABELS,...QUOTE_LABELS,unpaid:'Por pagar',partially_paid:'Pagamento parcial',half_paid:'50% pago',deposit_paid:'Sinal recebido'}; return `<span class="badge ${esc(value)}">${esc(labels[value] || String(value || '').replaceAll('_', ' '))}</span>`; }

const CTT_TRACKING_PAGE = 'https://www.ctt.pt/feapl_2/app/open/objectSearch/objectSearch.jspx';
function cttTrackingUrl(code) {
  return CTT_TRACKING_PAGE + '?objects=' + encodeURIComponent(String(code || '').trim()) + '&request_locale=pt';
}
function deliverySummary(record) {
  if (record.delivery_method === 'ctt') {
    return '<span class="badge delivery-ctt">CTT</span>';
  }
  if (record.delivery_method === 'hand_delivery') {
    return '<span class="badge delivery-hand">Em mãos</span>';
  }
  return '—';
}
function localDeliveryDateInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const pad = n => String(n).padStart(2,'0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function normalizedShippingAddress(shipping) {
  const address = shipping?.address || shipping || {};
  const clean = value => String(value || '').trim() || null;
  const result = {name:clean(shipping?.name),address:{
    line1:clean(address.line1),line2:clean(address.line2),
    postal_code:clean(address.postal_code),city:clean(address.city),
    state:clean(address.state),country:clean(address.country)?.toUpperCase() || 'PT'
  }};
  return result.name || Object.entries(result.address).some(([key,value]) => key !== 'country' && value) ? result : null;
}
function shippingAddressFrom(form) {
  return normalizedShippingAddress({name:form.elements.shippingName.value,address:{
    line1:form.elements.shippingLine1.value,line2:form.elements.shippingLine2.value,
    postal_code:form.elements.shippingPostalCode.value,city:form.elements.shippingCity.value,
    state:form.elements.shippingState.value,country:form.elements.shippingCountry.value
  }});
}
function shippingAddressFieldsHtml(record = {}) {
  const shipping = record.shipping_address || {};
  const address = shipping.address || shipping;
  const country = String(address.country || 'PT').toUpperCase();
  const countries = new Set(('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW').split(' '));
  countries.add(country);
  const names = new Intl.DisplayNames(['pt-PT'], {type:'region'});
  const countryName = code => { try { return names.of(code) || code; } catch { return code; } };
  const options = [...countries].sort((a,b) => a === 'PT' ? -1 : b === 'PT' ? 1 : countryName(a).localeCompare(countryName(b),'pt-PT'));
  return `<fieldset class="shipping-address-fields"><legend>Morada de entrega (opcional)</legend>
    <div class="shipping-address-grid">
      <label class="shipping-address-wide">Destinatário<input name="shippingName" maxlength="160" autocomplete="shipping name" placeholder="Se for diferente do nome da cliente" value="${esc(shipping.name || '')}"></label>
      <label class="shipping-address-wide">Morada<input name="shippingLine1" maxlength="250" autocomplete="shipping address-line1" placeholder="Rua e número da porta" value="${esc(address.line1 || '')}"></label>
      <label class="shipping-address-wide">Complemento da morada<input name="shippingLine2" maxlength="250" autocomplete="shipping address-line2" placeholder="Andar, fração ou outros detalhes" value="${esc(address.line2 || '')}"></label>
      <label>Código postal<input name="shippingPostalCode" maxlength="32" autocomplete="shipping postal-code" placeholder="Ex.: 2635-123" value="${esc(address.postal_code || '')}"></label>
      <label>Localidade<input name="shippingCity" maxlength="120" autocomplete="shipping address-level2" value="${esc(address.city || '')}"></label>
      <label>Distrito / região<input name="shippingState" maxlength="120" autocomplete="shipping address-level1" value="${esc(address.state || '')}"></label>
      <label>País<select name="shippingCountry" autocomplete="shipping country">${options.map(code => `<option value="${esc(code)}" ${code === country ? 'selected' : ''}>${esc(countryName(code))}</option>`).join('')}</select></label>
    </div>
  </fieldset>`;
}
function deliveryAddressHtml(record) {
  const shipping = record.shipping_address;
  const address = shipping?.address || shipping;
  const empty = '<div class="delivery-address"><strong>Morada de entrega</strong><p>Por preencher</p></div>';
  if (!address || typeof address !== 'object') return empty;
  const street = [address.line1, address.line2].filter(Boolean).map(value => String(value).trim()).filter(Boolean);
  const location = [address.postal_code, address.city].filter(Boolean).map(value => String(value).trim()).join(' ');
  const region = address.state && String(address.state).trim().toLowerCase() !== String(address.city || '').trim().toLowerCase() ? String(address.state).trim() : '';
  const country = address.country === 'PT' ? 'Portugal' : (address.country || '');
  const lines = [...street, location, region, country].filter(Boolean);
  if (!lines.length) return empty;
  const recipient = shipping?.name && shipping.name !== record.customer_name
    ? `<p><strong>Destinatário</strong> ${esc(shipping.name)}</p>` : '';
  return `<div class="delivery-address"><strong>Morada de entrega</strong>${recipient}<p>${lines.map(esc).join('<br>')}</p></div>`;
}
function deliveryReadOnlyDetails(record) {
  const parts = [];
  if (record.delivery_method === 'ctt' && record.delivery_tracking_code) {
    parts.push('<p><strong>Código CTT</strong> <span class="delivery-code">' + esc(record.delivery_tracking_code) + '</span> · <a href="' + esc(cttTrackingUrl(record.delivery_tracking_code)) + '" target="_blank" rel="noopener noreferrer">Ver nos CTT</a></p>');
    const cttLabels = {info_received:'Etiqueta criada',in_transit:'Em trânsito',out_for_delivery:'Em distribuição',available_for_pickup:'Disponível para levantamento',delivered:'Entregue',failed_attempt:'Tentativa de entrega falhada',exception:'Ocorrência na entrega',expired:'Rastreio expirado'};
    if (record.delivery_tracking_status) {
      parts.push('<p><strong>Estado CTT</strong> ' + esc(cttLabels[record.delivery_tracking_status] || record.delivery_tracking_status) +
        (record.delivery_tracking_updated_at ? ' · atualizado a ' + esc(date(record.delivery_tracking_updated_at)) : '') + '</p>');
    } else {
      parts.push('<p><strong>Estado CTT</strong> Sem estado confirmado. Consulta o rastreio em «Ver nos CTT».</p>');
    }
    if (record.delivery_confirmed_at) parts.push('<p><strong>Entregue em</strong> ' + esc(date(record.delivery_confirmed_at)) + '</p>');
  }
  if (record.delivery_method === 'hand_delivery') {
    if (record.delivery_meeting_place) parts.push('<p><strong>Local combinado</strong> ' + esc(record.delivery_meeting_place) + '</p>');
    if (record.delivery_meeting_at) {
      const d = new Date(record.delivery_meeting_at);
      if (Number.isFinite(d.getTime())) parts.push('<p><strong>Data combinada</strong> ' + esc(d.toLocaleString('pt-PT', {dateStyle:'medium',timeStyle:'short'})) + '</p>');
    }
  }
  if (record.delivery_notes) parts.push('<p><strong>Notas da entrega</strong> ' + esc(record.delivery_notes) + '</p>');
  return parts.length ? '<div class="delivery-readonly-details">' + parts.join('') + '</div>' : '';
}
function deliveryFormHtml(record) {
  const method = record.delivery_method || '';
  const tracking = String(record.delivery_tracking_code || '');
  return `<div class="detail-section delivery-section">
    <h3>Entrega</h3>
    <p class="order-current-status">${deliverySummary(record)}</p>
    ${method !== 'hand_delivery' ? deliveryAddressHtml(record) : ''}
    ${deliveryReadOnlyDetails(record)}
    <form id="admin-delivery-form" class="order-payment-form">
      <label>Modalidade de entrega
        <select name="deliveryMethod">
          <option value="" ${!method ? 'selected' : ''}>Por definir</option>
          <option value="ctt" ${method === 'ctt' ? 'selected' : ''}>Envio pelos CTT</option>
          <option value="hand_delivery" ${method === 'hand_delivery' ? 'selected' : ''}>Entrega em mãos</option>
        </select>
      </label>
      <div class="delivery-method-fields" id="delivery-ctt-fields" ${method === 'ctt' ? '' : 'hidden'}>
        ${shippingAddressFieldsHtml(record)}
        <label>Código de rastreio dos CTT
          <input type="text" name="trackingCode" maxlength="60" autocomplete="off"
            placeholder="Ex.: RR123456789PT" value="${esc(tracking)}">
        </label>
        ${tracking ? `<button class="secondary delivery-copy-button" type="button" id="delivery-copy-code">Copiar código</button>` : ''}
        <a class="delivery-tracking-link" href="${CTT_TRACKING_PAGE}" target="_blank" rel="noopener noreferrer">Abrir o rastreio oficial dos CTT</a>
        <small>Consulta o estado do envio introduzindo o código no site dos CTT.</small>
      </div>
      <div class="delivery-method-fields" id="delivery-hand-fields" ${method === 'hand_delivery' ? '' : 'hidden'}>
        <label>Local combinado
          <input name="meetingPlace" type="text" maxlength="250" placeholder="Ex.: Cascais, junto à estação"
            value="${esc(record.delivery_meeting_place || '')}">
        </label>
        <label>Data e hora combinadas
          <input name="meetingAt" type="datetime-local" value="${esc(localDeliveryDateInput(record.delivery_meeting_at))}">
        </label>
      </div>
      <label id="delivery-notes-label" ${method ? '' : 'hidden'}>Notas da entrega (internas)
        <textarea name="deliveryNotes" rows="2" maxlength="1000" placeholder="Ex.: Contactar antes de sair">${esc(record.delivery_notes || '')}</textarea>
      </label>
      <p class="order-payment-hint">Estas informações são privadas e não enviam notificações à cliente.</p>
      <p id="delivery-form-error" class="error" role="alert"></p>
      <button type="submit">Guardar entrega</button>
    </form>
  </div>`;
}
function updateDeliveryMethodFields(form, cttFields, handFields, noteLabel) {
  const method = form.elements.deliveryMethod.value;
  cttFields.hidden = method !== 'ctt';
  handFields.hidden = method !== 'hand_delivery';
  if (noteLabel) noteLabel.hidden = !method;
}
function bindDeliveryForm(record,kind,id) {
  const form = document.getElementById('admin-delivery-form');
  if (!form) return;
  const select = form.elements.deliveryMethod;
  const cttFields = document.getElementById('delivery-ctt-fields');
  const handFields = document.getElementById('delivery-hand-fields');
  const noteLabel = document.getElementById('delivery-notes-label');
  const errorElement = document.getElementById('delivery-form-error');
  const updateFields = () => updateDeliveryMethodFields(form,cttFields,handFields,noteLabel);
  select.addEventListener('change',updateFields);
  updateFields();
  const copyButton = document.getElementById('delivery-copy-code');
  copyButton?.addEventListener('click',async () => {
    const input = form.elements.trackingCode;
    const code = input.value.trim();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      copyButton.textContent = 'Copiado!';
    } catch (error) {
      input.focus();
      input.select();
      window.alert('Seleciona o código e copia-o com Cmd + C.');
    }
  });
  form.addEventListener('submit',async event => {
    event.preventDefault();
    errorElement.textContent = '';
    const button = form.querySelector('button[type="submit"]');
    const method = select.value;
    let meetingAt = null;
    if (method === 'hand_delivery' && form.elements.meetingAt.value) {
      const d = new Date(form.elements.meetingAt.value);
      if (!Number.isFinite(d.getTime())) {
        errorElement.textContent = 'A data e hora não são válidas.';
        return;
      }
      meetingAt = d.toISOString();
    }
    button.disabled = true;
    try {
      await adminApi('set-delivery',{
        kind,id,deliveryMethod:method,
        ...(method === 'ctt' ? {shippingAddress:shippingAddressFrom(form)} : {}),
        trackingCode: method === 'ctt' ? form.elements.trackingCode.value : '',
        meetingPlace: method === 'hand_delivery' ? form.elements.meetingPlace.value : '',
        meetingAt,
        deliveryNotes:method ? form.elements.deliveryNotes.value : ''
      });
      if (method === 'ctt') syncCttTracking().catch(error => console.warn('Sincronização CTT:',error.message));
      if(kind === 'order') {
        await loadOrders();
        await openOrder(id);
      } else {
        await loadProjects();
        await openProject(id);
      }
    } catch(error) {
      errorElement.textContent = error.message || 'Não foi possível guardar a entrega.';
      button.disabled = false;
    }
  });
}
async function adminApi(action, body = {}) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('A sessão terminou.');
  const response = await fetch(`${config.supabaseUrl}/functions/v1/admin-api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: config.supabaseAnonKey, Authorization: `Bearer ${session.access_token}` },
    body: JSON.stringify({ action, ...body })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || 'Não foi possível carregar os dados.');
  return data;
}

async function crmApi(action, body = {}) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('A sessão terminou.');
  const response = await fetch(`${config.supabaseUrl}/functions/v1/crm-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', apikey: config.supabaseAnonKey, Authorization: `Bearer ${session.access_token}` },
    body: JSON.stringify({ action, ...body })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || 'Não foi possível carregar os dados do CRM.');
  return data;
}
const crmWorkspace = setupCrmWorkspace({ call: crmApi,
  openRecord: async (kind, id) => { await (kind === 'order' ? openOrder(id) : openProject(id)); },
  navigate: view => document.querySelector(`.tabs button[data-view="${view}"]`)?.click()
});

async function invoiceApi(body) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('A sessão terminou.');
  const response = await fetch(`${config.supabaseUrl}/functions/v1/facturalusa-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', apikey: config.supabaseAnonKey,
      Authorization: `Bearer ${session.access_token}` }, body: JSON.stringify(body),
  });
  if (response.ok && body.action === 'download') return { blob: await response.blob() };
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || 'Não foi possível preparar a faturação.');
  return data;
}

const invoiceBatch = setupInvoiceBatch({ root: document.getElementById('invoice-batch'), call: invoiceApi, money });

document.getElementById('invoice-test-button')?.addEventListener('click', () => {
  openDrawer('<p class="eyebrow">Faturação</p><h2>Modelo aprovado</h2>');
  setupInvoiceTest({ root: document.getElementById('drawer-content'), call: invoiceApi });
});

// Regista códigos CTT através do backend; as credenciais da AfterShip nunca chegam ao browser.
let cttSyncInFlight;
function showCttSyncFeedback(message = '') {
  const feedback = document.getElementById('ctt-sync-feedback');
  if (!feedback) return;
  feedback.textContent = message;
  feedback.hidden = !message;
}
async function syncCttTracking() {
  if (cttSyncInFlight) return cttSyncInFlight;
  cttSyncInFlight = runCttSync().catch(error => {
    showCttSyncFeedback(error.message || 'Não foi possível atualizar os envios CTT. Os estados apresentados podem estar desatualizados.');
    throw error;
  });
  try { return await cttSyncInFlight; } finally { cttSyncInFlight = null; }
}
async function runCttSync() {
  const {data:{session}} = await supabase.auth.getSession();
  if (!session) return;
  const response = await fetch(config.supabaseUrl + '/functions/v1/aftership-ctt-sync', {
    method:'POST',
    headers:{'Content-Type':'application/json',apikey:config.supabaseAnonKey,Authorization:'Bearer '+session.access_token},
    body:'{}'
  });
  const result=await response.json().catch(()=>({}));
  if(!response.ok) throw new Error(result.message || 'Não foi possível atualizar os envios CTT. Os estados apresentados podem estar desatualizados.');
  const invalidMessage = result.invalidCodes?.length ? 'Existem códigos CTT inválidos nas encomendas: ' + result.invalidCodes.join(', ') + '.' : '';
  const failureMessage = result.failed || result.ok === false ? 'Não foi possível atualizar todos os envios CTT. Os estados apresentados podem estar desatualizados.' : '';
  showCttSyncFeedback([result.issue?.message || failureMessage, invalidMessage].filter(Boolean).join(' '));
  return result;
}

async function ensureMfa() {
  const { data: assurance, error: assuranceError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (assuranceError) throw assuranceError;
  if (assurance?.currentLevel === 'aal2') return showApp();
  const { data: factors, error: factorsError } = await supabase.auth.mfa.listFactors();
  if (factorsError) throw factorsError;
  const existing = factors?.all?.filter(item => (item.factor_type || item.type) === 'totp') || [];
  let factor = existing.find(item => item.status === 'verified');
  const enrolment = document.getElementById('mfa-enrolment');
  enrolment.hidden = true;
  if (!factor) {
    // Incomplete enrolments must be explicitly replaced; a second factor
    // with the same friendly name would otherwise fail to enrol.
    for (const stale of existing.filter(item => item.status !== 'verified')) {
      const { error } = await supabase.auth.mfa.unenroll({ factorId: stale.id });
      if (error) throw new Error('Não foi possível reiniciar o MFA. Contacta o suporte.');
    }
    const { data, error } = await supabase.auth.mfa.enroll({ factorType: 'totp', friendlyName: `Love Essences Admin ${Date.now()}` });
    if (error) throw error;
    factor = data;
    enrolment.hidden = false;
    document.getElementById('mfa-qr').src = data.totp.qr_code;
  }
  pendingFactorId = factor.id;
  pendingChallengeId = null;
  loginCard.hidden = true;
  mfaCard.hidden = false;
}

async function showApp() {
  crmWorkspace.start();
  // Show the admin area immediately after MFA succeeds; profile lookup must not block it.
  authShell.hidden = true;
  loginCard.hidden = true;
  mfaCard.hidden = true;
  app.hidden = false;
  try {
    const { data: { user } } = await supabase.auth.getUser();
    document.getElementById('admin-email').textContent = user?.email || '';
  } catch (error) {
    console.warn('Admin profile lookup failed after MFA:', error);
  }
  if (location.hash === '#avaliacoes') {
    document.querySelector('.tabs button[data-view="reviews"]').click();
  } else {
    await loadView();
  }
  syncCttTracking().then(result => {
    if (result?.refreshed) loadView().catch(console.warn);
    if (result?.added || result?.alreadyInAfterShip || result?.refreshed) console.info('Rastreio CTT sincronizado:', result);
  }).catch(error => console.warn('Sincronização CTT:',error.message));
}

document.getElementById('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const errorEl = document.getElementById('login-error');
  errorEl.textContent = '';
  try {
    const { error } = await supabase.auth.signInWithPassword({ email: form.get('email'), password: form.get('password') });
    if (error) throw error;
    await ensureMfa();
  } catch (error) { errorEl.textContent = error.message; }
});

document.getElementById('mfa-form').addEventListener('submit', async event => {
  event.preventDefault();
  const code = new FormData(event.currentTarget).get('code');
  const errorEl = document.getElementById('mfa-error');
  try {
    const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: pendingFactorId, code: String(code).trim() });
    if (error) throw error;
    await showApp();
  } catch (error) { errorEl.textContent = error.message === 'Invalid TOTP code entered' ? 'Código inválido. Confirma que estás a usar a entrada mais recente da aplicação autenticadora e que a hora do telemóvel está automática.' : error.message; }
});



function manualItemsFrom(form) {
  const rows=[...form.querySelectorAll('.manual-order-line')];
  if (!rows.length || rows.length>50) throw new Error('Adiciona entre 1 e 50 artigos.');
  return rows.map(row=>{
    const description=row.querySelector('[name=description]').value.trim();
    const quantity=Number(row.querySelector('[name=quantity]').value);
    const euros=String(row.querySelector('[name=unitEuros]').value).replace(',','.');
    const unitAmount=Math.round(Number(euros)*100);
    if(!description || !Number.isInteger(quantity) || quantity<1 || quantity>10000 || !/^\d+(?:\.\d{1,2})?$/.test(euros) || !Number.isSafeInteger(unitAmount) || unitAmount<0 || !Number.isSafeInteger(unitAmount*quantity))
      throw new Error('Verifica a descrição, quantidade e preço unitário de cada alínea.');
    return {description,quantity,unitAmount};
  });
}
function updateManualSum(form) {
  const rows=[...form.querySelectorAll('.manual-order-line')];
  const cents=rows.reduce((sum,row)=>{
    const quantity=Number(row.querySelector('[name=quantity]').value)||0;
    const unitCents=Math.round((Number(row.querySelector('[name=unitEuros]').value)||0)*100);
    const subtotal=quantity*unitCents;
    const label=row.querySelector('.manual-line-subtotal strong');
    if(label) label.textContent=money(subtotal);
    return sum+subtotal;
  },0);
  form.querySelector('[name=totalEuros]').value=(cents/100).toFixed(2);
}
function bindManualLines(form,button) {
  const holder=form.querySelector('.manual-order-lines');
  button.addEventListener('click',()=>{
    if(holder.children.length>=50)return;
    const row=holder.firstElementChild.cloneNode(true);
    row.querySelector('[name=description]').value='';
    row.querySelector('[name=quantity]').value='1';
    row.querySelector('[name=unitEuros]').value='';
    row.querySelector('.manual-remove-line').hidden=false;
    holder.append(row);
    row.querySelector('[name=description]').focus();
    updateManualSum(form);
  });
  holder.addEventListener('input',()=>updateManualSum(form));
  holder.addEventListener('click',event=>{
    const button=event.target.closest('.manual-remove-line');
    if(!button || holder.children.length===1)return;
    button.closest('.manual-order-line').remove();
    updateManualSum(form);
  });
  updateManualSum(form);
}
const initialManualForm = document.getElementById('manual-form');
document.getElementById('manual-shipping-fields').innerHTML = shippingAddressFieldsHtml();
const updateManualDeliveryFields = () => updateDeliveryMethodFields(initialManualForm,
  document.getElementById('manual-ctt-fields'),document.getElementById('manual-hand-fields'));
initialManualForm.elements.deliveryMethod.addEventListener('change',updateManualDeliveryFields);
updateManualDeliveryFields();
const initialManualAdd = document.getElementById('manual-add-line');
if (initialManualForm && initialManualAdd && initialManualForm.querySelector('.manual-order-line [name=unitEuros]')) {
  bindManualLines(initialManualForm, initialManualAdd);
} else {
  console.error('Formulário de encomendas com versão incompatível. Atualiza a página.');
}

const manualModal = document.getElementById('manual-modal');
document.getElementById('new-order-button').addEventListener('click', () => { manualModal.hidden = false; document.getElementById('manual-error').textContent = ''; });
document.getElementById('manual-close').addEventListener('click', () => { manualModal.hidden = true; });
document.getElementById('manual-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = new FormData(form);
  const button = form.querySelector('button[type=submit]');
  const error = document.getElementById('manual-error');
  const euros = String(values.get('totalEuros') || '').replace(',', '.');
  const amount = Number(euros);
  if (!Number.isFinite(amount) || amount < 0 || !/^\d+(?:\.\d{1,2})?$/.test(euros)) { error.textContent = 'Introduz um valor válido com até duas casas decimais.'; return; }
  button.disabled = true;
  error.textContent = '';
  try {
    const photos = [...(form.querySelector('[name=referencePhotos]').files || [])];
    if (photos.length > 10 || photos.some(file => !['image/jpeg','image/png'].includes(file.type) || file.size > 10485760)) throw new Error('Escolhe até 10 fotografias JPG/PNG, com um máximo de 10 MB cada.');
    const orderView = currentView === 'projects' && !values.has('isTest') ? 'projects' : 'orders';
    const created = await adminApi('create-manual-order', {
      orderCategory: orderView === 'projects' ? 'personalized' : 'direct',
      channel: values.get('channel'), customerName: values.get('customerName'),
      customerNif: values.get('customerNif'), customerEmail: values.get('customerEmail'), customerPhone: values.get('customerPhone'),
      deliveryMethod: values.get('deliveryMethod'),
      meetingPlace: values.get('deliveryMethod') === 'hand_delivery' ? values.get('meetingPlace') : null,
      shippingAddress: values.get('deliveryMethod') === 'ctt' ? shippingAddressFrom(form) : null,
      items: manualItemsFrom(form),
      totalAmount: Math.round(amount * 100), paymentStatus: values.get('paymentStatus'),
      expectedDeliveryDate: values.get('expectedDeliveryDate') || null,
      notes: values.get('notes'), isTest: values.has('isTest')
    });
    for (const file of photos) {
      const prepared = await adminApi('prepare-order-photo',{orderId:created.orderId,fileName:file.name,mimeType:file.type,sizeBytes:file.size});
      const { error: uploadError } = await supabase.storage.from('private-references').uploadToSignedUrl(prepared.path,prepared.token,file,{contentType:file.type});
      if (uploadError) throw uploadError;
      await adminApi('finish-order-photo',{attachmentId:prepared.attachmentId});
    }
    form.reset();
    updateManualDeliveryFields();
    const lines=form.querySelector('.manual-order-lines');
    while(lines.children.length>1)lines.lastElementChild.remove();
    updateManualSum(form);
    manualModal.hidden = true;
    currentView = orderView;
    document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === orderView));
    testFilter = 'real'; document.getElementById('admin-tests').value = 'real';
    channelFilter = ''; document.getElementById('admin-channel').value = '';
    statusFilter = '';
    await loadView();
  } catch (e) { error.textContent = e.message; }
  finally { button.disabled = false; }
});

// Esta operação usa apenas a sessão autenticada do utilizador e não envia palavras-passe ao backend da loja.
const passwordModal = document.getElementById('password-modal');
const passwordForm = document.getElementById('password-form');
const passwordFeedback = document.getElementById('password-feedback');
function closePasswordModal() {
  passwordModal.hidden = true;
  passwordForm.reset();
  passwordFeedback.textContent = '';
  passwordFeedback.classList.remove('is-success');
}
document.getElementById('password-close').addEventListener('click', closePasswordModal);
passwordModal.addEventListener('click', event => {
  if (event.target === passwordModal) closePasswordModal();
});
passwordForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = document.getElementById('password-submit');
  const newPassword = passwordForm.elements.newPassword.value;
  const confirmed = passwordForm.elements.confirmPassword.value;
  passwordFeedback.textContent = '';
  passwordFeedback.classList.remove('is-success');
  if (newPassword.length < 12 || newPassword.length > 128) {
    passwordFeedback.textContent = 'Escolhe uma palavra-passe entre 12 e 128 caracteres.';
    return;
  }
  if (newPassword !== confirmed) {
    passwordFeedback.textContent = 'As palavras-passe não coincidem.';
    return;
  }
  button.disabled = true;
  try {
    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError || !user) throw new Error('A sessão terminou. Volta a entrar antes de alterar a palavra-passe.');
    const { data: assurance, error: assuranceError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    if (assuranceError || assurance?.currentLevel !== 'aal2') throw new Error('É necessário confirmar a autenticação de dois fatores antes de alterar a palavra-passe.');
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) throw error;
    passwordForm.reset();
    passwordFeedback.classList.add('is-success');
    passwordFeedback.textContent = 'Palavra-passe atualizada! Já podes utilizá-la no iPhone. Mantém esta sessão aberta até confirmares o acesso.';
  } catch (error) {
    passwordFeedback.textContent = error.message || 'Não foi possível atualizar a palavra-passe.';
  } finally {
    button.disabled = false;
  }
});

document.getElementById('logout-button').addEventListener('click', async () => {
  crmWorkspace.stop(); await supabase.auth.signOut(); location.reload(); });
document.getElementById('refresh-button').addEventListener('click', async () => {
  try { await syncCttTracking(); } catch(error) { console.warn('Sincronização CTT:', error.message); }
  await loadView();
});
setInterval(async () => {
  if (app.hidden || document.hidden) return;
  try { const result = await syncCttTracking(); if (result?.refreshed) await loadView(); }
  catch(error) { console.warn('Sincronização CTT:',error.message); }
}, 15 * 60 * 1000);
document.getElementById('select-draft-page').addEventListener('change', event => {
  const ids = filterRows(currentRows).filter(isDeletableDraft).map(order => order.id);
  for (const id of ids) {
    if (event.target.checked) selectedDraftOrders.add(id);
    else selectedDraftOrders.delete(id);
  }
  renderOrderRows(currentRows);
});
document.getElementById('bulk-delete-selected-drafts').addEventListener('click', () => deleteDraftOrdersInBulk([...selectedDraftOrders]));
document.getElementById('bulk-delete-all-drafts').addEventListener('click', () => deleteDraftOrdersInBulk());

async function deleteDraftOrdersInBulk(ids = null) {
  const buttons = ['bulk-delete-selected-drafts', 'bulk-delete-all-drafts'].map(id => document.getElementById(id));
  buttons.forEach(button => { button.disabled = true; });
  try {
    const preview = await adminApi('bulk-delete-draft-orders', { preview: true, ...(ids ? { ids } : {}) });
    if (!preview.eligibleCount) {
      window.alert('Não foram encontrados rascunhos elegíveis para eliminação. As encomendas com pagamentos ou sessões de checkout ficam protegidas.');
      return;
    }
    const protectedNote = preview.skippedCount
      ? '\n' + preview.skippedCount + ' encomenda(s) serão preservadas por estarem protegidas.'
      : '';
    if (!window.confirm('Eliminar definitivamente ' + preview.eligibleCount +
      ' rascunho(s) por pagar?\nEsta ação não pode ser anulada.' + protectedNote)) return;
    const result = await adminApi('bulk-delete-draft-orders', {
      ids: preview.eligibleIds, confirmation: 'ELIMINAR_RASCUNHOS'
    });
    window.alert(result.deletedCount + ' rascunho(s) eliminado(s).' +
      (result.skippedCount ? ' ' + result.skippedCount + ' encomenda(s) foram preservadas.' : ''));
    selectedDraftOrders.clear();
    await loadOrders();
  } catch (error) {
    window.alert(error.message || 'Não foi possível eliminar os rascunhos.');
  } finally {
    updateBulkDraftActions();
  }
}

function updateBulkDraftActions() {
  const area = document.getElementById('draft-bulk-actions');
  const visible = currentView === 'orders' && testFilter === 'real';
  area.hidden = !visible;
  if (!visible) return;
  const ids = filterRows(currentRows).filter(isDeletableDraft).map(row => row.id);
  const checkbox = document.getElementById('select-draft-page');
  const all = ids.length > 0 && ids.every(id => selectedDraftOrders.has(id));
  checkbox.checked = all;
  checkbox.indeterminate = !all && ids.some(id => selectedDraftOrders.has(id));
  checkbox.disabled = ids.length === 0;
  document.getElementById('selected-draft-count').textContent = selectedDraftOrders.size + ' selecionada(s)';
  document.getElementById('bulk-delete-selected-drafts').disabled = selectedDraftOrders.size === 0;
}

document.getElementById('select-test-page').addEventListener('change', event => {
  const ids = filterRows(currentRows).filter(order => order.is_test).map(order => order.id);
  for (const id of ids) {
    if (event.target.checked) selectedTestOrders.add(id);
    else selectedTestOrders.delete(id);
  }
  renderOrderRows(currentRows);
});
document.getElementById('bulk-delete-selected').addEventListener('click', () => deleteTestOrdersInBulk([...selectedTestOrders]));
document.getElementById('bulk-delete-all-tests').addEventListener('click', () => deleteTestOrdersInBulk());

async function deleteTestOrdersInBulk(ids = null) {
  const buttons = ['bulk-delete-selected', 'bulk-delete-all-tests'].map(id => document.getElementById(id));
  buttons.forEach(button => { button.disabled = true; });
  try {
    const preview = await adminApi('bulk-delete-test-orders', { preview: true, ...(ids ? { ids } : {}) });
    if (!preview.eligibleCount) {
      window.alert('Não existem encomendas de teste elegíveis para eliminar. Os testes pagos ou com processos de pagamento são preservados.');
      return;
    }
    const skipped = preview.skippedCount
      ? '\n' + preview.skippedCount + ' encomenda(s) serão preservadas por terem pagamentos associados ou estarem protegidas.'
      : '';
    if (!window.confirm('Eliminar definitivamente ' + preview.eligibleCount +
      ' encomenda(s) de teste?\nEsta ação não pode ser anulada.' + skipped)) return;
    const result = await adminApi('bulk-delete-test-orders', {
      ids: preview.eligibleIds, confirmation: 'ELIMINAR_TESTES'
    });
    window.alert(result.deletedCount + ' encomenda(s) de teste eliminadas.' +
      (result.skippedCount ? ' ' + result.skippedCount + ' foram preservadas.' : ''));
    selectedTestOrders.clear();
    await loadOrders();
  } catch (error) {
    window.alert(error.message || 'Não foi possível eliminar as encomendas de teste.');
  } finally {
    updateBulkTestActions();
  }
}
function updateBulkTestActions() {
  const area = document.getElementById('test-bulk-actions');
  const visible = currentView === 'orders' && testFilter === 'test';
  area.hidden = !visible;
  if (!visible) return;
  const ids = filterRows(currentRows).filter(order => order.is_test).map(order => order.id);
  const checkbox = document.getElementById('select-test-page');
  const all = ids.length > 0 && ids.every(id => selectedTestOrders.has(id));
  checkbox.checked = all;
  checkbox.indeterminate = !all && ids.some(id => selectedTestOrders.has(id));
  checkbox.disabled = ids.length === 0;
  document.getElementById('selected-test-count').textContent = selectedTestOrders.size + ' selecionada(s)';
  document.getElementById('bulk-delete-selected').disabled = selectedTestOrders.size === 0;
}
document.getElementById('cleanup-tools').addEventListener('toggle', () => {
  if (currentView === 'orders') renderOrderRows(currentRows);
});
document.querySelectorAll('.tabs button[data-view]').forEach(button => button.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach(item => item.classList.remove('active'));
  button.classList.add('active');
  currentView = button.dataset.view;
  const isTotals = currentView === 'totals';
  document.getElementById('admin-totals-workspace').hidden = !isTotals;
  const isGallery = currentView === 'gallery';
  const isCheckoutErrors = currentView === 'checkout-errors';
  const isReviews = currentView === 'reviews';
  const isPromotions = currentView === 'promotions';
  const isCartReport = currentView === 'cart-report';
  document.getElementById('admin-cart-report-workspace').hidden = !isCartReport;
  if (!isCartReport) clearCartReport();
  document.getElementById('admin-promotions-workspace').hidden = !isPromotions;
  document.getElementById('admin-orders-workspace').hidden = isTotals || isGallery || isCheckoutErrors || isReviews || isPromotions || isCartReport;
  document.getElementById('admin-gallery-workspace').hidden = !isGallery;
  document.getElementById('admin-checkout-errors-workspace').hidden = !isCheckoutErrors;
  document.getElementById('admin-reviews-workspace').hidden = !isReviews;
  if (isTotals) { loadOrderTotals(); return; }
  invoiceBatch.close();
  if (isGallery) { loadProductGalleryAdmin(); return; }
  if (isCheckoutErrors) { loadCheckoutErrors(); return; }
  if (isReviews) { reviewsWorkspace.load(); return; }
  if (isPromotions) { promotionsWorkspace.load(); return; }
  if (isCartReport) { loadCartReport(); return; }
  statusFilter = '';
  reviewFilter = ''; document.getElementById('admin-review-filter').value = '';
  updateStatusOptions();
  loadView();
}));


let cartReportRows = [];
let cartReportRequest = 0;
function clearCartReport() {
  cartReportRequest++;
  cartReportRows=[];
  document.getElementById('cart-report-body').replaceChildren();
  document.getElementById('cart-report-summary').replaceChildren();
  document.getElementById('cart-report-status').textContent='';
}
async function loadCartReport(){
  clearCartReport();
  const request = cartReportRequest;
  const status=document.getElementById('cart-report-status');
  status.textContent='A consultar o site e o Stripe…';
  try {
    const {data:{session}}=await supabase.auth.getSession();
    if(!session)throw new Error('A sessão terminou.');
    const res=await fetch(config.supabaseUrl+'/functions/v1/cart-report',{
      method:'POST',headers:{'Content-Type':'application/json',apikey:config.supabaseAnonKey,Authorization:'Bearer '+session.access_token},
      body:JSON.stringify({days:Number(document.getElementById('cart-report-days').value)})
    });
    const data=await res.json().catch(()=>({}));
    if(!res.ok)throw new Error(data.message||'Não foi possível consultar o relatório.');
    if(request!==cartReportRequest||currentView!=='cart-report')return;
    cartReportRows=Array.isArray(data.rows)?data.rows:[];
    status.textContent='Atualizado: '+date(data.as_of)+' · '+Number(data.excludedTests||0)+' possíveis testes internos excluídos.'+(data.unknown?' Atenção: '+data.unknown+' grupo(s) não confirmado(s) no Stripe, excluídos dos totais.':'');
    renderCartReport();
  } catch(error) {
    if(request===cartReportRequest)status.textContent=error.message||'Não foi possível consultar o relatório.';
  }
}
function renderCartReport(){
  const filter=document.getElementById('cart-report-contact').value;
  const rows=cartReportRows.filter(r=>filter==='all'||(filter==='identified'?r.identified:!r.identified));
  const total=rows.reduce((sum,r)=>sum+Number(r.amount||0),0);
  const known=rows.filter(r=>r.identified);
  const summary=[['Checkouts não concluídos',rows.length],['Com contacto',known.length],['Valor estimado',money(total)],['Valor com contacto',money(known.reduce((sum,r)=>sum+Number(r.amount||0),0))]];
  document.getElementById('cart-report-summary').innerHTML=summary.map(([label,value])=>'<div class="summary-card"><span>'+esc(label)+'</span><strong>'+esc(value)+'</strong></div>').join('');
  document.getElementById('cart-report-body').innerHTML=rows.length?rows.map(r=>'<tr><td>'+esc(date(r.created_at))+'<br><small>'+esc(r.reference)+'</small></td><td>'+esc((r.items||[]).map(i=>i.quantity+' × '+i.name).join(' · '))+'</td><td>'+esc(money(r.amount,r.currency))+'</td><td>'+esc(r.status==='expired'?'Expirado':'Pagamento falhado')+(r.attempts>1?'<br><small>'+esc(r.attempts)+' tentativas agrupadas</small>':'')+'</td><td>'+([r.name,r.email,r.phone].filter(Boolean).map(esc).join('<br>')||'Anónimo')+'</td></tr>').join(''):'<tr><td colspan="5">Sem registos para este filtro.</td></tr>';
}
document.getElementById('cart-report-refresh').addEventListener('click',loadCartReport);
document.getElementById('cart-report-days').addEventListener('change',loadCartReport);
document.getElementById('cart-report-contact').addEventListener('change',renderCartReport);

function financialPeriodBounds() {
  const period = document.getElementById('financial-period').value;
  if (period === 'all') return null;
  if (period === 'custom') {
    const start_date = document.getElementById('financial-from').value;
    const end_date = document.getElementById('financial-to').value;
    return start_date && end_date && start_date <= end_date ? {start_date,end_date} : false;
  }
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Lisbon',year:'numeric',month:'numeric',day:'numeric'}).formatToParts(new Date());
  const y = Number(parts.find(p=>p.type==='year').value);
  const m = Number(parts.find(p=>p.type==='month').value)-1;
  let a,b;
  const d=(year,month,day)=>new Date(Date.UTC(year,month,day)).toISOString().slice(0,10);
  if(period==='month'){a=d(y,m,1);b=d(y,m+1,0);}
  if(period==='previous'){a=d(y,m-1,1);b=d(y,m,0);}
  if(period==='quarter'){const q=Math.floor(m/3)*3;a=d(y,q,1);b=d(y,q+3,0);}
  if(period==='year'){a=d(y,0,1);b=d(y,11,31);}
  if(period==='previousyear'){a=d(y-1,0,1);b=d(y-1,11,31);}
  return {start_date:a,end_date:b};
}
let financialRequest=0;
async function loadOrderTotals() {
  const panel = document.getElementById('order-totals');
  const button = document.getElementById('refresh-totals');
  const request=++financialRequest;
  const bounds=financialPeriodBounds();
  if(bounds===false){panel.textContent='Seleciona um intervalo de datas válido.';button.disabled=false;return;}
  button.disabled = true;
  panel.textContent = 'A calcular…';
  try {
    const { data, error } = await (bounds ? supabase.rpc('admin_order_payment_totals_period',bounds) : supabase.rpc('admin_order_payment_totals')).single();
    if(request!==financialRequest)return;
    if (error) throw error;
    const direct = Number(data.direct_received);
    const custom = Number(data.custom_received);
    const directPending = Number(data.direct_pending);
    const customPending = Number(data.custom_pending);
    panel.innerHTML = [['Total geral recebido', direct + custom], ['Diretas · Recebido', direct], ['Personalizadas · Recebido', custom], ['Total geral a receber', directPending + customPending], ['Diretas · A receber', directPending], ['Personalizadas · A receber', customPending]]
      .map(([label, amount]) => `<div class="summary-card"><span>${label}</span><strong>${money(amount)}</strong></div>`).join('');
  } catch {
    if(request===financialRequest)panel.textContent = 'Não foi possível carregar o total. Clica em Atualizar para tentar novamente.';
  } finally {
    if(request===financialRequest)button.disabled = false;
  }
}
document.getElementById('refresh-totals').addEventListener('click', loadOrderTotals);
document.getElementById('financial-period').addEventListener('change',()=>{
  const custom=document.getElementById('financial-period').value==='custom';
  document.getElementById('financial-custom').hidden=!custom;
  document.getElementById('financial-date-note').hidden=document.getElementById('financial-period').value==='all';
  loadOrderTotals();
});
for(const id of ['financial-from','financial-to'])document.getElementById(id).addEventListener('change',loadOrderTotals);

let checkoutErrorRows = [];
let checkoutErrorLoading = false;
async function loadCheckoutErrors() {
  const tbody = document.getElementById('checkout-errors-body');
  if (checkoutErrorLoading) return;
  checkoutErrorLoading = true;
  tbody.innerHTML = '<tr><td colspan="5">A consultar falhas…</td></tr>';
  try {
    const response = await adminApi('list-checkout-errors');
    checkoutErrorRows = Array.isArray(response.data) ? response.data : [];
    renderCheckoutErrors();
  } catch (error) {
    tbody.innerHTML = '<tr><td colspan="5" class="error">' + esc(error.message || 'Não foi possível consultar as falhas.') + '</td></tr>';
  } finally { checkoutErrorLoading = false; }
}
function renderCheckoutErrors() {
  const tbody = document.getElementById('checkout-errors-body');
  const pending = checkoutErrorRows.filter(item => !item.resolved_at).length;
  const resolved = checkoutErrorRows.length - pending;
  document.getElementById('checkout-errors-summary').innerHTML =
    '<div class="summary-card"><span>Por resolver</span><strong>' + pending + '</strong></div>' +
    '<div class="summary-card"><span>Resolvidas</span><strong>' + resolved + '</strong></div>' +
    '<div class="summary-card"><span>Registos recentes</span><strong>' + checkoutErrorRows.length + '</strong></div>';
  const filter = document.getElementById('checkout-errors-filter').value;
  const items = checkoutErrorRows.filter(item => filter === 'all' || (filter === 'pending' ? !item.resolved_at : Boolean(item.resolved_at)));
  document.getElementById('checkout-errors-count').textContent = items.length + ' registos';
  if (!items.length) {
    tbody.innerHTML = '<tr><td colspan="5">Não existem falhas para este filtro.</td></tr>';
    return;
  }
  tbody.innerHTML = items.map(item => {
    const resolved = Boolean(item.resolved_at);
    return '<tr>' +
      '<td>' + esc(date(item.created_at)) + '</td>' +
      '<td class="checkout-error-page">' + esc(item.page_path || '—') + '</td>' +
      '<td>' + esc(item.error_message || 'Erro de checkout') + '</td>' +
      '<td>' + (resolved ? '<span class="badge completed">Resolvida</span>' : '<span class="badge awaiting_payment">Por resolver</span>') + '</td>' +
      '<td><button type="button" class="secondary checkout-error-toggle" data-error-id="' + esc(item.id) + '" data-resolved="' + (resolved ? 'false' : 'true') + '">' + (resolved ? 'Reabrir' : 'Marcar resolvida') + '</button></td>' +
      '</tr>';
  }).join('');
}
document.getElementById('checkout-errors-filter').addEventListener('change', renderCheckoutErrors);
document.getElementById('checkout-errors-refresh').addEventListener('click', loadCheckoutErrors);
document.getElementById('checkout-errors-body').addEventListener('click', async event => {
  const button = event.target.closest('button[data-error-id]');
  if (!button || button.disabled) return;
  const targetResolved = button.dataset.resolved === 'true';
  button.disabled = true;
  try {
    const changed = await adminApi('resolve-checkout-error', {id:button.dataset.errorId,resolved:targetResolved});
    const record = checkoutErrorRows.find(item => item.id === button.dataset.errorId);
    if (record) record.resolved_at = changed.resolved_at || null;
    renderCheckoutErrors();
  } catch (error) {
    window.alert(error.message || 'Não foi possível atualizar a falha.');
    button.disabled = false;
  }
});

async function loadView() {
  const body = document.getElementById('table-body');
  body.innerHTML = '<tr><td colspan="11">A carregar…</td></tr>';
  try {
    if (currentView === 'orders') await loadOrders(); else await loadProjects();
  } catch (error) { body.innerHTML = `<tr><td colspan="11" class="error">${esc(error.message)}</td></tr>`; }
}

async function loadOrders() {
  await refreshLinkedReviews();
  document.getElementById('summary-grid').classList.remove('projects-summary');
  const orders = new Map();
  let page = 1;
  let result;
  do {
    result = await adminApi('list-orders', { page });
    for (const order of result.data || []) orders.set(order.id, order);
    page++;
  } while (result.data?.length && (page - 1) * result.pageSize < result.count);
  const rows = Array.from(orders.values()).filter(row => row.payment_provider !== 'stripe' || ['paid', 'partially_refunded', 'refunded'].includes(row.payment_status) || Boolean(row.paid_at));
  selectedTestOrders.clear();
  selectedDraftOrders.clear();
  currentRows = rows;
  updateStatusOptions();
  document.getElementById('view-title').textContent = 'Encomendas diretas';
  const visibleRows = rows.filter(row => (testFilter === 'all' || Boolean(row.is_test) === (testFilter === 'test')) && (!channelFilter || row.sales_channel === channelFilter));
  const paid = visibleRows.filter(row => ['paid','partially_refunded'].includes(row.payment_status));
  const partial = visibleRows.filter(row => row.payment_provider === 'manual' && row.payment_status === 'unpaid' && Number(row.manual_received_amount || 0) > 0);
  const net = [...paid, ...partial].reduce((sum, row) => sum + Number(paymentAmounts(row).netAmount ?? 0), 0);
  document.getElementById('summary-grid').innerHTML = [
    ['Novas', visibleRows.filter(isNewOrder).length], ['Pagas', paid.length], ['Em produção', visibleRows.filter(row => row.order_status === 'production').length], ['Líquido recebido', privateOrderMoney(net)]
  ].map(item => `<div class="summary-card"><span>${item[0]}</span><strong>${item[1]}</strong></div>`).join('');
  document.getElementById('cleanup-tools').hidden = false;
  renderOrderRows(rows);
}

// Os cabeçalhos são reutilizados como etiquetas dos cartões no ecrã pequeno.
function labelMobileTableCells() {
  const labels = Array.from(document.querySelectorAll('#table-head th'), th => th.textContent.trim());
  document.querySelectorAll('#table-body tr').forEach(row => {
    row.querySelectorAll('td').forEach((cell, index) => {
      cell.dataset.label = labels[index] || '';
    });
  });
}
function renderOrderRows(allRows) {
  const showCleanup = document.getElementById('cleanup-tools').open;
  const showSelection = showCleanup && (testFilter === 'test' || testFilter === 'real');
  document.getElementById('table-head').innerHTML = '<tr>' +
    (showSelection ? '<th>Seleção</th>' : '') +
    '<th>Referência</th><th>Canal</th><th>Cliente</th><th class="order-badge-column">Encomenda</th><th>Pagamento</th><th>Bruto</th><th>Taxas</th><th>Líquido</th><th class="order-badge-column">Entrega</th><th>Avaliação</th><th>Data</th>' +
    (showCleanup ? '<th>Ações</th>' : '') + '</tr>';
  const rows = filterRows(allRows);
  document.getElementById('results-count').textContent = `${rows.length} resultados (página atual)`;
  document.getElementById('table-body').innerHTML = rows.map(row => {
    const { payment, grossAmount, feeAmount, netAmount } = paymentAmounts(row);
    const selector = !showSelection ? '' : testFilter === 'test'
      ? `<td class="test-selection-cell"><input type="checkbox" data-select-test="${esc(row.id)}" aria-label="Selecionar encomenda ${esc(row.order_number)}" ${selectedTestOrders.has(row.id) ? 'checked' : ''}></td>`
      : testFilter === 'real'
        ? `<td class="test-selection-cell">${isDeletableDraft(row) ? `<input type="checkbox" data-select-draft="${esc(row.id)}" aria-label="Selecionar rascunho ${esc(row.order_number)}" ${selectedDraftOrders.has(row.id) ? 'checked' : ''}>` : ''}</td>`
        : '';
    return `<tr data-order="${row.id}">${selector}<td><strong>${esc(row.order_number)}</strong>${isNewOrder(row) ? ' <span class="new-tag">Nova</span>' : ''}<br>${esc(payment.provider_payment_id || '—')}</td><td>${esc(({website:'Site',whatsapp:'WhatsApp',instagram:'Instagram',other:'Outro'})[row.sales_channel] || 'Site')}${row.is_test ? ' · Teste' : ''}</td><td>${esc(row.customer_name || '—')}<br>${esc(row.customer_email || '')}</td><td>${badge(row.order_status)}</td><td>${paymentStatusDot(row)}</td><td>${money(grossAmount, row.currency)}</td><td>${feeAmount == null ? '—' : money(feeAmount,row.currency)}</td><td>${netAmount == null ? '—' : money(netAmount,row.currency)}</td><td>${deliverySummary(row)}</td><td>${reviewStatusHtml(row)}</td><td>${date(row.created_at)}</td>${showCleanup ? `<td>${!['paid','processing','partially_refunded','refunded'].includes(row.payment_status) && !row.paid_at && !Number(row.manual_received_amount || 0) ? `<button type="button" class="delete-order-button" data-delete-order="${esc(row.id)}" data-order-number="${esc(row.order_number)}" aria-label="Eliminar encomenda ${esc(row.order_number)}">Eliminar</button>` : '—'}</td>` : ''}</tr>`;
  }).join('');
  labelMobileTableCells();
  document.querySelectorAll('[data-order]').forEach(row => row.addEventListener('click', () => openOrder(row.dataset.order)));
  document.querySelectorAll('[data-delete-order]').forEach(button => button.addEventListener('click', async event => {
    event.stopPropagation();
    const id = button.dataset.deleteOrder;
    const reference = button.dataset.orderNumber;
    if (!window.confirm(`Eliminar definitivamente a encomenda ${reference}? Esta ação não pode ser anulada. Só é possível eliminar encomendas sem pagamentos reais.`)) return;
    button.disabled = true;
    try { await adminApi('delete-order', { id }); await loadOrders(); }
    catch (error) { window.alert(error.message || 'Não foi possível eliminar esta encomenda.'); button.disabled = false; }
  }));
  document.querySelectorAll('[data-select-test]').forEach(checkbox => {
    checkbox.addEventListener('click', event => event.stopPropagation());
    checkbox.addEventListener('change', event => {
      if (event.target.checked) selectedTestOrders.add(checkbox.dataset.selectTest);
      else selectedTestOrders.delete(checkbox.dataset.selectTest);
      updateBulkTestActions();
    });
  });
  document.querySelectorAll('[data-select-draft]').forEach(checkbox => {
    checkbox.addEventListener('click', event => event.stopPropagation());
    checkbox.addEventListener('change', event => {
      if (event.target.checked) selectedDraftOrders.add(checkbox.dataset.selectDraft);
      else selectedDraftOrders.delete(checkbox.dataset.selectDraft);
      updateBulkDraftActions();
    });
  });
  updateBulkTestActions();
  updateBulkDraftActions();
}

async function loadProjects() {
  await refreshLinkedReviews();
  document.getElementById('cleanup-tools').open = false;
  document.getElementById('cleanup-tools').hidden = true;
  selectedTestOrders.clear();
  selectedDraftOrders.clear();
  document.getElementById('test-bulk-actions').hidden = true;
  document.getElementById('draft-bulk-actions').hidden = true;
  document.getElementById('summary-grid').classList.add('projects-summary');
  const [result,manualResult] = await Promise.all([adminApi('list-projects'),adminApi('list-manual-orders')]);
  const projects = result.data || [];
  const manuals = (manualResult.data || []).map(order=>({
    ...order, manual_personalized: true, project_number: order.order_number,
    project_type: order.order_number === 'LE-20262311-01' ? 'Conjunto personalizado' : 'Encomenda manual · '+({instagram:'Instagram',whatsapp:'WhatsApp',other:'Outro'}[order.sales_channel]||'Outro'),
    fulfillment_status: order.order_status, event_date: order.expected_delivery_date,
  }));
  const rows = [...manuals,...projects].sort((a,b)=>Date.parse(b.created_at||0)-Date.parse(a.created_at||0));
  currentRows = rows;
  updateStatusOptions();
  document.getElementById('view-title').textContent = 'Encomendas personalizadas';
  // Mesmos quatro cartões que as encomendas diretas, mas todos com valores em euros.
  // Um orçamento por projeto: a versão mais recente. Não somar versões repetidas.
  const valued = rows.map(project => ({
    project, quote: project.manual_personalized
      ? {total_amount:project.total_amount,currency:project.currency}
      : projectQuoteWithSupplements(project)
  })).filter(item => item.quote);
  const totals = valued.reduce((sum, {project,quote}) => {
    const total = Number(quote.total_amount || 0);
    const received = Math.min(total, Math.max(0, project.manual_personalized ? Number(project.manual_received_amount || 0) : projectReceivedAmount(project)));
    sum.quoted += total;
    sum.outstanding += total - received;
    if (received > 0 && received < total) sum.partial += received;
    if (total > 0 && received >= total) sum.fullyPaid += received;
    if (project.payment_needs_confirmation && received > 0) sum.legacy += 1;
    return sum;
  }, { quoted:0,partial:0,fullyPaid:0,outstanding:0,legacy:0 });
  const legacyNote = totals.legacy ? `${totals.legacy} valor(es) histórico(s) por confirmar` : '';
  document.getElementById('summary-grid').innerHTML = [
    ['Valor orçamentado', privateOrderMoney(totals.quoted), 'Último orçamento de cada projeto'],
    ['Recebido parcialmente', privateOrderMoney(totals.partial), 'Sinais e pagamentos parciais'],
    ['Recebido a 100%', privateOrderMoney(totals.fullyPaid), legacyNote],
    ['Por receber', privateOrderMoney(totals.outstanding), 'Montante ainda em falta']
  ].map(item => `<div class="summary-card"><span>${item[0]}</span><strong>${item[1]}</strong>${item[2] ? `<small class="summary-card-note">${esc(item[2])}</small>` : ''}</div>`).join('');
  document.getElementById('table-head').innerHTML = '<tr><th>Referência</th><th>Canal</th><th>Cliente</th><th class="order-badge-column">Encomenda</th><th>Pagamento</th><th>Bruto</th><th>Taxas</th><th>Líquido</th><th class="order-badge-column">Entrega</th><th>Avaliação</th><th>Data</th></tr>';
  renderProjectRows(rows);
}

function renderProjectRows(allRows) {
  const rows = filterRows(allRows);
  document.getElementById('results-count').textContent = `${rows.length} resultados (lista carregada)`;
  document.getElementById('table-body').innerHTML = rows.map(row => {
    const quote = row.manual_personalized ? {total_amount:row.total_amount,currency:row.currency} : projectQuoteWithSupplements(row);
    const gross = quote ? Number(quote.total_amount || 0) : 0;
    const received = Math.min(gross, Math.max(0, row.manual_personalized ? Number(row.manual_received_amount||0) : projectReceivedAmount(row)));
    const {feeAmount,netAmount}=projectListPaymentAmounts(row);
    const channel=({website:'Site',whatsapp:'WhatsApp',instagram:'Instagram',other:'Outro'})[row.sales_channel] || '—';
    return `<tr ${row.manual_personalized ? 'data-manual-order' : 'data-project'}="${row.id}">
      <td><strong>${esc(row.project_number)}</strong>${(row.manual_personalized ? isNewOrder(row) : isNewProject(row)) ? ' <span class="new-tag">Novo</span>' : ''}<small class="project-row-subtitle">${esc(row.project_type)}</small></td>
      <td>${esc(channel)}</td>
      <td>${esc(row.customer_name)}<br>${esc(row.customer_email||'')}</td>
      <td>${row.manual_personalized && row.order_status==='draft' ? '<span class="status-badge">Em orçamento</span>' : badge(row.fulfillment_status)}</td>
      <td>${paymentStatusDot(row,true)}${row.payment_needs_confirmation && received > 0 ? '<small class="project-row-subtitle">Valor anterior por confirmar</small>' : ''}</td>
      <td>${quote ? money(gross,quote.currency) : '—'}</td>
      <td>${feeAmount == null ? '—' : money(feeAmount,quote?.currency||row.currency)}</td>
      <td>${netAmount == null ? '—' : money(netAmount,quote?.currency||row.currency)}</td>
      <td>${deliverySummary(row)}</td>
      <td>${reviewStatusHtml(row)}</td>
      <td>${date(row.created_at)}</td>
    </tr>`;
  }).join('');
  labelMobileTableCells();
  document.querySelectorAll('[data-project]').forEach(row => row.addEventListener('click', () => openProject(row.dataset.project)));
  document.querySelectorAll('[data-manual-order]').forEach(row => row.addEventListener('click', () => openOrder(row.dataset.manualOrder)));
}

function openDrawer(html) { drawer.classList.remove('is-editing'); if (unifiedEditorController) unifiedEditorController.abort(); drawer.querySelector('.unified-edit-bar')?.remove(); document.getElementById('drawer-content').innerHTML = html; backdrop.hidden = false; drawer.classList.add('open'); drawer.setAttribute('aria-hidden','false'); }
function closeDrawer() { drawer.classList.remove('open'); drawer.setAttribute('aria-hidden','true'); setTimeout(() => { backdrop.hidden = true; }, 250); }
document.getElementById('drawer-close').addEventListener('click', closeDrawer); backdrop.addEventListener('click', closeDrawer);

function personalizationHtml(value) {
  if (!value || typeof value !== 'object') return '<p class="personalization-empty">Sem personalização indicada.</p>';
  const labels = {soap:'Sabonete',colors:'Cores',fragrance:'Fragrância',customText:'Texto personalizado',color:'Cor',scent:'Fragrância',message:'Mensagem',size:'Tamanho',name:'Nome',notes:'Observações'};
  const rows = [];
  function walk(obj, prefix = '') {
    for (const [key, val] of Object.entries(obj)) {
      if (val == null || val === '' || val === '||' || val === '[]') continue;
      const label = (labels[key] || key.replace(/([a-z])([A-Z])/g,'$1 $2')).trim();
      const fullLabel = prefix ? prefix + ' · ' + label : label;
      if (typeof val === 'object' && !Array.isArray(val)) walk(val,fullLabel);
      else {
        const display = Array.isArray(val) ? val.filter(Boolean).join(', ') : String(val).split('|').map(v=>v.trim()).filter(Boolean).join(', ');
        if (display) rows.push('<div class="personalization-field"><span>'+esc(fullLabel)+'</span><strong>'+esc(display)+'</strong></div>');
      }
    }
  }
  walk(value);
  return rows.length ? '<div class="personalization-grid">'+rows.join('')+'</div>' : '<p class="personalization-empty">Sem personalização indicada.</p>';
}

async function markSeen(kind,id) {
  const row = currentRows.find(row => row.id === id);
  if (!row || row.admin_seen_at) return;
  try {
    await adminApi('mark-seen',{kind,id});
    row.admin_seen_at = new Date().toISOString();
    if (currentView === (kind === 'order' ? 'orders' : 'projects') || (kind==='order' && currentView==='projects')) await loadView();
  } catch (error) { console.warn('Não foi possível marcar como visto:',error); }
}

function unifiedDeliveryTask(record, kind, id) {
  const form = document.getElementById('admin-delivery-form');
  if (!form) return null;
  if (!form.reportValidity()) throw new Error('Revê a morada e os dados da entrega antes de guardar.');
  const method = form.elements.deliveryMethod.value;
  const shippingAddress = method === 'ctt' ? shippingAddressFrom(form) : normalizedShippingAddress(record.shipping_address);
  const trackingCode = method === 'ctt' ? form.elements.trackingCode.value.trim() : '';
  const meetingPlace = method === 'hand_delivery' ? form.elements.meetingPlace.value.trim() : '';
  const deliveryNotes = method ? form.elements.deliveryNotes.value.trim() : '';
  let meetingAt = null;
  if (method === 'hand_delivery' && form.elements.meetingAt.value) {
    const parsed = new Date(form.elements.meetingAt.value);
    if (!Number.isFinite(parsed.getTime())) throw new Error('A data da entrega não é válida.');
    meetingAt = parsed.toISOString();
  }
  const oldMeetingAt = record.delivery_method === 'hand_delivery' && record.delivery_meeting_at
    ? new Date(record.delivery_meeting_at).toISOString() : null;
  const changed = method !== (record.delivery_method || '')
    || JSON.stringify(shippingAddress) !== JSON.stringify(normalizedShippingAddress(record.shipping_address))
    || trackingCode !== (record.delivery_method === 'ctt' ? String(record.delivery_tracking_code || '').trim() : '')
    || meetingPlace !== (record.delivery_method === 'hand_delivery' ? String(record.delivery_meeting_place || '').trim() : '')
    || meetingAt !== oldMeetingAt
    || deliveryNotes !== String(record.delivery_notes || '').trim();
  return changed ? { label: 'Entrega', action: 'set-delivery', body: { kind, id, deliveryMethod: method, ...(method === 'ctt' ? {shippingAddress} : {}), trackingCode, meetingPlace, meetingAt, deliveryNotes } } : null;
}

function unifiedPaymentChoice(form, total) {
  const stage = form.elements.paymentStage.value;
  const custom = form.elements.receivedEuros;
  const amount = stage === 'unpaid' ? 0 : stage === 'half' ? Math.round(total / 2)
    : stage === 'paid' ? total : Math.round(Number(custom.value) * 100);
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > total
    || (stage === 'custom' && (!custom.value || amount <= 0 || amount >= total))) {
    throw new Error('O valor recebido é inválido. Confirma o estado do pagamento.');
  }
  return {amount, fullyPaid: stage === 'paid'};
}

function unifiedOrderTasks(record, id) {
  const tasks = [];
  const manual = document.getElementById('order-edit-form');
  const total = Number(record.total_amount || 0);
  let editedTotal = total;
  if (manual) {
    if (!manual.reportValidity()) throw new Error('Revê os dados da encomenda antes de guardar.');
    const fd = new FormData(manual);
    editedTotal = Math.round(Number(fd.get('totalEuros')) * 100);
    if (!Number.isSafeInteger(editedTotal) || editedTotal < 0) throw new Error('O total da encomenda não é válido.');
    const customerName = String(fd.get('customerName') || '').trim();
    const customerEmail = String(fd.get('customerEmail') || '').trim();
    const customerPhone = String(fd.get('customerPhone') || '').trim();
    const channel = String(fd.get('channel') || '');
    const editedItems=manualItemsFrom(manual);
    const notes = String(fd.get('notes') || '').trim();
    const changed = customerName !== String(record.customer_name || '').trim()
      || customerEmail.toLowerCase() !== String(record.customer_email || '').trim().toLowerCase()
      || customerPhone !== String(record.customer_phone || '').trim()
      || channel !== String(record.sales_channel || '')
      || JSON.stringify(editedItems) !== JSON.stringify((record.order_items||[]).map(item=>({description:String(item.name||'').trim(),quantity:Number(item.quantity),unitAmount:Number(item.unit_amount)})))
      || editedTotal !== total || notes !== String(record.notes || '').trim()
      || String(fd.get('expectedDeliveryDate') || '') !== String(record.expected_delivery_date || '');
    if (changed) tasks.push({label:'Dados da encomenda',action:'edit-manual-order',body:{
      id, customerName, customerEmail, customerPhone, channel, items:editedItems, totalAmount:editedTotal, notes,
      expectedDeliveryDate: fd.get('expectedDeliveryDate') || null, markPaid:false
    }});
  }
  const delivery = unifiedDeliveryTask(record,'order',id);
  if (delivery) tasks.push(delivery);
  const status = document.querySelector('#order-status-form select[name=status]')?.value || '';
  if (status && status !== record.order_status) tasks.push({label:'Estado',action:'update-order',body:{id,orderStatus:status}});
  const payment = document.getElementById('order-payment-form');
  if (payment) {
    const choice = unifiedPaymentChoice(payment,editedTotal);
    const previous = Number(record.manual_received_amount || 0);
    if (choice.amount < previous && !window.confirm('Estás a reduzir o valor anteriormente recebido. Confirmas que é uma correção?')) return null;
    const changed = choice.amount !== previous || choice.fullyPaid;
    if (changed) {
      if (choice.fullyPaid && !window.confirm('Confirmas que já recebeste o valor total desta encomenda?')) return null;
      tasks.push({label:'Pagamento',action:'set-manual-payment',body:{
        id, receivedAmount:choice.amount, fullyPaid:choice.fullyPaid,
        confirmReduction:choice.amount<previous, paymentMethod:payment.elements.paymentMethod.value
      }});
    }
  }
  return tasks;
}

function unifiedProjectTasks(record, id) {
  const tasks = [];
  const notes = document.getElementById('project-admin-notes')?.value.trim() || '';
  if (notes !== String(record.admin_notes || '').trim()) tasks.push({label:'Notas internas',action:'update-project-notes',body:{id,notes}});
  const delivery = unifiedDeliveryTask(record,'project',id);
  if (delivery) tasks.push(delivery);
  const status = document.querySelector('#project-fulfillment-form select[name=status]')?.value || '';
  if (status && status !== String(record.fulfillment_status || '')) tasks.push({label:'Estado',action:'set-project-fulfillment',body:{id,fulfillmentStatus:status}});
  const quoteForm = document.getElementById('quote-form');
  let hasNewQuote = false;
  if (quoteForm) {
    const rows = [...quoteForm.querySelectorAll('.quote-row')];
    hasNewQuote = rows.length > 1 || rows.some(row => String(row.querySelector('[name=description]').value || '').trim() || String(row.querySelector('[name=unit]').value || '').trim()) || Boolean(quoteForm.elements.quoteNotes.value.trim());
    if (hasNewQuote) {
      if (!quoteForm.reportValidity()) throw new Error('Preenche a descrição, quantidade e preço de cada linha do novo orçamento.');
      const items = rows.map(row => ({
        description:row.querySelector('[name=description]').value.trim(),
        quantity:Number(row.querySelector('[name=quantity]').value),
        unitAmount:Math.round(Number(row.querySelector('[name=unit]').value)*100)
      }));
      if (items.some(item=>!item.description || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || !Number.isSafeInteger(item.unitAmount) || item.unitAmount < 0)) throw new Error('Revê os valores do novo orçamento.');
      tasks.push({label:'Novo orçamento (rascunho)',action:'create-quote',body:{
        projectId:id,items,notes:quoteForm.elements.quoteNotes.value
      }});
    }
  }
  const paymentForm = document.getElementById('project-payment-form');
  if (paymentForm) {
    const quote = projectQuoteWithSupplements(record);
    const total = Number(quote?.total_amount || 0);
    const choice = unifiedPaymentChoice(paymentForm,total);
    const previous = projectReceivedAmount(record);
    const changed = choice.amount !== previous || Boolean(record.payment_needs_confirmation);
    if (changed && hasNewQuote) throw new Error('Guarda primeiro o novo orçamento e depois atualiza o pagamento, para os valores não se misturarem.');
    if (changed) {
      if (choice.amount < previous && !window.confirm('Confirmas a redução do valor registado como recebido?')) return null;
      if (choice.fullyPaid && previous !== total && !window.confirm('Confirmas que recebeste o pagamento integral deste orçamento?')) return null;
      tasks.push({label:'Pagamento',action:'set-project-payment',body:{
        id,receivedAmount:choice.amount,confirmReduction:choice.amount<previous
      }});
    }
  }
  return tasks;
}

function setupUnifiedDetailEditor(kind, record, id) {
  const root = document.getElementById('drawer-content');
  if (!record.is_test && !record.stripe_checkout_session_id?.startsWith('cs_test_')) {
    setupInvoicing({ root, kind, id, call: invoiceApi, escape: esc, money });
  }
  const nif = document.createElement('label');
  nif.innerHTML = 'NIF <input inputmode="numeric" maxlength="9" pattern="[0-9]{9}" placeholder="Sem NIF" aria-label="NIF" readonly>';
  const nifInput = nif.querySelector('input');
  nifInput.value = record.customer_nif || '';
  root.querySelector('.detail-grid')?.append(nif);
  const editor = document.getElementById(kind === 'order' ? 'order-edit-form' : 'quote-form');
  if (editor) editor.closest(kind === 'order' ? '.detail-section' : '.project-quote-subsection')?.classList.add('detail-edit-section');
  if (kind === 'project') {
    const notesForm = document.getElementById('project-notes-form');
    if (notesForm) {
      const readOnly = document.createElement('p');
      readOnly.className = 'detail-readonly-notes';
      readOnly.textContent = record.admin_notes || 'Sem notas internas.';
      notesForm.before(readOnly);
    }
  } else if (record.notes) {
    const section = document.createElement('div');
    section.className = 'detail-section detail-static-notes';
    section.innerHTML = '<h3>Notas internas</h3><p>' + esc(record.notes) + '</p>';
    root.querySelector('.detail-section')?.after(section);
  }
  // Na gestão de encomendas, apresentar primeiro artigos e notas,
  // seguindo-se estados, pagamento e entrega. Mantém os mesmos formulários e IDs.
  if (kind === 'order') {
    const sections = [...root.children].filter(node => node.classList?.contains('detail-section'));
    const byTitle = new Map(sections.map(section => [
      section.querySelector('h3')?.textContent?.trim() || '', section
    ]));
    const item = byTitle.get('Artigos e personalização');
    const notes = byTitle.get('Notas internas');
    const customer = sections[0];
    if (item && customer) customer.after(item);
    if (notes && item) item.after(notes);
  }
  const status = root.querySelector(kind === 'order' ? '#order-status-form select[name=status]' : '#project-fulfillment-form select[name=status]');
  if (status) {
    const current = kind === 'order' ? record.order_status : (record.fulfillment_status || '');
    if (![...status.options].some(option=>option.value===String(current||''))) {
      const option = document.createElement('option');
      option.value = current || '';
      option.textContent = current ? (ORDER_LABELS[current] || current) : 'Por definir';
      status.prepend(option);
    }
    status.value = current || '';
  }
  const bar = document.createElement('div');
  bar.className = 'unified-edit-bar';
  bar.innerHTML = '<p class="unified-edit-feedback" role="status" aria-live="polite"></p>'
    + '<button type="button" class="secondary unified-cancel" hidden>Cancelar</button>'
    + '<button type="button" class="unified-save" hidden>Guardar alterações</button>'
    + '<button type="button" class="unified-start">Editar</button>';
  // Botões no fluxo normal: só aparecem após percorrer todos os detalhes.
  root.append(bar);
  const start=bar.querySelector('.unified-start'),cancel=bar.querySelector('.unified-cancel'),save=bar.querySelector('.unified-save'),feedback=bar.querySelector('.unified-edit-feedback');
  const setEditMode = value => {
    drawer.classList.toggle('is-editing',value);
    nifInput.readOnly = !value;
    start.hidden=value; cancel.hidden=!value; save.hidden=!value;
    if (value) root.scrollTo({top:0,behavior:'smooth'});
  };
  start.addEventListener('click',()=>{feedback.textContent='';setEditMode(true);});
  cancel.addEventListener('click',()=>{drawer.classList.remove('is-editing');(kind==='order'?openOrder(id):openProject(id));});
  save.addEventListener('click',async()=>{
    if(save.disabled)return;
    feedback.textContent='';
    let tasks;
    try{tasks=kind==='order'?unifiedOrderTasks(record,id):unifiedProjectTasks(record,id);}
    catch(error){feedback.textContent=error.message||'Verifica os campos antes de guardar.';return;}
    if(tasks===null)return;
    if (nifInput.value !== (record.customer_nif || '')) {
      if (!nifInput.reportValidity()) return;
      tasks.unshift({label:'NIF', action:'set-customer-nif', body:{kind,id,nif:nifInput.value}});
    }
    if(!tasks.length){setEditMode(false);feedback.textContent='Sem alterações para guardar.';return;}
    save.disabled=true;cancel.disabled=true;start.disabled=true;
    let completed=0;
    try{
      for(const task of tasks){feedback.textContent='A guardar: '+task.label+'…';await adminApi(task.action,task.body);completed++;if(task.action==='set-delivery'&&task.body.deliveryMethod==='ctt')syncCttTracking().catch(error=>console.warn('Sincronização CTT:',error.message));}
      if(kind==='order'){await loadOrders();await openOrder(id);}
      else{await loadProjects();await openProject(id);}
    }catch(error){
      feedback.textContent=(completed?'Foram guardadas '+completed+' de '+tasks.length+' alterações. ':'')
        +(error.message||'Não foi possível guardar todas as alterações.')+(completed?' Atualiza a encomenda e confirma os restantes dados.':'');
      save.disabled=false;cancel.disabled=false;start.disabled=false;
    }
  });
  // Evita que Enter em formulários antigos guarde só uma secção.
  if(unifiedEditorController) unifiedEditorController.abort();
  unifiedEditorController=new AbortController();
  root.addEventListener('submit',event=>{
    if(event.target.matches('#order-status-form,#order-payment-form,#order-edit-form,#admin-delivery-form,#project-fulfillment-form,#project-payment-form,#project-notes-form,#quote-form')){
      event.preventDefault();event.stopImmediatePropagation();
      if(drawer.classList.contains('is-editing'))save.click();
    }
  },{capture:true,signal:unifiedEditorController.signal});
}

async function openOrder(id) {
  openDrawer('<p>A carregar…</p>');
  try {
    const order = await adminApi('get-order', { id });
    const { payment, grossAmount, feeAmount, netAmount } = paymentAmounts(order);
    const receivedAmount = orderReceivedAmount(order);
    const totalAmount = Number(order.total_amount || 0);
    const paymentStage = order.payment_status === 'paid' ? 'paid' : receivedAmount === 0 ? 'unpaid'
      : Math.abs(receivedAmount * 2 - totalAmount) <= 1 ? 'half' : 'custom';
    const paymentEditor = order.payment_provider === 'manual' && order.payment_status === 'unpaid'
      ? `<form id="order-payment-form" class="order-payment-form">
          <label>Estado do pagamento
            <select name="paymentStage" id="order-payment-stage">
              ${[['unpaid','Por pagar'],['half','50% pago'],['custom','Pagamento parcial (outro valor)'],['paid','Pago (100%)']].map(([value,label]) => `<option value="${value}" ${paymentStage===value?'selected':''}>${label}</option>`).join('')}
            </select>
          </label>
          <label id="order-payment-custom-field" hidden>Montante recebido acumulado (€)
            <input name="receivedEuros" type="number" min="0.01" max="${(totalAmount/100).toFixed(2)}" step="0.01" value="${(receivedAmount/100).toFixed(2)}">
          </label>
          <label>Método de pagamento
            <select name="paymentMethod"><option value="mbway">MB WAY</option><option value="transferencia">Transferência bancária</option><option value="numerario">Numerário</option><option value="outro">Outro</option></select>
          </label>
          <div id="order-payment-preview" class="order-payment-preview" aria-live="polite"></div>
          <p class="order-payment-hint">O montante corresponde ao total recebido até agora, não apenas ao último pagamento.</p>
          <p id="order-payment-error" class="error" role="alert"></p>
          <button type="submit">Guardar pagamento</button>
        </form>` : '';
    openDrawer(`<p class="eyebrow">Encomenda</p><h2>${esc(order.order_number)}</h2>
      <div class="detail-section"><div class="detail-grid"><p><strong>Cliente</strong>${esc(order.customer_name || '—')}</p><p><strong>Email</strong>${esc(order.customer_email || '—')}</p><p><strong>Telefone</strong>${esc(order.customer_phone || '—')}</p><p><strong>Total</strong>${money(order.total_amount,order.currency)}</p><p><strong>Entrega prevista</strong>${esc(order.expected_delivery_date || 'Por definir')}</p></div></div>
      <div class="detail-section"><h3>Estado da encomenda</h3><p class="order-current-status">${order.payment_provider==='manual' && order.order_status==='draft' ? 'Em orçamento' : badge(order.order_status)}</p><form class="status-form" id="order-status-form"><select name="status">${(order.payment_provider === 'manual' ? ['draft','confirmed','review','awaiting_details','production','ready_to_ship','shipped','completed','cancelled'] : ['confirmed','review','awaiting_details','production','ready_to_ship','shipped','completed','cancelled']).map(status => `<option value="${status}" ${status===order.order_status?'selected':''}>${ORDER_LABELS[status]}</option>`).join('')}</select><button>Guardar estado</button></form></div>
      <div class="detail-section"><h3>Estado do pagamento</h3>
        <p class="order-current-status">${orderPaymentBadge(order)}</p>
        <div class="detail-grid order-payment-summary">
          <p><strong>Total do pedido</strong>${money(totalAmount,order.currency)}</p>
          <p><strong>Recebido</strong>${money(receivedAmount,order.currency)}</p>
          <p><strong>Por receber</strong>${money(Math.max(0,totalAmount-receivedAmount),order.currency)}</p>
        </div>
        ${paymentEditor}
      </div>
      ${reviewPanelHtml(order)}
      ${deliveryFormHtml(order)}
      <div class="detail-section"><h3>Detalhes financeiros — ${order.payment_provider === 'manual' ? 'manual' : 'Stripe'}</h3><div class="detail-grid">${order.payment_provider === 'manual' ? '' : `<p><strong>Payment Intent</strong>${esc(payment.provider_payment_id || '—')}</p><p><strong>Charge</strong>${esc(payment.provider_charge_id || '—')}</p>`}<p><strong>Bruto</strong>${money(grossAmount,order.currency)}</p><p><strong>Taxas</strong>${feeAmount==null?'—':money(feeAmount,order.currency)}</p><p><strong>Líquido recebido</strong>${netAmount==null?'—':money(netAmount,order.currency)}</p><p><strong>Reembolsos</strong>${money(payment.refunded_amount,order.currency)}</p></div></div>
      ${order.payment_provider === 'manual' ? `<div class="detail-section"><h3>Dados da encomenda</h3>
        <form id="order-edit-form" class="order-edit-form">
          <label>Nome do cliente<input name="customerName" value="${esc(order.customer_name || '')}" required maxlength="160"></label>
          <label>Email<input type="email" name="customerEmail" value="${esc(order.customer_email || '')}"></label>
          <label>Telefone<input name="customerPhone" value="${esc(order.customer_phone || '')}"></label>
          <label>Canal<select name="channel">${[['instagram','Instagram'],['whatsapp','WhatsApp'],['other','Outro']].map(([v,l])=>`<option value="${v}" ${order.sales_channel===v?'selected':''}>${l}</option>`).join('')}</select></label>
          <div class="manual-items-field"><span class="manual-items-title">Artigos da encomenda</span>
            <div class="manual-order-lines">${(order.order_items||[]).map((item,index)=>`<div class="manual-order-line">
              <label>Produto / descrição<input name="description" value="${esc(item.name||'')}" required maxlength="240"></label>
              <label>Quantidade<input name="quantity" type="number" min="1" max="10000" step="1" value="${Number(item.quantity||1)}" required></label>
              <label>Preço unitário (€)<input name="unitEuros" type="number" min="0" step="0.01" value="${(Number(item.unit_amount||0)/100).toFixed(2)}" required></label><div class="manual-line-subtotal">Subtotal <strong>${money(item.line_amount,order.currency)}</strong></div>
              <button type="button" class="secondary manual-remove-line" ${index===0?'hidden':''}>Remover</button>
            </div>`).join('')}</div>
            <button type="button" class="secondary manual-add-line">+ Acrescentar alínea</button>
          </div>
          <label>Total da encomenda (€)<input type="number" name="totalEuros" min="0" step="0.01" value="${(Number(order.total_amount)/100).toFixed(2)}" readonly required></label>
          <label>Data prevista de entrega (opcional)<input name="expectedDeliveryDate" type="date" value="${esc(order.expected_delivery_date || '')}"></label>
          <label>Notas<textarea name="notes" rows="3">${esc(order.notes || '')}</textarea></label>
          <p id="order-edit-error" class="error" role="alert"></p>
          <button type="submit">Guardar alterações</button>
        </form></div>` : ''}
      <div class="detail-section"><h3>Artigos e personalização</h3>${order.order_items.map(item => `<div class="line-item"><strong>${esc(item.quantity)} × ${esc(item.name)}</strong><p>${money(item.line_amount,order.currency)}</p>${personalizationHtml(item.personalization)}</div>`).join('')}</div>
      <div class="detail-section"><h3>Ficheiros privados</h3>${filesHtml(order.attachments)}</div>`);
    document.getElementById('order-status-form').addEventListener('submit', async event => { event.preventDefault(); await adminApi('update-order',{id,orderStatus:new FormData(event.currentTarget).get('status')}); await openOrder(id); await loadView(); });
    bindDeliveryForm(order,'order',id);
    bindLinkedReview(order,'order');
    const itemEditForm=document.getElementById('order-edit-form');
    if(itemEditForm) bindManualLines(itemEditForm,itemEditForm.querySelector('.manual-add-line'));
    const paymentForm = document.getElementById('order-payment-form');
    if (paymentForm) {
      const stageSelect = document.getElementById('order-payment-stage');
      const customField = document.getElementById('order-payment-custom-field');
      const receivedInput = paymentForm.elements.receivedEuros;
      const preview = document.getElementById('order-payment-preview');
      const paymentError = document.getElementById('order-payment-error');
      const calculatePayment = () => {
        const stage = stageSelect.value;
        if (stage === 'unpaid') return 0;
        if (stage === 'half') return Math.round(totalAmount / 2);
        if (stage === 'paid') return totalAmount;
        const euros = Number(receivedInput.value);
        return Number.isFinite(euros) ? Math.round(euros * 100) : NaN;
      };
      const updatePaymentPreview = () => {
        customField.hidden = stageSelect.value !== 'custom';
        const amount = calculatePayment();
        const valid = Number.isSafeInteger(amount) && amount >= 0 && amount <= totalAmount &&
          (stageSelect.value !== 'custom' || (amount > 0 && amount < totalAmount));
        preview.textContent = valid
          ? 'Recebido: ' + money(amount,order.currency) + ' · Em falta: ' + money(totalAmount-amount,order.currency)
          : 'Indica um valor recebido entre 0 € e o total da encomenda.';
        preview.dataset.invalid = String(!valid);
        return valid;
      };
      stageSelect.addEventListener('change', updatePaymentPreview);
      receivedInput.addEventListener('input', updatePaymentPreview);
      updatePaymentPreview();
      paymentForm.addEventListener('submit', async event => {
        event.preventDefault();
        paymentError.textContent = '';
        if (!updatePaymentPreview()) { paymentError.textContent = 'O valor recebido não é válido.'; return; }
        const amount = calculatePayment();
        let confirmReduction = false;
        if (amount < receivedAmount) {
          if (!window.confirm('Estás a reduzir o valor registado como recebido. Confirma que se trata de uma correção.')) return;
          confirmReduction = true;
        }
        const fullyPaid = stageSelect.value === 'paid';
        if (fullyPaid && !window.confirm('Confirmas que recebeste o valor total desta encomenda?')) return;
        const button = paymentForm.querySelector('button[type="submit"]');
        button.disabled = true;
        try {
          await adminApi('set-manual-payment', {
            id, receivedAmount: amount, fullyPaid, confirmReduction,
            paymentMethod: paymentForm.elements.paymentMethod.value
          });
          await loadView();
          await openOrder(id);
        } catch (error) {
          paymentError.textContent = error.message || 'Não foi possível guardar o pagamento.';
          button.disabled = false;
        }
      });
    }
    if (order.payment_provider === 'manual') {
      const form = document.getElementById('order-edit-form');
      form.addEventListener('submit', async event => {
        event.preventDefault();
        const button = form.querySelector('button[type="submit"]');
        const error = document.getElementById('order-edit-error');
        const values = new FormData(form);
        error.textContent = '';
        button.disabled = true;
        try {
          await adminApi('edit-manual-order', {
            id, customerName: values.get('customerName'),
            customerEmail: values.get('customerEmail'), customerPhone: values.get('customerPhone'),
            channel: values.get('channel'), items: manualItemsFrom(event.currentTarget),
            totalAmount: Math.round(Number(values.get('totalEuros')) * 100),
            expectedDeliveryDate: values.get('expectedDeliveryDate') || null,
            notes: values.get('notes'), markPaid: false
          });
          await loadView();
          await openOrder(id);
        } catch (cause) {
          error.textContent = cause.message || 'Não foi possível guardar as alterações.';
          button.disabled = false;
        }
      });
    }
    setupUnifiedDetailEditor('order',order,id);
    bindFiles();
    await markSeen('order',id);

  } catch (error) { openDrawer(`<p class="error">${esc(error.message)}</p>`); }
}

async function openProject(id) {
  openDrawer('<p>A carregar…</p>');
  try {
    const project = await adminApi('get-project', { id });
    const quote = projectQuoteWithSupplements(project);
    const total = quote ? Number(quote.total_amount || 0) : 0;
    const received = Math.min(total, Math.max(0, projectReceivedAmount(project)));
    const stage = projectPaymentStage(project);
    const paymentSelection = stage === 'half_paid' ? 'half'
      : stage === 'partially_paid' ? 'custom' : stage === 'paid' ? 'paid' : 'unpaid';
    const linkedCheckout = (project.quotes || []).some(item => Boolean(item.order_id)) || Boolean(project.orders?.length);
    const projectPaymentEditor = quote && total > 0 && !linkedCheckout
      ? `<form id="project-payment-form" class="order-payment-form">
          <label>Estado do pagamento
            <select name="paymentStage" id="project-payment-stage">
              ${[['unpaid','Por pagar'],['half','50% pago'],['custom','Pagamento parcial (outro valor)'],['paid','Pago (100%)']].map(([value,label]) =>
                `<option value="${value}" ${paymentSelection === value ? 'selected' : ''}>${label}</option>`).join('')}
            </select>
          </label>
          <label id="project-payment-custom-field" hidden>Montante recebido acumulado (€)
            <input name="receivedEuros" type="number" min="0.01" step="0.01" max="${(total/100).toFixed(2)}" value="${(received/100).toFixed(2)}">
          </label>
          <div id="project-payment-preview" class="order-payment-preview" aria-live="polite"></div>
          <p class="order-payment-hint">Regista o total recebido até hoje, incluindo qualquer sinal de 50%.</p>
          <p id="project-payment-error" class="error" role="alert"></p>
          <button type="submit">Guardar pagamento</button>
        </form>`
      : `<p class="order-payment-hint">${linkedCheckout ? 'Pagamento associado a uma encomenda de checkout. Consulta essa encomenda para o atualizar.' : 'Guarda primeiro um orçamento com valor para registares o pagamento.'}</p>`;
    openDrawer(`<p class="eyebrow">Projeto personalizado</p><h2>${esc(project.project_number)}</h2>
      <div class="detail-section"><div class="detail-grid"><p><strong>Cliente</strong>${esc(project.customer_name)}</p><p><strong>Email</strong>${esc(project.customer_email)}</p><p><strong>Telefone</strong>${esc(project.customer_phone||'—')}</p><p><strong>Data do evento</strong>${esc(project.event_date||'—')}</p><p><strong>Ocasião</strong>${esc(project.occasion)}</p><p><strong>Tipo</strong>${esc(project.project_type)}</p><p><strong>Quantidade</strong>${esc(projectUnitCount(project) ? projectUnitCount(project)+' unidades' : project.approximate_quantity||'—')}</p><p><strong>Orçamento indicado</strong>${esc(project.approximate_budget||'—')}</p></div><h3 style="margin-top:1rem">Ideia</h3><p>${esc(project.idea)}</p></div>
      <div class="detail-section">
        <h3>Estado da encomenda</h3>
        <p class="order-current-status">${badge(project.fulfillment_status)}</p>
        <form class="status-form" id="project-fulfillment-form">
          <select name="status">${PROJECT_FULFILLMENT_STATES.map(status =>
            `<option value="${status}" ${status===project.fulfillment_status ? 'selected' : ''}>${ORDER_LABELS[status]}</option>`).join('')}</select>
          <button>Guardar estado</button>
        </form>
      </div>
      <div class="detail-section">
        <h3>Estado do pagamento</h3>
        <p class="order-current-status">${projectPaymentBadge(project)}</p>
        <div class="detail-grid order-payment-summary">
          <p><strong>Valor orçamentado</strong>${quote ? money(total,quote.currency) : '—'}</p>
          <p><strong>Valor recebido</strong>${quote ? money(received,quote.currency) : '—'}</p>
          <p><strong>Por receber</strong>${quote ? money(Math.max(0,total-received),quote.currency) : '—'}</p>
        </div>
        ${project.payment_needs_confirmation && received > 0
          ? '<p class="legacy-payment-note">O valor recebido foi importado do antigo estado “Pago” e do orçamento. Confirma-o no formulário para retirar este aviso.</p>' : ''}
        ${projectPaymentEditor}
      </div>
      ${reviewPanelHtml(project)}
      ${supplementOrders(project).length ? `<div class="detail-section"><h3>Artigos adicionais · envio conjunto</h3>${supplementOrders(project).map(o=>`<div class="detail-section"><p><strong>${esc(o.order_number)}</strong> · ${money(o.total_amount,o.currency)} · ${orderPaymentBadge(o)}</p>${(o.order_items||[]).map(i=>`<p>${esc(i.quantity)} × ${esc(i.name)} · ${money(i.line_amount,o.currency)}</p>`).join('')}<button type="button" class="secondary" data-project-supplement="${esc(o.id)}">Ver adicional e link de pagamento</button></div>`).join('')}</div>` : ''}
      ${deliveryFormHtml(project)}
      <div class="detail-section"><h3>Ficheiros privados</h3>${filesHtml(project.attachments)}</div>
      <div class="detail-section" id="project-quote-section"><h3>Orçamento e notas</h3>
      <div class="project-quote-subsection"><h4>Notas internas do projeto</h4><p class="internal-notes-help">Regista aqui as confirmações, preferências e detalhes de entrega combinados com o cliente. Estas notas não são enviadas ao cliente.</p><form id="project-notes-form" class="project-notes-form"><label for="project-admin-notes">Notas do projeto</label><textarea id="project-admin-notes" name="notes" rows="6" maxlength="4000" placeholder="Ex.: Produtos, cores, fragrância, entrega e detalhes acordados">${esc(project.admin_notes || '')}</textarea><div class="project-notes-actions"><button type="submit">Guardar notas</button><span id="project-notes-feedback" role="status" aria-live="polite"></span></div></form></div>
      <div class="project-quote-subsection"><h4>Novo orçamento</h4><p class="quote-note">Ao guardares as alterações, este orçamento fica em rascunho. Não é enviado automaticamente.</p><form id="quote-form"><div id="quote-lines"><div class="quote-row"><input name="description" placeholder="Descrição" required/><input name="quantity" type="number" min="1" value="1" required/><input name="unit" type="number" min="0" step="0.01" placeholder="€/un" required/></div></div><label class="quote-client-notes-label" for="quote-client-notes">Observações para a cliente (opcional)</label><textarea id="quote-client-notes" name="quoteNotes" rows="3" maxlength="2000" placeholder="Estas observações só ficam visíveis quando enviares o orçamento."></textarea><div class="quote-actions"><button type="button" class="secondary" id="add-quote-line">+ Linha</button><button type="submit">Guardar rascunho</button></div></form></div>
      <div class="project-quote-subsection"><h4>Orçamentos guardados</h4>${(project.quotes||[]).map(q=>`<div class="quote-history-entry"><p><strong>v${q.version}</strong> · ${badge(q.status)} · ${money(q.total_amount,q.currency)} · válido até ${esc(q.valid_until||'—')}</p>${q.status==='draft'?`${(project.attachments||[]).filter(f=>f.quote_id===q.id).map(f=>`<p>${esc(f.original_name)} · ${f.status==='verified'?'Anexado':'Por concluir'} <button type="button" data-remove-mockup="${esc(f.id)}">Remover</button></p>`).join('')}<label>Mockups visuais (JPG/PNG, até 10 MB por imagem)<input type="file" accept="image/jpeg,image/png" multiple data-quote-mockups="${esc(q.id)}"></label><span role="status" data-mockup-feedback="${esc(q.id)}"></span><button type="button" class="secondary" data-send-quote="${esc(q.id)}">Enviar orçamento</button><button type="button" class="delete-order-button" data-delete-draft-quote="${esc(q.id)}" data-quote-version="${esc(q.version)}">Eliminar</button>`:`<button type="button" class="secondary" data-view-quote-email="${esc(q.id)}">Ver email enviado</button>`}</div>`).join('')||'<p>Nenhum orçamento guardado.</p>'}</div>
      </div>`);
    document.querySelectorAll('[data-project-supplement]').forEach(button=>button.addEventListener('click',()=>openOrder(button.dataset.projectSupplement)));
    bindDeliveryForm(project,'project',id);
    bindLinkedReview(project,'project');
    async function saveProjectNotes() {
      const notes = document.getElementById('project-admin-notes').value.trim();
      if (notes !== (project.admin_notes || '').trim()) {
        await adminApi('update-project-notes', { id, notes });
        project.admin_notes = notes;
      }
      document.getElementById('project-notes-feedback').textContent = 'Notas guardadas.';
    }
    document.getElementById('project-notes-form').addEventListener('submit', async event => {
      event.preventDefault();
      const button = event.currentTarget.querySelector('button[type="submit"]');
      const feedback = document.getElementById('project-notes-feedback');
      feedback.textContent = '';
      button.disabled = true;
      try { await saveProjectNotes(); }
      catch (error) { feedback.textContent = error.message || 'Não foi possível guardar as notas.'; }
      finally { button.disabled = false; }
    });
    document.getElementById('project-fulfillment-form').addEventListener('submit', async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const button = form.querySelector('button[type="submit"],button');
      button.disabled = true;
      try {
        await adminApi('set-project-fulfillment', { id, fulfillmentStatus: new FormData(form).get('status') });
        await loadProjects();
        await openProject(id);
      } catch (error) { window.alert(error.message || 'Não foi possível guardar o estado da encomenda.'); button.disabled = false; }
    });
    const paymentForm = document.getElementById('project-payment-form');
    if (paymentForm) {
      const select = document.getElementById('project-payment-stage');
      const customField = document.getElementById('project-payment-custom-field');
      const input = paymentForm.elements.receivedEuros;
      const preview = document.getElementById('project-payment-preview');
      const errorElement = document.getElementById('project-payment-error');
      const proposed = () => {
        if (select.value === 'unpaid') return 0;
        if (select.value === 'half') return Math.round(total / 2);
        if (select.value === 'paid') return total;
        const euros = Number(input.value);
        return input.value && Number.isFinite(euros) ? Math.round(euros * 100) : NaN;
      };
      const update = () => {
        customField.hidden = select.value !== 'custom';
        const amount = proposed();
        const valid = Number.isSafeInteger(amount) && amount >= 0 && amount <= total &&
          (select.value !== 'custom' || (amount > 0 && amount < total));
        preview.dataset.invalid = String(!valid);
        preview.textContent = valid
          ? 'Recebido: ' + money(amount) + ' · Em falta: ' + money(total - amount)
          : 'Indica um montante entre 0 € e o valor orçamentado.';
        return valid;
      };
      select.addEventListener('change', update);
      input.addEventListener('input', update);
      update();
      paymentForm.addEventListener('submit', async event => {
        event.preventDefault();
        errorElement.textContent = '';
        if (!update()) { errorElement.textContent = 'Montante recebido inválido.'; return; }
        const amount = proposed();
        let confirmReduction = false;
        if (amount < received) {
          if (!window.confirm('Confirmas que queres reduzir o valor já registado como recebido?')) return;
          confirmReduction = true;
        }
        if (select.value === 'paid' && received !== total &&
          !window.confirm('Confirmas que recebeste a totalidade deste orçamento?')) return;
        const button = paymentForm.querySelector('button[type="submit"]');
        button.disabled = true;
        try {
          await adminApi('set-project-payment', { id, receivedAmount: amount, confirmReduction });
          await loadProjects();
          await openProject(id);
        } catch (cause) { errorElement.textContent = cause.message || 'Não foi possível guardar o pagamento.'; button.disabled = false; }
      });
    }
    document.getElementById('add-quote-line').addEventListener('click', () => document.getElementById('quote-lines').insertAdjacentHTML('beforeend','<div class="quote-row"><input name="description" placeholder="Descrição" required/><input name="quantity" type="number" min="1" value="1" required/><input name="unit" type="number" min="0" step="0.01" placeholder="€/un" required/></div>'));
    document.getElementById('quote-form').addEventListener('submit', async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const submit = form.querySelector('button[type="submit"]');
      submit.disabled = true;
      const rows = [...form.querySelectorAll('.quote-row')];
      const items = rows.map(row => ({
        description: row.querySelector('[name=description]').value,
        quantity: Number(row.querySelector('[name=quantity]').value),
        unitAmount: Math.round(Number(row.querySelector('[name=unit]').value) * 100)
      }));
      try {
        await saveProjectNotes();
        await adminApi('create-quote', { projectId: id, items, notes: form.elements.quoteNotes.value });
        alert('Orçamento guardado como rascunho. Não foi enviado ao cliente.');
        await openProject(id);
        await loadProjects();
      } catch (error) {
        alert(error.message || 'Não foi possível guardar o orçamento.');
        submit.disabled = false;
      }
    });
    document.querySelectorAll('[data-view-quote-email]').forEach(button => button.addEventListener('click', () => openQuoteEmail(button.dataset.viewQuoteEmail)));
    document.querySelectorAll('[data-remove-mockup]').forEach(button => button.addEventListener('click', async () => {
      try { await adminApi('remove-quote-mockup', { id: button.dataset.removeMockup }); await openProject(id); }
      catch (error) { alert(error.message); }
    }));
    document.querySelectorAll('[data-quote-mockups]').forEach(input => input.addEventListener('change', async () => {
      const feedback = document.querySelector('[data-mockup-feedback="' + input.dataset.quoteMockups + '"]');
      const buttons = document.querySelectorAll('[data-send-quote]');
      input.disabled = true;
      buttons.forEach(button => button.disabled = true);
      try {
        const files = [...input.files];
        if (files.some(file => !['image/jpeg','image/png'].includes(file.type) || file.size > 10*1024*1024 || !file.size)) throw new Error('Escolhe imagens JPG/PNG até 10 MB.');
        for (const file of files) {
          feedback.textContent = 'A carregar ' + file.name + '…';
          const prepared = await adminApi('prepare-quote-mockup', { quoteId: input.dataset.quoteMockups, fileName: file.name, mimeType: file.type, sizeBytes: file.size });
          const { error } = await supabase.storage.from('private-references').uploadToSignedUrl(prepared.path, prepared.token, file, { contentType: file.type });
          if (error) throw error;
          await adminApi('finish-quote-mockup', { attachmentId: prepared.attachmentId });
        }
        feedback.textContent = 'Mockups anexados ao orçamento.';
        await openProject(id);
        input.value = '';
      } catch (error) { feedback.textContent = error.message || 'Não foi possível anexar os mockups.'; }
      finally { input.disabled = false; buttons.forEach(button => button.disabled = false); }
    }));
    document.querySelectorAll('[data-delete-draft-quote]').forEach(button => button.addEventListener('click', async () => {
      if (!window.confirm('Eliminar definitivamente o rascunho v' + button.dataset.quoteVersion + '? Esta ação não pode ser anulada.')) return;
      button.disabled = true;
      try {
        await adminApi('delete-draft-quote', { id: button.dataset.deleteDraftQuote });
        await openProject(id);
        await loadProjects();
      } catch (error) {
        window.alert(error.message || 'Não foi possível eliminar o rascunho.');
        button.disabled = false;
      }
    }));
    document.querySelectorAll('[data-send-quote]').forEach(button => button.addEventListener('click', async () => {
      const recipient = project.customer_email;
      const message = recipient
        ? 'Enviar este orçamento para ' + recipient + '?'
        : 'Gerar uma ligação para partilhar este orçamento com o cliente? Não existe email associado ao pedido.';
      if (!window.confirm(message)) return;
      button.disabled = true;
      try {
        const result = await adminApi('send-quote', { id: button.dataset.sendQuote });
        let copied = false;
        if (result.quoteUrl && navigator.clipboard) {
          copied = await navigator.clipboard.writeText(result.quoteUrl).then(() => true).catch(() => false);
        }
        if (result.emailQueued) {
          alert('Orçamento enviado para processamento por email.' + (copied ? ' A ligação também foi copiada.' : ''));
        } else if (result.emailError) {
          alert('O orçamento ficou disponível, mas não foi possível enviar o email: ' + result.emailError);
        } else {
          alert('Orçamento marcado como enviado.' + (copied ? ' A ligação para partilhar foi copiada.' : ''));
        }
        if (result.quoteUrl && !copied) window.prompt('Copia esta ligação para partilhar com o cliente:', result.quoteUrl);
        await openProject(id);
        await loadProjects();
      } catch (error) {
        alert(error.message || 'Não foi possível enviar o orçamento.');
        button.disabled = false;
      }
    }));
    setupUnifiedDetailEditor('project',project,id);
    bindFiles();
    await markSeen('project',id);
  } catch (error) { openDrawer(`<p class="error">${esc(error.message)}</p>`); }
}

let privatePreviewRequest = 0;

function filesHtml(files) {
  if (!files?.length) return '<p>Nenhum ficheiro.</p>';
  return `<div class="private-file-gallery">${files.map(file => {
    const name = String(file.original_name || 'Ficheiro');
    const mime = String(file.mime_type || file.content_type || '').toLowerCase();
    const isImage = /^image\/(jpeg|png|gif|webp|avif|bmp)$/.test(mime) || /\.(jpe?g|png|gif|webp|avif|bmp)$/i.test(name);
    const verified = file.status === 'verified';
    return `<button type="button" class="private-file-card" data-file="${esc(file.id)}" data-image="${isImage ? 'true' : 'false'}" data-filename="${esc(name)}" aria-label="${esc((isImage ? 'Ver imagem: ' : 'Abrir ficheiro: ') + name)}" ${verified ? '' : 'disabled'}>
      <span class="private-file-preview" aria-hidden="true">${isImage && verified ? 'A carregar imagem…' : 'Ficheiro'}</span>
      <span class="private-file-name">${esc(name)}</span>
      ${verified ? '' : `<span class="private-file-status">${esc(file.status || 'Pendente')}</span>`}
    </button>`;
  }).join('')}</div>`;
}

async function signedPreviewUrl(button) {
  const expiresAt = Number(button.dataset.previewExpires || 0);
  if (button.dataset.previewUrl && expiresAt - Date.now() > 15000) return button.dataset.previewUrl;
  const response = await adminApi('signed-file', { id: button.dataset.file });
  if (!response.url || !String(response.url).startsWith('https://')) throw new Error('Não foi possível abrir a imagem.');
  if (button.isConnected) {
    button.dataset.previewUrl = response.url;
    button.dataset.previewExpires = String(Date.now() + Math.min(Number(response.expiresIn) || 300, 300) * 1000);
  }
  return response.url;
}

let quoteEmailRequest = 0;
function quoteEmailPreviewDocument(html) {
  const document = new DOMParser().parseFromString(html, 'text/html');
  document.querySelectorAll('base,meta[http-equiv="refresh" i]').forEach(element => element.remove());
  document.querySelectorAll('a[href],area[href]').forEach(link => {
    try {
      const url = new URL(link.getAttribute('href'), window.location.origin);
      if (!['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol)) throw new Error('Unsupported link');
      link.setAttribute('href', url.href);
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    } catch {
      link.removeAttribute('href');
      link.removeAttribute('target');
    }
  });
  return '<!doctype html>' + document.documentElement.outerHTML;
}
function getQuoteEmailViewer() {
  let viewer = document.getElementById('quote-email-viewer');
  if (viewer) return viewer;
  viewer = document.createElement('dialog');
  viewer.id = 'quote-email-viewer';
  viewer.className = 'quote-email-viewer';
  viewer.setAttribute('aria-labelledby', 'quote-email-title');
  viewer.innerHTML = `<div class="quote-email-panel">
    <div class="private-image-header"><h2 id="quote-email-title">Email do orçamento</h2><button type="button" class="private-image-close" aria-label="Fechar email">×</button></div>
    <div class="quote-email-meta"></div>
    <p class="quote-email-feedback" role="status" aria-live="polite"></p>
    <iframe title="Conteúdo do email enviado" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" hidden></iframe>
  </div>`;
  document.body.appendChild(viewer);
  viewer.querySelector('button').addEventListener('click', () => viewer.close());
  viewer.addEventListener('click', event => { if (event.target === viewer) viewer.close(); });
  viewer.addEventListener('close', () => {
    quoteEmailRequest++;
    viewer.querySelector('iframe').removeAttribute('srcdoc');
    viewer.querySelector('.quote-email-meta').replaceChildren();
  });
  return viewer;
}
async function openQuoteEmail(quoteId) {
  const viewer = getQuoteEmailViewer();
  const request = ++quoteEmailRequest;
  const frame = viewer.querySelector('iframe');
  const meta = viewer.querySelector('.quote-email-meta');
  const feedback = viewer.querySelector('.quote-email-feedback');
  frame.hidden = true;
  frame.removeAttribute('srcdoc');
  meta.replaceChildren();
  feedback.textContent = 'A carregar email…';
  if (!viewer.open) viewer.showModal();
  try {
    const email = await adminApi('quote-email-preview', { id: quoteId });
    if (!viewer.open || request !== quoteEmailRequest) return;
    const date = email.sentAt ? new Intl.DateTimeFormat('pt-PT', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Lisbon' }).format(new Date(email.sentAt)) : '';
    meta.innerHTML = `<p><strong>Para:</strong> ${esc(email.recipient)}</p>`
      + (email.from ? `<p><strong>De:</strong> ${esc(email.from)}</p>` : '')
      + (email.subject ? `<p><strong>Assunto:</strong> ${esc(email.subject)}</p>` : '')
      + (date ? `<p><strong>Enviado em:</strong> ${esc(date)}</p>` : '');
    if (!email.html) {
      feedback.textContent = email.state === 'failed' ? 'O envio deste email falhou.' : 'Este email ainda aguarda envio.';
      return;
    }
    feedback.textContent = email.source === 'template'
      ? 'Pré-visualização com base no modelo atual e nos dados do envio. A cópia original deste email não está disponível no CRM.'
      : 'Cópia do email enviado.';
    // Isolate email markup from the authenticated CRM: no scripts, forms or same-origin access.
    frame.srcdoc = quoteEmailPreviewDocument(email.html);
    frame.hidden = false;
  } catch (error) {
    if (viewer.open && request === quoteEmailRequest) feedback.textContent = error.message || 'Não foi possível consultar o email.';
  }
}

function getPrivateImageViewer() {
  let viewer = document.getElementById('private-image-viewer');
  if (viewer) return viewer;
  viewer = document.createElement('dialog');
  viewer.id = 'private-image-viewer';
  viewer.className = 'private-image-viewer';
  viewer.setAttribute('aria-label', 'Pré-visualização de imagem privada');
  viewer.innerHTML = `<div class="private-image-panel">
    <div class="private-image-header"><strong class="private-image-title"></strong><button type="button" class="private-image-close" aria-label="Fechar pré-visualização">×</button></div>
    <p class="private-image-feedback" role="status"></p>
    <img class="private-image-full" alt="" hidden/>
  </div>`;
  document.body.appendChild(viewer);
  viewer.querySelector('.private-image-close').addEventListener('click', () => viewer.close());
  viewer.addEventListener('click', event => { if (event.target === viewer) viewer.close(); });
  viewer.addEventListener('close', () => {
    privatePreviewRequest++;
    viewer.querySelector('.private-image-full').removeAttribute('src');
  });
  return viewer;
}

async function openPrivateImage(button) {
  const viewer = getPrivateImageViewer();
  const request = ++privatePreviewRequest;
  const image = viewer.querySelector('.private-image-full');
  const feedback = viewer.querySelector('.private-image-feedback');
  viewer.querySelector('.private-image-title').textContent = button.dataset.filename || 'Imagem';
  image.hidden = true;
  image.removeAttribute('src');
  feedback.textContent = 'A carregar imagem…';
  if (!viewer.open) viewer.showModal();
  try {
    const url = await signedPreviewUrl(button);
    if (!viewer.open || request !== privatePreviewRequest) return;
    image.onload = () => {
      if (request === privatePreviewRequest) feedback.textContent = '';
    };
    image.onerror = () => {
      if (request === privatePreviewRequest) {
        image.hidden = true;
        feedback.textContent = 'Não foi possível apresentar a imagem. Tenta novamente.';
      }
    };
    image.src = url;
    image.hidden = false;
  } catch (error) {
    if (request === privatePreviewRequest) feedback.textContent = error.message || 'Não foi possível carregar a imagem.';
  }
}

function bindFiles() {
  document.querySelectorAll('#drawer-content .private-file-card').forEach(button => {
    if (button.dataset.image === 'true' && !button.disabled) {
      const preview = button.querySelector('.private-file-preview');
      signedPreviewUrl(button).then(url => {
        if (!button.isConnected) return;
        const image = document.createElement('img');
        image.alt = '';
        image.loading = 'lazy';
        image.decoding = 'async';
        image.onerror = () => {
          if (button.isConnected) preview.textContent = 'Pré-visualização indisponível';
        };
        preview.replaceChildren(image);
        image.src = url;
      }).catch(() => {
        if (button.isConnected) preview.textContent = 'Pré-visualização indisponível';
      });
    }
    button.addEventListener('click', async () => {
      if (button.dataset.image === 'true') return openPrivateImage(button);
      try {
        const result = await adminApi('signed-file', { id: button.dataset.file });
        window.open(result.url, '_blank', 'noopener');
      } catch (error) {
        window.alert(error.message || 'Não foi possível abrir o ficheiro.');
      }
    });
  });
}


/* Galerias de produtos: edição autenticada com MFA. */
const PRODUCT_GALLERY_BUCKET = 'product-gallery';
const galleryProductSelect = document.getElementById('gallery-product');
const galleryFeedback = document.getElementById('gallery-feedback');
let galleryRows = [];
let galleryBusy = false;
function galleryNotice(message, isError=false) {
  galleryFeedback.textContent = message;
  galleryFeedback.classList.toggle('is-error', isError);
}
async function loadProductGalleryAdmin() {
  if (currentView !== 'gallery' || galleryBusy) return;
  const productId = galleryProductSelect.value;
  if (!productId) return;
  const list = document.getElementById('gallery-images');
  galleryRows = [];
  document.getElementById('gallery-upload-button').disabled = true;
  list.textContent = 'A carregar fotografias…';
  const {data,error} = await supabase.from('product_gallery_images')
    .select('id,product_id,object_path,sort_order,created_at')
    .eq('product_id', productId).order('sort_order').order('created_at');
  if (galleryProductSelect.value !== productId || currentView !== 'gallery') return;
  if (error) {
    list.textContent = 'Não foi possível carregar a galeria.';
    galleryNotice(error.message || 'Erro ao carregar fotografias.', true);
    return;
  }
  document.getElementById('gallery-upload-button').disabled = false;
  galleryRows = data || [];
  if (!galleryRows.length) {
    list.textContent = 'Ainda não existem fotografias adicionais. A fotografia principal permanece no site.';
    return;
  }
  list.innerHTML = galleryRows.map((row,index) => {
    const url = supabase.storage.from(PRODUCT_GALLERY_BUCKET).getPublicUrl(row.object_path).data.publicUrl;
    return '<div class="gallery-image-item"><img src="'+esc(url)+'" alt="Fotografia adicional '+(index+1)+'" loading="lazy"/>'+
      '<button type="button" data-gallery-remove="'+esc(row.id)+'">Eliminar fotografia</button></div>';
  }).join('');
}
galleryProductSelect.addEventListener('change', () => {
  galleryNotice('');
  loadProductGalleryAdmin();
});
document.getElementById('gallery-upload-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (galleryBusy) return;
  const productId = galleryProductSelect.value;
  const fileInput = document.getElementById('gallery-files');
  const files = Array.from(fileInput.files || []);
  if (!productId || !files.length) {
    galleryNotice('Seleciona um artigo e pelo menos uma fotografia.',true);
    return;
  }
  if (galleryRows.length + files.length > 12) {
    galleryNotice('Podes adicionar até 12 fotografias extra por artigo.',true);
    return;
  }
  const formats = {'image/jpeg':'jpg','image/png':'png','image/webp':'webp'};
  if (files.some(file => !formats[file.type] || file.size < 1 || file.size > 10485760)) {
    galleryNotice('Aceitamos JPG, PNG ou WebP até 10 MB por fotografia.',true);
    return;
  }
  const submit = document.getElementById('gallery-upload-button');
  galleryBusy = true;
  submit.disabled = true;
  galleryProductSelect.disabled = true;
  let added = 0;
  try {
    for (const file of files) {
      const photo = await prepareGalleryPhoto(file);
      const objectPath = productId+'/'+crypto.randomUUID()+'.'+formats[photo.type];
      const upload = await supabase.storage.from(PRODUCT_GALLERY_BUCKET).upload(objectPath,photo,{
        contentType:photo.type,upsert:false,cacheControl:'3600'
      });
      if (upload.error) throw upload.error;
      const save = await supabase.from('product_gallery_images').insert({
        product_id:productId,object_path:objectPath,sort_order:galleryRows.length+added
      });
      if (save.error) {
        await supabase.storage.from(PRODUCT_GALLERY_BUCKET).remove([objectPath]);
        throw save.error;
      }
      added++;
    }
    fileInput.value = '';
    galleryNotice(added+' fotografia(s) adicionada(s) a '+galleryProductSelect.selectedOptions[0].textContent+'.');
  } catch(error) {
    galleryNotice(added+' adicionada(s). '+(error.message || 'Erro ao guardar.'),true);
  } finally {
    galleryBusy = false;
    submit.disabled = false;
    galleryProductSelect.disabled = false;
    await loadProductGalleryAdmin();
  }
});
document.getElementById('gallery-images').addEventListener('click',async event => {
  const button = event.target.closest('button[data-gallery-remove]');
  if (!button || galleryBusy) return;
  const record = galleryRows.find(item => item.id === button.dataset.galleryRemove);
  if (!record || !window.confirm('Eliminar esta fotografia da galeria?')) return;
  galleryBusy = true;
  button.disabled = true;
  try {
    const deletion = await supabase.from('product_gallery_images').delete().eq('id',record.id);
    if (deletion.error) throw deletion.error;
    const fileDeletion = await supabase.storage.from(PRODUCT_GALLERY_BUCKET).remove([record.object_path]);
    galleryNotice(fileDeletion.error
      ? 'Imagem retirada da loja. O ficheiro antigo não foi eliminado do armazenamento.'
      : 'Fotografia eliminada.',Boolean(fileDeletion.error));
  } catch(error) {
    galleryNotice(error.message || 'Erro ao eliminar.',true);
  } finally {
    galleryBusy = false;
    await loadProductGalleryAdmin();
  }
});

// Inicializar a quinta aba antes de recuperar a sessão e instalar os eventos de navegação.
const promotionsWorkspace = setupPromotions({ supabase, config });
const reviewsWorkspace = setupReviews({ supabase, config, openDrawer, closeDrawer, sessionLinks:reviewLinksThisSession });


/* Lista de produção: leitura das encomendas existentes, sem alterar estados. */
const productionButton = document.createElement('button');
productionButton.type = 'button';
productionButton.className = 'secondary';
productionButton.textContent = 'Lista de produção';
productionButton.id = 'production-list-button';
document.getElementById('new-order-button').after(productionButton);

function productionPending(status) {
  return ['confirmed','review','awaiting_details','production'].includes(status);
}
function productionPaid(order) {
  if (order.is_test || order.payment_status === 'refunded') return false;
  if (order.payment_status === 'paid') return true;
  if (order.payment_status === 'partially_refunded') {
    return Number(order.total_amount || 0) > (order.payments || []).reduce((n,p) => n + Number(p.refunded_amount || 0), 0);
  }
  return order.payment_provider === 'manual' && Number(order.manual_received_amount || 0) > 0;
}
function productionDate(row) {
  return String(row.expected_delivery_date || row.delivery_meeting_at || row.event_date || '').slice(0,10);
}
productionButton.addEventListener('click', async () => {
  const output = window.open('', '_blank');
  if (!output) { window.alert('Permite a abertura de janelas para consultar a lista de produção.'); return; }
  output.opener = null;
  output.document.title = 'Lista de produção';
  output.document.body.textContent = 'A carregar a lista de produção…';
  productionButton.disabled = true;
  try {
    const direct = [];
    let page = 1, result;
    do {
      result = await adminApi('list-orders', { page });
      direct.push(...(result.data || []));
      page++;
    } while (result.data?.length && (page - 1) * result.pageSize < result.count);
    const [manuals, projects] = await Promise.all([adminApi('list-manual-orders'), adminApi('list-projects')]);
    const orders = [...new Map([...direct, ...(manuals.data || [])].map(o => [o.id,o])).values()];
    const candidates = [
      ...orders.filter(o => productionPending(o.order_status) && productionPaid(o)).map(o => ({kind:'order',id:o.id})),
      ...(projects.data || []).filter(p => productionPending(p.fulfillment_status) && !['declined','archived'].includes(p.status) && projectReceivedAmount(p)>0).map(p => ({kind:'project',id:p.id}))
    ];
    const records = [];
    const warnings = [];
    for (const candidate of candidates) {
      try {
        const row = await adminApi(candidate.kind === 'order' ? 'get-order' : 'get-project', {id:candidate.id});
        if (candidate.kind === 'order') {
          if (!productionPending(row.order_status) || !productionPaid(row)) continue;
          records.push({row, ref:row.order_number, status:row.order_status, items:row.order_items || [], notes:row.notes || ''});
        } else {
          if (!productionPending(row.fulfillment_status) || ['declined','archived'].includes(row.status) || projectReceivedAmount(row)<=0) continue;
          const quote = projectQuoteWithSupplements(row,true) || projectQuoteWithSupplements(row);
          const items = projectArticleItems(row,true);
          records.push({row,ref:row.project_number,status:row.fulfillment_status,items,notes:[row.idea,row.admin_notes,quote?.notes].filter(Boolean).join(' · ')});
        }
      } catch (error) { warnings.push('Não foi possível carregar uma encomenda (' + candidate.id + ').'); }
    }
    if ((manuals.data || []).length >= 250 || (projects.data || []).length >= 100) warnings.push('A listagem atingiu o limite do CRM; poderão existir registos adicionais.');
    records.sort((a,b) => (productionDate(a.row)||'9999-12-31').localeCompare(productionDate(b.row)||'9999-12-31') || String(a.row.created_at||'').localeCompare(String(b.row.created_at||'')));
    const totals = new Map();
    let units = 0;
    const rows = records.flatMap(({row,ref,status,items,notes}) => {
      const lines = items.length ? items : [{name:row.project_type || 'Consultar encomenda',quantity:row.approximate_quantity || '',personalization:null}];
      return lines.map(item => {
        const name = item.name || item.description || 'Artigo por identificar';
        const qty = Number(item.quantity);
        if (Number.isFinite(qty) && qty > 0) { totals.set(name,(totals.get(name)||0)+qty); units += qty; }
        return '<tr><td class="check">□</td><td>'+esc(ref)+'<br>'+esc(row.customer_name||'')+'<br><small>'+esc(ORDER_LABELS[status]||status)+'</small></td><td><strong>'+esc(name)+'</strong></td><td>'+esc(item.quantity||'—')+'</td><td>'+personalizationHtml(item.personalization)+(notes?'<p>'+esc(notes)+'</p>':'')+'</td><td>'+esc(productionDate(row)||'Por definir')+'</td></tr>';
      });
    }).join('');
    const summary = [...totals].sort((a,b)=>a[0].localeCompare(b[0],'pt-PT')).map(([name,qty])=>'<li>'+esc(name)+': <strong>'+esc(qty)+'</strong></li>').join('');
    output.document.open();
    output.document.write('<!doctype html><html lang="pt"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Love Essences | Lista de produção</title><style>@page{size:A4;margin:12mm}*{box-sizing:border-box}body{font:14px system-ui,sans-serif;color:#30292b;background:#fff;margin:24px auto;padding:0 12px;max-width:1000px}h1{font-size:24px;margin:6px 0}h2{font-size:17px}p{margin:5px 0}button{padding:10px 16px;border:1px solid #bca9a9;border-radius:8px;background:#fff;cursor:pointer}table{width:100%;border-collapse:collapse;font-size:12px;margin:18px 0}th,td{text-align:left;vertical-align:top;padding:8px;border:1px solid #ddd}th{background:#f5eeee}td{overflow-wrap:anywhere}tr{break-inside:avoid}thead{display:table-header-group}.check{font-size:20px}.personalization-field{margin:2px 0}.personalization-field span{display:block;color:#555}.personalization-empty{color:#777}.warning{border:1px solid #b88;padding:8px}ul{padding-left:20px}@media print{body{margin:0;padding:0;max-width:none}button{display:none}h2{break-after:avoid}}</style></head><body><button id="print-production">Imprimir / Guardar PDF</button><p>LOVE ESSENCES</p><h1>Lista de produção</h1><p>'+esc(new Date().toLocaleDateString('pt-PT'))+' · '+records.length+' encomenda(s) · '+units+' unidades quantificadas</p><p>Uso interno. Assinala os artigos produzidos na folha; os estados no CRM não são alterados.</p>'+ (warnings.length?'<p class="warning">'+warnings.map(esc).join('<br>')+'</p>':'')+'<table><thead><tr><th>Feito</th><th>Encomenda / cliente</th><th>Artigo</th><th>Qtd.</th><th>Personalização / notas</th><th>Entrega</th></tr></thead><tbody>'+(rows||'<tr><td colspan="6">Não existem encomendas elegíveis por produzir.</td></tr>')+'</tbody></table><h2>Resumo por artigo</h2><ul>'+(summary||'<li>Sem quantidades disponíveis.</li>')+'</ul></body></html>');
    output.document.close();
    output.document.getElementById('print-production').addEventListener('click',()=>output.print());
  } catch(error) {
    output.document.body.textContent = 'Não foi possível carregar a lista: '+(error.message || 'Erro desconhecido');
  } finally { productionButton.disabled = false; }
});

// Recuperar a sessão apenas depois de os botões e as abas terem eventos associados.
await restoreAdminSession();
