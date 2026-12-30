'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

/** Where the database file lives: DATA_DIR when set (production
 *  points it at the persistent volume), '/data' in production
 *  without one, './data' for local development. */
function dataDir() {
  if (process.env.DATA_DIR) return process.env.DATA_DIR;
  return process.env.NODE_ENV === 'production' ? '/data' : './data';
}

let db = null;

/** The one database connection for the whole process (lazy
 *  singleton): opens the file, turns on WAL + foreign keys, lays
 *  down the schema, and runs the migrations — in that order, once. */
function getDb() {
  if (db) return db;
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  db = new Database(path.join(dir, 'mycash.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/**
 * Idempotent in-place migrations for databases created before a column
 * existed. CREATE TABLE IF NOT EXISTS never alters an existing table,
 * so additive columns are applied here by checking PRAGMA table_info
 * and ALTERing only what's missing. Safe to run on every boot.
 */
function migrate(db) {
  const userCols = db.pragma('table_info(users)').map((c) => c.name);
  // Nonprofit free access (Dec 2026): self-declared organization name +
  // when it was declared. See the gate in src/auth.js.
  if (!userCols.includes('nonprofit_org')) {
    db.exec('ALTER TABLE users ADD COLUMN nonprofit_org TEXT');
  }
  if (!userCols.includes('nonprofit_declared_at')) {
    db.exec('ALTER TABLE users ADD COLUMN nonprofit_declared_at TEXT');
  }
  if (!userCols.includes('cash_threshold')) {
    db.exec('ALTER TABLE users ADD COLUMN cash_threshold REAL DEFAULT 500');
  }
  if (!userCols.includes('low_alert_daily')) {
    db.exec('ALTER TABLE users ADD COLUMN low_alert_daily INTEGER DEFAULT 1');
  }
  // The dot's glasses (Dec 2026): a purely personal, cosmetic choice
  // ('none' | 'round' | 'square' | 'sun') saved on the signed-in
  // user's own row — never the household owner's.
  if (!userCols.includes('glasses_style')) {
    db.exec("ALTER TABLE users ADD COLUMN glasses_style TEXT NOT NULL DEFAULT 'none'");
  }
  // Guest demo accounts: created automatically so the app can land
  // visitors straight into a playable demo (see POST /api/auth/guest).
  if (!userCols.includes('is_guest')) {
    db.exec('ALTER TABLE users ADD COLUMN is_guest INTEGER NOT NULL DEFAULT 0');
  }
  // Round 50 (audit B-H3): the account's own timezone, reported by
  // the client (an IANA name like 'America/New_York'). The server's
  // "today" for this account — due-day pushes, archive/restore,
  // balanceToday — is figured in it. NULL (every existing account
  // until its next sign-in) falls back to UTC, as before.
  if (!userCols.includes('timezone')) {
    db.exec('ALTER TABLE users ADD COLUMN timezone TEXT');
  }

  // Account subtype (Dec 2026): Plaid's subtype ('checking',
  // 'savings') is the plain-words label for an account; the raw type
  // ('depository') is bank jargon no user should have to read.
  const accountCols = db.pragma('table_info(accounts)').map((c) => c.name);
  if (accountCols.length && !accountCols.includes('subtype')) {
    db.exec('ALTER TABLE accounts ADD COLUMN subtype TEXT');
  }
  // Round 44: a pre-custom-repeat bills table is rebuilt first
  // (CHECK widened + interval columns), so the column checks below
  // read the NEW table's shape.
  if (billsTableNeedsRebuild(db)) {
    rebuildBillsTable(db);
  }
  // Round 22 bill settings: payday timing ("land on the closest
  // payday") and pay-it-myself. Additive, defaulted off, so existing
  // bills behave exactly as before.
  const billCols = db.pragma('table_info(bills)').map((c) => c.name);
  if (billCols.length && !billCols.includes('payday_timing')) {
    db.exec('ALTER TABLE bills ADD COLUMN payday_timing INTEGER NOT NULL DEFAULT 0');
  }
  if (billCols.length && !billCols.includes('pay_self')) {
    db.exec('ALTER TABLE bills ADD COLUMN pay_self INTEGER NOT NULL DEFAULT 0');
  }
  // Round 44 (archive): the filed-away day. Additive and nullable —
  // every existing bill is active (NULL), exactly as before.
  if (billCols.length && !billCols.includes('archived_at')) {
    db.exec('ALTER TABLE bills ADD COLUMN archived_at TEXT');
  }
  // Round 50 (audit B-L8): optimistic-concurrency version for bill
  // edits. Every successful PUT bumps it; a PUT that names a stale
  // version is refused instead of silently clobbering a household
  // editor who saved first. Existing bills start at 1.
  if (billCols.length && !billCols.includes('version')) {
    db.exec('ALTER TABLE bills ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
  }
  // Round 45 (punt): a one-time change can move its occurrence to a
  // later date. Additive and nullable — every existing change stays
  // put (NULL), exactly as before.
  const overrideCols = db.pragma('table_info(bill_overrides)').map((c) => c.name);
  if (overrideCols.length && !overrideCols.includes('moved_to')) {
    db.exec('ALTER TABLE bill_overrides ADD COLUMN moved_to TEXT');
  }
  // The first round-22 build (live for a few hours on Dec 17, 2026)
  // had an email-reminder design Daniel replaced with visual-only
  // alerts the same day, before any reminder was ever due or sent.
  // Remove its pieces: the reminder_days_before column and the
  // reminder_sends table.
  if (billCols.length && billCols.includes('reminder_days_before')) {
    try {
      db.exec('ALTER TABLE bills DROP COLUMN reminder_days_before');
    } catch { /* very old SQLite without DROP COLUMN: the dormant column harms nothing */ }
  }
  db.exec('DROP TABLE IF EXISTS reminder_sends');
  // Round 34: the bill on/off state ("Counting this one") is gone —
  // Daniel: "it's either there or not." A bill that exists counts;
  // the way to stop one is to delete it. Drop the column so the
  // state ceases to exist. (Production was checked before this
  // shipped: 0 bills were switched off, so nothing starts counting
  // that wasn't already.)
  if (billCols.length && billCols.includes('active')) {
    try {
      db.exec('ALTER TABLE bills DROP COLUMN active');
    } catch { /* very old SQLite without DROP COLUMN: the dormant column harms nothing */ }
  }
  // Passwordless sign-in (Dec 2026): passwords are gone, so
  // users.password_hash must become nullable. SQLite cannot relax a
  // NOT NULL constraint in place, so a legacy table (password_hash
  // NOT NULL) is rebuilt: copy into a fresh table with the current
  // schema, swap names, done — the documented SQLite procedure, run
  // with foreign keys off so child tables keep pointing at "users".
  const pwCol = db.pragma('table_info(users)').find((c) => c.name === 'password_hash');
  if (pwCol && pwCol.notnull === 1) {
    rebuildUsersTable(db);
  }
}

/** Rebuild the users table from USERS_TABLE (see the passwordless
 *  note in migrate): copy the shared columns into a fresh table,
 *  swap the names, and verify no foreign key broke in the move. */
function rebuildUsersTable(db) {
  const oldCols = db.pragma('table_info(users)').map((c) => c.name);
  db.pragma('foreign_keys = OFF');
  db.pragma('legacy_alter_table = ON');
  try {
    db.transaction(() => {
      db.exec(USERS_TABLE.replace('CREATE TABLE IF NOT EXISTS users', 'CREATE TABLE users_new'));
      const newCols = db.pragma('table_info(users_new)').map((c) => c.name);
      const shared = oldCols.filter((c) => newCols.includes(c));
      const list = shared.join(', ');
      db.exec(`INSERT INTO users_new (${list}) SELECT ${list} FROM users`);
      db.exec('DROP TABLE users');
      db.exec('ALTER TABLE users_new RENAME TO users');
    })();
  } finally {
    db.pragma('legacy_alter_table = OFF');
    db.pragma('foreign_keys = ON');
  }
  const bad = db.pragma('foreign_key_check');
  if (bad.length > 0) {
    throw new Error(`users table rebuild left ${bad.length} foreign key violation(s)`);
  }
}

/**
 * Round 44: custom repeat ("Every N months") needs 'custom' in the
 * bills frequency CHECK plus the interval_count / interval_unit
 * columns. SQLite cannot widen a CHECK in place, so a bills table
 * created before round 44 is rebuilt the same documented way as
 * users above: copy the shared columns into a fresh table with the
 * current schema, swap names. Existing rows keep their preset
 * frequency and mean exactly what they meant — nothing is rewritten,
 * the new columns just arrive empty (NULL) for them.
 */
function billsTableNeedsRebuild(db) {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bills'")
    .get();
  if (!row || !row.sql) return false;
  const cols = db.pragma('table_info(bills)').map((c) => c.name);
  return !row.sql.includes("'custom'") || !cols.includes('interval_count');
}

function rebuildBillsTable(db) {
  const oldCols = db.pragma('table_info(bills)').map((c) => c.name);
  db.pragma('foreign_keys = OFF');
  db.pragma('legacy_alter_table = ON');
  try {
    db.transaction(() => {
      db.exec(BILLS_TABLE.replace('CREATE TABLE IF NOT EXISTS bills', 'CREATE TABLE bills_new'));
      const newCols = db.pragma('table_info(bills_new)').map((c) => c.name);
      const shared = oldCols.filter((c) => newCols.includes(c));
      const list = shared.join(', ');
      db.exec(`INSERT INTO bills_new (${list}) SELECT ${list} FROM bills`);
      db.exec('DROP TABLE bills');
      db.exec('ALTER TABLE bills_new RENAME TO bills');
      // DROP TABLE took the table's indexes with it; recreate.
      db.exec('CREATE INDEX IF NOT EXISTS idx_bills_user ON bills(user_id)');
    })();
  } finally {
    db.pragma('legacy_alter_table = OFF');
    db.pragma('foreign_keys = ON');
  }
  // The references this rebuild could actually break are the ones
  // pointing AT bills (one-time changes and paid marks). A bill
  // whose user row is missing is a pre-existing condition of a
  // hand-made database, not damage from the swap — the old table
  // declared no such key at all — so only child-side violations
  // fail the migration.
  const bad = db.pragma('foreign_key_check')
    .filter((v) => v.table === 'bill_overrides' || v.table === 'paid_marks');
  if (bad.length > 0) {
    throw new Error(`bills table rebuild left ${bad.length} foreign key violation(s)`);
  }
}

// The users table definition lives in its own constant because the
// migration above rebuilds the table from it (see rebuildUsersTable).
const USERS_TABLE = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  -- DEPRECATED (Dec 2026): MyCashDot is passwordless — sign-in is by
  -- emailed one-time code (see login_codes). This column is kept only
  -- so pre-passwordless databases keep their shape; it is never read
  -- or written anymore and is NULL for every account.
  password_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  subscription_status TEXT NOT NULL DEFAULT 'none'
    CHECK (subscription_status IN ('trialing','active','past_due','canceled','none')),
  trial_ends_at TEXT,
  -- Nonprofit free access: the organization the user declared they work
  -- for, and when. NULL = not declared. Declaration is attestation-based
  -- (honor system) for now; see src/auth.js requireWriteAccess.
  nonprofit_org TEXT,
  nonprofit_declared_at TEXT,
  -- Manual mode: a user with no Plaid connection projects from this start.
  manual_start_balance REAL,
  manual_start_date TEXT,
  -- Low-cash warning line (dollars): when the trend dips below this,
  -- the home line turns red. Default $500; the user can change it.
  cash_threshold REAL DEFAULT 500,
  -- Daily low-cash phone reminder (round 33): 1 = once a day, when
  -- today's cash is under the warning line, a push goes to the
  -- owner's devices. ON by default; the owner can turn it off in
  -- Settings. Lives on the household owner's row, like the warning
  -- line itself.
  low_alert_daily INTEGER DEFAULT 1,
  -- The dot's glasses: 'none' | 'round' | 'square' | 'sun' | 'star' |
  -- 'heart' | 'aviator' | 'readers'. Personal
  -- and cosmetic — it lives on the signed-in user's own row.
  glasses_style TEXT NOT NULL DEFAULT 'none',
  -- 1 = a guest demo account (auto-created, seeded with demo data,
  -- swept after a week). Signing in for real discards the guest.
  is_guest INTEGER NOT NULL DEFAULT 0,
  -- Round 50 (audit B-H3): the account's timezone (IANA name),
  -- reported by the client. The server's "today" for this account
  -- is figured in it; NULL falls back to UTC.
  timezone TEXT
);`;

// The bills table definition lives in its own constant because the
// round-44 migration rebuilds the table from it (see
// rebuildBillsTable) — the frequency CHECK had to learn 'custom'
// when custom repeat arrived, and SQLite can't widen a CHECK.
const BILLS_TABLE = `
CREATE TABLE IF NOT EXISTS bills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  amount REAL NOT NULL,             -- always positive; kind gives the direction
  kind TEXT NOT NULL DEFAULT 'bill' CHECK (kind IN ('bill','income')),
  frequency TEXT NOT NULL DEFAULT 'monthly'
    CHECK (frequency IN ('once','weekly','biweekly','monthly','quarterly','annual','custom')),
  -- Round 44: custom repeat — "Every N days/weeks/months/years".
  -- Only meaningful when frequency = 'custom'; NULL for presets,
  -- whose stored value keeps meaning exactly what it always meant.
  interval_count INTEGER,
  interval_unit TEXT CHECK (interval_unit IN ('days','weeks','months','years')),
  anchor_date TEXT NOT NULL,        -- series start; occurrences generate FORWARD from here
  end_date TEXT,
  category TEXT,
  -- Round 44 (archive): the day this bill was filed away, or NULL
  -- while it is active. Filing away keeps the past (occurrences
  -- before that day still count) and stops the future. The full
  -- span history lives in bill_archive_spans so a restored bill's
  -- filed-away gap stays uncounted.
  archived_at TEXT,
  -- Round 22: when the bill lands and who pays it.
  payday_timing INTEGER NOT NULL DEFAULT 0,  -- 0 = its own date; 1 = closest payday; 2 = payday before it's due (round 35)
  pay_self INTEGER NOT NULL DEFAULT 0,       -- 1 = "I pay it myself" (0 = it comes out on its own)
  -- Round 50 (audit B-L8): optimistic-concurrency version, bumped
  -- by every successful edit; a save naming a stale version is
  -- refused (409) rather than silently clobbering a co-editor.
  version INTEGER NOT NULL DEFAULT 1
);`;

const SCHEMA = `
${USERS_TABLE}

CREATE TABLE IF NOT EXISTS login_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,          -- HMAC-SHA256(email:code); the code itself is never stored
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,         -- 10 minutes from creation
  attempts INTEGER NOT NULL DEFAULT 0,
  used_at TEXT                      -- set on success or when superseded by a newer code
);
CREATE INDEX IF NOT EXISTS idx_login_codes_email ON login_codes(email);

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
  subtype TEXT,                     -- Plaid subtype ('checking', 'savings', …) — the plain-words label the Accounts list shows
  current_balance REAL,
  available_balance REAL,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id);

