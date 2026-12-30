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

/* Date primitives. Every date in the engine is an ISO 'YYYY-MM-DD'
   string; arithmetic converts to UTC milliseconds and back, so no
   result ever depends on the host's timezone or daylight-saving.
   parseISO is the strict gate — it throws on anything that is not
   a well-formed date string, and everything else builds on it. */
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

const FREQUENCIES = ['once', 'weekly', 'biweekly', 'monthly', 'quarterly', 'annual', 'custom'];

/* Round 44: custom repeat — "Every N days/weeks/months/years".
   ONE generalized interval rule sits under every frequency: the
   presets are shortcuts (weekly = every 1 week, quarterly = every
   3 months, annual = every 1 year), and 'custom' stores its count
   and unit on the bill (interval_count / interval_unit). Existing
   bills keep their stored preset and mean exactly what they meant;
   nothing is rewritten. The caps keep a typo from becoming a
   near-eternity (or a flood): the widest gap each unit allows. */
const INTERVAL_UNITS = ['days', 'weeks', 'months', 'years'];
const INTERVAL_CAPS = { days: 366, weeks: 260, months: 240, years: 100 };

/** Is (count, unit) a usable custom interval? Whole number >= 1,
 *  at or under the unit's cap, unit one of the four. */
function validInterval(count, unit) {
  if (!INTERVAL_UNITS.includes(unit)) return false;
  if (!Number.isInteger(count) || count < 1) return false;
  return count <= INTERVAL_CAPS[unit];
}

/**
 * Resolve any bill to its repeat interval {count, unit} — presets
 * map to their shortcut values, 'custom' reads the stored fields.
 * Returns null for 'once' and for a custom bill whose stored
 * interval is unusable (defensive: the API validates on write, so
 * this only guards hand-edited data).
 */
function intervalSpec(bill) {
  if (!bill) return null;
  switch (bill.frequency) {
    case 'weekly': return { count: 1, unit: 'weeks' };
    case 'biweekly': return { count: 2, unit: 'weeks' };
    case 'monthly': return { count: 1, unit: 'months' };
    case 'quarterly': return { count: 3, unit: 'months' };
    case 'annual': return { count: 1, unit: 'years' };
    case 'custom': {
      const count = Number(bill.interval_count);
      const unit = bill.interval_unit;
      return validInterval(count, unit) ? { count, unit } : null;
    }
    default: return null; // 'once' and anything unknown
  }
}

const FREQ_LABELS = {
  once: 'Once', weekly: 'Every week', biweekly: 'Every 2 weeks',
  monthly: 'Every month', quarterly: 'Every 3 months', annual: 'Yearly',
};
const UNIT_SINGULAR = { days: 'day', weeks: 'week', months: 'month', years: 'year' };

/** Plain-words name for a bill's repeat: the preset's own words, or
 *  "Every 8 months" for a custom interval ("Every month" when the
 *  count is 1 — never "Every 1 months"). */
function frequencyLabel(bill) {
  if (!bill) return '';
  if (bill.frequency !== 'custom') return FREQ_LABELS[bill.frequency] || bill.frequency;
  const spec = intervalSpec(bill);
  if (!spec) return 'Custom';
  if (spec.count === 1) return `Every ${UNIT_SINGULAR[spec.unit]}`;
  return `Every ${spec.count} ${spec.unit}`;
}

/**
 * Generate the occurrence dates of a bill/income series inside
 * [fromDate, toDate] (inclusive). Occurrences are generated FORWARD from
 * bill.anchor_date — nothing is produced before the anchor. Respects
 * bill.end_date (last allowed occurrence, inclusive). A bill that
 * exists counts — there is no on/off state (removed round 34).
 *
 * @param {{anchor_date:string, frequency:string, end_date:?string}} bill
 * @returns {string[]} ISO dates, ascending.
 */
