/* ============================================================
   DebtFree Coach — Voice Coach upgrade billing tests.
   Covers: the $5 price default resolution (env override wins,
   code default 500 when unset/invalid), the entitlement sync
   used by the Stripe webhook (fixture subscription objects —
   no network), and the purchase endpoint's guard paths that run
   before any Stripe call (already-owned idempotency, missing /
   inactive subscription). The live Stripe calls themselves are
   not exercised here.
   ============================================================ */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dfc-coach-billing-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
/* A fake key so stripe.js builds its (offline) client and the
   purchase handler gets past the "not configured" gate; the coach
   price id is pinned via env so resolution needs no API calls. */
process.env.STRIPE_SECRET_KEY = 'sk_test_fake_for_unit_tests';
process.env.STRIPE_COACH_PRICE_ID = 'price_coach_test';

const store = require('../db');
const billing = require('../stripe');
const STRIPE_PATH = require.resolve('../stripe');

/* Re-require stripe.js with a mutated environment (module state
   such as the price is resolved at load time). */
function loadStripeFresh(mutate) {
  const saved = {
    price: process.env.COACH_UPGRADE_PRICE_CENTS,
    pin: process.env.STRIPE_COACH_PRICE_ID,
  };
  mutate();
  delete require.cache[STRIPE_PATH];
  const fresh = require('../stripe');
  if (saved.price === undefined) delete process.env.COACH_UPGRADE_PRICE_CENTS;
  else process.env.COACH_UPGRADE_PRICE_CENTS = saved.price;
  if (saved.pin === undefined) delete process.env.STRIPE_COACH_PRICE_ID;
  else process.env.STRIPE_COACH_PRICE_ID = saved.pin;
  delete require.cache[STRIPE_PATH];
  require('../stripe'); // restore the canonical instance in cache
  return fresh;
}

const subWith = (status, priceIds) => ({
  status,
  items: { data: priceIds.map(id => ({ price: { id } })) },
});

function mockRes() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; },
  };
}

/* ---------- price default resolution ---------- */

test('price: defaults to 500 ($5) when the env var is unset', () => {
  const fresh = loadStripeFresh(() => { delete process.env.COACH_UPGRADE_PRICE_CENTS; });
  assert.equal(fresh.COACH_UPGRADE_PRICE_CENTS, 500);
});

test('price: env var overrides the default', () => {
  const fresh = loadStripeFresh(() => { process.env.COACH_UPGRADE_PRICE_CENTS = '700'; });
  assert.equal(fresh.COACH_UPGRADE_PRICE_CENTS, 700);
});

test('price: invalid env values fall back to 500', () => {
  for (const bad of ['abc', '0', '-5', '']) {
    const fresh = loadStripeFresh(() => { process.env.COACH_UPGRADE_PRICE_CENTS = bad; });
    assert.equal(fresh.COACH_UPGRADE_PRICE_CENTS, 500, `env ${JSON.stringify(bad)}`);
  }
});

/* ---------- price id resolution + item matching ---------- */

test('price id: env pin wins; item matching reads the subscription items', () => {
  assert.equal(billing.getKnownCoachPriceId(), 'price_coach_test');
  assert.equal(billing.subHasCoachItem(subWith('active', ['price_base', 'price_coach_test']), 'price_coach_test'), true);
  assert.equal(billing.subHasCoachItem(subWith('active', ['price_base']), 'price_coach_test'), false);
  assert.equal(billing.subHasCoachItem(subWith('active', []), 'price_coach_test'), false);
  assert.equal(billing.subHasCoachItem(null, 'price_coach_test'), false);
});

test('price id: unknown (never created, no pin) resolves to null and sync is a no-op', () => {
  const fresh = loadStripeFresh(() => { delete process.env.STRIPE_COACH_PRICE_ID; });
  assert.equal(fresh.getKnownCoachPriceId(), null);
  const u = store.createUser('noop@example.com', 'hash');
  store.setCoachUpgrade(u.id, true);
  // With no known price id the sync cannot identify the add-on item,
  // so it must not touch the flag (admin-granted entitlement survives).
  assert.deepEqual(fresh.syncCoachEntitlement(u.id, subWith('canceled', [])),
    { upgrade: true, activated: false });
});

/* ---------- entitlement sync (webhook logic, fixture events) ---------- */

test('sync: active/trialing with the add-on item grants; everything else clears', () => {
  const u = store.createUser('sync@example.com', 'hash');
  const withItem = ['price_base', 'price_coach_test'];

  assert.equal(billing.syncCoachEntitlement(u.id, subWith('active', withItem)).upgrade, true);
  assert.equal(billing.syncCoachEntitlement(u.id, subWith('trialing', withItem)).upgrade, true);
  // Item removed (e.g. via the billing portal) -> locks again.
  assert.equal(billing.syncCoachEntitlement(u.id, subWith('active', ['price_base'])).upgrade, false);
  // Item still on, but the subscription is past due -> locks.
  store.setCoachUpgrade(u.id, true);
  assert.equal(billing.syncCoachEntitlement(u.id, subWith('past_due', withItem)).upgrade, false);
  // Canceled / unpaid -> locked.
  store.setCoachUpgrade(u.id, true);
  assert.equal(billing.syncCoachEntitlement(u.id, subWith('canceled', withItem)).upgrade, false);
  store.setCoachUpgrade(u.id, true);
  assert.equal(billing.syncCoachEntitlement(u.id, subWith('unpaid', withItem)).upgrade, false);
  // Recovery: back to active with the item still on -> restored,
  // and the recorded activation click is untouched throughout.
  store.setCoachActivated(u.id);
  assert.deepEqual(billing.syncCoachEntitlement(u.id, subWith('active', withItem)),
    { upgrade: true, activated: true });
});

/* ---------- purchase endpoint guards (before any Stripe call) ---------- */

test('purchase: already-owned upgrade is idempotent and never touches Stripe', async () => {
  const u = store.createUser('owned@example.com', 'hash');
  store.setCoachUpgrade(u.id, true);
  const res = mockRes();
  await billing.coachUpgradePurchase({ user: { user_id: u.id } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.already, true);
  assert.equal(res.body.coach.priceCents, 500);
});

test('purchase: no subscription on file is a 400', async () => {
  const u = store.createUser('nosub@example.com', 'hash');
  const res = mockRes();
  await billing.coachUpgradePurchase({ user: { user_id: u.id } }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /No subscription found/);
});

test('purchase: a canceled subscription cannot add the coach', async () => {
  const u = store.createUser('canceled@example.com', 'hash');
  store.upsertSubscription(u.id, {
    stripe_customer_id: 'cus_test', stripe_subscription_id: 'sub_test', status: 'canceled',
  });
  const res = mockRes();
  await billing.coachUpgradePurchase({ user: { user_id: u.id } }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /not active/);
  assert.equal(store.getCoachFlags(u.id).upgrade, false);
});
