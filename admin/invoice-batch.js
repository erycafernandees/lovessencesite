export function setupInvoiceBatch({ root, call, money }) {
  const section = root.querySelector('details');
  const reload = root.querySelector('[data-batch-reload]');
  const checkAll = root.querySelector('[data-batch-all]');
  const table = root.querySelector('tbody');
  const grid = root.querySelector('[data-batch-grid]');
  const summary = root.querySelector('[data-batch-total]');
  const feedback = root.querySelector('[data-batch-status]');
  const review = root.querySelector('[data-batch-review]');
  const dialog = root.querySelector('[data-batch-confirmation]');
  const confirmText = root.querySelector('[data-batch-confirm-text]');
  const confirm = root.querySelector('[data-batch-confirm]');
  const cancel = root.querySelector('[data-batch-cancel]');
  const reports = root.querySelector('[data-batch-reports]');
  const exceptions = root.querySelector('[data-batch-exceptions]');
  const excluded = root.querySelector('[data-batch-excluded]');
  const key = row => row.kind + ':' + row.id;
  let rows = [], selected = new Set(), ready = false, loading = false, running = false, pending = null, version = 0;
  function selectionText(selection) {
    const totals = new Map();
    for (const row of selection) {
      const currency = String(row.currency || 'eur').toLowerCase();
      totals.set(currency, (totals.get(currency) || 0) + row.amount);
    }
    const value = [...totals].map(([currency,cents]) => money(cents,currency)).join(' + ') || money(0,'eur');
    return selection.length + (selection.length === 1 ? ' selecionada · ' : ' selecionadas · ') + value;
  }
  function chosen() { return rows.filter(row => selected.has(key(row))); }
  function controls() {
    const n = selected.size;
    summary.textContent = selectionText(chosen());
    checkAll.checked = rows.length > 0 && n === rows.length;
    checkAll.indeterminate = n > 0 && n < rows.length;
    checkAll.disabled = !rows.length || !ready || loading || running;
    review.disabled = !n || !ready || loading || running;
    reload.disabled = loading || running;
    confirm.disabled = !pending || running;
    for (const el of table.querySelectorAll('input')) {
      el.checked = selected.has(el.value);
      el.disabled = !ready || loading || running;
    }
  }
  function dismiss() { pending = null; dialog.hidden = true; controls(); }
  function appendText(parent, tag, value) {
    const node = document.createElement(tag); node.textContent = value; parent.append(node); return node;
  }
  function renderRows() {
    table.replaceChildren();
    for (const row of rows) {
      const tr = document.createElement('tr'); table.append(tr);
      const cell = document.createElement('td'); tr.append(cell);
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.value = key(row);
      checkbox.setAttribute('aria-label', 'Selecionar ' + row.reference); cell.append(checkbox);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(key(row)); else selected.delete(key(row));
        dismiss();
      });
      appendText(tr, 'td', row.reference);
      appendText(tr, 'td', row.customer || 'Consumidor final');
      appendText(tr, 'td', money(row.amount,row.currency));
    }
    grid.hidden = rows.length === 0;
    controls();
  }
  async function load({ preserveResults = false } = {}) {
    if (running) return;
    const token = ++version;
    dismiss(); ready = false; loading = true;
    if (!preserveResults) reports.replaceChildren();
    feedback.textContent = 'A verificar as faturas a emitir…';
    controls();
    try {
      const result = await call({ action: 'batch-list' });
      if (token !== version) return;
      rows = Array.isArray(result.data) ? result.data : [];
      selected = new Set();
      ready = result.settings?.ready === true;
      const reasons = Array.isArray(result.blocked) ? result.blocked : [];
      exceptions.hidden = !reasons.length;
      excluded.replaceChildren();
      for (const row of reasons) appendText(excluded, 'li', [row.reference,row.message].filter(Boolean).join(': '));
      feedback.textContent = !ready ? 'Emissão indisponível. Verifica a ligação à Facturalusa.'
        : rows.length ? 'Seleciona as encomendas a faturar. O lote não envia emails.' : 'Não há encomendas elegíveis para emitir em lote.';
    } catch (error) {
      if (token !== version) return;
      rows = []; selected.clear(); exceptions.hidden = true;
      feedback.textContent = error.message || 'Não foi possível carregar as faturas a emitir.';
    } finally { if (token === version) { loading = false; renderRows(); } }
  }
  section.addEventListener('toggle', () => { if (section.open && !running && !loading) load(); });
  reload.addEventListener('click', () => load());
  checkAll.addEventListener('change', () => {
    selected = new Set(checkAll.checked ? rows.map(key) : []);
    dismiss();
  });
  review.addEventListener('click', () => {
    if (!ready || running || loading || !selected.size) return;
    pending = chosen(); confirmText.textContent = selectionText(pending);
    dialog.hidden = false; controls(); confirm.focus();
  });
  cancel.addEventListener('click', () => { dismiss(); review.focus(); });
  confirm.addEventListener('click', async () => {
    if (!pending || !ready || running || loading) return;
    const batch = pending;
    running = true; dismiss();
    reports.replaceChildren();
    const results = document.createElement('ul'); reports.append(results);
    const labels = { issued: 'Emitida', already_issued: 'Já emitida, não duplicada', pending: 'Em processamento', review: 'A rever' };
    for (let i=0; i<batch.length; i++) {
      const row = batch[i];
      feedback.textContent = 'A processar ' + (i+1) + ' de ' + batch.length + '. Mantém a página aberta.';
      try {
        const result = await call({ action: 'batch-issue', kind: row.kind, id: row.id, snapshot: row.snapshot, confirmed: true });
        appendText(results, 'li', [row.reference, labels[result.status] || 'Confirma o resultado no CRM', result.number || result.message].filter(Boolean).join(' · '));
      } catch (error) {
        appendText(results, 'li', row.reference + ' · Confirma o estado antes de repetir: ' + (error.message || 'Sem resposta da faturação.'));
      }
    }
    running = false;
    await load({ preserveResults: true });
  });
  return { close() { section.open = false; dismiss(); } };
}
