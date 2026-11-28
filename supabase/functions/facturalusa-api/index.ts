import { ApiError, cleanText, handleError, json, readJson, requireAdmin, serviceClient } from '../_shared/core.ts';
import { invoicePreview, sandboxInvoice } from '../_shared/invoicing.mjs';

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return json(req, {}, 204);
  try {
    if (req.method !== 'POST') throw new ApiError(405, 'method', 'Utiliza POST.');
    const admin = await requireAdmin(req, ['owner', 'manager']);
    const body = await readJson<Record<string, unknown>>(req);
    if (body.action === 'test-pdf') {
      // Fixed synthetic customer and product. No order ID or client data is used.
      try {
        return json(req, await sandboxInvoice({ token: Deno.env.get('FACTURALUSA_TEST_TOKEN'),
          customer: Deno.env.get('FACTURALUSA_TEST_CUSTOMER') }));
      } catch (error) {
        throw new ApiError(502, 'facturalusa_test', error instanceof Error ? error.message : 'Não foi possível obter o PDF de teste.');
      }
    }
    if (body.action !== 'prepare') throw new ApiError(422, 'action', 'Ação de faturação inválida.');
    const kind = String(body.kind || '');
    if (!['order', 'project'].includes(kind)) throw new ApiError(422, 'kind', 'Tipo de encomenda inválido.');
    const id = cleanText(body.id, 80, true)!;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new ApiError(422, 'id', 'Encomenda inválida.');
    const client = serviceClient();
    const table = kind === 'order' ? 'orders' : 'project_requests';
    const columns = kind === 'order' ? '*,order_items(*)' : '*,quotes(*,quote_items(*))';
    const { data, error } = await client.from(table).select(columns).eq('id', id).single();
    if (error || !data) throw new ApiError(404, 'not_found', 'Encomenda não encontrada.');
    let preview;
    try { preview = invoicePreview(kind, data); }
    catch (error) { throw new ApiError(422, 'invoice_data', error instanceof Error ? error.message : 'Confirma os dados da encomenda.'); }
    const { error: saveError } = await client.from('audit_log').insert({
      actor_user_id: admin.userId, action: 'invoice.prepare', entity_type: table, entity_id: id,
      after_data: { provider: 'facturalusa', status: 'prepared_for_review', preview },
    });
    if (saveError) throw saveError;
    return json(req, { prepared: true, issued: false, sent: false, preview });
  } catch (error) { return handleError(req, error); }
});
