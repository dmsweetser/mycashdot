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

/**
 * A checkpoint's note column, parsed. The format grew up in
 * rounds: round 65 wrote nothing (NULL); round 66 wrote the
 * match's ops journal as a bare JSON array; round 67 writes an
 * object, { journal: [...], adhocWatermark: N } — the journal
 * the day view's undo plays backwards, plus the watermark the
 * engine needs (the highest ad-hoc id that existed when the
 * match was applied; see projectDaily). Anything unreadable
 * parses to no journal and no watermark, exactly like a
 * round-65 row.
 * @returns {{journal: ?Array, adhocWatermark: (number|undefined)}}
 */
function parseCheckpointNote(note) {
  if (typeof note !== 'string') return { journal: null, adhocWatermark: undefined };
  let parsed;
  try {
    parsed = JSON.parse(note);
  } catch {
    return { journal: null, adhocWatermark: undefined };
  }
  if (Array.isArray(parsed)) return { journal: parsed, adhocWatermark: undefined };
  if (parsed && typeof parsed === 'object') {
    return {
      journal: Array.isArray(parsed.journal) ? parsed.journal : null,
      adhocWatermark: Number.isFinite(parsed.adhocWatermark) ? parsed.adhocWatermark : undefined,
    };
  }
  return { journal: null, adhocWatermark: undefined };
}

/** The journal a checkpoint carries (round 66), in any of the
 *  note formats above — null when the checkpoint has none, in
 *  which case removing it just removes the checkpoint. */
function journalOf(checkpointRow) {
  if (!checkpointRow) return null;
  return parseCheckpointNote(checkpointRow.note).journal;
}

/** The household's "Match the bank" checkpoints (round 65), in
 *  the shape the engine takes: {date, balance, residue} rows,
 *  plus (round 67) the ad-hoc watermark and the match's own
 *  one-off ids for the engine's on-top rule.
 *
 *  A checkpoint that carries no watermark of its own (rounds
 *  65/66) falls back: the watermark is the highest ad-hoc id
 *  dated BEFORE the checkpoint day (0 when there are none).
 *  Entries dated the checkpoint day itself that the match did
 *  not create cannot be told from ones typed in after it —
 *  ids carry no clock but their order — so the fallback also
 *  excludes the journal's one-off ids explicitly: the match's
 *  own entries stay inside the bank's number, and anything
 *  else dated that day rides on top. */
function loadCheckpoints(db, userId) {
  const rows = db
    .prepare('SELECT date, balance, residue, note FROM balance_checkpoints WHERE user_id = ? ORDER BY date')
    .all(userId);
  const maxAdhocBefore = db.prepare('SELECT MAX(id) AS m FROM adhoc WHERE user_id = ? AND date < ?');
  return rows.map((row) => {
    const { journal, adhocWatermark } = parseCheckpointNote(row.note);
    const oneoffIds = (journal || [])
      .filter((op) => op && op.type === 'oneoff' && Number.isInteger(op.adhoc_id))
      .map((op) => op.adhoc_id);
    let watermark = adhocWatermark;
    if (watermark === undefined) {
      const r = maxAdhocBefore.get(userId, row.date);
      watermark = r && r.m != null ? r.m : 0;
    }
    return {
      date: row.date,
      balance: row.balance,
      residue: row.residue,
      adhocWatermark: watermark,
      adhocExcludeIds: oneoffIds,
    };
  });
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

module.exports = { projectionStart, todayBalance, loadCheckpoints, parseCheckpointNote, journalOf };
