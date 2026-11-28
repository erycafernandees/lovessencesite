import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { invoicePreview, sandboxInvoice } from '../supabase/functions/_shared/invoicing.mjs';
import { database, loadFunction, post } from './security-harness.mjs';

const row = { order_number: 'LE-DEMO', customer_name: 'Cliente fictício', customer_nif: '999999990',
  payment_status: 'paid', currency: 'eur', total_amount: 2870, shipping_amount: 590, discount_amount: 100,
  order_items: [{ name: 'Vila Encantada', quantity: 2, line_amount: 2380 }] };

test('preparation preserves named products, NIF, discounts and postage without issuing or sending', () => {
  const p = invoicePreview('order', row);
  assert.equal(p.documentType, 'Factura Simplificada');
  assert.equal(p.vatExemption, 'M10');
  assert.equal(p.customer.nif, '999999990');
  assert.deepEqual(p.lines, [{ description: 'Vila Encantada', quantity: 2, unitAmount: 1190, lineAmount: 2380 }]);
  assert.equal(p.total, 2870);
  assert.equal(p.sendEmail, false);
  assert.equal(p.reviewRequired, true);
});

test('preparation blocks inconsistent totals, generic descriptions, and Stripe test orders', () => {
  assert.throws(() => invoicePreview('order', { ...row, total_amount: 2800 }), /total/);
  assert.throws(() => invoicePreview('order', { ...row, order_items: [{ name: 'DIVERSOS', quantity: 2, line_amount: 2380 }] }), /nome/);
  assert.throws(() => invoicePreview('order', { ...row, stripe_checkout_session_id: 'cs_test_demo' }), /fictício/);
});

test('customized preparation uses the latest valid quote and keeps item descriptions', () => {
  const p = invoicePreview('project', { project_number: 'P-DEMO', quotes: [
    { version: 3, status: 'cancelled' },
    { version: 2, status: 'approved', total_amount: 1000, quote_items: [{ description: 'Vela personalizada', quantity: 10, line_amount: 1000 }] },
    { version: 1, status: 'draft', total_amount: 800, quote_items: [] },
  ] });
  assert.equal(p.lines[0].description, 'Vela personalizada');
  assert.equal(p.total, 1000);
});

test('a production or inactive subscription cannot create a test item or invoice', async () => {
  for (const subscription of [{ active: true, environment: 'Produção' }, { active: false, environment: 'Teste' }]) {
    const calls = [];
    await assert.rejects(sandboxInvoice({ token: 'fake', customer: 'demo', request: async url => {
      calls.push(url); return Response.json(subscription);
    } }), /testes ativa/);
    assert.equal(calls.length, 1);
  }
});

test('test invoice is fixed, named, exempt, idempotent and never sent', async () => {
  const paths = [];
  const result = await sandboxInvoice({ token: 'fake', customer: 'demo', request: async (url, init) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path.endsWith('/subscription/status')) return Response.json({ active: true, environment: 'Teste' });
    if (path.endsWith('/customers/find')) return Response.json({ vat_number: '999999990', email: null, mobile: null });
    if (path.endsWith('/items/find')) return Response.json({ id: 5, description: 'Vila Encantada' });
    const sale = JSON.parse(init.body);
    assert.equal(sale.customer, 'demo');
    assert.equal(sale.document_type, 'Factura Simplificada');
    assert.equal(sale.external_reference, 'LE-CRM-LAYOUT-20261128-FS-V1');
    assert.deepEqual(sale.items, [{ id: 5, quantity: 2, price: 11.9, vat: 0, vat_exemption: 'M10' }]);
    assert.equal(sale.force_send_email, false);
    assert.equal(sale.force_send_sms, false);
    return Response.json({ id: 9, status: 'Terminado', grand_total: '23.80', document_full_number: 'FS LE/TESTE',
      url_file: 'https://facturalusa.pt/files/demo.pdf', email_sent: false, sms_sent: false });
  } });
  assert.equal(result.total, 2380);
  assert.equal(result.emailSent, false);
  assert.equal(paths.length, 4);
});

test('an authorization failure does not create provider items or invoices', async () => {
  let calls = 0;
  await assert.rejects(sandboxInvoice({ token: 'fake', customer: 'demo', request: async () => {
    calls++; return Response.json('Ocorreu um erro inesperado.', { status: 403 });
  } }), /HTTP 403/);
  assert.equal(calls, 1);
});

test('403 fallback accepts only the exact independently verified test credential', async () => {
  const paths = [];
  await assert.rejects(sandboxInvoice({ token: 'fixture-test-key', customer: 'demo',
    trustedTestFingerprint: createHash('sha256').update('fixture-test-key').digest('hex'),
    request: async url => {
      paths.push(new URL(url).pathname);
      if (url.endsWith('/subscription/status')) return Response.json({}, { status: 403 });
      return Response.json({ vat_number: '999999990', email: 'real-client@example.invalid' });
    },
  }), /cliente genérico/);
  assert.deepEqual(paths, ['/api/v2/subscription/status', '/api/v2/customers/find']);
});

test('a rotated credential cannot use the verified test credential fallback', async () => {
  let calls = 0;
  await assert.rejects(sandboxInvoice({ token: 'rotated-key', customer: 'demo',
    trustedTestFingerprint: createHash('sha256').update('fixture-test-key').digest('hex'),
    request: async () => { calls++; return Response.json({}, { status: 403 }); },
  }), /HTTP 403/);
  assert.equal(calls, 1);
});

for (const [role, aal, status] of [['viewer', 'aal2', 403], ['owner', 'aal1', 403]]) {
  test(`invoice access requires an authorized admin with MFA: ${role}/${aal}`, async () => {
    const client = database(q => { assert.equal(q.table, 'admin_users'); return { data: { active: true, role } }; });
    client.auth = { getUser: async () => ({ data: { user: { id: 'local-admin' } } }) };
    const { handler } = await loadFunction('facturalusa-api', { client });
    const token = 'test.' + Buffer.from(JSON.stringify({ aal })).toString('base64url') + '.test';
    assert.equal((await handler(post({ action: 'test-pdf' }, { authorization: 'Bearer ' + token }))).status, status);
    assert.equal(client.calls.some(q => q.operation !== 'select'), false);
  });
}

test('authenticated preparation writes a review snapshot and never reaches a provider', async () => {
  const client = database(q => q.table === 'admin_users' ? { data: { active: true, role: 'owner' } }
    : q.table === 'orders' ? { data: row } : { data: null });
  client.auth = { getUser: async () => ({ data: { user: { id: 'local-admin' } } }) };
  const { handler } = await loadFunction('facturalusa-api', { client });
  const token = 'test.' + Buffer.from(JSON.stringify({ aal: 'aal2' })).toString('base64url') + '.test';
  const response = await handler(post({ action: 'prepare', kind: 'order', id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }, { authorization: 'Bearer ' + token }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.issued, false);
  assert.equal(result.sent, false);
  assert.equal(client.calls.find(q => q.operation === 'insert').values.action, 'invoice.prepare');
});
