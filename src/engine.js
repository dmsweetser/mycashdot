'use strict';

/**
 * MyCashDot cash-flow engine — pure functions, no I/O.
 *
 * Core semantics (these mirror Daniel's "Our Budget" spreadsheet exactly):
 *
 * 1. FORWARD FROM ANCHOR. A recurring bill/income series is defined by an
 *    anchor date + frequency. Occurrences generate FORWARD from the anchor:
 *    the anchor is the series start. No occurrence ever exists before the
 *    anchor, and moving an anchor later drops its earlier occurrences.
 *
 * 2. SIGNED AD-HOC. Ad-hoc entries carry a signed cash-flow amount:
 *    positive = money IN, negative = money OUT. (This is the opposite sign
 *    of a bill row, whose amount is stored positive with kind telling the
 *    direction, and the opposite of Plaid's raw convention, which is
 *    converted at the Plaid boundary — see src/plaid.js.)
 *
 * 3. Monthly occurrences keep the anchor's day-of-month, clamped to the
 *    length of shorter months (Jan 31 -> Feb 28 -> Mar 31). Each occurrence
 *    is computed from the anchor, never by stepping from the previous
 *    occurrence, so clamping does not drift the series.
 *
 * All dates are 'YYYY-MM-DD' strings; all math is done in UTC so results
 * never depend on the host timezone.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_OCCURRENCES = 5000; // safety cap against pathological inputs

function parseISO(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new Error(`Invalid ISO date: ${iso}`);
  return { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) };
}

function toISO(y, mo, d) {
  const p = (n, w) => String(n).padStart(w, '0');
  return `${p(y, 4)}-${p(mo, 2)}-${p(d, 2)}`;
}

function toMs(iso) {
  const { y, mo, d } = parseISO(iso);
  return Date.UTC(y, mo - 1, d);
}

function fromMs(ms) {
  const t = new Date(ms);
  return toISO(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** Add n days to an ISO date. */
function addDays(iso, n) {
  return fromMs(toMs(iso) + n * DAY_MS);
}

/** Whole days from a to b (b - a). */
function diffDays(a, b) {
  return Math.round((toMs(b) - toMs(a)) / DAY_MS);
}

