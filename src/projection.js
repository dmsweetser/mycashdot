'use strict';

/* ==================================================================
 * The projection's starting point, shared.
 *
 * The /api/projection route and the daily low-cash reminder
 * (round 33) must mean the SAME thing by "today's balance" — the
 * number the home screen shows for today — so the start rule lives
 * here, once, instead of being copied: a connected Plaid depository
 * account if the user has one (its available balance, from today);
 * otherwise the user's manual starting balance and date.
 * ================================================================== */

const { getDb, attachArchiveSpans } = require('./db');
const engine = require('./engine');

/** The shared start rule (see the module header): a connected
 *  bank's available balance from today, else the manual start. */
function projectionStart(user, today = engine.todayISOInZone(user && user.timezone)) {
  const account = getDb()
    .prepare(
      `SELECT * FROM accounts WHERE user_id = ? AND type = 'depository'
       ORDER BY (available_balance IS NULL), updated_at DESC, id LIMIT 1`
    )
    .get(user.id);
  if (account) {
    return {
      source: 'plaid',
      startingBalance: account.available_balance ?? account.current_balance ?? 0,
      startDate: today,
    };
  }
  return {
    source: 'manual',
    startingBalance: user.manual_start_balance ?? 0,
    startDate: user.manual_start_date && user.manual_start_date <= today ? user.manual_start_date : today,
  };
}

/** The household's "Match the bank" checkpoints (round 65), in
 *  the shape the engine takes: {date, balance, residue} rows. */
function loadCheckpoints(db, userId) {
  return db
    .prepare('SELECT date, balance, residue FROM balance_checkpoints WHERE user_id = ? ORDER BY date')
    .all(userId);
}

/**
 * The owner's balance for `today`, exactly as the home screen
 * figures it: the same start, the same bills / one-time entries /
 * one-time changes / paid marks the projection route loads, walked
 * from the start date through today with the engine.
 * @returns {{balance: number, hasData: boolean, start: object}}
 *   hasData mirrors the projection route's rule — a brand-new
 *   account with nothing entered yet has no road to be low on.
 */
function todayBalance(owner, today = engine.todayISOInZone(owner && owner.timezone)) {
  const db = getDb();
  const start = projectionStart(owner, today);
  const bills = attachArchiveSpans(db, db.prepare('SELECT * FROM bills WHERE user_id = ?').all(owner.id));
  const adhoc = db.prepare('SELECT * FROM adhoc WHERE user_id = ?').all(owner.id);
  const hasData =
    bills.length > 0 ||
    adhoc.length > 0 ||
    start.source === 'plaid' ||
    owner.manual_start_balance !== null;
  if (!hasData) return { balance: start.startingBalance, hasData, start };
  const overrideRows = db.prepare('SELECT * FROM bill_overrides WHERE user_id = ?').all(owner.id);
  const overrides = new Map(
    overrideRows.map((o) => [`${o.bill_id}|${o.date}`, { amount: o.amount, skipped: o.skipped === 1, movedTo: o.moved_to ?? null }])
  );
  const paidRows = db.prepare('SELECT bill_id, occurrence_date FROM paid_marks WHERE user_id = ?').all(owner.id);
  const paidMarks = new Set(paidRows.map((r) => `${r.bill_id}|${r.occurrence_date}`));
  const days = Math.max(1, engine.diffDays(start.startDate, today) + 1);
  const { summary } = engine.projectDaily({
    startingBalance: start.startingBalance,
    startDate: start.startDate,
    days,
    bills,
    adhoc,
    overrides,
    paidMarks,
    checkpoints: loadCheckpoints(db, owner.id),
  });
  return { balance: summary.balanceOn(today) ?? summary.startingBalance, hasData, start };
}

module.exports = { projectionStart, todayBalance, loadCheckpoints };
