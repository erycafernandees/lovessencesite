// Header tools use the same authenticated session and MFA checks as the CRM.
export function setupCrmWorkspace({ call, openRecord, navigate }) {
  const search = document.getElementById('crm-global-search');
  const results = document.getElementById('crm-search-results');
  const bell = document.getElementById('crm-notifications-button');
  const panel = document.getElementById('crm-notifications-panel');
  const list = document.getElementById('crm-notifications-list');
  const count = document.getElementById('crm-notifications-count');
  const readAll = document.getElementById('crm-notifications-read-all');
  let notifications = [], timer, generation = 0, polling;
  const labels = { order: 'Encomenda', project: 'Personalizada', quote: 'Orçamento', reviews: 'Avaliações', 'checkout-errors': 'Checkout' };
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  async function open(item) {
    panel.hidden = true; results.hidden = true; bell.setAttribute('aria-expanded', 'false');
    if (item.kind === 'stripe-reconciliation') { if (item.id) await openRecord('order', item.id); }
    else if (['order', 'project', 'quote'].includes(item.kind)) await openRecord(item.kind === 'quote' ? 'project' : item.kind, item.id);
    else navigate(item.kind);
  }
  function money(cents, currency) {
    if (!Number.isInteger(cents)) return 'não disponível';
    return new Intl.NumberFormat('pt-PT', { style: 'currency', currency: /^[a-z]{3}$/i.test(currency || '') ? currency.toUpperCase() : 'EUR' }).format(cents / 100);
  }
  function renderNotifications() {
    const unread = notifications.filter(n => !n.is_read).length;
    count.textContent = unread > 99 ? '99+' : String(unread);
    count.hidden = !unread;
    bell.setAttribute('aria-label', `Notificações${unread ? `: ${unread} por ler` : ''}`);
    readAll.disabled = !unread;
    list.replaceChildren();
    if (!notifications.length) list.append(element('p', 'Tudo em dia. Sem alertas pendentes.', 'crm-empty'));
    for (const item of notifications) {
      const row = element('div', '', `crm-notification${item.is_read ? ' is-read' : ''}`);
      const stripe = item.kind === 'stripe-reconciliation';
      const hasTarget = !stripe || !!item.id;
      const button = element(hasTarget ? 'button' : 'div', '', 'crm-result');
      if (hasTarget) button.type = 'button';
      button.append(element('strong', item.title), element('span', item.reference || labels[item.kind]));
      if (stripe) {
        button.append(element('small', 'Cliente: ' + (item.customer_name || 'não identificado')),
          element('small', 'Valor no CRM: ' + money(item.total_amount, item.currency) + ' · Stripe: ' + money(item.stripe_amount, item.stripe_currency)),
          element('small', 'Diagnóstico: ' + (item.detail || 'Por confirmar')),
          element('small', 'Resolução: ' + (item.resolution === 'resolved' ? 'Resolvida' : 'Em aberto')));
      } else button.append(element('small', item.detail || ''));
      if (hasTarget) button.addEventListener('click', async () => {
        try { if (!item.is_read) await markRead([item.event_key]); await open(item); }
        catch (error) { showError(error); }
      });
      row.append(button);
      if (!item.is_read) {
        const read = element('button', 'Marcar como lida', 'crm-read'); read.type = 'button';
        read.addEventListener('click', () => markRead([item.event_key]).catch(showError)); row.append(read);
      }
      list.append(row);
    }
  }
  function showError(error) { list.prepend(element('p', error.message || 'Não foi possível atualizar as notificações.', 'error')); }
  async function markRead(keys) {
    await call('read-notifications', { keys });
    notifications = notifications.map(n => keys.includes(n.event_key) ? { ...n, is_read: true } : n);
    renderNotifications();
  }
  async function refresh() {
    const data = await call('notifications');
    notifications = data.data || []; renderNotifications();
  }
  bell.addEventListener('click', () => {
    panel.hidden = !panel.hidden; bell.setAttribute('aria-expanded', String(!panel.hidden));
    results.hidden = true;
    if (!panel.hidden) refresh().catch(showError);
  });
  readAll.addEventListener('click', async () => {
    readAll.disabled = true;
    try {
      const keys = notifications.filter(n => !n.is_read).map(n => n.event_key);
      for (let start = 0; start < keys.length; start += 500) await markRead(keys.slice(start, start + 500));
    } catch (error) { showError(error); readAll.disabled = false; }
  });
  search.addEventListener('input', () => {
    clearTimeout(timer); const request = ++generation; const query = search.value.trim();
    results.replaceChildren(); results.hidden = query.length < 2;
    if (query.length < 2) return;
    results.append(element('p', 'A pesquisar…', 'crm-empty'));
    timer = setTimeout(async () => {
      try {
        const data = await call('search', { query });
        if (request !== generation) return;
        results.replaceChildren();
        results.append(element('p', `${data.count || 0} resultado(s) em todo o histórico${data.count > 40 ? ' · mostra os 40 mais recentes; refina a pesquisa' : ''}`, 'crm-empty'));
        for (const item of data.data || []) {
          const button = element('button', '', 'crm-result'); button.type = 'button';
          button.append(element('small', labels[item.kind]), element('strong', item.reference || 'Sem referência'), element('span', item.name || ''), element('small', [item.email, item.phone, item.nif].filter(Boolean).join(' · ')));
          button.addEventListener('click', () => open(item).catch(error => results.prepend(element('p', error.message, 'error'))));
          results.append(button);
        }
      } catch (error) {
        if (request === generation) results.replaceChildren(element('p', error.message, 'error'));
      }
    }, 250);
  });
  search.addEventListener('focus', () => { if (search.value.trim().length >= 2 && results.childNodes.length) results.hidden = false; });
  document.addEventListener('click', event => {
    if (!event.target.closest('.crm-search')) results.hidden = true;
    if (!event.target.closest('.crm-notifications')) { panel.hidden = true; bell.setAttribute('aria-expanded', 'false'); }
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { results.hidden = true; panel.hidden = true; bell.setAttribute('aria-expanded', 'false'); }
    if (event.key === 'ArrowDown' && event.target === search && !results.hidden) { event.preventDefault(); results.querySelector('button')?.focus(); }
  });
  return {
    start() {
      refresh().catch(showError);
      if (!polling) polling = setInterval(() => {
        if (!document.hidden && !document.getElementById('admin-app').hidden) refresh().catch(() => {});
      }, 60000);
    },
    stop() { clearInterval(polling); polling = null; ++generation; clearTimeout(timer); notifications = []; search.value = ''; results.replaceChildren(); results.hidden = true; renderNotifications(); }
  };
}
