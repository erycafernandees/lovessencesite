import test from 'node:test';
import assert from 'node:assert/strict';
import { database, loadFunction, post } from './security-harness.mjs';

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

test('an old manual settlement remains valid when the received amount and date are recorded without a payment ledger row', async () => {
  const api = await delivery(database(() => ({ data: null })));
  const row = { payment_provider: 'manual', payment_status: 'paid', paid_at: '2026-11-04T12:00:00Z', manual_received_amount: 2870, payments: [] };
  assert.equal(api.fullyPaid('order', row, preview), true);
  assert.equal(api.fullyPaid('order', { ...row, manual_received_amount: 2800 }, preview), false);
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

const fixtureId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
test('automatic billing excludes old payments even when their orders are edited later', async () => {
  const client = database(q => q.table === 'invoice_settings' ? { data: settings }
    : { data: { id: fixtureId, paid_at: '2026-11-01', created_at: '2026-11-29', order_items: [{ name: 'Fixture', quantity: 1, line_amount: 100 }] } });
  const api = await delivery(client);
  assert.equal((await api.queueInvoice('order', fixtureId, true, client)).reason, 'manual_review');
  assert.equal(client.calls.every(q => q.operation === 'select'), true);
});

for (const [provider, sessionId] of [['manual', null], ['stripe', 'cs_live_fixture']]) {
  test(`a newly confirmed ${provider} payment queues once by canonical reference`, async () => {
    const record = { id: fixtureId, order_number: 'FIXTURE', customer_email: 'fixture@example.invalid',
      payment_provider: provider, payment_status: 'paid', paid_at: '2026-11-29', created_at: '2026-11-01',
      stripe_checkout_session_id: sessionId, manual_received_amount: 100, total_amount: 100,
      payments: [{ status: 'paid', gross_amount: 100 }], order_items: [{ name: 'Fixture', quantity: 1, line_amount: 100 }] };
    const client = database(q => q.table === 'invoice_settings' ? { data: settings }
      : q.table === 'orders' ? { data: record } : { data: { id: 'fixture-job', provider_id: 123 } });
    const api = await delivery(client);
    assert.equal((await api.queueInvoice('order', fixtureId, true, client)).queued, true);
    const writes = client.calls.filter(q => q.operation !== 'select');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].operation, 'upsert');
    assert.equal(writes[0].values.canonical_key, 'order:' + fixtureId);
    assert.deepEqual(writes[0].filters.find(f => f[0] === 'onConflict'), undefined);
    assert.equal(client.calls.some(q => q.operation === 'update'), false);
  });
}

test('an ambiguous provider failure is held for review and cannot retry issuance automatically', async () => {
  const record = { id: fixtureId, order_number: 'FIXTURE', payment_status: 'paid', paid_at: '2026-11-29',
    payment_provider: 'manual', manual_received_amount: 100, total_amount: 100,
    order_items: [{ name: 'Fixture', quantity: 1, line_amount: 100 }] };
  const client = database(q => q.table === 'invoice_settings' ? { data: currentSettings }
    : q.table === 'orders' ? { data: record } : { data: { id: 'fixture-job' } });
  const hash = async value => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))).toString('hex');
  const currentSettings = { ...settings, production_token_sha256: await hash(env.FACTURALUSA_PRODUCTION_TOKEN) };
  const api = await delivery(client);
  const { invoicePreview } = await import('../supabase/functions/_shared/invoicing.mjs');
  const currentPreview = invoicePreview('order', record);
  client.rpc = async name => {
    assert.equal(name, 'claim_invoice_job');
    return { data: { id: 'fixture-job', entity_kind: 'order', entity_id: fixtureId, attempts: 1,
      send_email: false, preview: currentPreview, snapshot_hash: await hash(JSON.stringify(currentPreview)), lease_token: 'fixture-lease' } };
  };
  const result = await api.processInvoiceJob('fixture-job', client);
  assert.equal(result.processed, false);
  assert.equal(client.calls.filter(q => q.operation === 'update').at(-1).values.status, 'review');
});