function generateOccurrences(bill, fromDate, toDate) {
  if (!bill) return [];
  const anchor = bill.anchor_date;
  if (!anchor || !FREQUENCIES.includes(bill.frequency)) return [];
  const end = bill.end_date && bill.end_date < toDate ? bill.end_date : toDate;
  if (anchor > end) return [];

  /* Round 44 (archive): a filed-away bill keeps its past and
     produces nothing future. bill.archivedRanges lists the spans
     it was filed away for — {from: archive day, to: restore day}
     (to = null while still filed away). An occurrence ON the
     archive day is already future ("stops counting from today");
     an occurrence ON the restore day counts again ("resumes from
     the restore day forward"); the gap between stays uncounted
     forever. */
  const ranges = Array.isArray(bill.archivedRanges) ? bill.archivedRanges : [];
  const inGap = (iso) =>
    ranges.some((r) => r && iso >= r.from && (r.to == null || iso < r.to));

  const out = [];
  const push = (iso) => {
    if (iso >= fromDate && iso <= end && !inGap(iso)) out.push(iso);
  };

  if (bill.frequency === 'once') {
    push(anchor);
    return out;
  }

  const spec = intervalSpec(bill);
  if (!spec) return [];

  if (spec.unit === 'days' || spec.unit === 'weeks') {
    const step = spec.unit === 'days' ? spec.count : spec.count * 7;
    // First k with occurrence >= fromDate (occurrences still start at anchor).
    let k = 0;
    if (fromDate > anchor) k = Math.ceil(diffDays(anchor, fromDate) / step);
    /* Round 50 (audit B-M1): the safety cap counts occurrences
       generated FOR THIS CALL, starting at k — it used to be an
       absolute index from the anchor, so a day/week series anchored
       more than MAX_OCCURRENCES intervals ago silently produced
       nothing at all in a present-day window. */
    for (let i = k; i < k + MAX_OCCURRENCES; i++) {
      const iso = addDays(anchor, i * step);
      if (iso > end) break;
      push(iso);
    }
    return out;
  }

  // months / years — computed from the anchor each time so
  // day-of-month clamping never drifts (Jan 31 -> Feb 28 -> Mar 31),
  // at any interval: every 8 months clamps exactly like every 1.
  const stepMonths = spec.unit === 'months' ? spec.count : spec.count * 12;
  const anchorDay = parseISO(anchor).d;
  /* Round 50 (audit B-M1): start at the first step that can reach
     the window instead of stepping from the anchor — same cap
     problem as the day/week branch, at century scale. One step of
     slack covers day-of-month clamping at the window's edge;
     push() still filters anything before fromDate. */
  let k0 = 0;
  if (fromDate > anchor) {
    const a = parseISO(anchor);
    const f = parseISO(fromDate);
    const months = (f.y - a.y) * 12 + (f.mo - a.mo);
    k0 = Math.max(0, Math.floor(months / stepMonths) - 1);
  }
  for (let k = k0; k < k0 + MAX_OCCURRENCES; k++) {
    const iso = addMonthsClamped(anchor, k * stepMonths, anchorDay);
    if (iso > end) break;
    push(iso);
  }
  return out;
}

/**
 * The household's payday set: every occurrence date of every income
 * entry in [fromDate, toDate], sorted and de-duplicated. Payday-timed
 * bills (bills.payday_timing) land on one of these — the closest
 * (mode 1) or the one on or before their own date (mode 2).
 */
function paydayDates(bills, fromDate, toDate) {
  const set = new Set();
  for (const b of bills || []) {
    if (!b || b.kind !== 'income') continue;
    for (const d of generateOccurrences(b, fromDate, toDate)) set.add(d);
  }
  return [...set].sort();
}

/** One full interval of a bill's series, in days (generous for
 *  month/year steps) — how far past a window's edge the NEXT
 *  occurrence of the series can sit. */
function intervalSpanDays(spec) {
  if (!spec) return 0;
  return spec.unit === 'days' ? spec.count + 1
    : spec.unit === 'weeks' ? spec.count * 7 + 1
      : spec.unit === 'months' ? spec.count * 32 + 2
        : spec.count * 367 + 2;
}

/**
 * The payday set for judging occurrences around [fromDate, toDate]:
 * every payday inside the window, PLUS the nearest payday of each
 * income series just outside each edge. Round 50 (audit B-L1): a
 * plain window misses the floor payday of a sparse series — income
 * every 5 years whose previous payday is more than the window's
 * lookback before the walk start — so a mode-2 bill landed on its
 * own date instead of its payday, and mode 1 could pick a payday
 * on the wrong side. One extra occurrence per series per edge is
 * enough: floor and closest only ever need the nearest neighbour.
 */
function paydayWindow(bills, fromDate, toDate) {
  const set = new Set(paydayDates(bills, fromDate, toDate));
  for (const b of bills || []) {
    if (!b || b.kind !== 'income') continue;
    const spec = intervalSpec(b);
    if (!spec) {
      // A one-off income is a payday on its anchor day, in or out
      // of any window.
      if (b.anchor_date) set.add(b.anchor_date);
      continue;
    }
    const span = intervalSpanDays(spec);
    for (const d of generateOccurrences(b, addDays(fromDate, -span), fromDate)) set.add(d);
    for (const d of generateOccurrences(b, toDate, addDays(toDate, span))) set.add(d);
  }
  return [...set].sort();
}

