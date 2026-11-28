export function setupInvoicing({ root, kind, id, call, escape, money }) {
  const section = document.createElement('section');
  section.className = 'detail-section invoice-section';
  section.innerHTML = '<h3>Faturação</h3><p>Fatura simplificada · modelo aprovado</p>'
    + '<button type="button" class="secondary invoice-prepare">Preparar fatura</button>'
    + '<p class="invoice-feedback" role="status" aria-live="polite"></p><div class="invoice-preview"></div>';
  root.append(section);
  const documentArea = document.createElement('div');
  documentArea.className = 'invoice-document';
  section.append(documentArea);
  const loadDocument = async () => {
    try {
      const { document: doc } = await call({ action: 'document', kind, id });
      documentArea.replaceChildren();
      if (!doc) return;
      const message = document.createElement('p');
      message.textContent = doc.document_number
        ? doc.document_number + (doc.email_sent_at ? ' · Email enviado' : doc.send_email === false ? ' · Envio manual' : ' · Envio pendente')
        : doc.status === 'processing' ? 'Fatura em processamento.' : 'Preparação pendente.';
      documentArea.append(message);
      if (doc.pdf_url) {
        const url = new URL(doc.pdf_url);
        if (url.protocol === 'https:' && (url.hostname === 'facturalusa.pt' || url.hostname.endsWith('.facturalusa.pt'))) {
          const link = document.createElement('a');
          link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = 'Abrir fatura';
          documentArea.append(link);
          const download = document.createElement('button');
          download.type = 'button'; download.className = 'secondary'; download.textContent = 'Descarregar PDF';
          download.addEventListener('click', async () => {
            download.disabled = true;
            try {
              const { blob } = await call({ action: 'download', kind, id });
              const localUrl = URL.createObjectURL(blob), anchor = document.createElement('a');
              anchor.href = localUrl; anchor.download = String(doc.document_number).replace(/[^A-Za-z0-9_-]/g, '-') + '.pdf';
              document.body.append(anchor); anchor.click(); anchor.remove();
              setTimeout(() => URL.revokeObjectURL(localUrl), 1000);
            } catch (error) { section.querySelector('.invoice-feedback').textContent = error.message || 'Não foi possível descarregar o PDF.'; }
            finally { download.disabled = false; }
          });
          documentArea.append(download);
        }
      }
      if (doc.last_error) { const error = document.createElement('p'); error.textContent = doc.last_error; documentArea.append(error); }
      if (doc.document_number) section.querySelectorAll('.invoice-issue').forEach(button => button.remove());
    } catch (_) { /* The preparation action reports any unavailable backend. */ }
  };
  loadDocument();
  const button = section.querySelector('button');
  button.addEventListener('click', async () => {
    if (root.closest('.is-editing')) {
      section.querySelector('.invoice-feedback').textContent = 'Guarda primeiro as alterações da encomenda.';
      return;
    }
    button.disabled = true;
    const feedback = section.querySelector('.invoice-feedback');
    const target = section.querySelector('.invoice-preview');
    feedback.textContent = 'A conferir os dados…';
    target.replaceChildren();
    try {
      const result = await call({ action: 'prepare', kind, id });
      const p = result.preview;
      const eur = value => money(value, p.currency);
      target.innerHTML = '<p><strong>' + escape(p.reference) + '</strong> · ' + escape(p.customer.name)
        + (p.customer.nif ? '<br>NIF: ' + escape(p.customer.nif) : '') + '</p>'
        + p.lines.map(line => '<div class="line-item"><strong>' + escape(line.quantity) + ' × ' + escape(line.description)
          + '</strong><p>' + eur(line.lineAmount) + '</p></div>').join('')
        + '<dl class="invoice-totals"><div><dt>Subtotal</dt><dd>' + eur(p.subtotal) + '</dd></div>'
        + '<div><dt>Desconto</dt><dd>' + eur(p.discount) + '</dd></div><div><dt>Portes</dt><dd>' + eur(p.shipping) + '</dd></div>'
        + '<div><dt>Total</dt><dd><strong>' + eur(p.total) + '</strong></dd></div></dl>'
        + '<p>IVA: regime de isenção (' + escape(p.vatExemption) + ')</p>'
        + p.warnings.map(w => '<p>' + escape(w) + '</p>').join('')
        + '<h4>Email para revisão</h4><p><strong>Para:</strong> ' + escape(p.email.to || 'Por indicar')
        + '<br><strong>Assunto:</strong> ' + escape(p.email.subject) + '</p><p class="invoice-email-copy">' + escape(p.email.text) + '</p>';
      feedback.textContent = result.settings?.message || 'Preparação guardada.';
      for (const sendEmail of [false, true]) {
        const issue = document.createElement('button');
        issue.type = 'button'; issue.className = 'invoice-issue'; issue.textContent = sendEmail ? 'Emitir e enviar por email' : 'Emitir fatura para descarregar';
        issue.disabled = !result.settings?.ready || !result.fullyPaid;
        issue.addEventListener('click', async () => {
          target.querySelectorAll('.invoice-issue').forEach(button => { button.disabled = true; });
          feedback.textContent = sendEmail ? 'A emitir e enviar a fatura…' : 'A emitir a fatura…';
          try {
            const issued = await call({ action: 'issue', kind, id, sendEmail });
            feedback.textContent = issued.sent ? 'Fatura emitida e enviada.' : issued.issued ? 'Fatura emitida. Já podes descarregar o PDF.' : (issued.message || 'O pedido ficou em processamento.');
          } catch (error) { feedback.textContent = error.message || 'Não foi possível emitir a fatura.'; target.querySelectorAll('.invoice-issue').forEach(button => { button.disabled = false; }); }
          await loadDocument();
        });
        target.append(issue);
      }
      await loadDocument();
    } catch (error) { feedback.textContent = error.message || 'Não foi possível preparar a fatura.'; }
    finally { button.disabled = false; }
  });
}

export function setupInvoiceTest({ root, call }) {
  const section = document.createElement('section');
  section.className = 'detail-section invoice-section';
  section.innerHTML = '<h3>PDF de teste da Facturalusa</h3><p>Cliente fictício · 2 × Vila Encantada · 23,80 €</p>'
    + '<p>O exemplo é criado apenas na subscrição de testes, sem envio de email.</p>'
    + '<button type="button">Obter PDF de teste</button><p role="status" aria-live="polite"></p><div></div>';
  root.append(section);
  call({ action: 'status' }).then(status => {
    const text = document.createElement('p'); text.textContent = status.message; section.prepend(text);
  }).catch(() => {});
  const button = section.querySelector('button');
  const feedback = section.querySelector('[role=status]');
  button.addEventListener('click', async () => {
    button.disabled = true;
    feedback.textContent = 'A obter o PDF da Facturalusa…';
    section.querySelector('div').replaceChildren();
    try {
      const result = await call({ action: 'test-pdf' });
      const url = new URL(result.url);
      if (url.protocol !== 'https:' || (url.hostname !== 'facturalusa.pt' && !url.hostname.endsWith('.facturalusa.pt'))) throw new Error('O endereço do PDF não é válido.');
      const link = document.createElement('a');
      link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer';
      link.textContent = 'Abrir PDF da Facturalusa';
      section.querySelector('div').append(link);
      feedback.textContent = 'Exemplo ' + result.number + ' · modelo aprovado. Documento emitido apenas no ambiente de testes.';
    } catch (error) { feedback.textContent = error.message || 'Não foi possível obter o PDF.'; }
    finally { button.disabled = false; }
  });
}
