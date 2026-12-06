import { ApiError, cleanText, corsHeaders, handleError, json, readJson, requireAdmin, serviceClient } from '../_shared/core.ts';
import { invoicePreview, sandboxInvoice } from '../_shared/invoicing.mjs';
import { invoiceReadiness, invoiceSettings, invoiceRecord, queueInvoice, processInvoiceJob, fullyPaid, providerPdfUrl, invoicePdfBytes, prepareHistoricalInvoices, listInvoiceBatch, issueInvoiceBatchItem } from '../_shared/invoice-delivery.ts';

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return json(req, {}, 204);
  try {
    if (req.method !== 'POST') throw new ApiError(405, 'method', 'Utiliza POST.');
    const admin = await requireAdmin(req, ['owner', 'manager']);
    const body = await readJson<Record<string, unknown>>(req);
    const client = serviceClient();
    if (body.action === 'status') {
      return json(req, invoiceReadiness(await invoiceSettings(client)));
    }
    if (body.action === 'prepare-history') {
      if (admin.role !== 'owner') throw new ApiError(403, 'owner', 'Só a proprietária pode preparar o histórico.');
      return json(req, await prepareHistoricalInvoices(client));
    }
    if (body.action === 'activate') {
      if (admin.role !== 'owner') throw new ApiError(403, 'owner', 'Só a proprietária pode ativar a faturação.');
      const settings = await invoiceSettings(client);
      const candidate = { ...settings, enabled_at: settings.enabled_at || new Date().toISOString() };
      if (!invoiceReadiness(candidate).ready) throw new ApiError(409, 'configuration', 'Falta concluir a ligação e a comunicação da série na conta real.');
      const { error } = await client.from('invoice_settings').update({ enabled_at: candidate.enabled_at, auto_enabled: true }).eq('id', true);
      if (error) throw error;
      return json(req, invoiceReadiness({ ...candidate, auto_enabled: true }));
    }
    if (body.action === 'test-pdf') {
      // Fixed synthetic customer and product. No order ID or client data is used.
      try {
        return json(req, await sandboxInvoice({ token: Deno.env.get('FACTURALUSA_TEST_TOKEN'),
          customer: Deno.env.get('FACTURALUSA_TEST_CUSTOMER') }));
      } catch (error) {
        throw new ApiError(502, 'facturalusa_test', error instanceof Error ? error.message : 'Não foi possível obter o PDF de teste.');
      }
    }
    if (body.action === 'batch-list') return json(req, await listInvoiceBatch(client));
    if (!['prepare', 'issue', 'document', 'download', 'batch-issue'].includes(String(body.action))) throw new ApiError(422, 'action', 'Ação de faturação inválida.');
    const kind = String(body.kind || '');
    if (!['order', 'project'].includes(kind)) throw new ApiError(422, 'kind', 'Tipo de encomenda inválido.');
    const id = cleanText(body.id, 80, true)!;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new ApiError(422, 'id', 'Encomenda inválida.');
    if (body.action === 'batch-issue') {
      if (body.confirmed !== true || typeof body.snapshot !== 'string' || !/^[a-f0-9]{64}$/.test(body.snapshot) || 'sendEmail' in body) {
        throw new ApiError(422, 'batch_confirmation', 'Revê e confirma o lote antes de emitir. A emissão em lote não envia emails.');
      }
      return json(req, await issueInvoiceBatchItem(kind, id, body.snapshot, admin.userId, client));
    }
    if (body.action === 'issue') {
      if (body.sendEmail !== undefined && typeof body.sendEmail !== 'boolean') throw new ApiError(422, 'send_email', 'Escolhe se pretendes enviar o email.');
      const queued = await queueInvoice(kind, id, false, client, { sendEmail: body.sendEmail === true });
      if (!queued.queued) throw new ApiError(409, 'configuration', 'Falta concluir a ligação à conta real da Facturalusa.');
      await client.from('audit_log').insert({ actor_user_id: admin.userId, action: 'invoice.issue_requested',
        entity_type: kind, entity_id: id, after_data: { invoice_job: queued.id } });
      return json(req, await processInvoiceJob(queued.id!, client));
    }
    if (body.action === 'document' || body.action === 'download') {
      const source = await invoiceRecord(client, kind, id);
      const { data: job, error } = await client.from('invoice_jobs')
        .select('id,status,document_number,pdf_url,email_sent_at,last_error,send_email').eq('canonical_key', source.canonical).maybeSingle();
      if (error) throw error;
      if (body.action === 'download') {
        if (!job?.pdf_url) throw new ApiError(409, 'invoice_pending', 'A fatura ainda não foi emitida. O PDF fica disponível após a emissão.');
        const pdf = await fetch(providerPdfUrl(job.pdf_url), { redirect: 'error', signal: AbortSignal.timeout(20000) });
        const bytes = await invoicePdfBytes(pdf);
        const filename = String(job.document_number).replace(/[^A-Za-z0-9_-]/g, '-') + '.pdf';
        return new Response(bytes, { headers: { ...corsHeaders(req), 'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="' + filename + '"', 'Cache-Control': 'no-store' } });
      }
      return json(req, { document: job });
    }
    const source = await invoiceRecord(client, kind, id);
    let preview;
    try { preview = invoicePreview(source.kind, source.record); }
    catch (error) { throw new ApiError(422, 'invoice_data', error instanceof Error ? error.message : 'Confirma os dados da encomenda.'); }
    const { error: saveError } = await client.from('audit_log').insert({
      actor_user_id: admin.userId, action: 'invoice.prepare', entity_type: kind, entity_id: id,
      after_data: { provider: 'facturalusa', status: 'prepared_for_review', preview },
    });
    if (saveError) throw saveError;
    const settings = await invoiceSettings(client);
    return json(req, { prepared: true, issued: false, sent: false, preview,
      settings: invoiceReadiness(settings), fullyPaid: fullyPaid(source.kind, source.record, preview) });
  } catch (error) { return handleError(req, error); }
});
