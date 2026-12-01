/* ============================================================
   DebtFree Coach v2 — SQLite storage (better-sqlite3, zero-config).
   Tables: users, sessions, profiles, debts, payments, subscriptions.
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');

const DB_PATH = process.env.DB_PATH || './data/debtfree.db';
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  is_test INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  income REAL NOT NULL DEFAULT 0,
  expenses REAL NOT NULL DEFAULT 0,
  savings REAL NOT NULL DEFAULT 0,
  has401k TEXT NOT NULL DEFAULT 'no',
  match TEXT NOT NULL DEFAULT 'unknown',
  goal TEXT NOT NULL DEFAULT '',
  experience TEXT NOT NULL DEFAULT '',
  extra REAL NOT NULL DEFAULT 0,
  strategy TEXT NOT NULL DEFAULT 'avalanche',
  onboarded INTEGER NOT NULL DEFAULT 0,
  coach_upgrade INTEGER NOT NULL DEFAULT 0,
  coach_activated INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS debts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  balance REAL NOT NULL,
  apr REAL NOT NULL DEFAULT 0,
  min REAL NOT NULL,
  promo_until TEXT,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_debts_user ON debts(user_id);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  debt_id INTEGER REFERENCES debts(id) ON DELETE SET NULL,
  amount REAL NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id);
CREATE TABLE IF NOT EXISTS badges (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  badge_id TEXT NOT NULL,
  earned_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, badge_id)
);
CREATE TABLE IF NOT EXISTS subscriptions (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  status TEXT NOT NULL DEFAULT 'none',
  trial_end TEXT,
  current_period_end TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS terms_acceptances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  terms_version TEXT NOT NULL,
  accepted_at TEXT NOT NULL DEFAULT (datetime('now'))
);
/* Cancel-save flow: one downsell offer per customer, one blueprint OTO. */
CREATE TABLE IF NOT EXISTS cancel_save_offers (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  downsell_used INTEGER NOT NULL DEFAULT 0,
  oto_offered INTEGER NOT NULL DEFAULT 0,
  cancel_reason TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS blueprint_purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stripe_session_id TEXT NOT NULL UNIQUE,
  amount_cents INTEGER NOT NULL DEFAULT 1900,
  purchased_at TEXT NOT NULL DEFAULT (datetime('now'))
);
/* Standalone Blueprint sales on the public /debt-free-date page: the
   visitor has no account, so their calculator numbers are held here
   under a random token from checkout until the PDF is delivered. */
CREATE TABLE IF NOT EXISTS guest_blueprint_orders (
  token TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  stripe_session_id TEXT,
  paid INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_terms_user ON terms_acceptances(user_id);
/* Generic key/value store for server-side settings that must survive
   deploys (e.g. the Stripe price id of the Voice Coach add-on, which
   the server creates once via the Stripe API and then reuses). */
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
/* First-party funnel measurement (Dec 1, 2026). Privacy-minimal by
   design: event type, page path, coarse source (utm_source or the
   referrer's host or 'direct') and a timestamp — never names,
   emails, IPs, user agents, or anything a visitor typed. */
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  type TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'direct'
);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);
CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at);
`);

/* Additive migrations: CREATE TABLE IF NOT EXISTS never adds columns
   to a database that already exists, so check and ALTER explicitly.
   Virtual Coach upgrade flags (Nov 28, 2026). */
for (const col of ['coach_upgrade', 'coach_activated']) {
  const has = db.prepare('PRAGMA table_info(profiles)').all().some(r => r.name === col);
  if (!has) db.exec(`ALTER TABLE profiles ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
}
/* Test-access flag (Nov 28, 2026): accounts created by the
   /test-access/<token> link are marked so they can be excluded
   from real-user counts and blocked from real Stripe actions. */
{
  const has = db.prepare('PRAGMA table_info(users)').all().some(r => r.name === 'is_test');
  if (!has) db.exec('ALTER TABLE users ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0');
}
/* 0% APR promo support (Dec 1, 2026): promo_until holds the last
   month of a 0% period as 'YYYY-MM' (NULL = no promo). */
{
  const has = db.prepare('PRAGMA table_info(debts)').all().some(r => r.name === 'promo_until');
  if (!has) db.exec('ALTER TABLE debts ADD COLUMN promo_until TEXT');
}

