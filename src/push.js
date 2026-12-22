'use strict';

/* ==================================================================
 * MyCashDot — phone alerts (Web Push), round 23.
 *
 * The dot's "!" badge, delivered to a phone. When a bill the
 * person pays themself comes DUE — on the day itself, if it is
 * still not marked paid — their phone gets one alert ("Today:
 * you pay …"). Round 23 also sent an advance "Coming up" alert
 * when a bill entered the 7-day window; Daniel found those
 * pop-ups for tomorrow's bills noisy and round 36 narrowed the
 * in-app badge to due-today — so round 39 removed the advance
 * send entirely and the push rules now match the badge: due day
 * only, once. An overdue bill does NOT re-alert (the badge keeps
 * alarming in the app; the phone stays quiet after its one
 * due-day alert). Each alert is recorded in push_sends BEFORE
 * sending (round 50 made the code match this sentence), so a
 * restart or redeploy never sends the same one twice. (The daily low-cash reminder below is a
 * different feature — cash under the warning amount, not due
 * bills — and is unchanged by the round-39 rule.)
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
const { getDb, attachArchiveSpans } = require('./db');
const engine = require('./engine');
const { mockMode } = require('./mock');
const { todayBalance } = require('./projection');

function vapidPublicKey() {
  return process.env.VAPID_PUBLIC_KEY || null;
}

function pushConfigured() {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

/** Hand the VAPID keys to the web-push library (once per send
 *  pass; cheap to repeat). Returns false when push is off. */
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
  /* Round 50 (audit S-L5): an endpoint belongs to whoever saved it
     first. The old upsert silently MOVED the row to the latest
     submitter, so a known endpoint could be stolen into another
     account; now a re-save by the same owner refreshes the keys,
     and a submit under a different account changes nothing. */
  getDb()
    .prepare(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth
       WHERE push_subscriptions.user_id = excluded.user_id`
    )
    .run(userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth);
}

/** Forget one device subscription (sign-out / alerts off). */
function removeSubscription(userId, endpoint) {
  getDb().prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(userId, endpoint);
}

/** Every device subscription a user has (one row per device). */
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
  /* Round 50 (audit B-M3): the sign is part of the number. This
     used to take the absolute value, so a low-cash reminder for a
     balance of −$200 read "you're at $200". Bill amounts and the
     warning amount are always positive and read as before. */
  const v = Number(n) || 0;
  const a = Math.abs(v);
  const s = a.toLocaleString('en-US', {
    minimumFractionDigits: Number.isInteger(a) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${v < 0 ? '-' : ''}$${s}`;
}

/**
 * One pass of the alert check. For every non-guest owner, find
 * pay-it-myself occurrences landing TODAY (payday shift applied,
 * one-time skips honored, punts honored — a punted occurrence
 * lands, and so alerts, on its new day — paid marks excluded) and send each its
 * 'due' alert: "Today: you pay …". Nothing is sent for future
 * occurrences (round 39 removed the advance 'window' alert —
 * pushes now follow the same rule as the "!" badge), and nothing
 * is sent for overdue ones either: the alert fires once, on the
 * due day. Sends are recorded in push_sends, so passes are
 * idempotent.
 *
 * Round 50 (audit): three corrections live here now. (B-H2) The
 * landing/amount derivation matches the engine exactly — ANY
 * one-time change wins over the payday shift, and a changed amount
 * is the amount the alert quotes. (B-H3) "Today" is each account's
 * own local day (users.timezone), not the server's UTC day, so an
 * alert can no longer fire the evening before the due day.
 * (B-L6) The sends record is written BEFORE sending (the header
 * comment above always claimed this; the code did the opposite),
 * so a crash or an overlapping pass can lose an alert but can
 * never send the same one twice.
 * @returns {{sent: number}}
 */
