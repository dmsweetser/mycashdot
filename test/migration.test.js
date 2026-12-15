'use strict';

/* Migration: a database created with the PRE-passwordless schema
   (users.password_hash TEXT NOT NULL, no nonprofit columns, no
   login_codes table) must open cleanly, keep every row, relax the
   password_hash constraint, and let both its existing user and a
   brand-new email sign in with a login code.
   DATA_DIR must be set before requiring src/db. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-migration-test-'));
process.env.DATA_DIR = dir;

const LEGACY_SCHEMA = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  subscription_status TEXT NOT NULL DEFAULT 'none'
    CHECK (subscription_status IN ('trialing','active','past_due','canceled','none')),
  trial_ends_at TEXT,
  manual_start_balance REAL,
  manual_start_date TEXT
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE TABLE bills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  amount REAL NOT NULL,
  kind TEXT NOT NULL DEFAULT 'bill',
  frequency TEXT NOT NULL DEFAULT 'monthly',
  anchor_date TEXT NOT NULL,
  end_date TEXT,
  category TEXT,
  active INTEGER NOT NULL DEFAULT 1
);
`;

let legacyUserId;

before(() => {
  const legacy = new Database(path.join(dir, 'mycash.db'));
  legacy.pragma('journal_mode = WAL');
  legacy.exec(LEGACY_SCHEMA);
  const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const info = legacy
    .prepare(
      `INSERT INTO users (email, password_hash, subscription_status, trial_ends_at)
       VALUES ('legacy@example.com', '$2b$12$legacyhashlegacyhashlegacyhashlegacyhashleg', 'trialing', ?)`
    )
    .run(future);
  legacyUserId = info.lastInsertRowid;
  legacy
    .prepare('INSERT INTO sessions (id, user_id, csrf_token, expires_at) VALUES (?, ?, ?, ?)')
    .run('legacy-session-hash', legacyUserId, 'legacy-csrf', future);
  legacy
    .prepare(
      `INSERT INTO bills (user_id, name, amount, kind, frequency, anchor_date)
       VALUES (?, 'Legacy Rent', 1200, 'bill', 'monthly', '2026-01-01')`
    )
    .run(legacyUserId);
  legacy.close();
});

test('legacy database opens, migrates, and keeps its data', () => {
  const { getDb } = require('../src/db');
  const db = getDb();

  const cols = Object.fromEntries(db.pragma('table_info(users)').map((c) => [c.name, c]));
  assert.equal(cols.password_hash.notnull, 0, 'password_hash must be nullable after migration');
  assert.ok(cols.nonprofit_org, 'nonprofit_org added by migration');
  assert.ok(cols.nonprofit_declared_at, 'nonprofit_declared_at added by migration');

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'login_codes'")
    .all();
  assert.equal(tables.length, 1, 'login_codes table created');

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(legacyUserId);
  assert.equal(user.email, 'legacy@example.com');
  assert.match(user.password_hash, /^\$2b\$12\$/, 'legacy hash value preserved (never read again)');
  assert.equal(user.subscription_status, 'trialing');

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1, 'sessions preserved');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bills').get().n, 1, 'bills preserved');
  assert.deepEqual(db.pragma('foreign_key_check'), [], 'no foreign key violations');
});

test('legacy user and a brand-new email can both sign in by code', () => {
  const auth = require('../src/auth');

  const forLegacy = auth.requestLoginCode('legacy@example.com');
  assert.equal(forLegacy.issued, true);
  const legacy = auth.verifyLoginCode('legacy@example.com', forLegacy.code);
  assert.equal(legacy.created, false);
  assert.equal(legacy.user.id, legacyUserId);

  const forNew = auth.requestLoginCode('brand-new@example.com');
  assert.equal(forNew.issued, true);
  const fresh = auth.verifyLoginCode('brand-new@example.com', forNew.code);
  assert.equal(fresh.created, true);
  assert.equal(fresh.user.password_hash, null);
  assert.equal(fresh.user.subscription_status, 'trialing');
});
