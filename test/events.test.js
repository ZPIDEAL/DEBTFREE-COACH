/* ============================================================
   DebtFree Coach — funnel measurement event tests.
   Boots the real Express app against a throwaway DB with a
   known BACKUP_TOKEN, and exercises POST /api/events (JSON and
   sendBeacon-style text/plain bodies) plus the token-gated
   GET /api/admin/funnel counts read.
   ============================================================ */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dfc-events-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.BACKUP_TOKEN = 'events-test-backup-token';
process.env.STRIPE_SECRET_KEY = 'sk_test_fake_for_unit_tests';
process.env.STRIPE_PRICE_ID = 'price_fake_for_unit_tests';

const store = require('../db');
const app = require('../server');

let server;
let base;
const TOKEN = process.env.BACKUP_TOKEN;

test.before(async () => {
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { if (server) server.close(); });

async function postEvent(body, contentType) {
  const res = await fetch(`${base}/api/events`, {
    method: 'POST',
    headers: { 'content-type': contentType || 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* not JSON */ }
  return { status: res.status, json };
}
async function funnel(token) {
  const res = await fetch(`${base}/api/admin/funnel`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* not JSON */ }
  return { status: res.status, json };
}

test('valid JSON event is stored and counted', async () => {
  const r = await postEvent({ type: 'pageview', path: '/', utm_source: 'instagram' });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  const f = await funnel(TOKEN);
  assert.equal(f.status, 200);
  assert.equal(f.json.funnel.allTime.byType.pageview, 1);
  assert.equal(f.json.funnel.allTime.bySource.instagram, 1);
  assert.equal(f.json.funnel.last30Days.byType.pageview, 1);
});

test('sendBeacon-style text/plain JSON body is accepted', async () => {
  const body = JSON.stringify({ type: 'tool_complete', path: '/debt-free-date', utm_source: 'debt-free-date-widget' });
  const r = await postEvent(body, 'text/plain');
  assert.equal(r.status, 200);
  const rows = store.db.prepare('SELECT * FROM events WHERE type = ?').all('tool_complete');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].path, '/debt-free-date');
  assert.equal(rows[0].source, 'debt-free-date-widget');
});

test('bad event type is rejected and stores nothing', async () => {
  const before = store.db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  const r = await postEvent({ type: 'purchase_intent', path: '/' });
  assert.equal(r.status, 400);
  const after = store.db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  assert.equal(after, before);
});

test('malformed bodies are rejected, never a 500', async () => {
  const r1 = await postEvent('this is not json', 'text/plain');
  assert.equal(r1.status, 400);
  const r2 = await postEvent({ type: 'pageview', path: 'no-leading-slash' });
  assert.equal(r2.status, 400);
  const r3 = await postEvent({ type: 'pageview', path: '/' + 'x'.repeat(300) });
  assert.equal(r3.status, 400);
  const r4 = await postEvent({ type: 'pageview' });
  assert.equal(r4.status, 400);
});

test('query strings are stripped from stored paths', async () => {
  const r = await postEvent({ type: 'pageview', path: '/debt-free-date?utm_source=leak' });
  assert.equal(r.status, 200);
  const row = store.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 1').get();
  assert.equal(row.path, '/debt-free-date');
});

test('source resolution: utm beats referrer, referrer beats direct', async () => {
  await postEvent({ type: 'cta_trial', path: '/', utm_source: 'youtube', referrer_host: 'www.google.com' });
  await postEvent({ type: 'cta_trial', path: '/', referrer_host: 'www.google.com' });
  await postEvent({ type: 'cta_trial', path: '/' });
  const rows = store.db.prepare('SELECT source FROM events WHERE type = ? ORDER BY id').all('cta_trial');
  assert.deepEqual(rows.map(r => r.source), ['youtube', 'www.google.com', 'direct']);
});

test('source resolution: junk utm/referrer values fall through, never stored raw', () => {
  assert.equal(store.resolveEventSource({ utm_source: 'has spaces!', referrer_host: 'ok.example.com' }), 'ok.example.com');
  assert.equal(store.resolveEventSource({ utm_source: 'a/b?c=d' }), 'direct');
  assert.equal(store.resolveEventSource({ referrer_host: 'not a host' }), 'direct');
  assert.equal(store.resolveEventSource({}), 'direct');
  assert.equal(store.resolveEventSource(null), 'direct');
});

test('funnel endpoint requires the admin token', async () => {
  const noToken = await funnel(null);
  assert.equal(noToken.status, 403);
  const wrong = await funnel('definitely-wrong-token');
  assert.equal(wrong.status, 403);
  const good = await funnel(TOKEN);
  assert.equal(good.status, 200);
  assert.equal(typeof good.json.funnel.allTime.total, 'number');
  /* All four types are always present in the counts, even at zero. */
  assert.deepEqual(Object.keys(good.json.funnel.allTime.byType).sort(),
    ['cta_blueprint', 'cta_trial', 'pageview', 'tool_complete']);
});

test('cta_blueprint events round-trip through the counts', async () => {
  const beforeDirect = store.db.prepare(
    `SELECT COUNT(*) AS n FROM events WHERE source = 'direct'`).get().n;
  const r = await postEvent({ type: 'cta_blueprint', path: '/debt-free-date' });
  assert.equal(r.status, 200);
  const f = await funnel(TOKEN);
  assert.equal(f.json.funnel.allTime.byType.cta_blueprint, 1);
  assert.equal(f.json.funnel.allTime.bySource.direct, beforeDirect + 1);
});