${BILLS_TABLE}
CREATE INDEX IF NOT EXISTS idx_bills_user ON bills(user_id);

-- Round 44 (archive): every filed-away span of every bill. A span
-- opens on the archive day and closes on the restore day (NULL
-- while still filed away). The engine excludes occurrences inside
-- a span — see attachArchiveSpans below.
CREATE TABLE IF NOT EXISTS bill_archive_spans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bill_id INTEGER NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  archived_on TEXT NOT NULL,        -- first day that no longer counts
  restored_on TEXT,                 -- first day that counts again (NULL = still filed away)
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_bill_archive_spans_bill ON bill_archive_spans(bill_id);

CREATE TABLE IF NOT EXISTS adhoc (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  description TEXT NOT NULL,
  amount REAL NOT NULL,             -- SIGNED cash flow: positive = money in, negative = money out
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_adhoc_user ON adhoc(user_id);

-- One-time changes to a single occurrence of a bill/income series:
-- "just this once" amount changes and skips, without touching the
-- series itself. amount NULL + skipped 0 never occurs (a row exists
-- only when one of them is set). Applied by the engine at projection
-- time; the series row is never modified.
CREATE TABLE IF NOT EXISTS bill_overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bill_id INTEGER NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  date TEXT NOT NULL,               -- the occurrence date being changed
  amount REAL,                      -- replacement amount for this once (NULL = keep series amount)
  skipped INTEGER NOT NULL DEFAULT 0,
  moved_to TEXT,                    -- round 45 (punt): the new landing date for this once (NULL = stays put)
  UNIQUE (user_id, bill_id, date)
);
CREATE INDEX IF NOT EXISTS idx_bill_overrides_user ON bill_overrides(user_id);