const legacyOrder = { id: fixtureId, project_request_id: 'fixture-project', order_number: 'LE-FIXTURE',
  order_items: [], subtotal_amount: 2380, total_amount: 2380, shipping_amount: 0, discount_amount: 0,
  payment_status: 'paid', payment_provider: 'manual', payments: [{ status: 'paid', gross_amount: 2380 }], customer_nif: null };
const legacyQuote = { subtotal_amount: 2380, total_amount: 2380, shipping_amount: 0, discount_amount: 0,
  quote_items: [{ description: 'Vila Encantada', quantity: 2, unit_amount: 1190, line_amount: 2380 }],
  project_requests: { customer_name: 'Cliente fictício', customer_nif: '999999990', customer_email: 'fixture@example.invalid' } };

test('legacy payment without lines uses its exact matching quote without modifying the order', async () => {
  const client = database(q => ({ data: q.table === 'orders' ? structuredClone(legacyOrder) : [legacyQuote] }));
  const api = await delivery(client);
  const source = await api.invoiceRecord(client, 'order', fixtureId);
  assert.equal(source.record.order_items[0].name, 'Vila Encantada');
  assert.equal(source.record.customer_nif, '999999990');
  assert.equal(client.calls.some(q => q.operation !== 'select'), false);
});

test('legacy quote with different amounts is blocked with a clear validation error', async () => {
  const client = database(q => ({ data: q.table === 'orders' ? structuredClone(legacyOrder) : [{ ...legacyQuote, total_amount: 2381 }] }));
  const api = await delivery(client);
  await assert.rejects(api.invoiceRecord(client, 'order', fixtureId), error => error.status === 422 && error.code === 'invoice_items');
});

