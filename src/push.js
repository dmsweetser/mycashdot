'use strict';

/* ==================================================================
 * MyCashDot — phone alerts (Web Push), round 23.
 *
 * The dot's wow face, delivered to a phone. When a bill the person
 * pays themself comes within a week of its due day, their phone
 * gets one alert ("Coming up: you pay …"); on the day itself, if
 * it is still not marked paid, one more ("Today: you pay …").
 * Each alert is recorded in push_sends before/after sending so a
 * restart or redeploy never sends the same one twice.
 *
 * Alerts go to the household OWNER's devices only (v1) — a buddy
 * who can change things still pays nothing themself here.
 *
 * VAPID keys live in the environment (generated on the server, the
 * private key never in the repo). The PUBLIC key is safe to show
 * the browser — /api/config carries it. In MOCK_MODE nothing is
 * sent to a real push service: the alert lands in the mock outbox
 * instead, where tests and the try-out page can see it.
 * ================================================================== */

const webpush = require('web-push');
const { getDb } = require('./db');
const engine = require('./engine');
const { mockMode } = require('./mock');
const { todayBalance } = require('./projection');

const WINDOW_DAYS = 7;

function vapidPublicKey() {
  return process.env.VAPID_PUBLIC_KEY || null;
}

function pushConfigured() {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

function ensureConfigured() {
  if (!pushConfigured()) return false;
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'https://mycashdot.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
  return true;
}

/* ------------------------- subscriptions ------------------------- */

function saveSubscription(userId, sub) {
  getDb()
    .prepare(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id,
         p256dh = excluded.p256dh, auth = excluded.auth`
    )
    .run(userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth);
}

function removeSubscription(userId, endpoint) {
  getDb().prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(userId, endpoint);
}

function subscriptionsFor(userId) {
  return getDb().prepare('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?').all(userId);
}

/* ---------------------------- sending ---------------------------- */

async function sendPushToUser(userId, { title, body }) {
  const db = getDb();
  if (mockMode()) {
    const user = db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
    db.prepare('INSERT INTO mock_outbox (email, code) VALUES (?, ?)')
      .run(user ? user.email : `user ${userId}`, `${title}: ${body}`);
    return { mocked: true };
  }
  if (!ensureConfigured()) return { skipped: 'not_configured' };
  let sent = 0;
  for (const sub of subscriptionsFor(userId)) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify({ title, body })
      );
      sent++;
    } catch (err) {
      // 404/410: the device uninstalled or the subscription died —
      // forget it so we stop trying. Anything else: try again next run.
      if (err && (err.statusCode === 404 || err.statusCode === 410)) {
        db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id);
      }
    }
  }
  return { sent };
}

/* -------------------------- alert check -------------------------- */

function money(n) {
  const v = Math.abs(Number(n) || 0);
  const s = v.toLocaleString('en-US', {
    minimumFractionDigits: Number.isInteger(v) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `$${s}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function shortDate(isoDate) {
  const [, m, d] = isoDate.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}`;
}

/**
 * One pass of the alert check. For every non-guest owner, find
 * pay-it-myself occurrences landing from today through 7 days out
 * (payday shift applied, one-time skips honored, paid marks
 * excluded) and send the alert each is owed:
 *   - landing today  -> the 'due' alert
 *   - landing later  -> the 'window' alert (the first pass that
 *     sees it inside the week sends it — that IS the day it
 *     enters the window, and a bill created already inside the
 *     week gets its heads-up right away too)
 * Sends are recorded in push_sends, so passes are idempotent.
 * @returns {{sent: number}}
 */
async function runPushAlertCheck({ today = engine.todayISO(), sendPush = sendPushToUser } = {}) {
  const db = getDb();
  let sent = 0;
  const horizon = engine.addDays(today, WINDOW_DAYS);
  const rawFrom = engine.addDays(today, -400);
  const rawTo = engine.addDays(today, WINDOW_DAYS + 400);
  const owners = db.prepare('SELECT id FROM users WHERE is_guest = 0').all();

  for (const { id: ownerId } of owners) {
    const selfPaid = db
      .prepare("SELECT * FROM bills WHERE user_id = ? AND pay_self = 1 AND kind = 'bill'")
      .all(ownerId);
    if (!selfPaid.length) continue;
    const allBills = db.prepare('SELECT * FROM bills WHERE user_id = ?').all(ownerId);
    const paydays = engine.paydayDates(allBills, engine.addDays(today, -800), engine.addDays(today, 800));
    const overrides = new Map(
      db.prepare('SELECT bill_id, date, skipped FROM bill_overrides WHERE user_id = ?')
        .all(ownerId)
        .map((o) => [`${o.bill_id}|${o.date}`, o])
    );
    const paid = new Set(
      db.prepare('SELECT bill_id, occurrence_date FROM paid_marks WHERE user_id = ?')
        .all(ownerId)
        .map((r) => `${r.bill_id}|${r.occurrence_date}`)
    );

    for (const bill of selfPaid) {
      const seen = new Set();
      for (const raw of engine.generateOccurrences(bill, rawFrom, rawTo)) {
        let landing = raw;
        if (bill.payday_timing === 2 && paydays.length) landing = engine.paydayOnOrBefore(raw, paydays) || raw;
        else if (bill.payday_timing && paydays.length) landing = engine.closestPayday(raw, paydays);
        if (landing < today || landing > horizon || seen.has(landing)) continue;
        seen.add(landing);
        const ov = overrides.get(`${bill.id}|${raw}`);
        if (ov && ov.skipped) continue;
        if (paid.has(`${bill.id}|${landing}`)) continue;

        const kind = landing === today ? 'due' : 'window';
        const already = db
          .prepare('SELECT 1 FROM push_sends WHERE bill_id = ? AND occurrence_date = ? AND kind = ?')
          .get(bill.id, landing, kind);
        if (already) continue;
        const body = kind === 'due'
          ? `Today: you pay ${bill.name} — ${money(bill.amount)}`
          : `Coming up: you pay ${bill.name} — ${money(bill.amount)} on ${shortDate(landing)}`;
        await sendPush(ownerId, { title: 'MyCashDot', body });
        db.prepare('INSERT INTO push_sends (bill_id, user_id, occurrence_date, kind) VALUES (?, ?, ?, ?)')
          .run(bill.id, ownerId, landing, kind);
        sent++;
      }
    }
  }
  return { sent };
}

/* --------------------- daily low-cash reminder -------------------- */

/**
 * The daily reminder (round 33, Daniel: "a daily reminder by default
 * when you are under your warning number"). Rides the same hourly
 * pass as the bill alerts (server.js calls both). For every
 * non-guest owner who has the reminder on (low_alert_daily, default
 * on): if TODAY's balance — the same number the home screen shows,
 * from src/projection.js — is under their warning amount, send one
 * push to their devices:
 *   "Low cash: you're at $53.18 today — under your $500 warning amount."
 * Exactly at the warning amount is NOT under it. One per day,
 * recorded in low_alert_sends, so restarts and hourly passes never
 * double-send. Like the bill alerts, reminders go to the OWNER's
 * devices only, for the owner's own household.
 * Two honest limits, by design:
 *   - an owner with nothing entered yet (no bills, no entries, no
 *     starting balance, no bank) gets nothing — there is no road
 *     to be low on;
 *   - outside mock mode, an owner with no subscribed device gets
 *     nothing AND the day is not burned: if they switch alerts on
 *     later that day, the next pass still sends it.
 * @returns {{sent: number}}
 */
async function runLowCashCheck({ today = engine.todayISO(), sendPush = sendPushToUser } = {}) {
  const db = getDb();
  let sent = 0;
  const owners = db.prepare('SELECT * FROM users WHERE is_guest = 0').all();
  for (const owner of owners) {
    if ((owner.low_alert_daily ?? 1) === 0) continue;
    const threshold = owner.cash_threshold ?? 500;
    const { balance, hasData } = todayBalance(owner, today);
    if (!hasData) continue;
    if (!(balance < threshold)) continue;
    const already = db
      .prepare('SELECT 1 FROM low_alert_sends WHERE user_id = ? AND date = ?')
      .get(owner.id, today);
    if (already) continue;
    if (!mockMode() && subscriptionsFor(owner.id).length === 0) continue;
    const body = `Low cash: you're at ${money(balance)} today — under your ${money(threshold)} warning amount.`;
    await sendPush(owner.id, { title: 'MyCashDot', body });
    db.prepare('INSERT INTO low_alert_sends (user_id, date) VALUES (?, ?)').run(owner.id, today);
    sent++;
  }
  return { sent };
}

module.exports = {
  vapidPublicKey,
  pushConfigured,
  saveSubscription,
  removeSubscription,
  subscriptionsFor,
  sendPushToUser,
  runPushAlertCheck,
  runLowCashCheck,
  money,
  shortDate,
};
