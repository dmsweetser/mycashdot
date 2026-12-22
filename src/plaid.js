'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { Configuration, PlaidApi, PlaidEnvironments, Products, CountryCode } = require('plaid');
const { getDb } = require('./db');
const auth = require('./auth');
const engine = require('./engine');
const { encryptSecret, decryptSecret, encryptionKey } = require('./crypto');
const { mockMode } = require('./mock');

/**
 * Plaid integration. Bank credentials never touch this server — the user
 * authenticates with their bank inside Plaid Link. We store only the
 * item access token, AES-256-GCM encrypted (see src/crypto.js), plus
 * account masks (never full account numbers).
 *
 * If Plaid env vars are unset the app runs in manual/demo mode and every
 * Plaid endpoint answers 503 { error: 'plaid_not_configured' }.
 */

function plaidConfigured() {
  return Boolean(process.env.PLAID_CLIENT_ID && process.env.PLAID_SECRET);
}

let client = null;
/** The Plaid API client (lazy singleton), or null when Plaid
 *  isn't configured — the app then runs in manual mode. */
function plaidClient() {
  if (!plaidConfigured()) return null;
  if (!client) {
    const env = PlaidEnvironments[process.env.PLAID_ENV || 'sandbox'] || PlaidEnvironments.sandbox;
    const config = new Configuration({
      basePath: env,
      baseOptions: {
        headers: {
          'PLAID-CLIENT-ID': process.env.PLAID_CLIENT_ID,
          'PLAID-SECRET': process.env.PLAID_SECRET,
        },
      },
    });
    client = new PlaidApi(config);
  }
  return client;
}

/** Gate for the bank routes: 503 when Plaid isn't configured. */
function requirePlaid(req, res, next) {
  if (!plaidConfigured()) return res.status(503).json({ error: 'plaid_not_configured' });
  next();
}

/* ------------------------- mock mode (try-out) ------------------------- */
/* Everything below in this section exists only when MOCK_MODE is on
   (see src/mock.js). With mock mode off, /mock-connect answers 404 and
   sync/disconnect behave exactly as they do without mock code. */

function requireMockMode(req, res, next) {
  if (!mockMode()) return res.status(404).json({ error: 'not_found' });
  next();
}

/** Plaid-config check that mock mode bypasses (a mock item needs no keys). */
function requirePlaidUnlessMock(req, res, next) {
  if (mockMode()) return next();
  return requirePlaid(req, res, next);
}

/** Mock sync: a no-op success — the fake transactions are written once,
    at mock-connect time, and never change afterwards. */
function mockSyncNoop(req, res, next) {
  if (!mockMode()) return next();
  return auth.requireWriteAccess(req, res, () => {
    const { n } = getDb()
      .prepare('SELECT COUNT(*) AS n FROM plaid_items WHERE user_id = ?')
      .get(req.user.id);
    res.json({ synced: true, mock: true, items: n, added: 0, modified: 0, removed: 0 });
  });
}

/* Plausible activity for the mock account: [daysAgo, name, amount].
   Amounts use Plaid's convention (positive = money out), like /sync. */
const MOCK_TRANSACTIONS = [
  [1, 'Payroll — ACME CORP', -2150.0],
  [2, 'GREEN VALLEY GROCERY', 86.43],
  [3, 'CITY ELECTRIC UTILITY', 132.4],
  [4, 'BLUE DOOR COFFEE', 6.75],
  [5, 'SHELL OIL 57442', 41.2],
  [6, 'MAPLE ST APARTMENTS — RENT', 1450.0],
  [8, 'STREAMBOX SUBSCRIPTION', 15.99],
  [9, 'Transfer from savings', -200.0],
  [11, 'LUIGIS TRATTORIA', 52.3],
  [13, 'CVS PHARMACY', 23.18],
];

