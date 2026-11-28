import { createRemoteJWKSet, jwtVerify } from 'npm:jose@6.1.0';
import { ApiError, handleError, json, serviceClient } from '../_shared/core.ts';
import { invoiceReadiness, invoiceSettings, processInvoiceJob } from '../_shared/invoice-delivery.ts';

const REPOSITORY = 'erycafernandees/lovessencesite';
const JWKS = createRemoteJWKSet(new URL('https://token.actions.githubusercontent.com/.well-known/jwks'));

Deno.serve(async req => {
  if (req.method !== 'POST') return json(req, {}, 405);
  try {
    const authorization = req.headers.get('authorization') || '';
    try {
      if (!authorization.startsWith('Bearer ')) throw new Error();
      const { payload } = await jwtVerify(authorization.slice(7), JWKS, {
        issuer: 'https://token.actions.githubusercontent.com', audience: 'love-essences-invoices', algorithms: ['RS256'] });
      if (payload.repository !== REPOSITORY || String(payload.repository_id) !== '1210285972'
        || payload.ref !== 'refs/heads/main'
        || payload.workflow_ref !== REPOSITORY + '/.github/workflows/invoice-delivery.yml@refs/heads/main'
        || !['schedule', 'workflow_dispatch', 'push'].includes(String(payload.event_name))) throw new Error();
    } catch (_) { throw new ApiError(401, 'unauthorized', 'Não autorizado.'); }
    const client = serviceClient();
    if (!invoiceReadiness(await invoiceSettings(client)).automatic) return json(req, { active: false, processed: 0 });
    const { data, error } = await client.from('invoice_jobs').select('id')
      .in('status', ['queued', 'error', 'issued', 'processing']).lte('next_attempt_at', new Date().toISOString())
      .or('send_email.eq.true,provider_id.is.null')
      .order('created_at').limit(3);
    if (error) throw error;
    let processed = 0;
    for (const row of data || []) if ((await processInvoiceJob(row.id, client)).processed) processed++;
    return json(req, { active: true, processed });
  } catch (error) { return handleError(req, error); }
});
