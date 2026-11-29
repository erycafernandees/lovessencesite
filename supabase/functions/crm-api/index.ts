import { ApiError, cleanText, handleError, json, readJson, requireAdmin, serviceClient } from '../_shared/core.ts';
import { invoiceReadiness, invoiceSettings } from '../_shared/invoice-delivery.ts';

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return json(req, {}, 204);
  try {
    if (req.method !== 'POST') throw new ApiError(405, 'method', 'Utiliza POST.');
    const admin = await requireAdmin(req);
    const body = await readJson<Record<string, unknown>>(req);
    const client = serviceClient();
    if (body.action === 'search') {
      const query = cleanText(body.query, 160) || '';
      if (query.trim().length < 2) return json(req, { data: [], count: 0 });
      const { data, error } = await client.rpc('crm_search', { p_query: query, p_limit: 40 });
      if (error) throw error;
      return json(req, data);
    }
    if (body.action === 'notifications' || body.action === 'read-notifications') {
      const { data, error } = await client.rpc('crm_notifications', { p_admin: admin.userId });
      if (error) throw error;
      if (body.action === 'notifications') return json(req, data);
      const requested = body.keys;
      if (!Array.isArray(requested) || requested.length > 500 || requested.some(k => typeof k !== 'string' || k.length > 240)) {
        throw new ApiError(422, 'keys', 'Notificações inválidas.');
      }
      const allowed = new Set((data?.data || []).map((n: any) => n.event_key));
      const rows = [...new Set(requested)].filter(k => allowed.has(k)).map(event_key => ({ admin_id: admin.userId, event_key }));
      if (rows.length) {
        const { error } = await client.from('admin_notification_reads').upsert(rows, { onConflict: 'admin_id,event_key', ignoreDuplicates: true });
        if (error) throw error;
      }
      return json(req, { saved: rows.length });
    }
    if (body.action === 'invoice-status') return json(req, invoiceReadiness(await invoiceSettings(client)));
    throw new ApiError(422, 'action', 'Ação inválida.');
  } catch (error) { return handleError(req, error); }
});
