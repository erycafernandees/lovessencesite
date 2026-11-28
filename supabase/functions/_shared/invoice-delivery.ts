import { ApiError, serviceClient, sha256 } from './core.ts';
import { invoicePreview, facturalusaClient } from './invoicing.mjs';

export async function invoiceSettings(client = serviceClient()) {
  const { data, error } = await client.from('invoice_settings').select('*').eq('id', true).single();
  if (error) throw error;
  return data;
}

export function invoiceReadiness(settings: any) {
  const token = Deno.env.get('FACTURALUSA_PRODUCTION_TOKEN');
  const ready = Boolean(settings?.model_approved_at && settings?.enabled_at && settings?.production_series_id
    && /^[a-f0-9]{64}$/.test(settings?.production_token_sha256 || '')
    && settings.production_token_sha256 !== '0a14a59434245de21a0b832efe51dd3606f89c703b69aa4610859060390e4799'
    && settings?.series_verified_at && token && Deno.env.get('RESEND_API_KEY'));
  return { modelApproved: Boolean(settings?.model_approved_at), ready,
    automatic: ready && settings.auto_enabled === true,
    message: ready ? 'Modelo aprovado. Faturação real disponível.' : 'Modelo aprovado. Falta concluir a ligação à conta real da Facturalusa.' };
}

export async function invoiceRecord(client: any, kind: string, id: string) {
  const { data, error } = await client.from(kind === 'order' ? 'orders' : 'project_requests')
    .select(kind === 'order' ? '*,order_items(*),payments(*)' : '*,quotes(*,quote_items(*)),orders(id,payment_status,is_test)')
    .eq('id', id).single();
  if (error || !data) throw new ApiError(404, 'invoice_record', 'Encomenda não encontrada.');
  // A personalized Checkout is invoiced using its settled order snapshot.
  if (kind === 'project' && data.orders?.some((o: any) => o.payment_status === 'paid')) {
    const order = data.orders.find((o: any) => o.payment_status === 'paid' && !o.is_test);
    if (!order) throw new ApiError(409, 'test_invoice', 'O pagamento pertence ao ambiente de testes.');
    return invoiceRecord(client, 'order', order.id);
  }
  return { kind, record: data, canonical: data.project_request_id ? 'project:' + data.project_request_id : kind + ':' + id };
}

export function fullyPaid(kind: string, row: any, preview: any) {
  if (kind === 'order') {
    if (row.is_test || row.payment_status !== 'paid' || row.order_status === 'cancelled') return false;
    if (row.payment_provider === 'stripe' && !row.stripe_checkout_session_id?.startsWith('cs_live_')) return false;
    const payments = row.payments || [];
    return payments.some((p: any) => p.status === 'paid' && Number(p.gross_amount) === preview.total)
      && payments.every((p: any) => !Number(p.refunded_amount || 0));
  }
  return row.fulfillment_status !== 'cancelled' && !row.payment_needs_confirmation
    && Number(row.payment_received_amount || 0) === preview.total;
}

async function checkRecipient(settings: any, preview: any) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(preview.email.to)) throw new ApiError(422, 'invoice_email', 'Indica o email do cliente antes de emitir e enviar.');
  const hash = await sha256(preview.email.to.trim().toLowerCase());
  if ((settings.blocked_recipient_hashes || []).includes(hash)) {
    throw new ApiError(409, 'individual_approval', 'Esta cliente continua a aguardar aprovação individual do PDF e do email.');
  }
}