/** Fold the accounts Plaid reports for one item into our
 *  accounts table: update the ones we know (balances move), insert
 *  the new ones, and delete rows for accounts the bank no longer
 *  reports for this item (see the round-50 note inside). Only
 *  masks are stored — never full account numbers. */
function upsertAccounts(db, userId, itemRowId, plaidAccounts) {
  const find = db.prepare('SELECT id FROM accounts WHERE user_id = ? AND plaid_account_id = ?');
  const update = db.prepare(
    `UPDATE accounts SET name = ?, mask = ?, type = ?, subtype = ?, current_balance = ?, available_balance = ?,
     updated_at = datetime('now') WHERE id = ?`
  );
  for (const acct of plaidAccounts) {
    const existing = find.get(userId, acct.account_id);
    const balances = acct.balances || {};
    if (existing) {
      update.run(acct.name, acct.mask, acct.type, acct.subtype || null, balances.current ?? null, balances.available ?? null, existing.id);
    } else {
      db.prepare(
        `INSERT INTO accounts (user_id, plaid_item_id, plaid_account_id, name, mask, type, subtype, current_balance, available_balance, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      ).run(userId, itemRowId, acct.account_id, acct.name, acct.mask, acct.type, acct.subtype || null, balances.current ?? null, balances.available ?? null);
    }
  }
  /* Round 50 (audit B-N2): an account the bank no longer reports
     for this item is gone — remove its stale row rather than let
     its last balance keep anchoring the projection. Scoped to
     THIS item and user; other items' accounts are untouched. */
  const keepIds = plaidAccounts.map((a) => a.account_id).filter(Boolean);
  if (keepIds.length) {
    db.prepare(
      `DELETE FROM accounts WHERE user_id = ? AND plaid_item_id = ? AND plaid_account_id NOT IN (${keepIds.map(() => '?').join(',')})`
    ).run(userId, itemRowId, ...keepIds);
  } else {
    db.prepare('DELETE FROM accounts WHERE user_id = ? AND plaid_item_id = ?').run(userId, itemRowId);
  }
}

/** Fetch one item's accounts from Plaid (decrypting its token at
 *  the last moment) and fold them in via upsertAccounts. */
async function refreshAccounts(db, userId, item) {
  const c = plaidClient();
  const resp = await c.accountsGet({ access_token: decryptSecret(item.access_token_enc) });
  upsertAccounts(db, userId, item.id, resp.data.accounts);
  return resp.data.accounts;
}

const router = express.Router();
router.use(auth.requireAuth, auth.requireCsrf);
// Free edition (see src/edition.js): there are no bank connections
// at all — every Plaid route, the mock connect included, answers 404
// exactly as the mock routes do when mock mode is off. The routes
// don't exist on the free side.
router.use((req, res, next) => {
  if (require('./edition').freeEdition()) return res.status(404).json({ error: 'not_found' });
  next();
});
// Bank connections are owner-only: a buddy (read or edit) acting on
// a shared household gets a flat refusal on every Plaid route. The
// accounts themselves still show through GET /api/accounts, which is
// household-scoped in core.js.
router.use((req, res, next) => {
  const raw = req.get('x-household');
  if (raw && Number.parseInt(raw, 10) !== req.user.id) {
    return res.status(403).json({
      error: 'owner_only',
      message: 'Bank connections belong to the account owner — buddies can\'t change them.',
    });
  }
  next();
});

router.get('/status', (req, res) => {
  const items = getDb()
    .prepare('SELECT institution_name, created_at FROM plaid_items WHERE user_id = ?')
    .all(req.user.id);
  res.json({ configured: plaidConfigured(), mock: mockMode(), connected: items.length > 0, items });
});

/**
 * Mock connect (mock mode only; 404 otherwise): creates a fake item +
 * account + transactions through the same tables the real exchange
 * uses, so the projection, accounts list, and disconnect all behave
 * exactly as they would for a real bank. The stored access token is a
 * dummy value, encrypted with the same helper as real tokens.
 */
router.post('/mock-connect', requireMockMode, auth.requireWriteAccess, (req, res, next) => {
  try {
    if (!encryptionKey()) {
      return res.status(503).json({ error: 'token_encryption_not_configured' });
    }
    const db = getDb();
    const suffix = crypto.randomBytes(4).toString('hex');
    const plaidItemId = `mock-item-${req.user.id}-${suffix}`;
    const plaidAccountId = `mock-account-${req.user.id}-${suffix}`;
    const info = db
      .prepare(
        'INSERT INTO plaid_items (user_id, plaid_item_id, access_token_enc, institution_name) VALUES (?, ?, ?, ?)'
      )
      .run(req.user.id, plaidItemId, encryptSecret('mock-access-token'), 'Mock Bank');
    upsertAccounts(db, req.user.id, info.lastInsertRowid, [
      {
        account_id: plaidAccountId,
        name: 'Mock Checking',
        mask: '1234',
        type: 'depository',
        subtype: 'checking',
        balances: { current: 2847.16, available: 2790.42 },
      },
    ]);
    const acctRow = db
      .prepare('SELECT id FROM accounts WHERE user_id = ? AND plaid_account_id = ?')
      .get(req.user.id, plaidAccountId);
    const upsertTx = db.prepare(
      `INSERT INTO plaid_transactions (user_id, account_id, plaid_transaction_id, date, name, amount, pending)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(plaid_transaction_id) DO UPDATE SET date = excluded.date, name = excluded.name,
         amount = excluded.amount, pending = excluded.pending, account_id = excluded.account_id`
    );
    const today = engine.todayISOInZone(req.user.timezone); // round 50 (B-H3): the caller's local day
    MOCK_TRANSACTIONS.forEach(([daysAgo, name, amount], i) => {
      upsertTx.run(
        req.user.id,
        acctRow.id,
        `mock-tx-${plaidItemId}-${i + 1}`,
        engine.addDays(today, -daysAgo),
        name,
        amount,
        0
      );
    });
    res.status(201).json({
      connected: true,
      mock: true,
      institution: 'Mock Bank',
      accounts: 1,
      transactions: MOCK_TRANSACTIONS.length,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/link-token', requirePlaid, auth.requireWriteAccess, async (req, res, next) => {
  try {
    const c = plaidClient();
    const resp = await c.linkTokenCreate({
      user: { client_user_id: String(req.user.id) },
      client_name: 'MyCashDot',
      products: [Products.Transactions],
      country_codes: [CountryCode.Us],
      language: 'en',
    });
    res.json({ link_token: resp.data.link_token, expiration: resp.data.expiration });
  } catch (err) {
    next(err);
  }
});

router.post('/exchange', requirePlaid, auth.requireWriteAccess, async (req, res, next) => {
  try {
    if (!encryptionKey()) {
      return res.status(503).json({ error: 'token_encryption_not_configured' });
    }
    const publicToken = req.body && req.body.public_token;
    if (!publicToken) return res.status(400).json({ error: 'validation', message: 'public_token is required.' });
    const c = plaidClient();
    const exchange = await c.itemPublicTokenExchange({ public_token: publicToken });
    const { access_token: accessToken, item_id: plaidItemId } = exchange.data;

    let institutionName = null;
    try {
      const itemResp = await c.itemGet({ access_token: accessToken });
      const instId = itemResp.data.item.institution_id;
      if (instId) {
        const inst = await c.institutionsGetById({ institution_id: instId, country_codes: [CountryCode.Us] });
        institutionName = inst.data.institution.name;
      }
    } catch { /* institution name is a nicety, not a requirement */ }

    const db = getDb();
    const info = db
      .prepare(
        'INSERT INTO plaid_items (user_id, plaid_item_id, access_token_enc, institution_name) VALUES (?, ?, ?, ?)'
      )
      .run(req.user.id, plaidItemId, encryptSecret(accessToken), institutionName);
    const item = db.prepare('SELECT * FROM plaid_items WHERE id = ?').get(info.lastInsertRowid);
    const accounts = await refreshAccounts(db, req.user.id, item);
    res.status(201).json({ connected: true, institution: institutionName, accounts: accounts.length });
  } catch (err) {
    next(err);
  }
});

router.post('/sync', mockSyncNoop, requirePlaid, auth.requireWriteAccess, async (req, res, next) => {
  try {
    const db = getDb();
    const c = plaidClient();
    const items = db.prepare('SELECT * FROM plaid_items WHERE user_id = ?').all(req.user.id);
    let added = 0;
    let modified = 0;
    let removed = 0;

    const accountIdFor = db.prepare('SELECT id FROM accounts WHERE user_id = ? AND plaid_account_id = ?');
    const upsertTx = db.prepare(
      `INSERT INTO plaid_transactions (user_id, account_id, plaid_transaction_id, date, name, amount, pending)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(plaid_transaction_id) DO UPDATE SET date = excluded.date, name = excluded.name,
         amount = excluded.amount, pending = excluded.pending, account_id = excluded.account_id`
    );
    // Round 50 (audit S-L6): scoped by user like every other query
    // in the app (the id is globally unique and comes from Plaid's
    // own response, but the scoping rule should have no exceptions).
    const deleteTx = db.prepare('DELETE FROM plaid_transactions WHERE plaid_transaction_id = ? AND user_id = ?');

    for (const item of items) {
      const accessToken = decryptSecret(item.access_token_enc);
      let cursor = item.cursor || undefined;
      let hasMore = true;
      let guard = 0;
      while (hasMore && guard++ < 50) {
        const resp = await c.transactionsSync({ access_token: accessToken, cursor });
        const data = resp.data;
        for (const tx of [...data.added, ...data.modified]) {
          const acctRow = accountIdFor.get(req.user.id, tx.account_id);
          upsertTx.run(
            req.user.id,
            acctRow ? acctRow.id : null,
            tx.transaction_id,
            tx.date,
            tx.name,
            tx.amount, // Plaid convention (positive = out) stays at this boundary
            tx.pending ? 1 : 0
          );
        }
        for (const tx of data.removed) deleteTx.run(tx.transaction_id, req.user.id);
        added += data.added.length;
        modified += data.modified.length;
        removed += data.removed.length;
        cursor = data.next_cursor;
        hasMore = data.has_more;
      }
      db.prepare('UPDATE plaid_items SET cursor = ? WHERE id = ?').run(cursor || null, item.id);
      await refreshAccounts(db, req.user.id, item);
    }
    res.json({ synced: true, items: items.length, added, modified, removed });
  } catch (err) {
    next(err);
  }
});

/* In mock mode this must work without Plaid keys (requirePlaidUnlessMock).
   The Plaid-side removal is safe for fake items: removeAllItemsForUser
   returns early when Plaid is unconfigured, and each itemRemove call is
   individually try/caught, so a fake item id can never error the request. */
router.post('/disconnect', requirePlaidUnlessMock, async (req, res, next) => {
  try {
    await removeAllItemsForUser(req.user.id);
    const db = getDb();
    db.prepare('DELETE FROM plaid_transactions WHERE user_id = ?').run(req.user.id);
    db.prepare('DELETE FROM plaid_items WHERE user_id = ?').run(req.user.id); // cascades accounts
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** Best-effort Plaid-side removal of every item a user owns. */
async function removeAllItemsForUser(userId) {
  if (!plaidConfigured()) return;
  const c = plaidClient();
  const items = getDb().prepare('SELECT * FROM plaid_items WHERE user_id = ?').all(userId);
  for (const item of items) {
    try {
      await c.itemRemove({ access_token: decryptSecret(item.access_token_enc) });
    } catch { /* best effort — local deletion proceeds regardless */ }
  }
}

module.exports = { router, plaidConfigured, removeAllItemsForUser };