const auth = 'Bearer test.' + Buffer.from(JSON.stringify({ aal: 'aal2' })).toString('base64url') + '.test';
test('preparing a legacy invoice succeeds while production is unconfigured and does not issue or send', async () => {
  const client = database(q => q.table === 'admin_users' ? { data: { active: true, role: 'owner' } }
    : q.table === 'orders' ? { data: structuredClone(legacyOrder) }
    : q.table === 'quotes' ? { data: [legacyQuote] }
    : q.table === 'invoice_settings' ? { data: { model_approved_at: '2026-11-28' } } : { data: null });
  client.auth = { getUser: async () => ({ data: { user: { id: 'fixture-user' } } }) };
  const { handler } = await loadFunction('facturalusa-api', { client });
  const response = await handler(post({ action: 'prepare', kind: 'order', id: fixtureId }, { authorization: auth }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.preview.customer.nif, '999999990');
  assert.equal(result.settings.ready, false);
  assert.equal(result.issued, false);
  assert.equal(result.sent, false);
  assert.equal(client.calls.filter(q => q.operation !== 'select').every(q => q.table === 'audit_log'), true);
});

test('download returns the original authenticated PDF without sending email', async () => {
  const client = database(q => q.table === 'admin_users' ? { data: { active: true, role: 'owner' } }
    : q.table === 'orders' ? { data: { ...legacyOrder, order_items: [{ name: 'Vila Encantada', quantity: 2, line_amount: 2380 }] } }
    : { data: { document_number: 'FS FIXTURE/1', pdf_url: 'https://facturalusa.pt/files/fixture.pdf', send_email: false } });
  client.auth = { getUser: async () => ({ data: { user: { id: 'fixture-user' } } }) };
  let calls = 0;
  const { handler } = await loadFunction('facturalusa-api', { client, fetchImplementation: async url => {
    calls++; assert.equal(url, 'https://facturalusa.pt/files/fixture.pdf'); return new Response('%PDF-fixture-original');
  } });
  const response = await handler(post({ action: 'download', kind: 'order', id: fixtureId }, { authorization: auth }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.match(response.headers.get('content-disposition'), /attachment/);
  assert.equal(await response.text(), '%PDF-fixture-original');
  assert.equal(calls, 1);
  assert.equal(client.calls.every(q => q.operation === 'select'), true);
});

test('historical preparation stores download-only delivery even before the live key exists', async () => {
  const readyOrder = { ...legacyOrder, order_items: [{ name: 'Vila Encantada', quantity: 2, line_amount: 2380 }] };
  const client = database(q => q.table === 'invoice_settings' ? { data: { model_approved_at: '2026-11-28' } }
    : q.table === 'orders' ? { data: readyOrder } : { data: { id: 'fixture-job', snapshot_hash: 'other', provider_id: null } });
  const api = await delivery(client);
  const result = await api.queueInvoice('order', fixtureId, false, client, { sendEmail: false, prepareOnly: true });
  assert.equal(result.queued, true);
  assert.equal(client.calls.find(q => q.operation === 'upsert').values.send_email, false);
});

test('batch listing is read-only and excludes issued, duplicate and incomplete records', async () => {
  const other='eeeeeeee-bbbb-cccc-dddd-eeeeeeeeeeee';
  const incomplete='dddddddd-bbbb-cccc-dddd-eeeeeeeeeeee';
  const confirmed={ id: fixtureId, order_number:'BATCH-FIXTURE', project_request_id:'project-fixture', payment_status:'paid',
    order_status:'confirmed', payment_provider:'manual', paid_at:'2026-11-29', manual_received_amount:4500,
    customer_name:'Cliente fictício', total_amount:4500, order_items:[{name:'Produto',quantity:1,line_amount:4500}] };
  const client=database(q=>{
    if(q.table==='admin_users') return {data:{active:true,role:'owner'}};
    if(q.table==='invoice_settings') return {data:settings};
    if(q.table==='project_requests') return {data:[{id:'project-fixture'}]};
    if(q.table==='invoice_jobs') return {data:[{canonical_key:'order:'+other,status:'issued',provider_id:2}]};
    if(q.table==='orders'){
      if(!q.filters.some(f=>f[0]==='single')) return {data:[confirmed,{id:other},{...confirmed,id:incomplete,project_request_id:null,order_number:'INCOMPLETE'}]};
      const id=q.filters.find(f=>f[1]==='id')?.[2];
      return {data:id===fixtureId?confirmed:{...confirmed,id:incomplete,project_request_id:null,order_number:'INCOMPLETE',manual_received_amount:500}};
    }
    throw new Error(q.table);
  });
  client.auth={getUser:async()=>({data:{user:{id:'fixture-user'}}})};
  const {handler}=await loadFunction('facturalusa-api',{client,env});
  const response=await handler(post({action:'batch-list'},{authorization:auth}));
  assert.equal(response.status,200);
  const result=await response.json();
  assert.equal(result.data.length,1);
  assert.equal(result.data[0].reference,'BATCH-FIXTURE');
  assert.equal(result.data[0].amount,4500);
  assert.match(result.data[0].snapshot,/^[a-f0-9]{64}$/);
  assert.equal(result.blocked.length,1);
  assert.equal(client.calls.every(q=>q.operation==='select'),true);
});

test('batch skips historical documents and ambiguous attempts and rejects changes before writing',async()=>{
  const record={id:fixtureId,order_number:'BATCH-FIXTURE',payment_status:'paid',order_status:'confirmed',
    payment_provider:'manual',paid_at:'2026-11-29',manual_received_amount:100,total_amount:100,
    order_items:[{name:'Produto',quantity:1,line_amount:100}]};
  const tokenHash=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(env.FACTURALUSA_PRODUCTION_TOKEN))).toString('hex');
  const currentSettings={...settings,production_token_sha256:tokenHash};
  const {invoicePreview}=await import('../supabase/functions/_shared/invoicing.mjs');
  const snap=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(invoicePreview('order',record))))).toString('hex');
  let job={provider_id:35,status:'issued',document_number:'FS TEST/35'};
  const client=database(q=>{
    if(q.table==='admin_users')return {data:{active:true,role:'owner'}};
    if(q.table==='invoice_settings')return {data:currentSettings};
    if(q.table==='orders')return {data:record};
    if(q.table==='invoice_jobs')return {data:job};
    throw Error(q.table);
  });
  client.auth={getUser:async()=>({data:{user:{id:'fixture-user'}}})};
  const {handler}=await loadFunction('facturalusa-api',{client,env});
  const req=(body={})=>handler(post({action:'batch-issue',kind:'order',id:fixtureId,confirmed:true,snapshot:snap,...body},{authorization:auth}));
  assert.equal((await req({confirmed:false})).status,422);
  assert.equal((await req({sendEmail:true})).status,422);
  assert.equal((await req({snapshot:'a'.repeat(64)})).status,409);
  assert.equal((await (await req()).json()).status,'already_issued');
  job={id:'fixture-job',status:'review',attempts:1,provider_id:null,send_email:false,snapshot_hash:snap};
  assert.equal((await (await req()).json()).status,'review');
  assert.equal(client.calls.every(q=>q.operation==='select'),true);
});