-- Buddy list (Dec 2026): the owner of a household can share it with
-- another person by email. role 'read' = can look, 'edit' = can
-- change bills/entries/settings — never billing, buddy management,
-- bank connections, or account deletion (see src/household.js).
-- The buddy is matched by email at sign-in, so a share can be
-- created before the buddy has an account.
CREATE TABLE IF NOT EXISTS shares (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  buddy_email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'read' CHECK (role IN ('read','edit')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (owner_user_id, buddy_email)
);
CREATE INDEX IF NOT EXISTS idx_shares_buddy ON shares(buddy_email);

-- Mock mode ONLY (see src/mock.js): sign-in codes "emailed" while
-- MOCK_MODE is on land here in PLAINTEXT so the try-out page
-- /mock-outbox can show them. The table stays empty in any real
-- deployment — mock mode must never be enabled in production.
CREATE TABLE IF NOT EXISTS mock_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  code TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- "I would pay for this" votes (round 20, free edition only): one
-- row per user per feature — the primary key IS the one-vote rule,
-- so a duplicate vote cannot exist no matter how the client behaves.
CREATE TABLE IF NOT EXISTS votes (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  feature_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, feature_key)
);

-- "Mark as paid" marks (round 22): one row per self-paid bill per
-- occurrence, keyed by the occurrence's LANDING date (the payday
-- it lands on, when payday-timed — the day the person sees and
-- pays it). A marked occurrence leaves Needs paying, loses its
-- "!" and stops triggering the dot's wow face. Tapping again
-- deletes the row — un-paying is just as easy.
CREATE TABLE IF NOT EXISTS paid_marks (
  bill_id INTEGER NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  occurrence_date TEXT NOT NULL,    -- the landing date that was paid
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (bill_id, occurrence_date)
);
CREATE INDEX IF NOT EXISTS idx_paid_marks_user ON paid_marks(user_id);

