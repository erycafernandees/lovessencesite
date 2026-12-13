import { test } from 'node:test';
import assert from 'node:assert/strict';
import { database, loadFunction, post } from './security-harness.mjs';

const jwt = 'test.' + Buffer.from(JSON.stringify({ aal: 'aal2' })).toString('base64url') + '.test';
const code = 'DD463210117PT';
const shipment = { id: 'shipment', order_number: 'LE-test', delivery_tracking_code: code };
const planError = "You don't have permission to access AfterShip API. Please upgrade to a Pro plan";

async function setup({ registration, response, record } = {}) {
  const client = database(q => {
    if (q.table === 'admin_users') return { data: { active: true, role: 'owner' } };
    if (q.table === 'orders' && q.operation === 'select') {
      if (q.columns.startsWith('delivery_tracking_updated_at')) return { data: record || { delivery_tracking_updated_at: null } };
      assert.ok(q.filters.some(f => f[0] === 'eq' && f[1] === 'is_test' && f[2] === false));
      return { data: [shipment] };
    }
    if (q.table === 'project_requests') return { data: [] };
    if (q.table === 'ctt_tracking_registration' && q.operation === 'select') return { data: registration ? [registration] : [] };
    if (q.table === 'orders' && q.operation === 'update') return { data: [{ id: 'shipment' }] };
    return { data: null };
  });
  client.auth = { getUser: async () => ({ data: { user: { id: 'admin' } } }) };
  let fetches = 0;
  const { handler } = await loadFunction('aftership-ctt-sync', {
    client, env: { AFTERSHIP_API_KEY: 'test-key' },
    fetchImplementation: async () => { fetches++; return response(); },
  });
  const result = await (await handler(post({}, { authorization: 'Bearer ' + jwt }))).json();
  return { result, client, fetches };
}

test('AfterShip plan restriction is reported as a failed sync without changing delivery state', async () => {
  const { result, client } = await setup({ response: () => Response.json({ meta: { message: planError } }, { status: 403 }) });
  assert.equal(result.ok, false);
  assert.equal(result.failed, 1);
  assert.equal(result.issue.code, 'aftership_plan_required');
  assert.match(result.issue.message, /plano atual/);
  assert.equal(client.calls.some(q => q.table === 'orders' && q.operation === 'update'), false);
});

test('registration cooldown preserves the failure warning without calling the provider again', async () => {
  const { result, fetches } = await setup({ registration: {
    kind: 'order', entity_id: 'shipment', tracking_code: code,
    registration_state: 'error', error_details: planError, last_attempt_at: new Date().toISOString(),
  } });
  assert.equal(fetches, 0);
  assert.equal(result.ok, false);
  assert.equal(result.failed, 1);
  assert.equal(result.issue.code, 'aftership_plan_required');
});

test('existing registrations also report blocked refreshes', async () => {
  const { result } = await setup({ registration: {
    kind: 'order', entity_id: 'shipment', tracking_code: code,
    registration_state: 'registered', aftership_id: 'tracking-id',
  }, response: () => Response.json({ meta: { message: planError } }, { status: 403 }) });
  assert.equal(result.ok, false);
  assert.equal(result.issue.code, 'aftership_plan_required');
});

test('a confirmed delivery still completes the shipment and records its history', async () => {
  const at = '2026-12-13T10:00:00Z';
  const { result, client } = await setup({ registration: {
    kind: 'order', entity_id: 'shipment', tracking_code: code,
    registration_state: 'registered', aftership_id: 'tracking-id',
  }, response: () => Response.json({ data: { tracking_number: code, tag: 'Delivered', updated_at: at } }) });
  assert.equal(result.ok, true);
  assert.equal(result.refreshed, 1);
  assert.equal(result.issue, null);
  const update = client.calls.find(q => q.table === 'orders' && q.operation === 'update');
  assert.equal(update.values.order_status, 'completed');
  assert.equal(update.values.delivery_tracking_status, 'delivered');
  assert.ok(client.calls.some(q => q.table === 'order_status_history' && q.operation === 'insert'));
});