async function runPushAlertCheck({ today, sendPush = sendPushToUser } = {}) {
  const db = getDb();
  let sent = 0;
  const owners = db.prepare('SELECT id, timezone FROM users WHERE is_guest = 0').all();

  for (const owner of owners) {
    const ownerId = owner.id;
    /* Round 50 (B-H3): the account's own local day. An explicit
       `today` (tests) still pins every account to that day. */
    const day = today !== undefined ? today : engine.todayISOInZone(owner.timezone);
    const rawFrom = engine.addDays(day, -400);
    const rawTo = engine.addDays(day, 400);
    const selfPaid = attachArchiveSpans(db, db
      .prepare("SELECT * FROM bills WHERE user_id = ? AND pay_self = 1 AND kind = 'bill'")
      .all(ownerId));
    if (!selfPaid.length) continue;
    const allBills = attachArchiveSpans(db, db.prepare('SELECT * FROM bills WHERE user_id = ?').all(ownerId));
    const paydays = engine.paydayWindow(allBills, engine.addDays(day, -800), engine.addDays(day, 800));
    const overrides = new Map(
      db.prepare('SELECT bill_id, date, amount, skipped, moved_to FROM bill_overrides WHERE user_id = ?')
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
        const ov = overrides.get(`${bill.id}|${raw}`);
        if (ov && ov.skipped) continue;
        /* Round 50 (B-H2): the landing and the amount are the
           ENGINE's, derived exactly as projectDaily derives them.
           Any one-time change wins over the payday shift (the
           occurrence stays on its own day); a punt moves it to the
           punt's day; a changed amount is the amount the person
           pays, so it is the amount the alert quotes. Round 45's
           punt rule is the moved_to branch of this same rule. */
        let landing = raw;
        let amount = bill.amount;
        if (ov) {
          if (ov.moved_to) landing = ov.moved_to;
          if (ov.amount !== null && ov.amount !== undefined) amount = ov.amount;
        } else if (bill.payday_timing === 2 && paydays.length) {
          landing = engine.paydayOnOrBefore(raw, paydays) || raw;
        } else if (bill.payday_timing && paydays.length) {
          landing = engine.closestPayday(raw, paydays);
        }
        if (landing !== day || seen.has(landing)) continue;
        seen.add(landing);
        if (paid.has(`${bill.id}|${landing}`)) continue;

        /* Round 50 (B-L6): claim the send BEFORE sending. If the
           row is already there — an earlier pass, or one running
           right now — this pass sends nothing. A crash after the
           claim loses the alert; it can never duplicate it. */
        const claim = db
          .prepare('INSERT OR IGNORE INTO push_sends (bill_id, user_id, occurrence_date, kind) VALUES (?, ?, ?, ?)')
          .run(bill.id, ownerId, landing, 'due');
        if (claim.changes === 0) continue;
        const body = `Today: you pay ${bill.name} — ${money(amount)}`;
        try {
          await sendPush(ownerId, { title: 'MyCashDot', body });
        } catch (err) {
          console.error(`[push] due alert send failed for user ${ownerId}: ${err.message}`);
        }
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
async function runLowCashCheck({ today, sendPush = sendPushToUser } = {}) {
  const db = getDb();
  let sent = 0;
  const owners = db.prepare('SELECT * FROM users WHERE is_guest = 0').all();
  for (const owner of owners) {
    if ((owner.low_alert_daily ?? 1) === 0) continue;
    /* Round 50 (B-H3): the owner's own local day, like the due
       alerts — the balance named "today" is the day the owner is
       living, and the once-a-day record keys on that same day. */
    const day = today !== undefined ? today : engine.todayISOInZone(owner.timezone);
    const threshold = owner.cash_threshold ?? 500;
    const { balance, hasData } = todayBalance(owner, day);
    if (!hasData) continue;
    if (!(balance < threshold)) continue;
    if (!mockMode() && subscriptionsFor(owner.id).length === 0) continue;
    /* Round 50 (B-L6): claim the day BEFORE sending, as in the due
       alerts — an overlapping pass can no longer double-send. The
       no-device check above still runs first, so a deviceless
       owner's day is never burned. */
    const claim = db
      .prepare('INSERT OR IGNORE INTO low_alert_sends (user_id, date) VALUES (?, ?)')
      .run(owner.id, day);
    if (claim.changes === 0) continue;
    const body = `Low cash: you're at ${money(balance)} today — under your ${money(threshold)} warning amount.`;
    try {
      await sendPush(owner.id, { title: 'MyCashDot', body });
    } catch (err) {
      console.error(`[push] low-cash send failed for user ${owner.id}: ${err.message}`);
    }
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
};
