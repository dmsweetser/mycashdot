'use strict';

/* Round 44 migration: a database created with the PRE-custom-repeat
   bills table (frequency CHECK without 'custom', no interval
   columns) must open cleanly, keep every bill exactly as stored,
   and accept custom bills afterwards. The rebuild widens the
   CHECK and adds the columns; it rewrites no row.
   DATA_DIR must be set before requiring src/db. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round44-migration-'));
process.env.DATA_DIR = dir;

const LEGACY_BILLS = `
CREATE TABLE bills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  amount REAL NOT NULL,
  kind TEXT NOT NULL DEFAULT 'bill' CHECK (kind IN ('bill','income')),
  frequency TEXT NOT NULL DEFAULT 'monthly'
    CHECK (frequency IN ('once','weekly','biweekly','monthly','quarterly','annual')),
  anchor_date TEXT NOT NULL,
  end_date TEXT,
  category TEXT,
  payday_timing INTEGER NOT NULL DEFAULT 0,
  pay_self INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_bills_user ON bills(user_id);
`;

before(() => {
  const legacy = new Database(path.join(dir, 'mycash.db'));
  legacy.pragma('journal_mode = WAL');
  // A minimal users table so the bills FK has a parent; src/db's own
  // schema fills in everything else on open.
  legacy.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE);`);
  legacy.exec(LEGACY_BILLS);
  legacy.prepare("INSERT INTO users (email) VALUES ('owner@example.com')").run();
  legacy
    .prepare(
      `INSERT INTO bills (user_id, name, amount, kind, frequency, anchor_date, category, payday_timing, pay_self)
       VALUES (1, 'Seresto once', 64.70, 'bill', 'once', '2026-12-18', 'Pets', 0, 0),
              (1, 'Rent', 1200, 'bill', 'monthly', '2026-01-01', NULL, 2, 1)`
    )
    .run();
  legacy.close();
});

test('pre-round-44 bills table rebuilds, keeps its rows, and learns custom', () => {
  const { getDb } = require('../src/db');
  const db = getDb();

  const cols = db.pragma('table_info(bills)').map((c) => c.name);
  assert.ok(cols.includes('interval_count'), 'interval_count added');
  assert.ok(cols.includes('interval_unit'), 'interval_unit added');

  const rows = db.prepare('SELECT * FROM bills ORDER BY id').all();
  assert.equal(rows.length, 2, 'both bills preserved');
  assert.equal(rows[0].name, 'Seresto once');
  assert.equal(rows[0].frequency, 'once', 'stored frequency untouched');
  assert.equal(rows[0].interval_count, null, 'presets carry no interval');
  assert.equal(rows[1].frequency, 'monthly');
  assert.equal(rows[1].payday_timing, 2, 'round-22/35 settings preserved');
  assert.equal(rows[1].pay_self, 1);

  // The widened CHECK now accepts a custom bill.
  const info = db
    .prepare(
      `INSERT INTO bills (user_id, name, amount, kind, frequency, interval_count, interval_unit, anchor_date)
       VALUES (1, 'Seresto', 64.70, 'bill', 'custom', 8, 'months', '2026-12-18')`
    )
    .run();
  assert.ok(info.lastInsertRowid > 0);
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_bills_user'").all();
  assert.equal(idx.length, 1, 'the user index survived the rebuild');
  assert.deepEqual(db.pragma('foreign_key_check'), [], 'no foreign key violations');

  // Opening the same database again must not rebuild or lose anything.
  const again = db.prepare('SELECT COUNT(*) AS n FROM bills').get();
  assert.equal(again.n, 3);
});
