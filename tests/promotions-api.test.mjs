import { test } from 'node:test';
import assert from 'node:assert/strict';
import { database, loadFunction, post } from './security-harness.mjs';

const id = 'bbbbbbbb-1111-4444-8888-123456789abc';
const jwt = aal => 'test.' + Buffer.from(JSON.stringify({ aal })).toString('base64url') + '.test';
const input = { action: 'create', requestId: id, code: 'natal-10', kind: 'percentage', amount: 10, active: true };
const rule = { id, code: 'NATAL10', kind: 'percentage', amount: 10, active: true,
  stripe_promotion_code_id: 'promo_local', conditions: { managed_by: 'love-crm', stripe_coupon_id: 'coupon_local' } };
async function setup({ role = 'owner', stripe = {}, query } = {}) {
  const client = database(q => {
    if (q.table === 'admin_users') return { data: { active: true, role } };
    return query ? query(q) : { data: null };
  });
  client.auth = { getUser: async () => ({ data: { user: { id: 'local-admin' } } }) };
  const { handler } = await loadFunction('promotions-api', { client, stripe });
  const request = (body, aal = 'aal2') => handler(post(body, { authorization: 'Bearer ' + jwt(aal) }));
  return { client, request, handler };
}

test('anonymous, non-MFA and viewer mutations cannot reach discount providers', async () => {
  const { handler, request } = await setup();
  assert.equal((await handler(post(input))).status, 401);
  assert.equal((await request(input, 'aal1')).status, 403);
  for (const action of ['create', 'set-active', 'delete']) {
    const { request, client } = await setup({ role: 'viewer' });
    assert.equal((await request({ ...input, action, id })).status, 403);
    assert.ok(client.calls.every(q => q.table === 'admin_users'));
  }
});

test('malformed amounts, dates, limits and codes are rejected before mutations', async () => {
  for (const changes of [{ amount: 101 }, { amount: 1.5 }, { amount: -1 }, { kind: 'other' },
    { maxRedemptions: 0 }, { minimumAmount: -1 }, { active: 'true' }, { endsAt: '2020-01-01' },
    { endsAt: 'invalid' }, { code: '<script>' }, { requestId: 'invalid' }]) {
    const { request, client } = await setup();
    assert.equal((await request({ ...input, ...changes })).status, 422, JSON.stringify(changes));
    assert.ok(client.calls.every(q => q.operation === 'select'));
  }
});

test('creation sends the intended discount and restrictions to checkout provider', async () => {
  for (const [kind, amount] of [['percentage', 10], ['fixed', 250]]) {
    let couponBody, promoBody, options;
    const stripe = { coupons: { create: async body => { couponBody = body; return { id: 'coupon_local' }; } },
      promotionCodes: { create: async (body, opts) => { promoBody = body; options = opts; return { id: 'promo_local', active: true }; } } };
    const { request, client } = await setup({ stripe });
    const response = await request({ ...input, kind, amount, maxRedemptions: 20, minimumAmount: 1500, endsAt: '2099-12-01T12:00:00Z' });
    assert.equal(response.status, 200);
    assert.equal(couponBody[kind === 'fixed' ? 'amount_off' : 'percent_off'], amount);
    assert.equal(couponBody.duration, 'once');
    if (kind === 'fixed') assert.equal(couponBody.currency, 'eur');
    assert.equal(promoBody.code, 'NATAL-10');
    assert.equal(promoBody.promotion.coupon, 'coupon_local');
    assert.equal(promoBody.max_redemptions, 20);
    assert.equal(promoBody.restrictions.minimum_amount, 1500);
    assert.equal(promoBody.restrictions.minimum_amount_currency, 'eur');
    assert.equal(promoBody.expires_at, Date.parse('2099-12-01T12:00:00Z') / 1000);
    assert.equal(options.idempotencyKey, `le-promo-${id}`);
    assert.equal(client.calls.find(q => q.operation === 'upsert').values.stripe_promotion_code_id, 'promo_local');
  }
});

test('retry of a saved creation does not create a second provider code', async () => {
  const { request } = await setup({ query: q => ({ data: q.table === 'promotion_rules' ? { id } : null }) });
  assert.equal((await request(input)).status, 200);
});

test('provider code is disabled if saving its CRM record fails', async () => {
  const updates = [];
  const stripe = { coupons: { create: async () => ({ id: 'coupon_local' }) }, promotionCodes: {
    create: async () => ({ id: 'promo_local', active: true }),
    update: async (id, body) => { updates.push([id, body.active]); return {}; }
  } };
  const { request } = await setup({ stripe, query: q => q.operation === 'upsert' ? { error: { code: 'db-unavailable' } } : { data: null } });
  assert.equal((await request(input)).status, 503);
  assert.deepEqual(updates, [['promo_local', false]]);
});

test('list uses live usage and active status; viewer receives read-only permission', async () => {
  const stripe = { promotionCodes: { retrieve: async () => ({ active: false, times_redeemed: 3, max_redemptions: 10, livemode: true }) } };
  const { request } = await setup({ role: 'viewer', stripe, query: () => ({ data: [rule] }) });
  const response = await request({ action: 'list' });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.canManage, false); assert.equal(body.data[0].active, false); assert.equal(body.data[0].times_redeemed, 3);
});

test('activation targets the stored provider id and uses explicit intended state', async () => {
  const updates = [];
  const stripe = { promotionCodes: { update: async (id, body) => { updates.push([id, body.active]); return { active: body.active }; } } };
  const { request } = await setup({ stripe, query: q => ({ data: q.operation === 'select' ? rule : null }) });
  for (const active of [false, true]) assert.equal((await request({ action: 'set-active', id, active, stripePromotionCodeId: 'arbitrary' })).status, 200);
  assert.deepEqual(updates, [['promo_local', false], ['promo_local', true]]);
});

test('deletion disables redemption before deleting coupon and CRM row; keeps orders intact', async () => {
  const operations = [];
  const stripe = { promotionCodes: { update: async (id, body) => { operations.push(['deactivate', id, body.active]); return {}; } },
    coupons: { del: async id => { operations.push(['delete-coupon', id]); return {}; } } };
  const { request, client } = await setup({ stripe, query: q => {
    if (q.operation === 'delete') operations.push(['delete-row', q.table]);
    return { data: q.operation === 'select' ? rule : null };
  } });
  assert.equal((await request({ action: 'delete', id })).status, 200);
  assert.deepEqual(operations, [['deactivate', 'promo_local', false], ['delete-coupon', 'coupon_local'], ['delete-row', 'promotion_rules']]);
  assert.ok(client.calls.every(q => !['orders', 'order_items', 'payments'].includes(q.table)));
});

test('provider failure cannot silently remove the CRM row', async () => {
  const stripe = { promotionCodes: { update: async () => { throw new Error('Provider unavailable'); } } };
  const { request, client } = await setup({ stripe, query: () => ({ data: rule }) });
  assert.equal((await request({ action: 'delete', id })).status, 500);
  assert.ok(client.calls.every(q => q.operation !== 'delete'));
});