test('confirmed batch reuses the invoice queue lock and calls the mock Facturalusa only once', async ()=>{
  const record={id:fixtureId,order_number:'BATCH-FIXTURE',payment_status:'paid',order_status:'confirmed',
    payment_provider:'manual',paid_at:'2026-11-29',manual_received_amount:100,total_amount:100,
    order_items:[{name:'Produto',quantity:1,line_amount:100}]};
  const hash=async s=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))).toString('hex');
  const currentSettings={...settings,production_token_sha256:await hash(env.FACTURALUSA_PRODUCTION_TOKEN)};
  const {invoicePreview}=await import('../supabase/functions/_shared/invoicing.mjs');
  const snap=await hash(JSON.stringify(invoicePreview('order',record)));
  let job, sales=0;
  const client=database(q=>{
    if(q.table==='admin_users')return {data:{active:true,role:'owner'}};
    if(q.table==='invoice_settings')return {data:currentSettings};
    if(q.table==='orders')return {data:record};
    if(q.table==='audit_log')return {};
    if(q.table!=='invoice_jobs') throw Error(q.table);
    if(q.operation==='upsert'){ job ||= {...q.values,id:'job-1',attempts:0}; return {}; }
    if(q.operation==='update'){
      if(!q.filters.some(f=>f[0]==='lt')) Object.assign(job,q.values);
      return {data:{id:'job-1'}};
    }
    return {data:job?structuredClone(job):null};
  });
  client.rpc=async(name)=>{
    if(name==='consume_api_rate_limit')return {data:true};
    assert.equal(name,'claim_invoice_job');
    if(job.status!=='queued')return {data:null};
    Object.assign(job,{status:'processing', attempts:1,lease_token:'lease',lease_until:'2099-12-29'});
    return {data:structuredClone(job)};
  };
  client.auth={getUser:async()=>({data:{user:{id:'fixture-user'}}})};
  const {handler}=await loadFunction('facturalusa-api',{client,env,fetchImplementation:async(url,init)=>{
    assert.equal(new URL(url).hostname,'facturalusa.pt');
    const path=new URL(url).pathname.replace('/api/v2','');
    if(path==='/customers/find')return Response.json({id:1});
    if(path==='/items/find')return Response.json({id:2,description:'Produto'});
    if(path==='/sales/summary')return Response.json({grand_total:'1.00'});
    assert.equal(path,'/sales');sales++;
    assert.equal(JSON.parse(init.body).force_send_email,false);
    return Response.json({id:3,status:'Terminado',grand_total:'1.00',document_full_number:'FS TEST/3',url_file:'https://facturalusa.pt/files/test.pdf'});
  }});
  const issue=()=>handler(post({action:'batch-issue',kind:'order',id:fixtureId,snapshot:snap,confirmed:true},{authorization:auth}));
  const attempts=await Promise.all([issue(),issue()]);
  assert.ok(attempts.every(r=>r.ok));
  const results=await Promise.all(attempts.map(r=>r.json()));
  assert.ok(results.some(r=>r.status==='issued'));
  assert.equal((await (await issue()).json()).status,'already_issued');
  assert.equal(sales,1);
});
