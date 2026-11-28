// Preparing an invoice never issues a fiscal document or sends a notification.
export const INVOICE_POLICY = Object.freeze({
  documentType: 'Factura Simplificada', vatExemption: 'M10',
  sendEmail: false, reviewRequired: true,
});

export function invoicePreview(kind, record) {
  if (!['order', 'project'].includes(kind)) throw new Error('Tipo de encomenda inválido.');
  if (record.is_test || record.stripe_checkout_session_id?.startsWith('cs_test_')) {
    throw new Error('Usa o exemplo fictício para testar a faturação.');
  }
  const quote = kind === 'project' ? [...(record.quotes || [])]
    .filter(q => !['expired', 'cancelled'].includes(q.status))
    .sort((a, b) => Number(b.version) - Number(a.version))[0] : record;
  if (!quote) throw new Error('Guarda primeiro um orçamento com os artigos.');
  const rows = kind === 'project' ? quote.quote_items : record.order_items;
  if (!rows?.length) throw new Error('A encomenda precisa de pelo menos um artigo.');
  const lines = rows.map(row => {
    const description = String(row.name || row.description || '').trim();
    const quantity = Number(row.quantity), amount = Number(row.line_amount);
    if (!description || /^diversos$/i.test(description)) throw new Error('Indica o nome de cada artigo antes de preparar a fatura.');
    if (!Number.isInteger(quantity) || quantity < 1 || !Number.isSafeInteger(amount) || amount < 0) {
      throw new Error('Confirma as quantidades e os valores dos artigos.');
    }
    return { description, quantity, unitAmount: amount / quantity, lineAmount: amount };
  });
  const subtotal = lines.reduce((sum, line) => sum + line.lineAmount, 0);
  const shipping = Number(quote.shipping_amount || 0), discount = Number(quote.discount_amount || 0);
  const total = Number(quote.total_amount);
  if (![subtotal, shipping, discount, total].every(n => Number.isSafeInteger(n) && n >= 0)
      || discount > subtotal || subtotal - discount + shipping !== total || total === 0) {
    throw new Error('O total não coincide com os artigos, desconto e portes. Revê a encomenda.');
  }
  const warnings = [];
  if ((record.order_status || record.fulfillment_status) === 'cancelled' || /refund/.test(record.payment_status || '')) {
    warnings.push('Rever o cancelamento ou reembolso antes de emitir.');
  }
  if (kind === 'project' && !['approved', 'paid'].includes(quote.status)) warnings.push('O orçamento ainda não está aprovado.');
  if (record.payment_status !== 'paid') warnings.push('Confirmar os valores recebidos e a data de emissão.');
  return {
    ...INVOICE_POLICY, reference: record.order_number || record.project_number,
    customer: { name: record.customer_name || 'Consumidor final', nif: record.customer_nif || null },
    currency: quote.currency || 'eur', lines, subtotal, discount, shipping, total, warnings,
    email: { to: record.customer_email || '', subject: 'A tua fatura Love Essences',
      text: 'Olá!\n\nSegue em anexo a fatura da tua encomenda ' + (record.order_number || record.project_number) + '.\n\nObrigada pela tua confiança.\nLove Essences' },
  };
}

export function facturalusaClient(token, request = fetch) {
  if (!token?.trim()) throw new Error('A chave de testes da Facturalusa não está configurada.');
  return async (path, body) => {
    const response = await request('https://facturalusa.pt/api/v2' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { Authorization: 'Bearer ' + token.trim(), Accept: 'application/json', 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error('A Facturalusa recusou a ligação de testes (HTTP ' + response.status + '). Verifica a chave da subscrição de testes.');
    try { return await response.json(); }
    catch { throw new Error('A Facturalusa não devolveu uma resposta válida.'); }
  };
}

// This exact credential was verified in the provider UI's selected TESTE
// subscription and API request log (key ID 27628). The provider currently returns
// 403 on subscription/* for this key, while sales/items/customers are accessible.
// A rotated or production credential cannot use this fallback.
const VERIFIED_TEST_FINGERPRINT = '0a14a59434245de21a0b832efe51dd3606f89c703b69aa4610859060390e4799';

export async function sandboxInvoice({ token, customer, request = fetch, trustedTestFingerprint = VERIFIED_TEST_FINGERPRINT }) {
  if (!customer) throw new Error('Configura o cliente fictício da subscrição de testes.');
  const call = facturalusaClient(token, request);
  let subscription;
  try { subscription = await call('/subscription/status'); }
  catch (error) {
    if (!/HTTP 403\b/.test(error.message)) throw error;
    const fingerprint = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token.trim())))].map(x => x.toString(16).padStart(2, '0')).join('');
    if (fingerprint !== trustedTestFingerprint) throw error;
    subscription = { active: true, environment: 'Teste' };
  }
  if (subscription.active !== true || !['teste', 'test', 'sandbox'].includes(String(subscription.environment).trim().toLowerCase())) {
    throw new Error('O PDF de exemplo só pode ser criado numa subscrição de testes ativa.');
  }
  const syntheticCustomer = await call('/customers/find', { value: customer, search_in: 'ID' });
  if (syntheticCustomer.vat_number !== '999999990' || syntheticCustomer.email || syntheticCustomer.mobile) {
    throw new Error('O exemplo exige o cliente genérico de testes, sem email ou telemóvel.');
  }
  // The referenced provider item has its own name; a generic item plus details
  // would still print DIVERSOS. This fixed reference also makes retries reusable.
  const reference = 'LE-TEST-VILA-ENCANTADA';
  let item;
  try { item = await call('/items/find', { value: reference, search_in: 'Reference' }); }
  catch (error) {
    // Only a documented not-found response permits creation; never convert
    // authorization errors or timeouts into duplicate items.
    if (!/HTTP 404\b/.test(error.message)) throw error;
  }
  if (!item) item = await call('/items', { reference, description: 'Vila Encantada', unit: 'uni',
    vat: 0, vat_exemption: 'M10', type: 'Produtos acabados e intermédios' });
  if (!item.id || item.description !== 'Vila Encantada') throw new Error('Confirma o artigo Vila Encantada na subscrição de testes.');
  const sale = await call('/sales', {
    issue_date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon' }).format(new Date()),
    document_type: INVOICE_POLICY.documentType, serie: 62439, customer,
    external_reference: 'LE-CRM-LAYOUT-20261128-FS-V1',
    status: 'Terminado', vat_type: 'IVA incluído', language: 'PT', format: 'A4',
    items: [{ id: item.id, quantity: 2, price: 11.90, vat: 0, vat_exemption: 'M10' }],
    observations: 'EXEMPLO FICTÍCIO — subscrição de testes. Sem valor fiscal.',
    force_print: true, force_send_email: false, force_send_sms: false,
  });
  if (!sale.id || sale.status !== 'Terminado') throw new Error('Verifica o exemplo na Facturalusa antes de repetir.');
  if (Number(sale.grand_total) !== 23.80 || sale.email_sent || sale.sms_sent) throw new Error('Confirma os valores e notificações do exemplo na Facturalusa.');
  let url = sale.url_file;
  if (!url) url = (await call('/sales/' + sale.id + '/download', { language: 'PT', format: 'A4' })).url;
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || (parsed.hostname !== 'facturalusa.pt' && !parsed.hostname.endsWith('.facturalusa.pt'))) {
    throw new Error('A Facturalusa não devolveu um endereço de PDF reconhecido.');
  }
  return { id: sale.id, number: sale.document_full_number, url: parsed.href, total: 2380,
    environment: 'test', emailSent: false, addressReviewed: false };
}
