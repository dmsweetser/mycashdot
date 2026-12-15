'use strict';

const express = require('express');
const { Configuration, PlaidApi, PlaidEnvironments, Products, CountryCode } = require('plaid');
const { getDb } = require('./db');
const auth = require('./auth');
const { encryptSecret, decryptSecret, encryptionKey } = require('./crypto');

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

function requirePlaid(req, res, next) {
  if (!plaidConfigured()) return res.status(503).json({ error: 'plaid_not_configured' });
  next();
}

function upsertAccounts(db, userId, itemRowId, plaidAccounts) {
  const find = db.prepare('SELECT id FROM accounts WHERE user_id = ? AND plaid_account_id = ?');
  const update = db.prepare(
    `UPDATE accounts SET name = ?, mask = ?, type = ?, current_balance = ?, available_balance = ?,
     updated_at = datetime('now') WHERE id = ?`
  );
  for (const acct of plaidAccounts) {
    const existing = find.get(userId, acct.account_id);
    const balances = acct.balances || {};
    if (existing) {
      update.run(acct.name, acct.mask, acct.type, balances.current ?? null, balances.available ?? null, existing.id);
    } else {
      db.prepare(
        `INSERT INTO accounts (user_id, plaid_item_id, plaid_account_id, name, mask, type, current_balance, available_balance, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      ).run(userId, itemRowId, acct.account_id, acct.name, acct.mask, acct.type, balances.current ?? null, balances.available ?? null);
    }
  }
}

async function refreshAccounts(db, userId, item) {
  const c = plaidClient();
  const resp = await c.accountsGet({ access_token: decryptSecret(item.access_token_enc) });
  upsertAccounts(db, userId, item.id, resp.data.accounts);
  return resp.data.accounts;
}

const router = express.Router();
router.use(auth.requireAuth, auth.requireCsrf);

router.get('/status', (req, res) => {
  const items = getDb()
    .prepare('SELECT institution_name, created_at FROM plaid_items WHERE user_id = ?')
    .all(req.user.id);
  res.json({ configured: plaidConfigured(), connected: items.length > 0, items });
});

router.post('/link-token', requirePlaid, auth.requireWriteAccess, async (req, res, next) => {
  try {
    const c = plaidClient();
    const resp = await c.linkTokenCreate({
      user: { client_user_id: String(req.user.id) },
      client_name: 'MyCash',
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

router.post('/sync', requirePlaid, auth.requireWriteAccess, async (req, res, next) => {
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
    const deleteTx = db.prepare('DELETE FROM plaid_transactions WHERE plaid_transaction_id = ?');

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
        for (const tx of data.removed) deleteTx.run(tx.transaction_id);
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

router.post('/disconnect', requirePlaid, async (req, res, next) => {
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
