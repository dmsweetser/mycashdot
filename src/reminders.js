'use strict';

/**
 * "I pay it myself" reminders (round 22).
 *
 * Some bills come out on their own; some the person has to actually
 * pay. A bill flagged pay_self gets ONE email per occurrence, to the
 * household OWNER (v1 choice — buddies don't get reminder mail), on
 * the day itself or the day before, per the bill's
 * reminder_days_before. The due date is the occurrence's LANDING
 * date: a payday-timed bill is reminded about the payday it lands
 * on, and a skipped "just this once" occurrence is never reminded
 * about. Every send is recorded in reminder_sends keyed by
 * (bill, landing date), so restarts and redeploys can re-run the
 * check freely — it can never send the same reminder twice.
 *
 * Guests are skipped entirely: a demo account has no real inbox.
 *
 * The check runs hourly from server.js start() and once shortly
 * after boot. It is deliberately boring: read bills, work out which
 * occurrences are due for a reminder TODAY, send, record.
 */

const { getDb } = require('./db');
const engine = require('./engine');
const mailer = require('./mailer');

// Wide enough that a shifted occurrence's raw date (or its closest
// payday) is always inside the net, however the series is anchored.
const MARGIN_DAYS = 400;

async function runReminderCheck({ today = engine.todayISO(), sendMail = mailer.sendReminderEmail } = {}) {
  const db = getDb();
  const owners = db.prepare('SELECT * FROM users WHERE is_guest = 0').all();
  let sent = 0;

  for (const owner of owners) {
    const bills = db.prepare('SELECT * FROM bills WHERE user_id = ?').all(owner.id);
    const selfPaid = bills.filter((b) => b.pay_self && b.active !== 0 && b.active !== false);
    if (selfPaid.length === 0) continue;

    const paydays = engine.paydayDates(
      bills,
      engine.addDays(today, -2 * MARGIN_DAYS),
      engine.addDays(today, 2 * MARGIN_DAYS)
    );
    const overrides = new Map(
      db
        .prepare('SELECT * FROM bill_overrides WHERE user_id = ?')
        .all(owner.id)
        .map((o) => [`${o.bill_id}|${o.date}`, { amount: o.amount, skipped: o.skipped === 1 }])
    );
    const alreadySent = db
      .prepare('SELECT bill_id, occurrence_date FROM reminder_sends WHERE user_id = ?')
      .all(owner.id);
    const sentKeys = new Set(alreadySent.map((r) => `${r.bill_id}|${r.occurrence_date}`));

    for (const bill of selfPaid) {
      const daysBefore = bill.reminder_days_before === 1 ? 1 : 0;
      // The landing date this bill is reminded about TODAY.
      const target = engine.addDays(today, daysBefore);
      const rawDates = engine.generateOccurrences(
        bill,
        engine.addDays(target, -MARGIN_DAYS),
        engine.addDays(target, MARGIN_DAYS)
      );
      for (const rawDate of rawDates) {
        const ov = overrides.get(`${bill.id}|${rawDate}`);
        if (ov && ov.skipped) continue; // a skipped once is never reminded
        let due = rawDate;
        if (!ov && bill.payday_timing && paydays.length > 0) {
          due = engine.closestPayday(rawDate, paydays) || rawDate;
        }
        if (due !== target) continue;
        const key = `${bill.id}|${due}`;
        if (sentKeys.has(key)) continue;
        const amount = ov && ov.amount !== null && ov.amount !== undefined ? ov.amount : bill.amount;
        await sendMail(owner.email, { name: bill.name, amount, dueDate: due, daysBefore });
        db.prepare('INSERT INTO reminder_sends (bill_id, user_id, occurrence_date) VALUES (?, ?, ?)')
          .run(bill.id, owner.id, due);
        sentKeys.add(key);
        sent += 1;
      }
    }
  }
  return sent;
}

module.exports = { runReminderCheck };
