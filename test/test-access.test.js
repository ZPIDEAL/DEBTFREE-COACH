/* ============================================================
   DebtFree Coach — test-access link tests.
   Boots the real Express app against a throwaway DB with NO
   TEST_ACCESS_TOKEN env var, so the production path is what is
   exercised: db.js seeds a random token into app_settings on
   first boot and the route reads it back from there.
   Fake Stripe keys are set so billing reads as "configured" —
   proving the friendly test-account block (not a config error)
   is what stops billing actions. No Stripe call is ever made:
   the guard runs before any Stripe code.
   ============================================================ */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dfc-test-access-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
delete process.env.TEST_ACCESS_TOKEN; // exercise the seeded-token path
process.env.STRIPE_SECRET_KEY = 'sk_test_fake_for_unit_tests';
process.env.STRIPE_PRICE_ID = 'price_fake_for_unit_tests';

const store = require('../db');
const app = require('../server');

let server;
let base;
let token;

test.before(async () => {
  token = store.getTestAccessToken();
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { if (server) server.close(); });

function sessionCookie(res) {
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const raw = cookies.find(c => c.startsWith('dfc_session=')) || '';
  return raw.split(';')[0];
}
async function visitLink(tok) {
  const res = await fetch(`${base}/test-access/${tok}`, { redirect: 'manual' });
  return { res, cookie: sessionCookie(res) };
}
async function api(cookie, method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: { cookie, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* not JSON */ }
  return { status: res.status, json };
}

test('token: seeded on first boot, long and random', () => {
  assert.equal(typeof token, 'string');
  assert.match(token, /^[0-9a-f]{64}$/);
  // Stored server-side in app_settings, not only in memory.
  assert.equal(store.getSetting('test_access_token'), token);
});

test('route: wrong or absent token is a 404', async () => {
  const wrong = await fetch(`${base}/test-access/definitely-wrong`, { redirect: 'manual' });
  assert.equal(wrong.status, 404);
  const bare = await fetch(`${base}/test-access`, { redirect: 'manual' });
  assert.equal(bare.status, 404);
  const almostRight = await fetch(`${base}/test-access/${token.slice(0, -1)}x`, { redirect: 'manual' });
  assert.equal(almostRight.status, 404);
});

test('route: valid token creates a fresh flagged test account and logs it in', async () => {
  const { res, cookie } = await visitLink(token);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/');
  assert.ok(cookie.startsWith('dfc_session='));

  const me = await api(cookie, 'GET', '/api/me');
  assert.equal(me.status, 200);
  assert.equal(me.json.user.testAccount, true);
  assert.match(me.json.user.email, /^test-[a-z0-9]+-[0-9a-f]{12}@test\.debtfreecoach\.local$/);
  assert.equal(me.json.subscription.active, true);
  assert.equal(me.json.subscription.status, 'active');
  assert.ok(!me.json.onboarded); // lands on onboarding (0/false)
  assert.deepEqual(me.json.coach, { upgrade: true, activated: false, priceCents: 500 });

  // DB state: flagged, local-only subscription, coach unlocked.
  const uid = me.json.user.id;
  assert.equal(store.isTestUser(uid), true);
  const sub = store.getSubscription(uid);
  assert.equal(sub.status, 'active');
  assert.equal(sub.stripe_customer_id, 'test_customer');
  assert.equal(sub.stripe_subscription_id, 'test_subscription');
});

test('journey: onboarding -> plan -> coach activation brief -> personal chat', async () => {
  const { cookie } = await visitLink(token);

  const profile = await api(cookie, 'PUT', '/api/profile', {
    name: 'Test Walker', income: 5200, expenses: 3400, savings: 600,
    has401k: 'no', match: 'unknown', goal: 'debtfree',
    experience: 'beginner', extra: 200, strategy: 'snowball',
  });
  assert.equal(profile.status, 200);
  assert.equal(profile.json.profile.onboarded, 1);

  const debts = await api(cookie, 'PUT', '/api/debts', {
    debts: [
      { name: 'Store Card', balance: 3400, apr: 26.99, min: 95 },
      { name: 'Credit Card', balance: 7800, apr: 21.99, min: 210 },
      { name: 'Personal Loan', balance: 6500, apr: 11.49, min: 145 },
    ],
  });
  assert.equal(debts.status, 200);
  assert.equal(debts.json.debts.length, 3);

  const plan = await api(cookie, 'GET', '/api/plan');
  assert.equal(plan.status, 200);
  assert.equal(typeof plan.json.plan.months, 'number');
  assert.ok(plan.json.plan.months > 0);

  const act = await api(cookie, 'POST', '/api/coach/activate', {});
  assert.equal(act.status, 200);
  assert.equal(typeof act.json.brief, 'string');
  assert.ok(act.json.brief.includes('Test Walker'));
  assert.equal(act.json.coach.activated, true);

  const chat = await api(cookie, 'POST', '/api/chat', { message: "What's my next win?" });
  assert.equal(chat.status, 200);
  assert.equal(typeof chat.json.reply, 'string');
  assert.ok(chat.json.reply.length > 0);
});

test('billing: Stripe-touching actions on a test account get the friendly block', async () => {
  const { cookie } = await visitLink(token);
  for (const p of ['/api/billing/portal', '/api/billing/checkout', '/api/billing/coach-upgrade', '/api/billing/blueprint-checkout', '/api/billing/cancel']) {
    const r = await api(cookie, 'POST', p, {});
    assert.equal(r.status, 403, p);
    assert.equal(r.json.testAccount, true, p);
    assert.match(r.json.error, /test account — billing is disabled/i, p);
  }
  const bp = await api(cookie, 'GET', '/api/billing/blueprint');
  assert.equal(bp.status, 403);
  assert.equal(bp.json.testAccount, true);
});

test('route: every visit is a different fresh account', async () => {
  const a = await visitLink(token);
  const b = await visitLink(token);
  const meA = await api(a.cookie, 'GET', '/api/me');
  const meB = await api(b.cookie, 'GET', '/api/me');
  assert.notEqual(meA.json.user.id, meB.json.user.id);
  assert.notEqual(meA.json.user.email, meB.json.user.email);
});

test('disable: clearing the stored token kills the link', async () => {
  store.setTestAccessToken('');
  const { res } = await visitLink(token);
  assert.equal(res.status, 404);
  store.setTestAccessToken(token); // restore for any later tests
  const again = await visitLink(token);
  assert.equal(again.res.status, 302);
});
