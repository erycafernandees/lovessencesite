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
  if (kind === 'order' && !data.order_items?.length) {
    const { data: quotes, error: quoteError } = await client.from('quotes')
      .select('*,quote_items(*),project_requests(customer_name,customer_email,customer_nif)')
      .eq('order_id', data.id).limit(2);
    if (quoteError) throw quoteError;
    const quote = quotes?.length === 1 ? quotes[0] : null;
    if (!quote?.quote_items?.length || !['total_amount','subtotal_amount','discount_amount','shipping_amount']
      .every(field => Number(quote[field] || 0) === Number(data[field] || 0))) {
      throw new ApiError(422, 'invoice_items', 'Este pagamento antigo não tem artigos associados. Confirma o orçamento antes de preparar a fatura.');
    }
    const project = Array.isArray(quote.project_requests) ? quote.project_requests[0] : quote.project_requests;
    data.order_items = quote.quote_items.map((item: any) => ({ ...item, name: item.description }));
    data.customer_nif = data.customer_nif || project?.customer_nif || null;
    data.customer_name = data.customer_name || project?.customer_name || null;
    data.customer_email = data.customer_email || project?.customer_email || null;
  }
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
    return (payments.some((p: any) => p.status === 'paid' && Number(p.gross_amount) === preview.total)
      || (row.payment_provider === 'manual' && row.paid_at && Number(row.manual_received_amount) === preview.total))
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

export async function queueInvoice(kind: string, id: string, automatic = false, client = serviceClient(), options: { sendEmail?: boolean; prepareOnly?: boolean } = {}) {
  const sendEmail = options.sendEmail !== false;
  const settings = await invoiceSettings(client);
  if ((!invoiceReadiness(settings).ready && !options.prepareOnly) || (automatic && !settings.auto_enabled)) return { queued: false, reason: 'configuration' };
  const source = await invoiceRecord(client, kind, id);
  // Only payments confirmed after activation are automatic. Never backfill the
  // historical ledger, even when a webhook is replayed or an old order is edited.
  if (automatic) {
    let confirmedAt = source.record.paid_at;
    if (source.kind === 'project') {
      const { data, error } = await client.from('audit_log').select('created_at')
        .eq('entity_id', source.record.id).eq('action', 'project.payment.update')
        .gte('created_at', settings.enabled_at).order('created_at', { ascending: false }).limit(1);
      if (error) throw error;
      confirmedAt = data?.[0]?.created_at;
    }
    if (!Number.isFinite(Date.parse(confirmedAt)) || Date.parse(confirmedAt) < Date.parse(settings.enabled_at))
      return { queued: false, reason: 'manual_review' };
  }
  const preview = invoicePreview(source.kind, source.record);
  if (!fullyPaid(source.kind, source.record, preview)) throw new ApiError(409, 'invoice_payment', 'Confirma primeiro o pagamento integral.');
  if (sendEmail) await checkRecipient(settings, preview);
  const snapshotHash = await sha256(JSON.stringify(preview));
  const values = { canonical_key: source.canonical, entity_kind: source.kind, entity_id: source.record.id,
    preview, snapshot_hash: snapshotHash, status: 'queued', send_email: sendEmail };
  const { error } = await client.from('invoice_jobs').upsert(values, { onConflict: 'canonical_key', ignoreDuplicates: true });
  if (error) throw error;
  const { data: job, error: readError } = await client.from('invoice_jobs').select('*').eq('canonical_key', source.canonical).single();
  if (readError) throw readError;
  if ((job.snapshot_hash !== snapshotHash || (!options.prepareOnly && job.send_email !== sendEmail))
    && !job.provider_id && !job.lease_until && !automatic) {
    const { error: refreshError } = await client.from('invoice_jobs').update({ preview, snapshot_hash: snapshotHash,
      ...(!options.prepareOnly ? { send_email: sendEmail } : {}), status: 'queued', last_error: null,
      next_attempt_at: new Date().toISOString() }).eq('id', job.id).is('provider_id', null).is('lease_until', null);
    if (refreshError) throw refreshError;
  }
  return { queued: true, id: job.id };
}

