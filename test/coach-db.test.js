/* ============================================================
   DebtFree Coach — virtual coach entitlement flag tests.
   Builds an OLD-schema database (profiles without the coach
   columns) first, then loads db.js against it: the migration
   must add the columns and default existing clients to
   not-upgraded / not-activated.
   ============================================================ */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dfc-coach-db-'));
const dbFile = path.join(tmp, 'test.db');
process.env.DB_PATH = dbFile;

/* Old schema: profiles table as it existed before Nov 28, 2026. */
const Database = require('better-sqlite3');
const raw = new Database(dbFile);
raw.exec(`
CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '', income REAL NOT NULL DEFAULT 0, expenses REAL NOT NULL DEFAULT 0,
  savings REAL NOT NULL DEFAULT 0, has401k TEXT NOT NULL DEFAULT 'no', match TEXT NOT NULL DEFAULT 'unknown',
  goal TEXT NOT NULL DEFAULT '', experience TEXT NOT NULL DEFAULT '', extra REAL NOT NULL DEFAULT 0,
  strategy TEXT NOT NULL DEFAULT 'avalanche', onboarded INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO users (id, email, password_hash) VALUES (1, 'old@example.com', 'x');
INSERT INTO profiles (user_id, name, onboarded) VALUES (1, 'Legacy Client', 1);
`);
raw.close();

const store = require('../db');

test('migration: coach columns added, existing client defaults to locked', () => {
  const cols = store.db.prepare('PRAGMA table_info(profiles)').all().map(r => r.name);
  assert.ok(cols.includes('coach_upgrade'));
  assert.ok(cols.includes('coach_activated'));
  assert.deepEqual(store.getCoachFlags(1), { upgrade: false, activated: false });
});

test('flag roundtrip: set upgrade + activation directly (admin/test path)', () => {
  assert.deepEqual(store.setCoachUpgrade(1, true), { upgrade: true, activated: false });
  assert.deepEqual(store.setCoachActivated(1), { upgrade: true, activated: true });
  assert.deepEqual(store.setCoachUpgrade(1, false), { upgrade: false, activated: true });
});

test('new user: no profile yet means not upgraded, and the flag can be set first', () => {
  const u = store.createUser('new@example.com', 'hash');
  assert.deepEqual(store.getCoachFlags(u.id), { upgrade: false, activated: false });
  assert.deepEqual(store.setCoachUpgrade(u.id, true), { upgrade: true, activated: false });
});
