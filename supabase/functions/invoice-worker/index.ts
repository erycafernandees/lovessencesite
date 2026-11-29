import { createRemoteJWKSet, jwtVerify } from 'npm:jose@6.1.0';
import { ApiError, handleError, json, serviceClient, sha256 } from '../_shared/core.ts';
import { invoiceReadiness, invoiceSettings, processInvoiceJob, queueInvoice } from '../_shared/invoice-delivery.ts';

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
    const settings = await invoiceSettings(client);
    const readiness = invoiceReadiness(settings);
    const verified = readiness.ready && await sha256(Deno.env.get('FACTURALUSA_PRODUCTION_TOKEN')!.trim()) === settings.production_token_sha256;
    if (!readiness.automatic || !verified) return json(req, { active: false, configurationVerified: verified, processed: 0 });
    const { data: candidates, error: candidateError } = await client.rpc('crm_invoice_candidates', { p_since: settings.enabled_at });
    if (candidateError) throw candidateError;
    let queued = 0;
    for (const candidate of candidates || []) {
      try { if ((await queueInvoice(candidate.kind, candidate.id, true, client)).queued) queued++; }
      catch (_) { console.error('Automatic invoice requires review.'); }
    }
    const { data, error } = await client.from('invoice_jobs').select('id')
      .in('status', ['queued', 'error', 'issued', 'processing']).lte('next_attempt_at', new Date().toISOString())
      .or('send_email.eq.true,provider_id.is.null')
      .order('created_at').limit(3);
    if (error) throw error;
    let processed = 0;
    for (const row of data || []) if ((await processInvoiceJob(row.id, client)).processed) processed++;
    return json(req, { active: true, configurationVerified: true, queued, processed });
  } catch (error) { return handleError(req, error); }
});