/* Prune expired sessions opportunistically (cheap, runs on boot + hourly). */
function pruneSessions() {
  db.prepare(`DELETE FROM sessions WHERE expires_at < datetime('now')`).run();
}
pruneSessions();
setInterval(pruneSessions, 60 * 60 * 1000).unref();

/* ---- users ---- */
const getUserByEmail = email =>
  db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase());
const getUserById = id =>
  db.prepare('SELECT * FROM users WHERE id = ?').get(id);
function createUser(email, passwordHash) {
  const r = db.prepare('INSERT INTO users (email, password_hash) VALUES (?, ?)')
    .run(email.toLowerCase(), passwordHash);
  return getUserById(r.lastInsertRowid);
}

/* ---- sessions ---- */
function createSession(userId, token, daysValid = 30) {
  db.prepare(`INSERT INTO sessions (token, user_id, expires_at)
              VALUES (?, ?, datetime('now', '+' || ? || ' days'))`)
    .run(token, userId, daysValid);
}
function getSession(token) {
  return db.prepare(`SELECT s.*, u.email FROM sessions s
                     JOIN users u ON u.id = s.user_id
                     WHERE s.token = ? AND s.expires_at > datetime('now')`).get(token);
}
function deleteSession(token) {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

/* ---- profiles ---- */
const getProfile = userId =>
  db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(userId);
function upsertProfile(userId, p) {
  db.prepare(`INSERT INTO profiles
      (user_id, name, income, expenses, savings, has401k, match, goal, experience, extra, strategy, onboarded, updated_at)
      VALUES (@user_id, @name, @income, @expenses, @savings, @has401k, @match, @goal, @experience, @extra, @strategy, 1, datetime('now'))
      ON CONFLICT(user_id) DO UPDATE SET
        name=excluded.name, income=excluded.income, expenses=excluded.expenses,
        savings=excluded.savings, has401k=excluded.has401k, match=excluded.match,
        goal=excluded.goal, experience=excluded.experience, extra=excluded.extra,
        strategy=excluded.strategy, onboarded=1, updated_at=datetime('now')`)
    .run({ user_id: userId, ...p });
  return getProfile(userId);
}
/* Draft profile: same upsert but never flips onboarded and skips validation
   (validation happens on final submit). Used for per-step autosave. */
function saveDraftProfile(userId, p) {
  db.prepare(`INSERT INTO profiles
      (user_id, name, income, expenses, savings, has401k, match, goal, experience, extra, strategy, onboarded, updated_at)
      VALUES (@user_id, @name, @income, @expenses, @savings, @has401k, @match, @goal, @experience, @extra, @strategy, 0, datetime('now'))
      ON CONFLICT(user_id) DO UPDATE SET
        name=excluded.name, income=excluded.income, expenses=excluded.expenses,
        savings=excluded.savings, has401k=excluded.has401k, match=excluded.match,
        goal=excluded.goal, experience=excluded.experience, extra=excluded.extra,
        strategy=excluded.strategy, updated_at=datetime('now')`)
    .run({ user_id: userId, ...p });
  return getProfile(userId);
}

/* ---- debts ---- */
const getDebts = userId =>
  db.prepare('SELECT * FROM debts WHERE user_id = ? ORDER BY position, id').all(userId);
function addDebt(userId, d) {
  const pos = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM debts WHERE user_id = ?').get(userId).p;
  const r = db.prepare(`INSERT INTO debts (user_id, name, balance, apr, min, promo_until, position)
                        VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(userId, d.name, d.balance, d.apr, d.min, d.promoUntil || null, pos);
  return db.prepare('SELECT * FROM debts WHERE id = ?').get(r.lastInsertRowid);
}
function updateDebt(userId, id, d) {
  const r = db.prepare(`UPDATE debts SET name=?, balance=?, apr=?, min=?, promo_until=?
                        WHERE id=? AND user_id=?`)
    .run(d.name, d.balance, d.apr, d.min, d.promoUntil || null, id, userId);
  return r.changes > 0 ? db.prepare('SELECT * FROM debts WHERE id=?').get(id) : null;
}
function deleteDebt(userId, id) {
  return db.prepare('DELETE FROM debts WHERE id=? AND user_id=?').run(id, userId).changes > 0;
}
/* Replace all of a user's debts with the given array (used by onboarding
   autosave + final submit so drafts never duplicate). */
function replaceDebts(userId, debts) {
  const del = db.prepare('DELETE FROM debts WHERE user_id=?');
  const ins = db.prepare(`INSERT INTO debts (user_id, name, balance, apr, min, promo_until, position)
                          VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const txn = db.transaction(list => {
    del.run(userId);
    list.forEach((d, i) => ins.run(userId, d.name, d.balance, d.apr, d.min, d.promoUntil || null, i));
  });
  txn(debts || []);
  return getDebts(userId);
}
function setDebtBalance(userId, id, balance) {
  db.prepare('UPDATE debts SET balance=? WHERE id=? AND user_id=?').run(balance, id, userId);
  return db.prepare('SELECT * FROM debts WHERE id=?').get(id);
}

/* ---- payments log ---- */
function logPayment(userId, debtId, amount, note = '') {
  const r = db.prepare('INSERT INTO payments (user_id, debt_id, amount, note) VALUES (?, ?, ?, ?)')
    .run(userId, debtId, amount, note);
  return db.prepare('SELECT * FROM payments WHERE id=?').get(r.lastInsertRowid);
}
const getPayments = userId =>
  db.prepare('SELECT id, debt_id, amount, created_at FROM payments WHERE user_id=? ORDER BY created_at ASC, id ASC').all(userId);

/* ---- badges ---- */
const getBadges = userId =>
  db.prepare('SELECT badge_id, earned_at FROM badges WHERE user_id=? ORDER BY earned_at ASC').all(userId);
function claimBadges(userId, ids) {
  const ins = db.prepare('INSERT OR IGNORE INTO badges (user_id, badge_id) VALUES (?, ?)');
  const claimed = [];
  const tx = db.transaction(list => {
    for (const id of list) {
      if (typeof id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(id)) continue;
      const r = ins.run(userId, id);
      if (r.changes > 0) claimed.push(id);
    }
  });
  tx(ids);
  return claimed;
}

/* ---- subscriptions ---- */
const getSubscription = userId =>
  db.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get(userId);
function upsertSubscription(userId, s) {
  db.prepare(`INSERT INTO subscriptions
      (user_id, stripe_customer_id, stripe_subscription_id, status, trial_end, current_period_end, cancel_at_period_end, updated_at)
      VALUES (@user_id, @stripe_customer_id, @stripe_subscription_id, @status, @trial_end, @current_period_end, @cancel_at_period_end, datetime('now'))
      ON CONFLICT(user_id) DO UPDATE SET
        stripe_customer_id=COALESCE(excluded.stripe_customer_id, stripe_customer_id),
        stripe_subscription_id=COALESCE(excluded.stripe_subscription_id, stripe_subscription_id),
        status=excluded.status, trial_end=excluded.trial_end,
        current_period_end=excluded.current_period_end,
        cancel_at_period_end=excluded.cancel_at_period_end,
        updated_at=datetime('now')`)
    .run({
      user_id: userId,
      stripe_customer_id: s.stripe_customer_id || null,
      stripe_subscription_id: s.stripe_subscription_id || null,
      status: s.status || 'none',
      trial_end: s.trial_end || null,
      current_period_end: s.current_period_end || null,
      cancel_at_period_end: s.cancel_at_period_end ? 1 : 0,
    });
  return getSubscription(userId);
}
function setSubscriptionStatus(userId, status) {
  db.prepare(`INSERT INTO subscriptions (user_id, status) VALUES (?, ?)
              ON CONFLICT(user_id) DO UPDATE SET status=excluded.status, updated_at=datetime('now')`)
    .run(userId, status);
}

/* ---- terms acceptances ---- */
function recordTermsAcceptance(userId, termsVersion) {
  const r = db.prepare('INSERT INTO terms_acceptances (user_id, terms_version) VALUES (?, ?)')
    .run(userId, termsVersion);
  return db.prepare('SELECT * FROM terms_acceptances WHERE id=?').get(r.lastInsertRowid);
}
const getTermsAcceptances = userId =>
  db.prepare('SELECT * FROM terms_acceptances WHERE user_id = ? ORDER BY accepted_at').all(userId);

/* ---- cancel-save flow ---- */
const getSaveOffer = userId =>
  db.prepare('SELECT * FROM cancel_save_offers WHERE user_id = ?').get(userId) || null;
function touchSaveOffer(userId) {
  db.prepare(`INSERT INTO cancel_save_offers (user_id) VALUES (?)
              ON CONFLICT(user_id) DO UPDATE SET updated_at=datetime('now')`).run(userId);
}
function markDownsellUsed(userId) {
  touchSaveOffer(userId);
  db.prepare(`UPDATE cancel_save_offers SET downsell_used=1, updated_at=datetime('now')
              WHERE user_id=?`).run(userId);
}
function recordCancelReason(userId, reason) {
  touchSaveOffer(userId);
  db.prepare(`UPDATE cancel_save_offers SET cancel_reason=?, updated_at=datetime('now')
              WHERE user_id=?`).run(reason, userId);
}
function markOtoOffered(userId) {
  touchSaveOffer(userId);
  db.prepare(`UPDATE cancel_save_offers SET oto_offered=1, updated_at=datetime('now')
              WHERE user_id=?`).run(userId);
}
const hasBlueprintPurchase = userId =>
  !!db.prepare('SELECT 1 FROM blueprint_purchases WHERE user_id = ?').get(userId);
function recordBlueprintPurchase(userId, sessionId, amountCents) {
  db.prepare(`INSERT OR IGNORE INTO blueprint_purchases (user_id, stripe_session_id, amount_cents)
              VALUES (?, ?, ?)`).run(userId, sessionId, amountCents || 1900);
}

/* ---- guest (standalone /debt-free-date) blueprint orders ---- */
function createGuestBlueprintOrder(token, payload) {
  // Housekeeping: drop abandoned unpaid orders older than a week.
  db.prepare(`DELETE FROM guest_blueprint_orders
              WHERE paid = 0 AND created_at < datetime('now', '-7 days')`).run();
  db.prepare('INSERT INTO guest_blueprint_orders (token, payload) VALUES (?, ?)')
    .run(token, JSON.stringify(payload));
}
const getGuestBlueprintOrder = token =>
  db.prepare('SELECT * FROM guest_blueprint_orders WHERE token = ?').get(token);
function setGuestBlueprintSession(token, sessionId) {
  db.prepare('UPDATE guest_blueprint_orders SET stripe_session_id = ? WHERE token = ?')
    .run(sessionId, token);
}
function markGuestBlueprintPaid(token) {
  db.prepare('UPDATE guest_blueprint_orders SET paid = 1 WHERE token = ?').run(token);
}

/* ---- virtual coach upgrade (entitlement + activation) ----
   coach_upgrade is the entitlement: set by the upgrade purchase
   flow and the Stripe webhook sync (stripe.js), or directly in
   the DB for admin/testing, e.g.
     UPDATE profiles SET coach_upgrade = 1 WHERE user_id = <id>;
   coach_activated records the client's explicit opt-in click. */
function getCoachFlags(userId) {
  const p = getProfile(userId);
  return { upgrade: !!(p && p.coach_upgrade), activated: !!(p && p.coach_activated) };
}
function setCoachUpgrade(userId, on) {
  db.prepare(`INSERT INTO profiles (user_id, coach_upgrade) VALUES (?, ?)
              ON CONFLICT(user_id) DO UPDATE SET
                coach_upgrade=excluded.coach_upgrade, updated_at=datetime('now')`)
    .run(userId, on ? 1 : 0);
  return getCoachFlags(userId);
}
function setCoachActivated(userId) {
  db.prepare(`INSERT INTO profiles (user_id, coach_activated) VALUES (?, 1)
              ON CONFLICT(user_id) DO UPDATE SET
                coach_activated=1, updated_at=datetime('now')`)
    .run(userId);
  return getCoachFlags(userId);
}

/* ---- app settings (key/value; survives deploys on the data disk) ---- */
function getSetting(key) {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
  return row ? row.value : null;
}
function setSetting(key, value) {
  db.prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET
                value=excluded.value, updated_at=datetime('now')`)
    .run(key, value == null ? null : String(value));
}

/* ---- test-access accounts + link token ----
   The /test-access/<token> link (server.js) lets Chris walk the
   ENTIRE client journey at no cost with Stripe fully out of the
   loop. Every visit creates a FRESH account (is_test = 1) with a
   local-only active subscription (synthetic Stripe ids, no Stripe
   objects are ever created) and the Voice Coach upgrade unlocked,
   landing on onboarding. Billing actions on these accounts are
   blocked in stripe.js with a friendly "test account" message.
   The link token lives in app_settings ('test_access_token') so it
   survives deploys on the data disk; the TEST_ACCESS_TOKEN env var
   overrides it. To DISABLE the link: set the stored value to ''
   (the row's existence stops the first-boot re-seed below). */
const TEST_ACCESS_SETTING_KEY = 'test_access_token';
function getTestAccessToken() {
  if (process.env.TEST_ACCESS_TOKEN) return process.env.TEST_ACCESS_TOKEN;
  return getSetting(TEST_ACCESS_SETTING_KEY);
}
function setTestAccessToken(token) {
  setSetting(TEST_ACCESS_SETTING_KEY, token == null ? '' : String(token));
  return getTestAccessToken();
}
function isTestUser(userId) {
  const u = getUserById(userId);
  return !!(u && u.is_test);
}
function createTestAccount() {
  const email = `test-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}@test.debtfreecoach.local`;
  // Random password, never disclosed: the account is reachable only
  // through the session the link creates, not by logging in.
  const hash = bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 10);
  const periodEnd = new Date(Date.now() + 30 * 86400000).toISOString();
  const tx = db.transaction(() => {
    const r = db.prepare('INSERT INTO users (email, password_hash, is_test) VALUES (?, ?, 1)')
      .run(email, hash);
    const userId = r.lastInsertRowid;
    // Profile exists from the start (so the coach flags read
    // correctly) but onboarded stays 0: the link lands on onboarding.
    db.prepare('INSERT INTO profiles (user_id, coach_upgrade) VALUES (?, 1)').run(userId);
    // Local-only subscription row in the fully-active state a paid
    // row carries — synthetic ids, nothing exists in Stripe.
    db.prepare(`INSERT INTO subscriptions
        (user_id, stripe_customer_id, stripe_subscription_id, status, current_period_end)
        VALUES (?, 'test_customer', 'test_subscription', 'active', ?)`).run(userId, periodEnd);
    return getUserById(userId);
  });
  return tx();
}
/* First-boot seeding: if the token has never been stored and no env
   var provides one, generate a long random token and persist it.
   Runs once per database; an existing row (even an empty one, the
   disabled state) is respected. */
try {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(TEST_ACCESS_SETTING_KEY);
  if (!row && !process.env.TEST_ACCESS_TOKEN) {
    setSetting(TEST_ACCESS_SETTING_KEY, crypto.randomBytes(32).toString('hex'));
  }
} catch (e) {
  console.error('Test-access token seeding failed:', e.message);
}

/* ---- funnel measurement events ----
   The allowlist is the contract with POST /api/events (server.js):
   only these four types are ever stored. Source resolution order:
   utm_source (sanitized) > referrer host (sanitized) > 'direct'.
   Sanitizers keep only short, identifier-free tokens — anything
   with spaces, slashes, or other punctuation is dropped, never
   stored raw. */
const EVENT_TYPES = ['pageview', 'tool_complete', 'cta_trial', 'cta_blueprint'];
const EVENT_TYPE_SET = new Set(EVENT_TYPES);
function sanitizeSourceToken(v, max) {
  if (typeof v !== 'string') return '';
  const t = v.trim().slice(0, max);
  return /^[A-Za-z0-9._-]+$/.test(t) ? t : '';
}
function sanitizeReferrerHost(v) {
  if (typeof v !== 'string') return '';
  const t = v.trim().toLowerCase().slice(0, 120);
  return /^[a-z0-9.-]+$/.test(t) && t.includes('.') ? t : '';
}
function resolveEventSource(fields) {
  const utm = sanitizeSourceToken(fields && fields.utm_source, 80);
  if (utm) return utm;
  const ref = sanitizeReferrerHost(fields && fields.referrer_host);
  if (ref) return ref;
  return 'direct';
}
function recordEvent(type, path, source) {
  const r = db.prepare('INSERT INTO events (type, path, source) VALUES (?, ?, ?)')
    .run(type, path, source);
  return r.lastInsertRowid;
}
function funnelCounts() {
  const zeroTypes = () => Object.fromEntries(EVENT_TYPES.map(t => [t, 0]));
  const fillTypes = rows => {
    const out = zeroTypes();
    for (const r of rows) if (r.type in out) out[r.type] = r.n;
    return out;
  };
  const toMap = rows => Object.fromEntries(rows.map(r => [r.k, r.n]));
  const byType = db.prepare('SELECT type, COUNT(*) AS n FROM events GROUP BY type').all();
  const byType30 = db.prepare(
    `SELECT type, COUNT(*) AS n FROM events WHERE created_at >= datetime('now', '-30 days') GROUP BY type`).all();
  const bySource = db.prepare('SELECT source AS k, COUNT(*) AS n FROM events GROUP BY source ORDER BY n DESC').all();
  const bySource30 = db.prepare(
    `SELECT source AS k, COUNT(*) AS n FROM events WHERE created_at >= datetime('now', '-30 days') GROUP BY source ORDER BY n DESC`).all();
  const total = db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  const total30 = db.prepare(
    `SELECT COUNT(*) AS n FROM events WHERE created_at >= datetime('now', '-30 days')`).get().n;
  return {
    allTime: { total, byType: fillTypes(byType), bySource: toMap(bySource) },
    last30Days: { total: total30, byType: fillTypes(byType30), bySource: toMap(bySource30) },
  };
}

/* ---- full reset (profile + debts + payments; keeps account & subscription) ---- */
function resetUserData(userId) {
  const tx = db.transaction(uid => {
    db.prepare('DELETE FROM payments WHERE user_id=?').run(uid);
    db.prepare('DELETE FROM badges WHERE user_id=?').run(uid);
    db.prepare('DELETE FROM debts WHERE user_id=?').run(uid);
    db.prepare('DELETE FROM profiles WHERE user_id=?').run(uid);
  });
  tx(userId);
}

module.exports = {
  db, getUserByEmail, getUserById, createUser,
  createSession, getSession, deleteSession,
  getProfile, upsertProfile, saveDraftProfile,
  getDebts, addDebt, updateDebt, deleteDebt, setDebtBalance, replaceDebts,
  logPayment, getPayments, getBadges, claimBadges, getSubscription, upsertSubscription, setSubscriptionStatus,
  recordTermsAcceptance, getTermsAcceptances,
  getSaveOffer, markDownsellUsed, recordCancelReason, markOtoOffered,
  hasBlueprintPurchase, recordBlueprintPurchase,
  createGuestBlueprintOrder, getGuestBlueprintOrder, setGuestBlueprintSession, markGuestBlueprintPaid,
  getCoachFlags, setCoachUpgrade, setCoachActivated,
  getSetting, setSetting,
  getTestAccessToken, setTestAccessToken, isTestUser, createTestAccount,
  EVENT_TYPES, EVENT_TYPE_SET, resolveEventSource, recordEvent, funnelCounts,
  resetUserData,
};
