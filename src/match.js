'use strict';

/* ==================================================================
 * Match the bank (round 65).
 *
 * The app keeps a model of the money; the bank keeps the truth.
 * The two drift apart in only three ways: something landed on a
 * different day than the model said (timing), something came
 * through at a different amount, or something moved that was
 * never entered at all. Matching is the moment a person lines
 * the model back up with the bank:
 *
 *   1. They type the balance the bank shows right now.
 *   2. The gap is bank − the app's number for today.
 *   3. The app explains the gap with the recent occurrences that
 *      could account for it — bills and income landing in the
 *      window [today − 10 days, today + 3 days] — and the person
 *      checks off the ones that match what really happened:
 *      "hasn't come out yet" (past — the model counted it gone,
 *      the bank still has it) or "already came out" (future —
 *      the bank has it, the model hasn't counted it yet).
 *   4. Confirming applies one-time changes (checked past items
 *      move to today + 2, checked future items move to today,
 *      corrected amounts land as "just this once" amounts) and
 *      plants a balance checkpoint on today (see balance_
 *      checkpoints in src/db.js and the engine's handling), so
 *      the road forward counts from the bank's number again.
 *      Whatever the checks couldn't explain is the residue —
 *      recomputed here from the final applied state, never taken
 *      from the client — and the checkpoint carries it so the
 *      day view can say so in plain words.
 *
 * The explanation search is plain arithmetic on purpose: a
 * deterministic subset sum over the window's occurrences. No
 * model, no guessing — an explanation either adds up to the
 * cent or it doesn't.
 * ================================================================== */

const { attachArchiveSpans } = require('./db');
const engine = require('./engine');
const { projectionStart, loadCheckpoints } = require('./projection');

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const toCents = (n) => Math.round(n * 100);

/* The window a match looks at: ten days back (long enough for a
   slow clearing to still be outstanding) and three days ahead
   (long enough for an early autopay to have jumped its day). */
const PAST_DAYS = 10;
const FUTURE_DAYS = 3;

/**
 * Everything a match looks at for one household, walked once:
 * the projection from the account's start through today +
 * FUTURE_DAYS, on the household's current data. Returns
 * { today, modelToday, candidates }:
 *   modelToday — the app's balance for today, checkpoints and
 *     all, exactly as the home screen figures it.
 *   candidates — bill/income occurrences landing in the window,
 *     each { billId, keyDate, date, name, kind, amount, flow,
 *     direction }:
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
      });
    }
  }
  candidates.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.billId - b.billId));
  return { today, modelToday, candidates };
}

/** What checking a candidate contributes toward explaining the
 *  gap, in cents: a past item holds money the model counted as
 *  gone (−flow — for a bill, its amount comes back), a future
 *  item is money that already moved (+flow). */
function effectCents(candidate) {
  return candidate.direction === 'past' ? -toCents(candidate.flow) : toCents(candidate.flow);
}

/**
 * The explanation search: which candidates, together, account
 * for the gap? A subset whose effects sum to the gap exactly
 * (to the cent) wins; among exact subsets, the fewest items.
 * With no exact subset, the subset leaving the smallest
 * leftover wins, with the same fewest-items tiebreak.
 * Deterministic: candidates are considered in the order given,
 * and a standing best is replaced only by a strictly better
 * one, so the same inputs always suggest the same subset.
 *
 * @param {Array} candidates matchContext candidates
 * @param {number} gapCents bank − model, in cents
 * @returns {{chosen: number[], residueCents: number}}
 *   chosen holds indexes into `candidates`; residueCents is
 *   the signed part of the gap the chosen subset leaves over.
 */
function findExplanation(candidates, gapCents) {
  // Reachable sums -> the fewest-items subset reaching each.
  const best = new Map([[0, { count: 0, picks: [] }]]);
  candidates.forEach((c, i) => {
    const effect = effectCents(c);
    for (const [sum, entry] of [...best]) {
      const ns = sum + effect;
      const cur = best.get(ns);
      if (!cur || entry.count + 1 < cur.count) {
        best.set(ns, { count: entry.count + 1, picks: [...entry.picks, i] });
      }
    }
  });
  let winner = null;
  for (const [sum, entry] of best) {
    const leftover = Math.abs(gapCents - sum);
    if (
      winner === null ||
      leftover < winner.leftover ||
      (leftover === winner.leftover && entry.count < winner.entry.count)
    ) {
      winner = { sum, leftover, entry };
    }
  }
  return { chosen: winner.entry.picks, residueCents: gapCents - winner.sum };
}

module.exports = { matchContext, findExplanation, effectCents, toCents, round2, PAST_DAYS, FUTURE_DAYS };
