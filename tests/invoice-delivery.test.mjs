import test from 'node:test';
import assert from 'node:assert/strict';
import { database, loadFunction } from './security-harness.mjs';

const modulePath = 'supabase/functions/_shared/invoice-delivery.ts';
const env = { FACTURALUSA_PRODUCTION_TOKEN: 'fixture-live-key', RESEND_API_KEY: 'fixture-email-key' };
const settings = { model_approved_at: '2026-11-28', enabled_at: '2026-11-28', auto_enabled: true,
  production_series_id: 1, production_token_sha256: 'a'.repeat(64), series_verified_at: '2026-11-28' };
const preview = { reference: 'LE-FIXTURE', customer: { name: 'Cliente fictício', nif: '999999990' },
  lines: [{ description: 'Vila Encantada', quantity: 2, lineAmount: 2380 }], shipping: 590, discount: 100, total: 2870,
  email: { to: 'fixture@example.invalid', subject: 'A tua fatura Love Essences', text: 'Segue a tua fatura.' } };
async function delivery(client, config = env) {
  const loaded = await loadFunction('facturalusa-api', { client, env: config });
  return loaded.moduleNamespace(modulePath);
}

test('approval alone cannot enable production and the known test credential cannot activate it', async () => {
  const api = await delivery(database(() => ({ data: null })));
  assert.equal(api.invoiceReadiness({ model_approved_at: '2026-11-28' }).ready, false);
  assert.equal(api.invoiceReadiness(settings).ready, true);
  assert.equal(api.invoiceReadiness({ ...settings, production_token_sha256: '0a14a59434245de21a0b832efe51dd3606f89c703b69aa4610859060390e4799' }).ready, false);
});

test('partial, refunded and Stripe test payments cannot be issued', async () => {
  const api = await delivery(database(() => ({ data: null })));
  const row = { payment_status: 'paid', stripe_checkout_session_id: 'cs_live_fixture', payment_provider: 'stripe',
    payments: [{ status: 'paid', gross_amount: 2870, refunded_amount: 0 }] };
  assert.equal(api.fullyPaid('order', row, preview), true);
  assert.equal(api.fullyPaid('order', { ...row, payment_status: 'unpaid' }, preview), false);
  assert.equal(api.fullyPaid('order', { ...row, stripe_checkout_session_id: 'cs_test_fixture' }, preview), false);
  assert.equal(api.fullyPaid('order', { ...row, payments: [{ status: 'paid', gross_amount: 2870, refunded_amount: 50 }] }, preview), false);
  assert.equal(api.fullyPaid('project', { payment_received_amount: 1000 }, preview), false);
});

test('the provider receives named exempt articles, postage and the exact reviewed total', async () => {
  const api = await delivery(database(() => ({ data: null })));
  const sales = [];
  const call = async (path, body) => {
    if (path === '/customers/find') return { id: 1, vat_number: '999999990' };
    if (path === '/items/find') return { id: body.value === 'LE-PORTES' ? 3 : 2, description: 'Vila Encantada' };
    if (path === '/sales/summary') return { grand_total: '28.70' };
    assert.equal(path, '/sales'); sales.push(body);
    return { id: 4, status: 'Terminado', grand_total: '28.70', document_full_number: 'FS FIXTURE/1', url_file: 'https://facturalusa.pt/files/fixture.pdf' };
  };
  const job = { canonical_key: 'order:fixture', preview };
  await api.createProviderInvoice(job, settings, call);
  await api.createProviderInvoice(job, settings, call);
  assert.equal(sales[0].external_reference, sales[1].external_reference);
  assert.equal(sales[0].force_send_email, false);
  assert.equal(sales[0].force_send_sms, false);
  assert.equal(sales[0].items.length, 2);
  assert.equal(sales[0].items[0].price, 11.9);
  assert.equal(sales[0].items[0].vat_exemption, 'M10');
  assert.equal(sales[0].final_discount_financial, 1);
});

test('a total mismatch prevents issuing a fiscal document', async () => {
  const api = await delivery(database(() => ({ data: null })));
  const paths = [];
  await assert.rejects(api.createProviderInvoice({ canonical_key: 'order:fixture', preview }, settings, async (path, body) => {
    paths.push(path);
    if (path === '/customers/find') return { id: 1, vat_number: '999999990' };
    if (path === '/items/find') return { id: 2, description: 'Vila Encantada' };
    return { grand_total: '28.71' };
  }), /totais/);
  assert.equal(paths.includes('/sales'), false);
});

test('email retries keep the same idempotency key and attach the original provider PDF', async () => {
  const api = await delivery(database(() => ({ data: null })));
  const calls = [];
  const request = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return Response.json({ id: 'fixture-email' }); };
  const job = { id: 'fixture-job', document_number: 'FS FIXTURE/1', preview, pdf_url: 'https://facturalusa.pt/files/fixture.pdf' };
  await api.sendInvoiceEmail(job, 'fixture', request);
  await api.sendInvoiceEmail(job, 'fixture', request);
  assert.equal(calls[0].init.headers['Idempotency-Key'], calls[1].init.headers['Idempotency-Key']);
  assert.deepEqual(calls[0].body.to, ['fixture@example.invalid']);
  assert.equal(calls[0].body.attachments[0].path, job.pdf_url);
  await assert.rejects(api.sendInvoiceEmail({ ...job, first_email_attempt_at: new Date(Date.now() - 24 * 3600000).toISOString() }, 'fixture', request), /confirmação/);
  assert.equal(calls.length, 2);
});

test('an inactive configuration makes no claims and sends nothing', async () => {
  const client = database(q => { assert.equal(q.table, 'invoice_settings'); return { data: { model_approved_at: '2026-11-28' } }; });
  const api = await delivery(client);
  assert.equal((await api.processInvoiceJob('fixture', client)).processed, false);
  assert.equal(client.calls.length, 1);
});