export async function prepareHistoricalInvoices(client = serviceClient()) {
  const { data: orders, error: orderError } = await client.from('orders').select('id,order_number,order_status,is_test,stripe_checkout_session_id')
    .eq('is_test', false).limit(500);
  const { data: projects, error: projectError } = await client.from('project_requests').select('id,project_number,fulfillment_status').limit(500);
  if (orderError || projectError) throw orderError || projectError;
  if (orders?.length === 500 || projects?.length === 500) throw new ApiError(422, 'batch_limit', 'Divide o histórico em lotes antes de continuar.');
  const prepared = [], pending = [], seen = new Set<string>();
  for (const entry of [...(orders || []).map((row: any) => ({ kind: 'order', row })),
    ...(projects || []).map((row: any) => ({ kind: 'project', row }))]) {
    const { kind, row } = entry;
    if (row.is_test || row.stripe_checkout_session_id?.startsWith('cs_test_')
      || ['draft','cancelled'].includes(row.order_status || row.fulfillment_status)) continue;
    const reference = row.order_number || row.project_number;
    try {
      const source = await invoiceRecord(client, kind, row.id);
      if (seen.has(source.canonical)) continue;
      seen.add(source.canonical);
      const result = await queueInvoice(kind, row.id, false, client, { sendEmail: false, prepareOnly: true });
      prepared.push({ reference, id: result.id });
    } catch (error) { pending.push({ reference, reason: error instanceof Error ? error.message : 'Confirma os dados desta encomenda.' }); }
  }
  return { prepared, pending, emailSent: false };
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

export async function invoicePdfBytes(pdf: Response) {
  const maximum = 10 * 1024 * 1024;
  if (!pdf.ok || !pdf.body || Number(pdf.headers.get('content-length')) > maximum) throw new ApiError(502, 'invoice_pdf', 'Não foi possível obter o PDF original.');
  const reader = pdf.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximum) { await reader.cancel(); throw new ApiError(502, 'invoice_pdf', 'O PDF ultrapassa o tamanho permitido.'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  if (new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') throw new ApiError(502, 'invoice_pdf', 'O ficheiro devolvido não é um PDF válido.');
  return bytes;
}

export async function createProviderInvoice(job: any, settings: any, call: any) {
  const p = job.preview;
  const findOrCreate = async (resource: string, value: string, searchIn: string, payload: any) => {
    const searches = [{ value, search_in: searchIn }];
    if (resource === 'customers' && payload.vat_number && payload.vat_number !== '999999990') {
      searches.push({ value: payload.vat_number, search_in: 'Vat Number' });
    }
    for (const search of searches) {
      try {
        const found = await call('/' + resource + '/find', search);
        if (found?.id) return found;
      } catch (e) { if (!/HTTP 404\b/.test(e.message)) throw e; }
    }
    return call('/' + resource, payload);
  };
  const customerCode = 'LE-' + (await sha256(job.canonical_key)).slice(0, 26);
  const customer = await findOrCreate('customers', customerCode, 'Code', { code: customerCode,
    name: p.customer.name, vat_number: p.customer.nif || '999999990', country: 'Portugal',
    type: 'Particular', vat_type: 'IVA incluído', vat_exemption: 'M10', receive_emails: false, receive_sms: false });
  if (String(customer.vat_number || '999999990') !== String(p.customer.nif || '999999990')) throw new Error('O NIF do cliente na Facturalusa não corresponde à preparação.');
  const items = [];
  for (const line of p.lines) {
    const description = line.description.slice(0, 200);
    const normalized = description.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
    const known: Record<string,string> = {
      'FRASCOS DE FLOR DE SAL/AZEITE':'FS-AZ',
      'VELA PERSONALIZADA':'VEL-PERS','VELAS PERSONALIZADAS':'VEL-PERS',
      'SABONETE PERSONALIZADO':'SAB-PERS','SABONETES PERSONALIZADOS':'SAB-PERS',
      'MINI DIFUSOR 5 ML':'DIF-05','BLOOM DE NATAL':'BLM-NAT',
      'VILA ENCANTADA':'VIL-ENC','CAIXA PERSONALIZADA':'CX-PERS'
    };
    const words = normalized.match(/[A-Z0-9]+/g) || ['ART'];
    const significant = words.filter((w:string)=>!['DE','DA','DO','DAS','DOS','E','A','O'].includes(w));
    const base = known[normalized] || (significant.length ? significant : words).slice(0,3).map((w:string)=>w.slice(0,3)).join('-');
    const hash = await sha256(line.description);
    const payload = (reference:string) => ({ reference, description, unit:'uni', vat:0, vat_exemption:'M10', type:'Produtos acabados e intermédios' });
    let item = await findOrCreate('items', base, 'Reference', payload(base));
    if(item.description !== description) {
      const reference = base + '-' + hash.slice(0,4).toUpperCase();
      item = await findOrCreate('items', reference, 'Reference', payload(reference));
    }
    if (item.description !== line.description.slice(0, 200)) throw new Error('Confirma a descrição do artigo na Facturalusa.');
    items.push({ id: item.id, quantity: line.quantity, price: Number((line.lineAmount / line.quantity / 100).toFixed(6)),
      ...(line.description.length > 200 ? { details: line.description.slice(200) } : {}), vat: 0, vat_exemption: 'M10' });
  }
  // Shipping is a named exempt line so its M10 reason is explicit as well.
  if (p.shipping) {
    const shipping = await findOrCreate('items', 'PORTES', 'Reference', { reference: 'PORTES',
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
    .eq('id', id).eq('status', 'processing').is('provider_id', null).gte('attempts', 1).lt('lease_until', new Date().toISOString());
  if (expiredError) throw expiredError;
  const { data: job, error } = await client.rpc('claim_invoice_job', { p_id: id });
  if (error) throw error;
  if (!job) return { processed: false, reason: 'busy_or_complete' };
  const save = async (patch: any) => {
    const { data, error } = await client.from('invoice_jobs').update(patch).eq('id', job.id).eq('lease_token', job.lease_token).select('id').single();
    if (error || !data) throw error || new Error('Invoice lease expired.');
  };
  let issuanceStarted = false;
  try {
    const source = await invoiceRecord(client, job.entity_kind, job.entity_id);
    const current = invoicePreview(source.kind, source.record);
    if (job.send_email !== false) await checkRecipient(settings, current);
    if (!fullyPaid(source.kind, source.record, current) || await sha256(JSON.stringify(current)) !== job.snapshot_hash) {
      throw new Error('A encomenda mudou desde a preparação. Confirma os dados antes de emitir ou enviar.');
    }
    if (!job.provider_id) {
      issuanceStarted = true;
      const issued = await createProviderInvoice(job, settings, facturalusaClient(token));
      await save({ ...issued, status: 'issued', last_error: null });
      Object.assign(job, issued);
    }
    if (job.send_email === false) {
      await save({ status: 'issued', lease_until: null, lease_token: null, last_error: null });
      return { processed: true, number: job.document_number, issued: true, sent: false };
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
    // A timeout can happen after the provider issued a document. Hold ambiguous
    // issuance for reconciliation instead of creating a second fiscal document.
    await save({ status: (issuanceStarted && !job.provider_id) || job.attempts >= 5 ? 'review' : 'error', last_error: message,
      next_attempt_at: new Date(Date.now() + 15 * 60000).toISOString(), lease_until: null, lease_token: null });
    return { processed: false, reason: 'review', message };
  }
}
