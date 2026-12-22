'use strict';

/**
 * One-click Excel export — a WORKING sheet, not a data dump.
 *
 * Daniel's ask: "export all your data in one click as an Excel — it
 * should export as a working sheet like our budget is today." So the
 * workbook mirrors Our Budget:
 *
 *   Summary          the headline numbers; the Daily Flow's opening
 *                    balance and start date live here as typed values
 *                    (the cells the formulas point at), plus low-point
 *                    and balance-today formulas reading the Daily Flow.
 *   Bills            one row per bill/income: name, in or out, amount,
 *                    how often (words), first date, end date, category,
 *                    and the frequency key the formulas read. (No on/off
 *                    column: a bill that exists counts — round 34.)
 *   One-time entries the ad-hoc rows: date, description, signed amount.
 *   One-time changes only when the household has "just this once"
 *                    changes: each change's new amount (blank = the
 *                    day is skipped) and, for a punt (round 45), its
 *                    new date — the day leaves its old date in the
 *                    Daily Flow and lands on the new one — with
 *                    formula columns that look the bill's kind and
 *                    usual amount up from Bills — so editing the
 *                    bill still flows through.
 *   Daily Flow       one row per day across the same two-year-each-way
 *                    window the app shows. Date, Money in, Money out,
 *                    One-time, Balance — every money cell a FORMULA:
 *                    the in/out columns SUMPRODUCT the Bills tab with
 *                    an occurrence test per frequency (weekly/biweekly
 *                    by day-count modulo; monthly/quarterly/annual by
 *                    calendar-month distance plus the engine's
 *                    clamped day-of-month rule; custom repeats —
 *                    round 44 — by the same two tests driven by the
 *                    row's own repeat count/unit columns), the one-time column
 *                    SUMIFs the entries tab, the changes adjustment is
 *                    folded into in/out, and the balance runs from the
 *                    Summary's opening balance. Change a bill amount
 *                    or an entry in the sheet and the days ahead
 *                    recalculate, exactly like Our Budget.
 *
 * Days before the window are folded into the opening balance (a typed
 * number the app computed by walking from the account's true start),
 * the same way Our Budget anchors at a known balance.
 *
 * Dates are written as UTC-noon Date objects so every date cell in
 * the book shares one serial convention (comparisons and DAY/MONTH
 * arithmetic in the formulas then behave identically in Excel and
 * LibreOffice).
 */

const ExcelJS = require('exceljs');
const engine = require('./engine');

const WINDOW_DAYS = 730; // the app's road cap: two years either side of today
const DATE_FMT = 'yyyy-mm-dd';
const MONEY_FMT = '#,##0.00';

/** An ISO day as a UTC-noon Date — the workbook's one date
 *  convention (see the module header for why noon). */
function noonDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12));
}

/** The header-row look shared by every tab: bold on pale blue. */
function styleHeader(row) {
  row.font = { bold: true };
  row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEAF2FD' } };
}

/**
 * Build the workbook buffer for one household.
 * @param {object} args
 * @param {Array}  args.bills    bill rows (DB shape)
 * @param {Array}  args.adhoc    ad-hoc rows (DB shape)
 * @param {Array}  args.overrides override rows joined with bill info:
 *   { bill_id, date, amount (null when skipped), skipped,
 *     moved_to (round 45 punt: the new landing date, else null),
 *     billName, billKind }
 * @param {object} args.start    { source, startingBalance, startDate }
 * @returns {Promise<Buffer>} the .xlsx file
 */
