import test from 'node:test';
import assert from 'node:assert/strict';
import { database, loadFunction, post } from './security-harness.mjs';

const auth = aal => ({ authorization: 'Bearer test.' + Buffer.from(JSON.stringify({ aal })).toString('base64url') + '.test' });
function clientFor(role = 'owner') {
  const client = database(q => q.table === 'admin_users' ? { data: { active: true, role } } : { data: null });
  client.auth = { getUser: async () => ({ data: { user: { id: 'fixture-admin' } } }) };
  return client;
}
test('global search and notifications reject anonymous and non-MFA requests', async () => {
  const client = clientFor();
  const { handler } = await loadFunction('crm-api', { client });
  for (const action of ['search', 'notifications', 'read-notifications']) {
    assert.equal((await handler(post({ action, query: 'Sara' }))).status, 401);
    assert.equal((await handler(post({ action, query: 'Sara' }, auth('aal1')))).status, 403);
  }
  assert.equal(client.calls.length, 0);
});
test('a viewer can search the complete server history without passing an arbitrary SQL filter', async () => {
  const client = clientFor('viewer');
  client.rpc = async (name, args) => {
    assert.equal(name, 'crm_search');
    assert.deepEqual(JSON.parse(JSON.stringify(args)), { p_query: "x%' OR true --", p_limit: 40 });
    return { data: { data: [], count: 0 } };
  };
  const { handler } = await loadFunction('crm-api', { client });
  assert.equal((await handler(post({ action: 'search', query: "x%' OR true --" }, auth('aal2')))).status, 200);
  assert.equal(client.calls.every(q => q.operation === 'select'), true);
});
test('marking notifications as read is scoped to the authenticated admin and current event keys', async () => {
  const client = clientFor();
  client.rpc = async (name, args) => {
    assert.equal(name, 'crm_notifications');
    assert.equal(args.p_admin, 'fixture-admin');
    return { data: { data: [{ event_key: 'delivery:fixture' }] } };
  };
  const { handler } = await loadFunction('crm-api', { client });
  const response = await handler(post({ action: 'read-notifications', admin_id: 'another-admin', keys: ['delivery:fixture', 'delivery:fixture', 'forged'] }, auth('aal2')));
  assert.equal(response.status, 200);
  const write = client.calls.find(q => q.operation === 'upsert');
  assert.deepEqual(write.values, [{ admin_id: 'fixture-admin', event_key: 'delivery:fixture' }]);
  assert.equal((await response.json()).saved, 1);
});
test('short searches do not scan history and oversized notification batches do not write', async () => {
  const client = clientFor();
  client.rpc = async () => ({ data: { data: [] } });
  const { handler } = await loadFunction('crm-api', { client });
  const short = await handler(post({ action: 'search', query: 'x' }, auth('aal2')));
  assert.deepEqual(await short.json(), { data: [], count: 0 });
  assert.equal((await handler(post({ action: 'search', query: 'x'.repeat(161) }, auth('aal2')))).status, 422);
  assert.equal((await handler(post({ action: 'read-notifications', keys: Array(501).fill('x') }, auth('aal2')))).status, 422);
  assert.equal(client.calls.every(q => q.operation === 'select'), true);
});
