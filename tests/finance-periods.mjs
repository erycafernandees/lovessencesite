import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Isolated PostgreSQL fixtures; this runner never connects to a hosted database.
// FINANCE_TEST_TOOLS must contain @electric-sql/pglite (tested with 0.6.3).
if (!process.env.FINANCE_TEST_TOOLS) throw new Error('Set FINANCE_TEST_TOOLS to the isolated tools directory');
const { PGlite } = await import(pathToFileURL(resolve(process.env.FINANCE_TEST_TOOLS, 'node_modules/@electric-sql/pglite/dist/index.js')));
const db = new PGlite();
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const nov = ['2026-11-01', '2026-11-30'], dec = ['2026-12-01', '2026-12-31'];
const empty = { direct_received: 0, custom_received: 0, direct_pending: 0, custom_pending: 0 };
let passed = 0;

try {
  await db.exec(`
    create role anon; create role authenticated;
    create function public.is_admin() returns boolean language sql stable as
      $$ select coalesce(nullif(current_setting('test.is_admin',true),''),'true')::boolean $$;
    create table public.orders (
      id uuid primary key, source text default 'catalog', is_test boolean default false,
      stripe_checkout_session_id text, order_status text default 'confirmed',
      payment_status text default 'unpaid', manual_received_amount integer default 0,
      total_amount integer default 10000, project_request_id uuid, paid_at timestamptz,
      created_at timestamptz default '2026-11-01', expected_delivery_date date default '2027-02-01'
    );
    create table public.payments (order_id uuid, refunded_amount integer default 0);
    create table public.order_status_history (order_id uuid, order_status text, created_at timestamptz);
    create table public.project_requests (
      id uuid primary key, status text default 'approved', fulfillment_status text default 'confirmed',
      payment_received_amount integer default 0, created_at timestamptz default '2026-11-01', event_date date default '2027-02-01'
    );
    create table public.quotes (
      project_request_id uuid, total_amount integer default 10000, status text default 'approved',
      approved_at timestamptz default '2026-11-01', version integer default 1
    );
    create table public.audit_log (
      id bigint generated always as identity, action text, entity_type text, entity_id uuid,
      before_data jsonb, after_data jsonb, created_at timestamptz
    );
  `);
  const migration = (await readdir('supabase/migrations')).find(name => name.endsWith('_finance_payment_recording_month.sql'));
  await db.exec(await readFile(resolve('supabase/migrations', migration), 'utf8'));
  const totals = async (period = dec) => (await db.query(
    'select * from public.admin_order_payment_totals_period($1::date,$2::date)', period
  )).rows[0];
  const order = async (n, fields = {}) => {
    const data = { id: id(n), ...fields };
    await db.query(`insert into public.orders(${Object.keys(data).join(',')}) values(${Object.keys(data).map((_, i) => `$${i + 1}`).join(',')})`, Object.values(data));
  };
  const project = async (n, amount) => {
    await db.query('insert into public.project_requests(id,payment_received_amount) values($1,$2)', [id(n), amount]);
    await db.query('insert into public.quotes(project_request_id) values($1)', [id(n)]);
  };
  const audit = async (kind, n, before, after, at, confirmation = false) => {
    const key = kind === 'order' ? 'manual_received_amount' : 'payment_received_amount';
    await db.query('insert into public.audit_log(action,entity_type,entity_id,before_data,after_data,created_at) values($1,$2,$3,$4,$5,$6)', [
      kind === 'order' ? 'order.manual.payment_update' : 'project.payment.update',
      kind === 'order' ? 'order' : 'project_request', id(n),
      { [key]: before, ...(confirmation ? { payment_needs_confirmation: true } : {}) },
      { [key]: after, payment_needs_confirmation: false }, at
    ]);
  };
  async function check(name, run) {
    await db.exec('truncate orders,payments,order_status_history,project_requests,quotes,audit_log');
    await run(); passed++; console.log(`PASS ${name}`);
  }

  await check('November order paid in December and delivered in February counts only in December', async () => {
    await order(1, { payment_status: 'paid', paid_at: '2026-12-05', manual_received_amount: 10000 });
    assert.deepEqual(await totals(nov), empty);
    assert.deepEqual(await totals(), { ...empty, direct_received: 10000 });
    assert.deepEqual(await totals(['2027-02-01', '2027-02-28']), empty);
  });
  await check('a direct deposit and its settlement count separately without duplicating the deposit', async () => {
    await order(2, { payment_status: 'paid', manual_received_amount: 10000, paid_at: '2026-12-05' });
    await audit('order', 2, 0, 4000, '2026-11-20');
    await audit('order', 2, 4000, 10000, '2026-12-05');
    assert.equal((await totals(nov)).direct_received, 4000);
    assert.equal((await totals()).direct_received, 6000);
    assert.equal((await totals(['2026-01-01', '2026-12-31'])).direct_received, 10000);
  });
  await check('a partial manual personalized order counts before full payment', async () => {
    await order(3, { source: 'custom_quote', manual_received_amount: 5000 });
    await audit('order', 3, 0, 5000, '2026-12-05');
    assert.deepEqual(await totals(), { ...empty, custom_received: 5000 });
    assert.equal((await totals(nov)).custom_pending, 5000);
  });
  await check('a personalized project created in November with a December deposit uses December', async () => {
    await project(4, 5000);
    await audit('project', 4, 0, 5000, '2026-12-05');
    assert.equal((await totals(nov)).custom_received, 0);
    assert.equal((await totals()).custom_received, 5000);
    assert.equal((await totals(nov)).custom_pending, 5000);
  });
  await check('separate project payments and repeated confirmations count only their increments', async () => {
    await project(5, 10000);
    await audit('project', 5, 0, 3000, '2026-11-20');
    await audit('project', 5, 3000, 10000, '2026-12-05');
    await audit('project', 5, 10000, 10000, '2026-12-06');
    assert.equal((await totals(nov)).custom_received, 3000);
    assert.equal((await totals()).custom_received, 7000);
  });
  await check('confirmation of an imported unconfirmed payment records the confirmation month', async () => {
    await project(6, 10000);
    await audit('project', 6, 10000, 10000, '2026-12-05', true);
    assert.equal((await totals()).custom_received, 10000);
  });
  await check('a project deposit and linked checkout settlement describe the same money', async () => {
    await project(7, 4000);
    await audit('project', 7, 0, 4000, '2026-11-20');
    await order(8, { project_request_id: id(7), payment_status: 'paid', paid_at: '2026-12-05' });
    assert.equal((await totals(nov)).custom_received, 4000);
    assert.equal((await totals()).custom_received, 6000);
    assert.equal((await totals(['2026-01-01', '2026-12-31'])).custom_received, 10000);
  });
  await check('payment corrections adjust the month of the correction', async () => {
    await project(9, 3000);
    await audit('project', 9, 0, 5000, '2026-11-20');
    await audit('project', 9, 5000, 3000, '2026-12-05');
    assert.equal((await totals(nov)).custom_received, 5000);
    assert.equal((await totals()).custom_received, -2000);
  });
  await check('unknown historical payment dates never fall back to creation or delivery', async () => {
    await project(10, 5000);
    assert.equal((await totals(nov)).custom_received, 0);
    assert.equal((await totals()).custom_received, 0);
  });
  await check('test, cancelled and fully refunded orders stay excluded', async () => {
    const paid = { payment_status: 'paid', paid_at: '2026-12-05' };
    await order(11, { ...paid, is_test: true });
    await order(12, { ...paid, stripe_checkout_session_id: 'cs_test_fixture' });
    await order(13, { ...paid, order_status: 'cancelled' });
    await order(14, { ...paid, payment_status: 'refunded' });
    assert.deepEqual(await totals(), empty);
  });
  await check('partial refunds retain the existing net-receipt calculation', async () => {
    await order(15, { payment_status: 'partially_refunded', paid_at: '2026-12-05' });
    await db.query('insert into public.payments(order_id,refunded_amount) values($1,2500)', [id(15)]);
    assert.equal((await totals()).direct_received, 7500);
  });
  await check('month boundaries use Lisbon time, including daylight saving time', async () => {
    await order(16, { manual_received_amount: 4000 });
    await audit('order', 16, 0, 4000, '2026-06-30T23:30:00Z');
    assert.equal((await totals(['2026-06-01', '2026-06-30'])).direct_received, 0);
    assert.equal((await totals(['2026-07-01', '2026-07-31'])).direct_received, 4000);
  });
  await check('the RPC remains invoker-only and restricted to administrators', async () => {
    const { rows } = await db.query(`select p.prosecdef, has_function_privilege('anon',p.oid,'execute') as anonymous,
      has_function_privilege('authenticated',p.oid,'execute') as authenticated
      from pg_proc p where p.proname='admin_order_payment_totals_period'`);
    assert.deepEqual(rows[0], { prosecdef: false, anonymous: false, authenticated: true });
    await db.exec("set test.is_admin = 'false'");
    assert.equal(await totals(), undefined);
  });
  console.log(`FINANCE_PERIODS_PASSED=${passed}`);
} finally {
  await db.close();
}