function daysInMonth(y, mo) {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/**
 * Add n months to an ISO date, keeping the day-of-month of the ORIGINAL
 * date (passed in as anchorDay), clamped to the target month's length.
 */
function addMonthsClamped(iso, n, anchorDay) {
  const { y, mo, d } = parseISO(iso);
  const day = anchorDay === undefined ? d : anchorDay;
  const total = (mo - 1) + n;
  const ny = y + Math.floor(total / 12);
  const nmo = ((total % 12) + 12) % 12 + 1;
  const nd = Math.min(day, daysInMonth(ny, nmo));
  return toISO(ny, nmo, nd);
}

const FREQUENCIES = ['once', 'weekly', 'biweekly', 'monthly', 'quarterly', 'annual'];

/**
 * Generate the occurrence dates of a bill/income series inside
 * [fromDate, toDate] (inclusive). Occurrences are generated FORWARD from
 * bill.anchor_date — nothing is produced before the anchor. Respects
 * bill.end_date (last allowed occurrence, inclusive) and bill.active.
 *
 * @param {{anchor_date:string, frequency:string, end_date:?string, active:?}} bill
 * @returns {string[]} ISO dates, ascending.
 */
function generateOccurrences(bill, fromDate, toDate) {
  if (!bill || bill.active === false || bill.active === 0) return [];
  const anchor = bill.anchor_date;
  if (!anchor || !FREQUENCIES.includes(bill.frequency)) return [];
  const end = bill.end_date && bill.end_date < toDate ? bill.end_date : toDate;
  if (anchor > end) return [];

  const out = [];
  const push = (iso) => {
    if (iso >= fromDate && iso <= end) out.push(iso);
  };

  if (bill.frequency === 'once') {
    push(anchor);
    return out;
  }

  if (bill.frequency === 'weekly' || bill.frequency === 'biweekly') {
    const step = bill.frequency === 'weekly' ? 7 : 14;
    // First k with occurrence >= fromDate (occurrences still start at anchor).
    let k = 0;
    if (fromDate > anchor) k = Math.ceil(diffDays(anchor, fromDate) / step);
    for (let i = k; i < MAX_OCCURRENCES; i++) {
      const iso = addDays(anchor, i * step);
      if (iso > end) break;
      push(iso);
    }
    return out;
  }

  // monthly / quarterly / annual — computed from the anchor each time so
  // day-of-month clamping never drifts (Jan 31 -> Feb 28 -> Mar 31).
  const stepMonths = bill.frequency === 'monthly' ? 1 : bill.frequency === 'quarterly' ? 3 : 12;
  const anchorDay = parseISO(anchor).d;
  for (let k = 0; k < MAX_OCCURRENCES; k++) {
    const iso = addMonthsClamped(anchor, k * stepMonths, anchorDay);
    if (iso > end) break;
    push(iso);
  }
  return out;
}

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Walk day by day from startDate for `days` days, applying bill/income
 * occurrences and ad-hoc entries to a starting balance.
 *
 * @param {object} args
 * @param {number} args.startingBalance balance at the START of startDate
 *   (before that day's activity).
 * @param {string} args.startDate ISO date of the first projected day.
 * @param {number} args.days number of days to project (>= 1).
 * @param {Array}  args.bills bill rows: {name, amount>0, kind:'bill'|'income',
 *   frequency, anchor_date, end_date, active}.
 * @param {Array}  args.adhoc ad-hoc rows: {date, description, amount} where
 *   amount is SIGNED cash flow (positive = in, negative = out).
 * @param {Map}    [args.overrides] one-time occurrence changes, keyed
 *   `${billId}|${date}` -> {amount?, skipped?}: a changed amount replaces
 *   the series amount for that date only; a skipped occurrence is listed
 *   in `due` (flagged, so the UI can show it greyed) but counts for 0.
 * @returns {{rows: Array, summary: object}}
 *   rows[i] = {date, incomeIn, billsOut, adhocNet, balance, due:[...]}
 *   where balance is the END-of-day balance and due lists that day's items
 *   ({name, amount, kind} for bills/income; {name, amount, kind:'adhoc'}).
 *   summary = {startDate, endDate, startingBalance,
 *              balanceOn(date), lowPoint:{date, amount}, dueNext7Days:[...]}
 *   lowPoint is the lowest end-of-day balance from startDate up to (but not
 *   including) the next income day after startDate; if no income occurs in
 *   the window it is the lowest balance in the whole window.
 *   dueNext7Days covers [startDate, startDate + 6 days].
 */
function projectDaily({ startingBalance, startDate, days, bills = [], adhoc = [], overrides = null }) {
  if (!Number.isFinite(startingBalance)) throw new Error('startingBalance must be a number');
  if (!Number.isInteger(days) || days < 1) throw new Error('days must be a positive integer');
  const endDate = addDays(startDate, days - 1);

  // Occurrences per day.
  const dueByDate = new Map();
  const addDue = (date, item) => {
    if (!dueByDate.has(date)) dueByDate.set(date, []);
    dueByDate.get(date).push(item);
  };
  for (const bill of bills) {
    for (const date of generateOccurrences(bill, startDate, endDate)) {
      const ov = overrides ? overrides.get(`${bill.id}|${date}`) : undefined;
      if (ov && ov.skipped) {
        addDue(date, {
          name: bill.name, amount: round2(bill.amount), kind: bill.kind,
          billId: bill.id, skipped: true, seriesAmount: round2(bill.amount),
        });
      } else if (ov && ov.amount !== null && ov.amount !== undefined) {
        addDue(date, {
          name: bill.name, amount: round2(ov.amount), kind: bill.kind,
          billId: bill.id, overridden: true, seriesAmount: round2(bill.amount),
        });
      } else {
        addDue(date, { name: bill.name, amount: round2(bill.amount), kind: bill.kind, billId: bill.id });
      }
    }
  }

  // Ad-hoc net per day (signed: positive in, negative out).
  const adhocByDate = new Map();
  for (const entry of adhoc) {
    if (entry.date < startDate || entry.date > endDate) continue;
    adhocByDate.set(entry.date, (adhocByDate.get(entry.date) || 0) + entry.amount);
    addDue(entry.date, {
      name: entry.description,
      amount: round2(entry.amount),
      kind: 'adhoc',
      adhocId: entry.id ?? null,
    });
  }

  const rows = [];
  let balance = round2(startingBalance);
  for (let i = 0; i < days; i++) {
    const date = addDays(startDate, i);
    const due = dueByDate.get(date) || [];
    let incomeIn = 0;
    let billsOut = 0;
    for (const item of due) {
      if (item.skipped) continue; // a skipped once counts for nothing
      if (item.kind === 'income') incomeIn += item.amount;
      else if (item.kind === 'bill') billsOut += item.amount;
    }
    const adhocNet = round2(adhocByDate.get(date) || 0);
    balance = round2(balance + incomeIn - billsOut + adhocNet);
    rows.push({
      date,
      incomeIn: round2(incomeIn),
      billsOut: round2(billsOut),
      adhocNet,
      balance,
      due,
    });
  }

  // Next income day strictly after startDate bounds the low-point window.
  let lowEnd = rows.length; // exclusive index
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].incomeIn > 0) { lowEnd = i; break; }
  }
  let lowPoint = null;
  for (let i = 0; i < lowEnd; i++) {
    if (lowPoint === null || rows[i].balance < lowPoint.amount) {
      lowPoint = { date: rows[i].date, amount: rows[i].balance };
    }
  }

  const byDate = new Map(rows.map((r) => [r.date, r]));
  const summary = {
    startDate,
    endDate,
    startingBalance: round2(startingBalance),
    balanceOn(date) {
      const row = byDate.get(date);
      return row ? row.balance : undefined;
    },
    lowPoint,
    dueNext7Days: rows.slice(0, 7).flatMap((r) =>
      r.due
        .filter((d) => d.kind === 'bill' || d.kind === 'income')
        .map((d) => ({ date: r.date, ...d }))
    ),
  };

  return { rows, summary };
}

/** Today's date as an ISO string, in UTC. */
function todayISO(now = new Date()) {
  return toISO(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate());
}

module.exports = {
  generateOccurrences,
  projectDaily,
  addDays,
  diffDays,
  addMonthsClamped,
  todayISO,
  FREQUENCIES,
};