-- Phone alerts (round 23, Web Push). One row per device a person
-- turned alerts on for; several devices per person is fine. The
-- endpoint is the push service's address for that device — it is
-- unique, and when a push service says a device is gone (404/410)
-- the row is deleted.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id);

-- One row per alert actually sent, so restarts and redeploys can
-- never send the same alert twice. kind is 'window' (the day the
-- bill comes within a week of due) or 'due' (the day itself).
CREATE TABLE IF NOT EXISTS push_sends (
  bill_id INTEGER NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  occurrence_date TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('window', 'due')),
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (bill_id, occurrence_date, kind)
);

-- The daily low-cash reminder's own sends record (round 33): one
-- row per owner per day the reminder went out, so the hourly pass
-- and restarts can never send a second one the same day.
CREATE TABLE IF NOT EXISTS low_alert_sends (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, date)
);

-- "Match the bank" checkpoints (round 65): when a person lines the
-- app up with their real bank balance, that day gets a checkpoint —
-- the balance the bank actually showed, planted on the day it was
-- true. The engine re-bases on it: that day's ending balance IS the
-- checkpoint (the day's own activity is treated as already inside
-- it), and every later day counts forward from it. residue is the
-- part of the difference the match could not explain — kept, not
-- hidden, so the day view can say so in plain words. One checkpoint
-- per household per day: matching again the same day replaces it.
-- Round 66: note carries the match's ops journal as JSON (see
-- applyMatchOps in src/match.js) — the record the day view's
-- undo plays backwards before removing the checkpoint.
-- Round-65 checkpoints have no journal (note NULL).
-- Round 67: the note becomes an object, {journal, adhocWatermark}
-- — the watermark is the highest adhoc id at match time, so an
-- ad-hoc typed in after the match rides on top of the checkpoint
-- instead of being absorbed by it (see parseCheckpointNote in
-- src/projection.js; every older note shape still parses).
CREATE TABLE IF NOT EXISTS balance_checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  balance REAL NOT NULL,            -- the bank's balance on this day, as typed in
  residue REAL NOT NULL DEFAULT 0,  -- the signed part of the gap the match left unexplained
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, date)
);
CREATE INDEX IF NOT EXISTS idx_balance_checkpoints_user ON balance_checkpoints(user_id);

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

/**
 * Round 44 (archive): load each bill's filed-away spans and set
 * bill.archivedRanges = [{from, to}] (to = null while still filed
 * away) — the shape the engine's generateOccurrences reads. Every
 * code path that hands bills to the engine (projection, push,
 * export, override checks) attaches spans first, so a filed-away
 * bill behaves identically everywhere: past intact, future silent.
 */
function attachArchiveSpans(db, bills) {
  if (!Array.isArray(bills) || bills.length === 0) return bills;
  const ids = bills.map((b) => b.id).filter((id) => Number.isInteger(id));
  if (!ids.length) return bills;
  const rows = db
    .prepare(
      `SELECT bill_id, archived_on, restored_on FROM bill_archive_spans
       WHERE bill_id IN (${ids.map(() => '?').join(',')}) ORDER BY archived_on, id`
    )
    .all(...ids);
  const byBill = new Map();
  for (const r of rows) {
    if (!byBill.has(r.bill_id)) byBill.set(r.bill_id, []);
    byBill.get(r.bill_id).push({ from: r.archived_on, to: r.restored_on });
  }
  for (const b of bills) b.archivedRanges = byBill.get(b.id) || [];
  return bills;
}

module.exports = { getDb, dataDir, attachArchiveSpans };
