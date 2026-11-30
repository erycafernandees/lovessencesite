export function setupPromotions({ supabase, config }) {
  const list = document.getElementById('promotions-body');
  const feedback = document.getElementById('promotions-feedback');
  const modal = document.getElementById('promotion-modal');
  const form = document.getElementById('promotion-form');
  const formFeedback = document.getElementById('promotion-feedback');
  const newButton = document.getElementById('promotion-new');
  const refreshButton = document.getElementById('promotions-refresh');
  const search = document.getElementById('promotions-search');
  let rows = [], canManage = false, busy = false, requestId, requestSignature, returnFocus, generation = 0;
  const money = cents => new Intl.NumberFormat('pt-PT', { style: 'currency', currency: 'EUR' }).format(cents / 100);
  const date = value => value ? new Date(value).toLocaleString('pt-PT', { dateStyle: 'short', timeStyle: 'short' }) : 'Sem validade';
  function element(tag, text, className) {
    const node = document.createElement(tag); node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  async function call(action, body = {}) {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('A sessão terminou. Volta a entrar no CRM.');
    const response = await fetch(`${config.supabaseUrl}/functions/v1/promotions-api`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', apikey: config.supabaseAnonKey, Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ action, ...body })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || 'Não foi possível atualizar os códigos.');
    return data;
  }
  function status(row) {
    if (row.unavailable) return 'Indisponível';
    if (row.ends_at && Date.parse(row.ends_at) <= Date.now()) return 'Expirado';
    if (row.max_redemptions && row.times_redeemed >= row.max_redemptions) return 'Limite atingido';
    return row.active ? 'Ativo' : 'Inativo';
  }
  function render() {
    list.replaceChildren();
    const query = search.value.trim().toLocaleLowerCase('pt-PT');
    const visible = rows.filter(row => `${row.code} ${row.name}`.toLocaleLowerCase('pt-PT').includes(query));
    document.getElementById('promotions-count').textContent = `${visible.length} código(s)`;
    newButton.hidden = !canManage; newButton.disabled = busy;
    refreshButton.disabled = busy;
    if (!visible.length) {
      const row = document.createElement('tr'), cell = element('td', rows.length ? 'Nenhum código corresponde à pesquisa.' : 'Ainda não tens códigos de desconto.', 'promotions-empty');
      cell.colSpan = 6; row.append(cell); list.append(row); return;
    }
    for (const item of visible) {
      const row = document.createElement('tr');
      const codeCell = document.createElement('td'); codeCell.append(element('strong', item.code));
      if (item.name !== item.code) codeCell.append(element('small', item.name));
      if (item.livemode === false) codeCell.append(element('small', 'Modo de teste'));
      const discountCell = element('td', item.kind === 'percentage' ? `${item.amount}%` : money(item.amount));
      if (item.conditions?.minimum_amount) discountCell.append(element('small', `Compra mínima: ${money(item.conditions.minimum_amount)}`));
      const label = status(item), stateCell = document.createElement('td');
      stateCell.append(element('span', label, `badge ${label === 'Ativo' ? 'paid' : ''}`));
      const actions = element('td', '', 'promotion-actions');
      if (canManage) {
        const toggle = element('button', item.active ? 'Desativar' : 'Ativar', 'secondary');
        toggle.type = 'button'; toggle.disabled = busy || ['Expirado', 'Limite atingido', 'Indisponível'].includes(label);
        toggle.setAttribute('aria-label', `${toggle.textContent} ${item.code}`);
        toggle.addEventListener('click', () => mutate('set-active', item, { active: !item.active }));
        const remove = element('button', 'Apagar', 'delete-order-button'); remove.type = 'button'; remove.disabled = busy;
        remove.setAttribute('aria-label', `Apagar ${item.code}`);
        remove.addEventListener('click', () => {
          if (window.confirm(`Apagar o código ${item.code}? Deixará de poder ser usado. As encomendas anteriores mantêm-se.`)) mutate('delete', item);
        });
        actions.append(toggle, remove);
      } else actions.append(element('span', 'Só consulta'));
      row.append(codeCell, discountCell, element('td', date(item.ends_at)), element('td', `${item.times_redeemed ?? '—'} / ${item.max_redemptions || 'Sem limite'}`), stateCell, actions);
      ['Código', 'Desconto', 'Validade', 'Utilizações', 'Estado', 'Ações'].forEach((label, index) => row.children[index].dataset.label = label);
      list.append(row);
    }
  }
  async function load() {
    if (busy) return;
    const request = ++generation;
    feedback.textContent = 'A carregar…';
    try {
      const data = await call('list');
      if (request !== generation) return;
      rows = data.data || []; canManage = data.canManage;
      feedback.textContent = ''; render();
    } catch (error) {
      if (request !== generation) return;
      feedback.textContent = error.message;
      // Do not present an API failure as an empty, successfully loaded list.
      if (!list.childNodes.length) { const row = document.createElement('tr'), cell = element('td', 'Não foi possível carregar a lista. Clica em Atualizar.'); cell.colSpan = 6; row.append(cell); list.append(row); }
    }
  }
  async function mutate(action, item, body = {}) {
    if (busy) return;
    ++generation; busy = true; render(); feedback.textContent = 'A guardar…';
    try {
      await call(action, { id: item.id, ...body });
      busy = false; await load();
      if (!feedback.textContent) feedback.textContent = action === 'delete' ? 'Código apagado.' : body.active ? 'Código ativado.' : 'Código desativado.';
    } catch (error) { feedback.textContent = error.message; }
    finally { busy = false; render(); }
  }
  function updateAmount() {
    const percent = form.elements.kind.value === 'percentage';
    document.getElementById('promotion-amount-label').textContent = percent ? 'Desconto (%)' : 'Desconto (€)';
    const input = form.elements.amount;
    input.min = percent ? '1' : '0.01'; input.max = percent ? '100' : '100000'; input.step = percent ? '1' : '0.01';
  }
  function close() {
    if (busy) return;
    modal.hidden = true; returnFocus?.focus();
  }
  newButton.addEventListener('click', () => {
    if (!canManage || busy) return;
    returnFocus = document.activeElement; form.reset(); updateAmount();
    requestId = null; requestSignature = null; formFeedback.textContent = ''; modal.hidden = false; form.elements.code.focus();
  });
  document.getElementById('promotion-close').addEventListener('click', close);
  modal.addEventListener('click', event => { if (event.target === modal) close(); });
  modal.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    if (event.key === 'Tab') {
      const fields = [...modal.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled)')].filter(node => !node.hidden);
      if (!fields.length) { event.preventDefault(); return; }
      const first = fields[0], last = fields.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  });
  form.elements.kind.addEventListener('change', updateAmount);
  form.elements.code.addEventListener('input', event => { event.target.value = event.target.value.toUpperCase(); });
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (busy || !canManage) return;
    const fields = form.elements;
    const amount = Number(fields.amount.value);
    const body = { code: fields.code.value.trim().toUpperCase(), name: fields.name.value.trim(), kind: fields.kind.value,
      amount: fields.kind.value === 'percentage' ? amount : Math.round(amount * 100),
      minimumAmount: fields.minimumAmount.value ? Math.round(Number(fields.minimumAmount.value) * 100) : 0,
      maxRedemptions: fields.maxRedemptions.value ? Number(fields.maxRedemptions.value) : null,
      endsAt: fields.endsAt.value ? new Date(fields.endsAt.value).toISOString() : null, active: fields.active.checked };
    const signature = JSON.stringify(body);
    if (signature !== requestSignature) { requestId = crypto.randomUUID(); requestSignature = signature; }
    ++generation; busy = true; formFeedback.textContent = 'A criar código…';
    const controls = [...form.querySelectorAll('input,select,button'), document.getElementById('promotion-close')];
    controls.forEach(node => node.disabled = true);
    try {
      await call('create', { ...body, requestId }); busy = false; close();
      await load(); if (!feedback.textContent) feedback.textContent = 'Código criado.';
    } catch (error) { formFeedback.textContent = error.message; }
    finally { busy = false; controls.forEach(node => node.disabled = false); render(); }
  });
  refreshButton.addEventListener('click', load);
  search.addEventListener('input', render);
  return { load };
}