export async function queueInvoice(kind: string, id: string, automatic = false, client = serviceClient()) {
  const settings = await invoiceSettings(client);
  if (!invoiceReadiness(settings).ready || (automatic && !settings.auto_enabled)) return { queued: false, reason: 'configuration' };
  const source = await invoiceRecord(client, kind, id);
  // Automatic billing applies to new, live site checkouts only. Historical and
  // manually entered orders require the explicit CRM action, avoiding backfills.
  if (automatic && (source.kind !== 'order' || source.record.payment_provider !== 'stripe'
    || Date.parse(source.record.created_at) < Date.parse(settings.enabled_at))) return { queued: false, reason: 'manual_review' };
  const preview = invoicePreview(source.kind, source.record);
  if (!fullyPaid(source.kind, source.record, preview)) throw new ApiError(409, 'invoice_payment', 'Confirma primeiro o pagamento integral.');
  await checkRecipient(settings, preview);
  const snapshotHash = await sha256(JSON.stringify(preview));
  const values = { canonical_key: source.canonical, entity_kind: source.kind, entity_id: source.record.id,
    preview, snapshot_hash: snapshotHash, status: 'queued' };
  const { error } = await client.from('invoice_jobs').upsert(values, { onConflict: 'canonical_key', ignoreDuplicates: true });
  if (error) throw error;
  const { data: job, error: readError } = await client.from('invoice_jobs').select('*').eq('canonical_key', source.canonical).single();
  if (readError) throw readError;
  if (job.snapshot_hash !== snapshotHash && !job.provider_id && !job.lease_until && !automatic) {
    const { error: refreshError } = await client.from('invoice_jobs').update({ preview, snapshot_hash: snapshotHash,
      status: 'queued', last_error: null, next_attempt_at: new Date().toISOString() }).eq('id', job.id).is('provider_id', null).is('lease_until', null);
    if (refreshError) throw refreshError;
  }
  return { queued: true, id: job.id };
}

export async function queueAutomaticInvoice(id: string) {
  try { return await queueInvoice('order', id, true); }
  catch (_) { console.error('Automatic invoice requires review.'); return { queued: false, reason: 'review' }; }
}

export function providerPdfUrl(raw: string) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || (url.hostname !== 'facturalusa.pt' && !url.hostname.endsWith('.facturalusa.pt'))) {
    throw new Error('Endereço de PDF da Facturalusa inválido.');
  }
  return url.href;
}

export async function createProviderInvoice(job: any, settings: any, call: any) {
  const p = job.preview;
  const findOrCreate = async (resource: string, value: string, searchIn: string, payload: any) => {
    let found;
    try { found = await call('/' + resource + '/find', { value, search_in: searchIn }); }
    catch (e) { if (!/HTTP 404\b/.test(e.message)) throw e; }
    return found?.id ? found : call('/' + resource, payload);
  };
  const customerCode = 'LE-' + (await sha256(job.canonical_key)).slice(0, 26);
  const customer = await findOrCreate('customers', customerCode, 'Code', { code: customerCode,
    name: p.customer.name, vat_number: p.customer.nif || '999999990', country: 'Portugal',
    type: 'Particular', vat_type: 'IVA incluído', vat_exemption: 'M10', receive_emails: false, receive_sms: false });
  if (String(customer.vat_number || '999999990') !== String(p.customer.nif || '999999990')) throw new Error('O NIF do cliente na Facturalusa não corresponde à preparação.');
  const items = [];
  for (const line of p.lines) {
    const reference = 'LE-' + (await sha256(line.description)).slice(0, 28);
    const item = await findOrCreate('items', reference, 'Reference', { reference,
      description: line.description.slice(0, 200), unit: 'uni', vat: 0, vat_exemption: 'M10', type: 'Produtos acabados e intermédios' });
    if (item.description !== line.description.slice(0, 200)) throw new Error('Confirma a descrição do artigo na Facturalusa.');
    items.push({ id: item.id, quantity: line.quantity, price: Number((line.lineAmount / line.quantity / 100).toFixed(6)),
      ...(line.description.length > 200 ? { details: line.description.slice(200) } : {}), vat: 0, vat_exemption: 'M10' });
  }
  // Shipping is a named exempt line so its M10 reason is explicit as well.
  if (p.shipping) {
    const shipping = await findOrCreate('items', 'LE-PORTES', 'Reference', { reference: 'LE-PORTES',
      description: 'Portes de envio', unit: 'uni', vat: 0, vat_exemption: 'M10', type: 'Transporte' });
    items.push({ id: shipping.id, quantity: 1, price: p.shipping / 100, vat: 0, vat_exemption: 'M10' });
  }
  const amounts = { document_type: 'Factura Simplificada', vat_type: 'IVA incluído', items,
    final_discount_financial: p.discount / 100 };
  const summary = await call('/sales/summary', amounts);
  if (Math.round(Number(summary.grand_total) * 100) !== p.total) throw new Error('Os totais calculados pela Facturalusa não coincidem com a encomenda.');
  const sale = await call('/sales', { ...amounts, customer: customer.id,
    vat_number: p.customer.nif || '999999990', serie: settings.production_series_id,
    issue_date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon' }).format(new Date()),
    status: 'Terminado', external_reference: 'LE-CRM-' + job.canonical_key,
    observations: 'Encomenda ' + p.reference, language: 'PT', format: 'A4',
    force_print: true, force_send_email: false, force_send_sms: false });
  if (!sale.id || sale.status !== 'Terminado' || Math.round(Number(sale.grand_total) * 100) !== p.total) {
    throw new Error('É necessário verificar o documento na Facturalusa antes de enviar.');
  }
  const rawUrl = sale.url_file || (await call('/sales/' + sale.id + '/download', { language: 'PT', format: 'A4' })).url;
  return { provider_id: sale.id, document_number: sale.document_full_number, pdf_url: providerPdfUrl(rawUrl) };
}