/**
 * The payday closest to `date` in a sorted payday list. Ties go to
 * the EARLIER payday (an ascending scan keeps the first minimum).
 * Returns null when the household has no paydays at all.
 */
function closestPayday(date, paydays) {
  if (!paydays || paydays.length === 0) return null;
  let best = null;
  let bestDist = Infinity;
  for (const p of paydays) {
    const dist = Math.abs(diffDays(p, date));
    if (dist < bestDist) {
      bestDist = dist;
      best = p;
    }
  }
  return best;
}

/**
 * The payday ON OR BEFORE `date` in a sorted payday list — the
 * latest payday that is not after the date, i.e. the payday that
 * opens the pay period the date falls in (the "floor" rule; this
 * is how the Our Budget spreadsheet places its Flexible bills).
 * A date that IS a payday returns itself. Returns null when every
 * payday in the list is after the date (or the list is empty) —
 * the caller then leaves the occurrence on its own date.
 */
function paydayOnOrBefore(date, paydays) {
  if (!paydays || paydays.length === 0) return null;
  let best = null;
  for (const p of paydays) {
    if (p > date) break;
    best = p;
  }
  return best;
}

/** Round a money amount to cents. Applied at every step of the
 *  walk (each item, each day's balance), not just at display time,
 *  so a projected balance can never drift by fractions of a cent
 *  over a long window — the app and the spreadsheet agree to the
 *  penny because both round the same way at the same places. */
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
 *   frequency, anchor_date, end_date}.
 * @param {Array}  args.adhoc ad-hoc rows: {date, description, amount} where
 *   amount is SIGNED cash flow (positive = in, negative = out).
 * @param {Map}    [args.overrides] one-time occurrence changes, keyed
 *   `${billId}|${date}` -> {amount?, skipped?, movedTo?}: a changed amount
 *   replaces the series amount for that date only; a skipped occurrence
 *   is listed in `due` (flagged, so the UI can show it greyed) but counts
 *   for 0; a movedTo (round 45, "punt") lands that one occurrence on the
 *   given later date instead — flagged `punted`, with `puntedFrom` and
 *   `seriesDate` naming its own day — while the series itself, and its
 *   next occurrence, stay exactly where they were.
 * @param {Set}    [args.paidMarks] "mark as paid" marks, keyed
 *   `${billId}|${landingDate}` — the LANDING date (after any payday
 *   shift), since that is the day the person sees and pays. A marked
 *   occurrence still counts in the money (it was paid, after all);
 *   the flag only quiets the pay-it-myself alerts for it.
 * @param {Map}    [args.paidMarkDays] when each mark was made, keyed
 *   the same way -> the account-local ISO date the mark was placed.
 *   A paid occurrence whose key is present is stamped `paidOn` with
 *   that date (round 59: the panel's All paid list speaks about
 *   today — a bill paid today belongs in it even when its due day
 *   has passed; one paid on an earlier day does not). Marks without
 *   a readable stamp simply carry no `paidOn`.
 * @param {Array|Map} [args.checkpoints] "Match the bank" balance
 *   checkpoints (round 65): {date, balance, residue} rows (or a Map
 *   keyed by date). On a checkpoint date the day's ending balance
 *   is SET to the checkpoint balance — that day's flows are treated
 *   as already inside it and are not added — and every later day
 *   counts forward from it. Days before the checkpoint accumulate
 *   exactly as they always have. The row for a checkpoint date
 *   carries `checkpoint: {balance, residue}` so the day view can
 *   show the match. Absent (the default), nothing changes at all.
 *   Round 67: a checkpoint may also carry `adhocWatermark` (the
 *   highest ad-hoc id that existed when the match was applied —
 *   the adhoc table is AUTOINCREMENT, so ids are insertion order)
 *   and `adhocExcludeIds` (the match's own one-off ids). The
 *   checkpoint is a snapshot of the bank at match time, so an
 *   ad-hoc typed in AFTER the match cannot be inside its number:
 *   entries dated the checkpoint day with an id above the
 *   watermark (and not excluded) apply ON TOP of the checkpoint
 *   balance, and later days count forward from the topped-up
 *   figure. Bills and income on the day stay absorbed either
 *   way. A checkpoint with no watermark recorded keeps the
 *   round-65 behavior — everything on the day is absorbed.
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
function projectDaily({ startingBalance, startDate, days, bills = [], adhoc = [], overrides = null, paidMarks = null, paidMarkDays = null, checkpoints = null }) {
  if (!Number.isFinite(startingBalance)) throw new Error('startingBalance must be a number');
  if (!Number.isInteger(days) || days < 1) throw new Error('days must be a positive integer');
  const endDate = addDays(startDate, days - 1);

  // Occurrences per day.
  const dueByDate = new Map();
  const addDue = (date, item) => {
    if (!dueByDate.has(date)) dueByDate.set(date, []);
    dueByDate.get(date).push(item);
  };
  /* Payday timing (round 22): a bill flagged payday_timing lands on
     a payday — the occurrence dates of the household's income
     entries — instead of its own date. Two rules (round 35):
     payday_timing 1 = the CLOSEST payday; payday_timing 2 = the
     payday ON OR BEFORE its own date (the floor rule — the payday
     that opens its pay period, the way the Our Budget spreadsheet
     places Flexible bills). Under the floor rule a date that is
     itself a payday stays put, and a date earlier than every known
     payday has no floor and stays on its own date. The shift is
     computed here, where occurrences are born, so the road, the
     totals and "Coming up" all see the same day. Generation runs
     over a window widened by SHIFT_MARGIN on both sides (and
     paydays over twice that) so an occurrence just outside the
     window can shift in, and one inside can find its payday just
     outside. A one-time change (override) is keyed by the bill's
     OWN date and wins over the shift: an overridden or skipped
     occurrence stays on its own date. With no income entries there
     are no paydays and the flag changes nothing. */
  const SHIFT_MARGIN = 400;
  const anyTimed = bills.some((b) => b && b.payday_timing);
  const paydays = anyTimed
    ? paydayWindow(bills, addDays(startDate, -2 * SHIFT_MARGIN), addDays(endDate, 2 * SHIFT_MARGIN))
    : [];
  for (const bill of bills) {
    const timed = Boolean(bill.payday_timing) && paydays.length > 0;
    const genFrom = timed ? addDays(startDate, -SHIFT_MARGIN) : startDate;
    const genTo = timed ? addDays(endDate, SHIFT_MARGIN) : endDate;
    for (const rawDate of generateOccurrences(bill, genFrom, genTo)) {
      const ov = overrides ? overrides.get(`${bill.id}|${rawDate}`) : undefined;
      let date = rawDate;
      let shifted = false;
      let punted = false;
      if (ov && ov.movedTo) {
        /* Round 45 (punt): this one occurrence moves to the
           override's date. Like every override it is keyed by the
           bill's OWN date and wins over the payday shift; the
           series and its next occurrence do not move. Paid marks
           key by the landing date, so the mark for the new day is
           the one that applies — the base below reads `date`,
           which is the punted day now. */
        date = ov.movedTo;
        punted = true;
      } else if (!ov && timed) {
        const p = bill.payday_timing === 2
          ? paydayOnOrBefore(rawDate, paydays)
          : closestPayday(rawDate, paydays);
        if (p && p !== rawDate) {
          date = p;
          shifted = true;
        }
      }
      if (date < startDate || date > endDate) continue;
      const paidKey = `${bill.id}|${date}`;
      const isPaid = Boolean(paidMarks && paidMarks.has(paidKey));
      const base = {
        name: bill.name, kind: bill.kind, billId: bill.id,
        paySelf: Boolean(bill.pay_self),
        ...(shifted ? { paydayShifted: true, seriesDate: rawDate } : {}),
        ...(punted ? { punted: true, puntedFrom: rawDate, seriesDate: rawDate } : {}),
        ...(isPaid ? { paid: true } : {}),
        ...(isPaid && paidMarkDays && paidMarkDays.has(paidKey) ? { paidOn: paidMarkDays.get(paidKey) } : {}),
      };
      if (ov && ov.skipped) {
        addDue(date, {
          ...base, amount: round2(bill.amount),
          skipped: true, seriesAmount: round2(bill.amount),
        });
      } else if (ov && ov.amount !== null && ov.amount !== undefined) {
        addDue(date, {
          ...base, amount: round2(ov.amount),
          overridden: true, seriesAmount: round2(bill.amount),
        });
      } else {
        addDue(date, { ...base, amount: round2(bill.amount) });
      }
    }
  }

  // Ad-hoc net per day (signed: positive in, negative out), plus
  // the entries themselves by day — a checkpoint day needs them
  // one by one (round 67: only the ones typed in after the match
  // ride on top of the checkpoint; see the walk below).
  const adhocByDate = new Map();
  const adhocEntriesByDate = new Map();
  for (const entry of adhoc) {
    if (entry.date < startDate || entry.date > endDate) continue;
    adhocByDate.set(entry.date, (adhocByDate.get(entry.date) || 0) + entry.amount);
    if (!adhocEntriesByDate.has(entry.date)) adhocEntriesByDate.set(entry.date, []);
    adhocEntriesByDate.get(entry.date).push({ id: entry.id ?? null, amount: entry.amount });
    addDue(entry.date, {
      name: entry.description,
      amount: round2(entry.amount),
      kind: 'adhoc',
      adhocId: entry.id ?? null,
    });
  }

  /* Round 65 (Match the bank): checkpoints by date. A checkpoint
     is the bank's own number for its day, so the walk takes it as
     the day's ending balance outright — the day's flows (listed in
     `due` as always) are already inside it and are NOT added.
     Round 67: the watermark fields ride along internally; the
     row still stamps only {balance, residue} for the day view. */
  const cpByDate = new Map();
  if (checkpoints) {
    const list = checkpoints instanceof Map
      ? [...checkpoints.entries()].map(([date, v]) => ({ date, ...(v || {}) }))
      : checkpoints;
    for (const cp of list) {
      if (cp && cp.date && Number.isFinite(cp.balance)) {
        cpByDate.set(cp.date, {
          balance: round2(cp.balance),
          residue: round2(cp.residue ?? 0),
          adhocWatermark: Number.isFinite(cp.adhocWatermark) ? cp.adhocWatermark : undefined,
          adhocExcludeIds: cp.adhocExcludeIds ? new Set(cp.adhocExcludeIds) : null,
        });
      }
    }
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
    const cp = cpByDate.get(date);
    if (cp) {
      /* Set, not added to — see the note above. Round 67: plus
         the day's ad-hocs that were typed in AFTER the match
         (id above the watermark, and not one of the match's own
         one-offs). Those are not inside the bank's snapshot, so
         they land on top of it — "it should start with the bank
         as the basis, but ad hoc should still come out" — and
         because the walk is sequential, every later day counts
         forward from the topped-up balance on its own. An entry
         with no id cannot prove it came after the match, so it
         stays inside the snapshot. */
      let onTop = 0;
      if (cp.adhocWatermark !== undefined) {
        for (const e of adhocEntriesByDate.get(date) || []) {
          if (e.id === null || e.id <= cp.adhocWatermark) continue;
          if (cp.adhocExcludeIds && cp.adhocExcludeIds.has(e.id)) continue;
          onTop += e.amount;
        }
      }
      balance = round2(cp.balance + onTop);
    } else {
      balance = round2(balance + incomeIn - billsOut + adhocNet);
    }
    rows.push({
      date,
      incomeIn: round2(incomeIn),
      billsOut: round2(billsOut),
      adhocNet,
      balance,
      due,
      ...(cp ? { checkpoint: { balance: cp.balance, residue: cp.residue } } : {}),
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

/** Is `tz` a timezone name this runtime understands? */
function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Today's date as an ISO string in a named timezone (round 50,
 * audit B-H3). The server used to key everything off UTC "today"
 * while the client keys off the phone's local day, so for a New
 * York user the server was a day ahead from 7 PM on: due-day
 * pushes fired the evening before, archive/restore took effect on
 * the wrong day, and balanceToday named a different day than the
 * app showed. Each account now carries its own timezone (reported
 * by the client, users.timezone); anything without a valid one
 * falls back to UTC, exactly as before.
 */
function todayISOInZone(timeZone, now = new Date()) {
  return dateISOInZone(timeZone, now);
}

/**
 * The calendar date of an arbitrary instant in a named zone
 * (round 59). todayISOInZone is this for "now"; the paid-mark
 * stamps need it for a mark's created_at — a mark placed at
 * 11 PM New York time belongs to that New York day, whatever
 * the UTC clock said. An unusable zone falls back to the UTC
 * date, exactly as todayISOInZone always has.
 */
function dateISOInZone(timeZone, instant) {
  if (!isValidTimeZone(timeZone)) return todayISO(instant);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(instant);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

module.exports = {
  generateOccurrences,
  paydayDates,
  paydayWindow,
  closestPayday,
  paydayOnOrBefore,
  projectDaily,
  addDays,
  diffDays,
  addMonthsClamped,
  todayISO,
  todayISOInZone,
  dateISOInZone,
  isValidTimeZone,
  FREQUENCIES,
  INTERVAL_UNITS,
  INTERVAL_CAPS,
  validInterval,
  intervalSpec,
  frequencyLabel,
};