async function buildExportWorkbook({ bills, adhoc, overrides, start, today = engine.todayISO() }) {
  // `today` is the household owner's local day when the route
  // passes it (round 50, B-H3); the export window is figured from it.
  const winStart = engine.addDays(today, -WINDOW_DAYS);
  const winEnd = engine.addDays(today, WINDOW_DAYS);
  const sheetStart = start.startDate > winStart ? start.startDate : winStart;

  // Walk from the account's true start so the opening balance at the
  // window's edge is the honest running balance.
  const totalDays = engine.diffDays(start.startDate, winEnd) + 1;
  const overrideMap = new Map(
    overrides.map((o) => [`${o.bill_id}|${o.date}`, { amount: o.amount, skipped: o.skipped === 1 || o.skipped === true, movedTo: o.moved_to ?? null }])
  );
  const { rows } = engine.projectDaily({
    startingBalance: start.startingBalance,
    startDate: start.startDate,
    days: totalDays,
    bills,
    adhoc,
    overrides: overrideMap,
  });
  const startIdx = engine.diffDays(start.startDate, sheetStart);
  const openingBalance = startIdx > 0 ? rows[startIdx - 1].balance : start.startingBalance;
  const dayCount = engine.diffDays(sheetStart, winEnd) + 1;

  const wb = new ExcelJS.Workbook();
  wb.creator = 'MyCashDot';
  wb.created = new Date();

  /* ------------------------------ Summary ------------------------------ */
  const sum = wb.addWorksheet('Summary');
  sum.columns = [{ width: 34 }, { width: 22 }, { width: 72 }];
  sum.getCell('A1').value = 'MyCashDot — your money, as a working sheet';
  sum.getCell('A1').font = { bold: true, size: 14 };
  const put = (row, label, value, fmt) => {
    sum.getCell(`A${row}`).value = label;
    const c = sum.getCell(`B${row}`);
    c.value = value;
    if (fmt) c.numFmt = fmt;
    return c;
  };
  // Fixed addresses — the Daily Flow formulas point at B3 and B4.
  put(3, 'This sheet starts on', noonDate(sheetStart), DATE_FMT);
  put(4, 'Balance at the start of that day', openingBalance, MONEY_FMT);
  put(5, 'Made on', noonDate(today), DATE_FMT);
  put(6, 'Your starting balance in the app', start.startingBalance, MONEY_FMT);
  sum.getCell('A7').value = '…true from';
  sum.getCell('B7').value = noonDate(start.startDate);
  sum.getCell('B7').numFmt = DATE_FMT;
  const lastFlow = dayCount + 1; // Daily Flow data ends at this row
  put(8, 'Balance today', { formula: `IFERROR(INDEX('Daily Flow'!$E$2:$E$${lastFlow},MATCH($B$5,'Daily Flow'!$A$2:$A$${lastFlow},0)),"not in this sheet")` }, MONEY_FMT);
  put(9, 'Lowest balance in this sheet', { formula: `MIN('Daily Flow'!$E$2:$E$${lastFlow})` }, MONEY_FMT);
  put(10, '…on', { formula: `INDEX('Daily Flow'!$A$2:$A$${lastFlow},MATCH($B$9,'Daily Flow'!$E$2:$E$${lastFlow},0))` }, DATE_FMT);
  const notes = [
    'How this sheet works',
    'Change an amount on the Bills tab, or an entry on the One-time entries tab, and the Daily Flow works itself out again — its money columns are formulas, not typed numbers.',
    `Days before ${sheetStart} are folded into the starting balance above (the app added them up from your true start), the same way a budget anchors at a known balance.`,
    'Money in the Bills tab is typed as a plain amount with an "In" or "Out" beside it; on the One-time entries tab the amount is signed — plus is money in, minus is money out — just like in the app.',
  ];
  // Round 22: payday-timed bills land on a payday in the app
  // (round 35 added the "payday before" floor rule). The sheet's
  // Daily Flow formulas model each bill on its own dates and do
  // NOT move them — say so on the Summary rather than let the two
  // quietly disagree.
  if (bills.some((b) => b.payday_timing)) {
    notes.push('One difference from the app: bills marked "Payday" or "Payday before" in the "Lands on" column land on a payday in the app. In this sheet, the Daily Flow keeps them on their own dates — the sheet does not move them.');
  }
  // Round 44 (archive): a still-filed-away bill reconciles exactly
  // (the Daily Flow stops it at its "Filed away on" date). A bill
  // that was filed away and later brought back has an uncounted
  // gap in the app that a sheet formula cannot express — disclose
  // it the same way as the payday note above.
  if (bills.some((b) => (b.archivedRanges || []).some((r) => r.to))) {
    notes.push('One difference from the app: a bill that was filed away and later brought back keeps its filed-away days uncounted in the app. In this sheet, those days count again — only a bill still filed away is stopped, at its "Filed away on" date.');
  }
  notes.forEach((line, i) => {
    const c = sum.getCell(`A${12 + i}`);
    c.value = line;
    if (i === 0) c.font = { bold: true };
  });

  /* ------------------------------- Bills ------------------------------- */
  const bs = wb.addWorksheet('Bills');
  bs.columns = [
    { width: 10 }, // A ID
    { width: 30 }, // B name
    { width: 10 }, // C in or out
    { width: 13 }, // D amount
    { width: 15 }, // E how often (words)
    { width: 13 }, // F first date
    { width: 13 }, // G end date
    { width: 18 }, // H category
    { width: 11 }, // I frequency key
    { width: 13 }, // J lands on
    { width: 15 }, // K who pays
    { width: 13 }, // L repeat count (custom rows; presets show their equivalent)
    { width: 13 }, // M repeat unit
    { width: 13 }, // N filed away on (blank while active)
  ];
  const bHead = bs.addRow(['ID', 'Bill', 'In or out', 'Amount', 'How often', 'First date', 'End date', 'Category', 'Key', 'Lands on', 'Who pays', 'Every (number)', 'Every (unit)', 'Filed away on']);
  styleHeader(bHead);
  for (const b of bills) {
    // Round 44: the label tells the truth for custom bills too
    // ("Every 8 months"), and the row carries its repeat count/unit
    // (presets carry their equivalent — every 3 months for
    // quarterly — so the Daily Flow's custom tests always find a
    // number; 'once' rows carry none and never repeat).
    const spec = engine.intervalSpec(b);
    const r = bs.addRow([
      b.id,
      b.name,
      b.kind === 'income' ? 'In' : 'Out',
      b.amount,
      // Round 50 (audit B-N1): the engine's label is the only one —
      // a local duplicate table used to sit here as a fallback that
      // could only ever shadow it.
      engine.frequencyLabel(b) || b.frequency,
      noonDate(b.anchor_date),
      b.end_date ? noonDate(b.end_date) : null,
      b.category || null,
      b.frequency,
      b.payday_timing === 2 ? 'Payday before' : b.payday_timing ? 'Payday' : 'Its own date',
      b.pay_self ? 'You pay it' : 'Comes out on its own',
      spec ? spec.count : null,
      spec ? spec.unit : null,
      b.archived_at ? noonDate(b.archived_at) : null,
    ]);
    r.getCell(4).numFmt = MONEY_FMT;
    r.getCell(6).numFmt = DATE_FMT;
    r.getCell(7).numFmt = DATE_FMT;
    r.getCell(14).numFmt = DATE_FMT;
  }
  bs.views = [{ state: 'frozen', ySplit: 1 }];
  const nb = bills.length + 1; // last Bills data row

  /* -------------------------- One-time entries -------------------------- */
  const as = wb.addWorksheet('One-time entries');
  as.columns = [{ width: 13 }, { width: 36 }, { width: 13 }, { width: 30 }];
  const aHead = as.addRow(['Date', 'What it was', 'Amount', 'Note']);
  styleHeader(aHead);
  const sortedAdhoc = [...adhoc].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.id - y.id));
  for (const a of sortedAdhoc) {
    const r = as.addRow([noonDate(a.date), a.description, a.amount, a.note || null]);
    r.getCell(1).numFmt = DATE_FMT;
    r.getCell(3).numFmt = MONEY_FMT;
  }
  as.views = [{ state: 'frozen', ySplit: 1 }];
  const na = sortedAdhoc.length + 1;

  /* -------------------------- One-time changes -------------------------- */
  let nc = 1;
  if (overrides.length) {
    const cs = wb.addWorksheet('One-time changes');
    cs.columns = [{ width: 10 }, { width: 30 }, { width: 13 }, { width: 14 }, { width: 10 }, { width: 14 }, { width: 13 }];
    const cHead = cs.addRow(['Bill ID', 'Bill', 'Date', 'New amount', 'In or out', 'Usual amount', 'New date']);
    styleHeader(cHead);
    const sorted = [...overrides].sort((x, y) => (x.date < y.date ? -1 : 1));
    sorted.forEach((o, i) => {
      const rn = i + 2; // this row's number — the lookup formulas point at it
      const r = cs.addRow([
        o.bill_id,
        o.billName,
        noonDate(o.date),
        o.skipped === 1 || o.skipped === true ? null : o.amount,
        { formula: `IFERROR(INDEX(Bills!$C:$C,MATCH($A${rn},Bills!$A:$A,0)),"")` },
        { formula: `IFERROR(INDEX(Bills!$D:$D,MATCH($A${rn},Bills!$A:$A,0)),0)` },
        // Round 45 (punt): the day this one occurrence moved TO.
        // Blank for every other kind of change.
        o.moved_to ? noonDate(o.moved_to) : null,
      ]);
      r.getCell(3).numFmt = DATE_FMT;
      r.getCell(4).numFmt = MONEY_FMT;
      r.getCell(6).numFmt = MONEY_FMT;
      r.getCell(7).numFmt = DATE_FMT;
    });
    cs.getCell(`A${sorted.length + 3}`).value = 'A blank "New amount" means that one day is skipped. A "New date" means that one day was punted: it leaves its old date and lands on the new one, at its new amount if it has one, else its usual amount. "In or out" and "Usual amount" are formulas that look the bill up on the Bills tab — edit the bill there and these follow.';
    cs.views = [{ state: 'frozen', ySplit: 1 }];
    nc = sorted.length + 1;
  }

  /* ----------------------------- Daily Flow ----------------------------- */
  const df = wb.addWorksheet('Daily Flow');
  df.columns = [{ width: 13 }, { width: 13 }, { width: 13 }, { width: 13 }, { width: 15 }];
  const dHead = df.addRow(['Date', 'Money in', 'Money out', 'One-time', 'Balance']);
  styleHeader(dHead);
  df.views = [{ state: 'frozen', ySplit: 1 }];

  // The occurrence test, as one array expression over the Bills rows:
  // a bill happens on day $A{r} when the frequency says so. Monthly-
  // family frequencies land on the anchor's day-of-month, clamped to
  // the month's length — the engine's rule, spelled in formulas.
  const clampedDay = (r) =>
    `DAY($A${r})=IF(DAY(Bills!$F$2:$F$${nb})>DAY(EOMONTH($A${r},0)),DAY(EOMONTH($A${r},0)),DAY(Bills!$F$2:$F$${nb}))`;
  const monthDist = (r) =>
    `(YEAR($A${r})-YEAR(Bills!$F$2:$F$${nb}))*12+MONTH($A${r})-MONTH(Bills!$F$2:$F$${nb})`;
  // Round 44: custom repeats read the row's own count (column L),
  // guarded so a blank count ('once' rows) divides by 1 instead of
  // erroring the whole array — those rows fail the "custom" test
  // anyway. Days/weeks are day-count modulo; months/years are
  // calendar-month distance plus the same clamped day rule.
  const everyN = (r) => `IF(Bills!$L$2:$L$${nb}="",1,Bills!$L$2:$L$${nb})`;
  const occurrence = (r) => `((Bills!$I$2:$I$${nb}="once")*($A${r}=Bills!$F$2:$F$${nb})` +
    `+(Bills!$I$2:$I$${nb}="weekly")*(MOD($A${r}-Bills!$F$2:$F$${nb},7)=0)` +
    `+(Bills!$I$2:$I$${nb}="biweekly")*(MOD($A${r}-Bills!$F$2:$F$${nb},14)=0)` +
    `+(Bills!$I$2:$I$${nb}="monthly")*(${clampedDay(r)})` +
    `+(Bills!$I$2:$I$${nb}="quarterly")*(MOD(${monthDist(r)},3)=0)*(${clampedDay(r)})` +
    `+(Bills!$I$2:$I$${nb}="annual")*(MOD(${monthDist(r)},12)=0)*(${clampedDay(r)})` +
    `+(Bills!$I$2:$I$${nb}="custom")*(Bills!$M$2:$M$${nb}="days")*(MOD($A${r}-Bills!$F$2:$F$${nb},${everyN(r)})=0)` +
    `+(Bills!$I$2:$I$${nb}="custom")*(Bills!$M$2:$M$${nb}="weeks")*(MOD($A${r}-Bills!$F$2:$F$${nb},7*(${everyN(r)}))=0)` +
    `+(Bills!$I$2:$I$${nb}="custom")*(Bills!$M$2:$M$${nb}="months")*(MOD(${monthDist(r)},${everyN(r)})=0)*(${clampedDay(r)})` +
    `+(Bills!$I$2:$I$${nb}="custom")*(Bills!$M$2:$M$${nb}="years")*(MOD(${monthDist(r)},12*(${everyN(r)}))=0)*(${clampedDay(r)}))`;
  // Round 44 (archive): a filed-away bill stops at its filed-away
  // day — occurrences before it count, on/after it don't, exactly
  // the app's rule for a bill still in the archive (column N). A
  // bill that was filed away and later brought back has a gap the
  // sheet cannot express; the Summary note says so.
  const seriesSum = (r, kind) => bills.length === 0 ? '0' :
    `SUMPRODUCT((Bills!$C$2:$C$${nb}="${kind}")*($A${r}>=Bills!$F$2:$F$${nb})*((Bills!$G$2:$G$${nb}="")+($A${r}<=Bills!$G$2:$G$${nb}))*((Bills!$N$2:$N$${nb}="")+($A${r}<Bills!$N$2:$N$${nb}))*${occurrence(r)}*Bills!$D$2:$D$${nb})`;
  /* The changes adjustment, per day and kind. On a change's own
     date (column C): (new amount, or 0 when blank) − usual amount —
     except a PUNTED change (column G, its new date, is filled), which
     contributes a flat −usual there: the day simply doesn't happen.
     On a punt's new date: + its amount — the new amount when it has
     one, else the usual amount. The two terms together move the
     money exactly the way the app does. */
  const changeAdj = (r, kind) => overrides.length === 0 ? '0' :
    `SUMPRODUCT(('One-time changes'!$C$2:$C$${nc}=$A${r})*('One-time changes'!$E$2:$E$${nc}="${kind}")*(IF('One-time changes'!$G$2:$G$${nc}="",IF('One-time changes'!$D$2:$D$${nc}="",0,'One-time changes'!$D$2:$D$${nc}),0)-'One-time changes'!$F$2:$F$${nc}))` +
    `+SUMPRODUCT(('One-time changes'!$G$2:$G$${nc}=$A${r})*('One-time changes'!$E$2:$E$${nc}="${kind}")*IF('One-time changes'!$D$2:$D$${nc}="",'One-time changes'!$F$2:$F$${nc},'One-time changes'!$D$2:$D$${nc}))`;

  for (let i = 0; i < dayCount; i++) {
    const r = i + 2;
    const row = df.addRow([]);
    const dateCell = row.getCell(1);
    if (i === 0) dateCell.value = { formula: 'Summary!$B$3' };
    else dateCell.value = { formula: `$A${r - 1}+1` };
    dateCell.numFmt = DATE_FMT;
    row.getCell(2).value = { formula: `${seriesSum(r, 'In')}+${changeAdj(r, 'In')}` };
    row.getCell(3).value = { formula: `${seriesSum(r, 'Out')}+${changeAdj(r, 'Out')}` };
    row.getCell(4).value = sortedAdhoc.length === 0
      ? 0
      : { formula: `SUMIF('One-time entries'!$A$2:$A$${na},$A${r},'One-time entries'!$C$2:$C$${na})` };
    row.getCell(5).value = i === 0
      ? { formula: `Summary!$B$4+B${r}-C${r}+D${r}` }
      : { formula: `$E${r - 1}+B${r}-C${r}+D${r}` };
    for (const c of [2, 3, 4, 5]) row.getCell(c).numFmt = MONEY_FMT;
  }

  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

module.exports = { buildExportWorkbook };