export async function sendInvoiceEmail(job: any, key: string, request = fetch) {
  if (job.first_email_attempt_at && Date.now() - Date.parse(job.first_email_attempt_at) > 23 * 3600000) {
    throw new Error('O envio anterior precisa de confirmação antes de repetir.');
  }
  const pdf = providerPdfUrl(job.pdf_url);
  const response = await request('https://api.resend.com/emails', { method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'Idempotency-Key': 'invoice-' + job.id },
    body: JSON.stringify({ from: Deno.env.get('EMAIL_FROM') || 'Love Essences <encomendas@love-essences.pt>',
      to: [job.preview.email.to], reply_to: Deno.env.get('EMAIL_REPLY_TO') || 'love-essences@outlook.com',
      subject: job.preview.email.subject, text: job.preview.email.text,
      attachments: [{ filename: String(job.document_number).replace(/[^A-Za-z0-9_-]/g, '-') + '.pdf', path: pdf }] }),
    signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error('Não foi possível confirmar o envio da fatura por email.');
  const sent = await response.json();
  if (!sent.id) throw new Error('O serviço de email não confirmou a entrega.');
  return sent.id;
}

export async function processInvoiceJob(id: string, client = serviceClient()) {
  const settings = await invoiceSettings(client);
  if (!invoiceReadiness(settings).ready) return { processed: false, reason: 'configuration' };
  const token = Deno.env.get('FACTURALUSA_PRODUCTION_TOKEN')!;
  if (await sha256(token.trim()) !== settings.production_token_sha256) throw new Error('Confirma a ligação à subscrição de produção.');
  const { error: expiredError } = await client.from('invoice_jobs').update({ status: 'review',
    last_error: 'O processamento anterior precisa de verificação.', lease_token: null, lease_until: null })
    .eq('id', id).eq('status', 'processing').gte('attempts', 5).lt('lease_until', new Date().toISOString());
  if (expiredError) throw expiredError;
  const { data: job, error } = await client.rpc('claim_invoice_job', { p_id: id });
  if (error) throw error;
  if (!job) return { processed: false, reason: 'busy_or_complete' };
  const save = async (patch: any) => {
    const { data, error } = await client.from('invoice_jobs').update(patch).eq('id', job.id).eq('lease_token', job.lease_token).select('id').single();
    if (error || !data) throw error || new Error('Invoice lease expired.');
  };
  try {
    const source = await invoiceRecord(client, job.entity_kind, job.entity_id);
    const current = invoicePreview(source.kind, source.record);
    await checkRecipient(settings, current);
    if (!fullyPaid(source.kind, source.record, current) || await sha256(JSON.stringify(current)) !== job.snapshot_hash) {
      throw new Error('A encomenda mudou desde a preparação. Confirma os dados antes de emitir ou enviar.');
    }
    if (!job.provider_id) {
      const issued = await createProviderInvoice(job, settings, facturalusaClient(token));
      await save({ ...issued, status: 'issued', last_error: null });
      Object.assign(job, issued);
    }
    if (!job.email_sent_at) {
      if (!job.first_email_attempt_at) {
        job.first_email_attempt_at = new Date().toISOString();
        await save({ first_email_attempt_at: job.first_email_attempt_at });
      }
      const emailId = await sendInvoiceEmail(job, Deno.env.get('RESEND_API_KEY')!);
      await save({ status: 'sent', email_sent_at: new Date().toISOString(), email_provider_id: emailId,
        lease_until: null, lease_token: null, last_error: null });
    }
    return { processed: true, number: job.document_number, sent: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'A faturação precisa de verificação.';
    await save({ status: job.attempts >= 5 ? 'review' : 'error', last_error: message,
      next_attempt_at: new Date(Date.now() + 15 * 60000).toISOString(), lease_until: null, lease_token: null });
    return { processed: false, reason: 'review', message };
  }
}
