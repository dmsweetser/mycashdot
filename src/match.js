'use strict';

/* ==================================================================
 * Match the bank (round 65; the interview, round 66).
 *
 * The app keeps a model of the money; the bank keeps the truth.
 * The two drift apart in only three ways: something landed on a
 * different day than the model said (timing), something came
 * through at a different amount, or something moved that was
 * never entered at all. Matching is the moment a person lines
 * the model back up with the bank.
 *
 * Round 65 guessed: a deterministic subset search proposed an
 * explanation and the person checked it off. Daniel's verdict
 * was "gross" — the app was doing the thinking and explaining
 * too little. Round 66 is an interview instead. The app asks,
 * in order:
 *
 *   1. "What's in the bank right now?" — one number.
 *   2. "These should have already come out." — every occurrence
 *      due in the last 14 days through today that the model
 *      counts as spent. Untouched means "yes, as shown"; a tap
 *      says it came out at a different amount (just this once,
 *      or from now on) or hasn't come out yet (and the day it
 *      should land instead).
 *   3. "These shouldn't have come out yet." — occurrences due
 *      in the next 7 days the model hasn't counted. A tap says
 *      one already came out (it moves to today), with the same
 *      amount fix on offer.
 *   4. The leftover, said out loud: "After those fixes, I
 *      expected $X. You told me $Y." Whatever is left can be
 *      named as a one-off ("something else hit the account") or
 *      taken on faith ("just match it anyway").
 *
 * Finishing plants a balance checkpoint on today (see
 * balance_checkpoints in src/db.js and the engine's handling),
 * so the road forward counts from the bank's number again. The
 * residue — bank minus the model's today after every answer —
 * is recomputed here from the final applied state, never taken
 * from the client, and the checkpoint carries it so the day
 * view can say so in plain words.
 *
 * Every write a match makes is journaled (see applyMatchOps):
 * the checkpoint row's note column holds the ops as JSON, each
 * carrying the state it replaced. Taking the match off its day
 * (DELETE /match/checkpoint/:date) plays the journal backwards
 * before removing the checkpoint, so an undo is a true undo —
 * with one guard: a "from now on" amount is restored only when
 * the bill still wears the amount the match set, so an undo
 * never stomps a later edit of Daniel's own.
 *
 * Round 67: the note also records the ad-hoc watermark (see
 * adhocWatermark below) — the checkpoint is the bank at match
 * time, so a one-time entry typed in AFTER the match is not
 * inside its number and has to ride on top of it in the walk.
 * Daniel reported exactly that gap on his live data the day
 * round 66 shipped: an ad-hoc added after matching moved
 * nothing. Bills on the day stay absorbed; ad-hocs are the
 * one flow a person can still add to a matched day by hand.
 * ================================================================== */

const { attachArchiveSpans } = require('./db');
const engine = require('./engine');
const { projectionStart, loadCheckpoints, journalOf } = require('./projection');

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const toCents = (n) => Math.round(n * 100);

/* The interview's windows: fourteen days back for "should have
   already come out" (long enough for a slow clearing to still
   be outstanding) and seven days ahead for "shouldn't have
   come out yet" (long enough for an early autopay to have
   jumped its day). Daniel picked both, Dec 30, 2026. */
const PAST_DAYS = 14;
const FUTURE_DAYS = 7;

/** A validation failure raised while applying a match's ops —
 *  the routes turn it into a plain 400; inside a transaction,
 *  throwing it rolls every write back, so a match lands whole
 *  or not at all. */
class MatchValidation extends Error {}

/**
 * Everything a match looks at for one household, walked once:
 * the projection from the account's start through today +
 * FUTURE_DAYS, on the household's current data. Returns
 * { today, modelToday, candidates }:
 *   modelToday — the app's balance for today, checkpoints and
 *     all, exactly as the home screen figures it.
 *   candidates — bill/income occurrences landing in the window
 *     [today − PAST_DAYS, today + FUTURE_DAYS], each
 *     { billId, keyDate, date, name, kind, amount, flow,
 *       direction, paySelf }:
 *       keyDate   the occurrence's OWN date — the day a one-time
 *                 change names (a payday-timed or punted day is
 *                 filed under its series day, like everywhere).
 *       date      the day it lands on the road — what the person
 *                 sees, and what past/future is judged by.
 *       flow      signed cash flow (income +, bill −) at the
 *                 amount the model counts right now.
 *       direction 'past' when the landing day is today or
 *                 earlier (already inside today's balance),
 *                 'future' when it lands after today.
 * One-time entries (adhoc) are never candidates: they are dated
 * facts the person typed in themselves, not schedule the bank
 * can disagree with. Skipped occurrences count for nothing in
 * the model, so there is nothing about them to explain.
 *
 * opts.ignoreCheckpointDate drops that one date's checkpoint
 * from the walk — the apply path re-reads the world after its
 * own writes without leaning on a checkpoint planted earlier
 * the same day.
 */
