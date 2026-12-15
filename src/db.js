'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

function dataDir() {
  if (process.env.DATA_DIR) return process.env.DATA_DIR;
  return process.env.NODE_ENV === 'production' ? '/data' : './data';
}

let db = null;

function getDb() {
  if (db) return db;
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  db = new Database(path.join(dir, 'mycash.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  return db;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  subscription_status TEXT NOT NULL DEFAULT 'none'
    CHECK (subscription_status IN ('trialing','active','past_due','canceled','none')),
  trial_ends_at TEXT,
  -- Manual mode: a user with no Plaid connection projects from this start.
  manual_start_balance REAL,
  manual_start_date TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,              -- sha256(session token); the token itself is never stored
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS plaid_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plaid_item_id TEXT NOT NULL UNIQUE,
  access_token_enc TEXT NOT NULL,   -- AES-256-GCM, format iv:tag:ciphertext (base64)
  institution_name TEXT,
  cursor TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_plaid_items_user ON plaid_items(user_id);

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plaid_item_id INTEGER REFERENCES plaid_items(id) ON DELETE CASCADE,
  plaid_account_id TEXT,
  name TEXT,
  mask TEXT,                        -- last digits only; full numbers are never stored
  type TEXT,
  current_balance REAL,
  available_balance REAL,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id);

CREATE TABLE IF NOT EXISTS bills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  amount REAL NOT NULL,             -- always positive; kind gives the direction
  kind TEXT NOT NULL DEFAULT 'bill' CHECK (kind IN ('bill','income')),
  frequency TEXT NOT NULL DEFAULT 'monthly'
    CHECK (frequency IN ('once','weekly','biweekly','monthly','quarterly','annual')),
  anchor_date TEXT NOT NULL,        -- series start; occurrences generate FORWARD from here
  end_date TEXT,
  category TEXT,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_bills_user ON bills(user_id);

CREATE TABLE IF NOT EXISTS adhoc (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  description TEXT NOT NULL,
  amount REAL NOT NULL,             -- SIGNED cash flow: positive = money in, negative = money out
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_adhoc_user ON adhoc(user_id);

CREATE TABLE IF NOT EXISTS plaid_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  plaid_transaction_id TEXT NOT NULL UNIQUE,
  date TEXT,
  name TEXT,
  amount REAL,                      -- Plaid's convention (positive = money out) at this boundary
  pending INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_plaid_tx_user ON plaid_transactions(user_id);
`;

module.exports = { getDb, dataDir };