function matchContext(db, owner, today, opts = {}) {
  const start = projectionStart(owner, today);
  const bills = attachArchiveSpans(db, db.prepare('SELECT * FROM bills WHERE user_id = ?').all(owner.id));
  const adhoc = db.prepare('SELECT * FROM adhoc WHERE user_id = ?').all(owner.id);
  const overrideRows = db.prepare('SELECT * FROM bill_overrides WHERE user_id = ?').all(owner.id);
  const overrides = new Map(
    overrideRows.map((o) => [`${o.bill_id}|${o.date}`, { amount: o.amount, skipped: o.skipped === 1, movedTo: o.moved_to ?? null }])
  );
  let checkpoints = loadCheckpoints(db, owner.id);
  if (opts.ignoreCheckpointDate) {
    checkpoints = checkpoints.filter((c) => c.date !== opts.ignoreCheckpointDate);
  }
  const endDate = engine.addDays(today, FUTURE_DAYS);
  const days = Math.max(1, engine.diffDays(start.startDate, endDate) + 1);
  const { rows, summary } = engine.projectDaily({
    startingBalance: start.startingBalance,
    startDate: start.startDate,
    days,
    bills,
    adhoc,
    overrides,
    checkpoints,
  });
  const modelToday = summary.balanceOn(today) ?? summary.startingBalance;
  const winStart = engine.addDays(today, -PAST_DAYS);
  const candidates = [];
  const seen = new Set();
  for (const row of rows) {
    if (row.date < winStart || row.date > endDate) continue;
    for (const item of row.due || []) {
      if (!item.billId || (item.kind !== 'bill' && item.kind !== 'income')) continue;
      if (item.skipped) continue;
      const keyDate = item.seriesDate || row.date;
      const key = `${item.billId}|${keyDate}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const amount = round2(item.amount);
      candidates.push({
        billId: item.billId,
        keyDate,
        date: row.date,
        name: item.name,
        kind: item.kind,
        amount,
        flow: item.kind === 'income' ? amount : -amount,
        direction: row.date <= today ? 'past' : 'future',
        paySelf: Boolean(item.paySelf),
      });
    }
  }
  candidates.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.billId - b.billId));
  return { today, modelToday, candidates };
}

/** Today's balance in the world as it stands right now, read
 *  without leaning on a checkpoint planted on today itself —
 *  the "expected" number the interview's last step shows, and
 *  the base the residue is figured from. */
function expectedToday(db, owner, today) {
  return matchContext(db, owner, today, { ignoreCheckpointDate: today }).modelToday;
}

/* ---------------- the ops ----------------
 *
 * The interview's answers, as the client sends them and the
 * server re-derives them against its own reading of the data:
 *
 *   { type: 'fix_once',    bill_id, date, amount }
 *     This occurrence came out at `amount`; the bill itself is
 *     untouched. Filed as a one-time amount override.
 *   { type: 'fix_forward', bill_id, date, amount }
 *     This occurrence AND the bill itself now carry `amount`.
 *     If a one-time amount was already on file for the day, it
 *     is brought along — otherwise it would keep outranking
 *     the bill and the promise "this payment uses the new
 *     amount" would be a lie.
 *   { type: 'not_yet',     bill_id, date, move_to }
 *     A past occurrence that hasn't come out: it moves to
 *     move_to (a day after today, chosen in the interview;
 *     the field suggests today + 2). Filed as a one-time move.
 *   { type: 'came_out',    bill_id, date }
 *     A future occurrence that already came out: it moves to
 *     today, where today's checkpoint absorbs it.
 *   { type: 'oneoff',      name, amount, direction }
 *     "Something else hit the account": a one-time entry dated
 *     today, `amount` positive in the person's words, signed by
 *     direction ('in' +, 'out' −) into the adhoc table's own
 *     signed convention.
 *
 * `date` on a bill op is always the occurrence's OWN day (its
 * keyDate) — the day one-time changes are filed under.
 */

/** The full one-time-change row for an occurrence, or null —
 *  the snapshot a journal entry keeps so an undo can put back
 *  exactly what was there, including "nothing was there". */
function overrideSnapshot(db, ownerId, billId, date) {
  const row = db
    .prepare('SELECT amount, skipped, moved_to FROM bill_overrides WHERE user_id = ? AND bill_id = ? AND date = ?')
    .get(ownerId, billId, date);
  return row ? { amount: row.amount, skipped: row.skipped, moved_to: row.moved_to } : null;
}

/** Merge a one-time change into whatever is already on file for
 *  the day — the same merge the one-time-change route performs,
 *  so a match never wipes an earlier "just this once" the
 *  person made. `patch` carries only the fields being set
 *  ({ amount } and/or { moved_to }); the rest is preserved. */
function mergeOverride(db, ownerId, billId, date, patch) {
  const existing = overrideSnapshot(db, ownerId, billId, date);
  db.prepare(
    `INSERT INTO bill_overrides (user_id, bill_id, date, amount, skipped, moved_to) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, bill_id, date) DO UPDATE SET amount = excluded.amount, skipped = excluded.skipped, moved_to = excluded.moved_to`
  ).run(
    ownerId,
    billId,
    date,
    'amount' in patch ? patch.amount : existing ? existing.amount : null,
    existing ? existing.skipped : 0,
    'moved_to' in patch ? patch.moved_to : existing ? existing.moved_to : null
  );
}

/** Put an occurrence's one-time-change row back to a snapshot:
 *  null deletes the row the match created; a snapshot restores
 *  its fields wholesale. */
function restoreOverride(db, ownerId, billId, date, snapshot) {
  if (snapshot === null) {
    db.prepare('DELETE FROM bill_overrides WHERE user_id = ? AND bill_id = ? AND date = ?')
      .run(ownerId, billId, date);
    return;
  }
  db.prepare(
    `INSERT INTO bill_overrides (user_id, bill_id, date, amount, skipped, moved_to) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, bill_id, date) DO UPDATE SET amount = excluded.amount, skipped = excluded.skipped, moved_to = excluded.moved_to`
  ).run(ownerId, billId, date, snapshot.amount, snapshot.skipped, snapshot.moved_to);
}

const isDateStr = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));

/**
 * Apply the interview's ops, in the order given, building the
 * journal the checkpoint will carry. MUST run inside a
 * transaction: a MatchValidation thrown partway (an op naming
 * an occurrence outside this household's current window) is
 * meant to roll the whole match back.
 *
 * @returns {Array} journal entries, in apply order. Shapes:
 *   fix_once / not_yet / came_out:
 *     { type, bill_id, date, prior_override }
 *   fix_forward:
 *     { type, bill_id, date, prior_bill_amount, set_amount,
 *       prior_override }  — prior_override present only when a
 *     filed one-time amount was brought along (see fix_forward
 *     above); its absence means the undo leaves overrides alone.
 *   oneoff: { type: 'oneoff', adhoc_id }
 */
function applyMatchOps(db, owner, today, ops) {
  const ctx = matchContext(db, owner, today);
  const byKey = new Map(ctx.candidates.map((c) => [`${c.billId}|${c.keyDate}`, c]));
  const journal = [];
  const needCandidate = (op) => {
    const c = byKey.get(`${op.bill_id}|${op.date}`);
    if (!c) {
      throw new MatchValidation('One of those bills is no longer in the matching window — start the match again.');
    }
    return c;
  };
  for (const op of ops) {
    if (!op || typeof op !== 'object') throw new MatchValidation('That match did not come through — try again.');
    if (op.type === 'oneoff') {
      const name = typeof op.name === 'string' ? op.name.trim() : '';
      if (!name || name.length > 200) throw new MatchValidation('Say what the extra item was — a word or two is fine.');
      if (typeof op.amount !== 'number' || !Number.isFinite(op.amount) || op.amount <= 0) {
        throw new MatchValidation('Type an amount bigger than 0.');
      }
      if (op.direction !== 'in' && op.direction !== 'out') {
        throw new MatchValidation('That match did not come through — try again.');
      }
      const signed = op.direction === 'in' ? round2(op.amount) : -round2(op.amount);
      const info = db
        .prepare('INSERT INTO adhoc (user_id, date, description, amount, note) VALUES (?, ?, ?, ?, ?)')
        .run(owner.id, today, name, signed, null);
      journal.push({ type: 'oneoff', adhoc_id: info.lastInsertRowid });
      continue;
    }
    if (!Number.isInteger(op.bill_id) || !isDateStr(op.date)) {
      throw new MatchValidation('That match did not come through — try again.');
    }
    const c = needCandidate(op);
    if (op.type === 'fix_once' || op.type === 'fix_forward') {
      if (typeof op.amount !== 'number' || !Number.isFinite(op.amount) || op.amount <= 0) {
        throw new MatchValidation('Type an amount bigger than 0.');
      }
      const amount = round2(op.amount);
      if (op.type === 'fix_once') {
        const prior = overrideSnapshot(db, owner.id, op.bill_id, op.date);
        mergeOverride(db, owner.id, op.bill_id, op.date, { amount });
        journal.push({ type: 'fix_once', bill_id: op.bill_id, date: op.date, prior_override: prior });
      } else {
        const bill = db.prepare('SELECT amount FROM bills WHERE id = ? AND user_id = ?').get(op.bill_id, owner.id);
        if (!bill) throw new MatchValidation('One of those bills is no longer in the matching window — start the match again.');
        const entry = {
          type: 'fix_forward',
          bill_id: op.bill_id,
          date: op.date,
          prior_bill_amount: round2(bill.amount),
          set_amount: amount,
        };
        const existing = overrideSnapshot(db, owner.id, op.bill_id, op.date);
        if (existing && existing.amount !== null) {
          entry.prior_override = existing;
          mergeOverride(db, owner.id, op.bill_id, op.date, { amount });
        }
        db.prepare('UPDATE bills SET amount = ? WHERE id = ? AND user_id = ?').run(amount, op.bill_id, owner.id);
        journal.push(entry);
      }
    } else if (op.type === 'not_yet') {
      if (c.direction !== 'past') {
        throw new MatchValidation('One of those bills is no longer in the matching window — start the match again.');
      }
      if (!isDateStr(op.move_to) || op.move_to <= today) {
        throw new MatchValidation('Pick a day after today for it to come out.');
      }
      const prior = overrideSnapshot(db, owner.id, op.bill_id, op.date);
      mergeOverride(db, owner.id, op.bill_id, op.date, { moved_to: op.move_to });
      journal.push({ type: 'not_yet', bill_id: op.bill_id, date: op.date, prior_override: prior });
    } else if (op.type === 'came_out') {
      if (c.direction !== 'future') {
        throw new MatchValidation('One of those bills is no longer in the matching window — start the match again.');
      }
      const prior = overrideSnapshot(db, owner.id, op.bill_id, op.date);
      mergeOverride(db, owner.id, op.bill_id, op.date, { moved_to: today });
      journal.push({ type: 'came_out', bill_id: op.bill_id, date: op.date, prior_override: prior });
    } else {
      throw new MatchValidation('That match did not come through — try again.');
    }
  }
  return journal;
}

/**
 * Play a match's journal backwards (the checkpoint delete):
 * one-offs the match added are deleted, one-time changes are
 * restored to their snapshots, and a "from now on" amount is
 * given back ONLY when the bill still wears the amount the
 * match set — if the person has since changed it themselves,
 * their number stands and the reversal of that one op is
 * skipped. Runs inside the delete route's transaction.
 */
function reverseJournal(db, ownerId, journal) {
  for (let i = journal.length - 1; i >= 0; i--) {
    const op = journal[i];
    if (!op || typeof op !== 'object') continue;
    if (op.type === 'oneoff') {
      db.prepare('DELETE FROM adhoc WHERE id = ? AND user_id = ?').run(op.adhoc_id, ownerId);
      continue;
    }
    if (op.type === 'fix_forward') {
      const bill = db.prepare('SELECT amount FROM bills WHERE id = ? AND user_id = ?').get(op.bill_id, ownerId);
      if (bill && round2(bill.amount) === round2(op.set_amount)) {
        db.prepare('UPDATE bills SET amount = ? WHERE id = ? AND user_id = ?')
          .run(op.prior_bill_amount, op.bill_id, ownerId);
      }
    }
    if ('prior_override' in op) {
      restoreOverride(db, ownerId, op.bill_id, op.date, op.prior_override);
    }
  }
}

/* The journal a checkpoint carries is parsed in
 * src/projection.js (parseCheckpointNote / journalOf) — the
 * note format is shared with the projection's checkpoint
 * loading, and it lives there so this module's require of
 * projection stays one-directional. journalOf is re-exported
 * below for the routes. */

/**
 * The ad-hoc watermark a fresh match records (round 67): the
 * highest ad-hoc id in the household RIGHT NOW — called after
 * the interview's one-offs are filed, so they sit at or below
 * it. The adhoc table is AUTOINCREMENT, so ids are insertion
 * order: anything typed in later carries a higher id, which
 * is how the engine knows it cannot be inside the bank's
 * snapshot and must ride on top of the checkpoint instead.
 */
function adhocWatermark(db, ownerId) {
  const row = db.prepare('SELECT MAX(id) AS m FROM adhoc WHERE user_id = ?').get(ownerId);
  return row && row.m != null ? row.m : 0;
}

/** The note a fresh checkpoint carries (round 67): the ops
 *  journal and the watermark, as one JSON object. Round 66
 *  wrote the journal alone (a bare array); both formats —
 *  and round 65's empty note — still parse (see
 *  parseCheckpointNote in src/projection.js). */
function checkpointNote(journal, watermark) {
  return JSON.stringify({ journal, adhocWatermark: watermark });
}

module.exports = {
  matchContext,
  expectedToday,
  applyMatchOps,
  reverseJournal,
  journalOf,
  adhocWatermark,
  checkpointNote,
  MatchValidation,
  round2,
  toCents,
  PAST_DAYS,
  FUTURE_DAYS,
};
