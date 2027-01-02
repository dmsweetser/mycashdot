'use strict';

const express = require('express');
const { getDb, attachArchiveSpans } = require('../db');
const auth = require('../auth');
const household = require('../household');
const engine = require('../engine');
const mailer = require('../mailer');
const { mockMode } = require('../mock');
const { projectionStart, loadCheckpoints, todayBalance } = require('../projection');
const match = require('../match');

const router = express.Router();

/* Public runtime config the frontend adapts to: the mock-mode flag
   (see src/mock.js), the GoatCounter site code, and the EDITION flag
   (see src/edition.js) — no secrets, safe unauthenticated. */
router.get('/config', (req, res) => {
  const { goatcounterCode } = require('../analytics');
  const { edition } = require('../edition');
  const push = require('../push');
  res.json({
    mockMode: mockMode(),
    goatcounterCode: goatcounterCode() || null,
    edition: edition(),
    // The push PUBLIC key — safe to publish; the private key never leaves the server.
    vapidPublicKey: push.vapidPublicKey(),
  });
});

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
// The two input-shape checks every route validator below uses:
// a real calendar date in ISO form, and an actual finite number
// (a numeric string doesn't count — JSON types are the contract).
const isISODate = (s) => typeof s === 'string' && ISO_DATE.test(s) && !Number.isNaN(Date.parse(s));
const isFiniteNumber = (n) => typeof n === 'number' && Number.isFinite(n);

/* Round 50 (audit B-H3): the household owner's own "today". The
   server used to figure every date in UTC while the app figures
   them on the phone's local day, and the two disagreed for hours
   every evening — pushes fired a day early, archive/restore took
   effect on the wrong day, balanceToday named a day the app
   wasn't showing. An account carries its timezone once the
   client reports it (users.timezone); until then this is UTC,
   exactly as before. */
const todayFor = (owner) => engine.todayISOInZone(owner && owner.timezone);

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

function normalizeEmail(body) {
  return typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Step 1 of passwordless sign-in: email a 6-digit code. The response is
 * ALWAYS the same generic success — whether the email has an account,
 * whether a code was actually issued (cooldown / hourly cap), and
 * whether email delivery is even configured — so this endpoint cannot
 * be used to enumerate accounts or probe the server's configuration.
 * The stricter code-endpoint rate limiters in server.js also apply.
 */
router.post('/auth/request-code', async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body);
    if (!EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'validation', message: 'A valid email is required.' });
    }
    const result = auth.requestLoginCode(email);
    if (result.issued) {
      try {
        await mailer.sendLoginCodeEmail(email, result.code);
      } catch (err) {
        // Delivery failure must not change the response (enumeration) —
        // log the provider error only, never the address or the code.
        console.error(`login code email failed: ${err.message}`);
      }
    }
    res.json({
      ok: true,
      message: 'If that email can sign in, a 6-digit code is on its way.',
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Step 2: verify the code. Signup and login are the same moment — a
 * successful verify for a new email creates the account (and starts
 * its 30-day trial). Every failure gets one generic message.
 */
router.post('/auth/verify-code', (req, res) => {
  const email = normalizeEmail(req.body);
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  const result = auth.verifyLoginCode(email, code);
  if (!result) {
    return res.status(401).json({
      error: 'invalid_code',
      message: 'That code is invalid or has expired. Request a new one and try again.',
    });
  }
  const { user, created } = result;
  user.subscription_status = auth.effectiveStatus(user);
  auth.discardGuest(req); // a guest who signs in for real leaves the demo behind
  const session = auth.createSession(user.id);
  auth.setSessionCookie(res, session.token);
  res
    .status(created ? 201 : 200)
    .json({ user: auth.publicUser(user), csrfToken: session.csrfToken });
});

/**
 * Mock-mode-only door (try-outs): sign in with just an email, no code.
 * Answers 404 unless MOCK_MODE is on, so it cannot exist in production.
 */
router.post('/auth/mock-login', (req, res) => {
  if (!mockMode()) return res.status(404).json({ error: 'not_found' });
  const email = normalizeEmail(req.body);
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ error: 'validation', message: 'A valid email is required.' });
  }
  const { user, created } = auth.mockLogin(email);
  user.subscription_status = auth.effectiveStatus(user);
  auth.discardGuest(req);
  const session = auth.createSession(user.id);
  auth.setSessionCookie(res, session.token);
  res
    .status(created ? 201 : 200)
    .json({ user: auth.publicUser(user), csrfToken: session.csrfToken });
});

/**
 * Guest demo: a visitor with no session gets a throwaway account
 * seeded with demo data that spans the past and the future, plus a
 * real session — so the app can open straight into the dot, playable.
 * Signing in for real discards the guest (see auth.discardGuest);
 * abandoned guests are swept here once they are a week old.
 */
router.post('/auth/guest', (req, res) => {
  const db = getDb();
  // Round 50 (B-L3): the sweep lives in auth.js now and also runs
  // on a timer; it no longer deletes a guest who is still playing
  // on a live session.
  auth.sweepExpiredGuests();
  const guest = auth.createGuestUser();
  /* Round 50 (B-H3): the client names its timezone with the guest
     request, so the demo is seeded around the visitor's own today
     (and the guest row carries the zone, like any account). */
  const guestTz = engine.isValidTimeZone(req.body && req.body.timezone) ? req.body.timezone : null;
  if (guestTz) {
    db.prepare('UPDATE users SET timezone = ? WHERE id = ?').run(guestTz, guest.id);
  }
  seedGuestDemo(db, guest.id, engine.todayISOInZone(guestTz));
  const session = auth.createSession(guest.id);
  auth.setSessionCookie(res, session.token);
  res.status(201).json({ user: auth.publicUser(auth.getUserById(guest.id)), csrfToken: session.csrfToken });
});

/**
 * The guest demo dataset: a month of life already lived (paychecks,
 * rent, a car repair — balances with a past) and a month still to
 * come, including one big repair bill that dips the line under the
 * $500 warning before the next paycheck rescues it. The manual start
 * (balance + date, 30 days ago) is what lets the projection walk
 * through the past at all.
 */
function seedGuestDemo(db, userId) {
  const today = engine.todayISO();
  const d = (n) => engine.addDays(today, n);
  // Rent lands on the 1st: anchor on the 1st of the month before
  // last, so there is a rent behind the demo and another ahead.
  const firstOfThisMonth = `${today.slice(0, 8)}01`;
  const rentAnchor = `${engine.addDays(firstOfThisMonth, -32).slice(0, 8)}01`;
  const bills = [
    { name: 'Paycheck', amount: 1850, kind: 'income', frequency: 'biweekly', anchor_date: d(-15) },
    { name: 'Rent', amount: 1450, kind: 'bill', frequency: 'monthly', anchor_date: rentAnchor },
    { name: 'Groceries (weekly)', amount: 165, kind: 'bill', frequency: 'weekly', anchor_date: d(-10) },
    { name: 'Electric', amount: 132.4, kind: 'bill', frequency: 'monthly', anchor_date: d(-20) },
    { name: 'Internet', amount: 79.99, kind: 'bill', frequency: 'monthly', anchor_date: d(-12) },
    { name: 'Car insurance', amount: 142, kind: 'bill', frequency: 'monthly', anchor_date: d(-14) },
    { name: 'Phone', amount: 65, kind: 'bill', frequency: 'monthly', anchor_date: d(-24) },
    { name: 'Gym', amount: 39, kind: 'bill', frequency: 'monthly', anchor_date: d(-25) },
    { name: 'Side job', amount: 150, kind: 'income', frequency: 'monthly', anchor_date: d(-18) },
  ];
  const adhoc = [
    { date: d(-21), description: 'Car repair', amount: -220 },
    { date: d(-6), description: 'Birthday gift', amount: -40 },
    { date: d(-1), description: 'Groceries top-up', amount: -58.25 },
    { date: d(3), description: 'Concert tickets', amount: -85 },
    { date: d(6), description: 'Car repair (the big one)', amount: -900 },
    { date: d(9), description: 'Sold the old bike', amount: 120 },
  ];
  const insertBill = db.prepare(
    `INSERT INTO bills (user_id, name, amount, kind, frequency, anchor_date, category)
     VALUES (?, ?, ?, ?, ?, ?, 'Demo')`
  );
  const insertAdhoc = db.prepare(
    'INSERT INTO adhoc (user_id, date, description, amount, note) VALUES (?, ?, ?, ?, ?)'
  );
  db.transaction(() => {
    for (const b of bills) insertBill.run(userId, b.name, b.amount, b.kind, b.frequency, b.anchor_date);
    for (const a of adhoc) insertAdhoc.run(userId, a.date, a.description, a.amount, 'Demo');
    db.prepare('UPDATE users SET manual_start_balance = ?, manual_start_date = ? WHERE id = ?')
      .run(600, d(-30), userId);
  })();
}

router.post('/auth/logout', (req, res) => {
  auth.destroySession(req.cookies && req.cookies[auth.COOKIE_NAME]);
  auth.clearSessionCookie(res);
  res.json({ ok: true });
});

router.get('/me', auth.requireAuth, (req, res) => {
  res.json({
    user: auth.publicUser(req.user),
    csrfToken: req.session.csrfToken,
    // Every household this sign-in can open: their own first, then
    // the ones buddies shared with them (see src/household.js).
    households: household.householdsFor(req.user),
  });
});

router.get('/csrf', auth.requireAuth, (req, res) => {
  res.json({ csrfToken: req.session.csrfToken });
});

/* ------------------------------------------------------------------ */
/* Settings (manual starting balance)                                  */
/* ------------------------------------------------------------------ */

router.put('/settings', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  /* Partial update: only the fields present in the body are touched,
     so saving one setting never wipes another. In a shared household
     the change lands on the OWNER's settings; an edit buddy may move
     the low-cash warning, but the starting balance is the owner's
     own to set. */
  const body = req.body || {};
  if (
    req.household.role !== 'owner' &&
    ('manualStartBalance' in body || 'manualStartDate' in body)
  ) {
    return res.status(403).json({
      error: 'owner_only',
      message: 'The starting balance belongs to the account owner — buddies can\'t change it.',
    });
  }
  const sets = [];
  const vals = [];
  if ('manualStartBalance' in body) {
    if (body.manualStartBalance !== null && !isFiniteNumber(body.manualStartBalance)) {
      return res.status(400).json({ error: 'validation', message: 'Type a starting balance — just a number, like 1250 or 1250.75.' });
    }
    sets.push('manual_start_balance = ?');
    vals.push(body.manualStartBalance ?? null);
  }
  if ('manualStartDate' in body) {
    if (body.manualStartDate !== null && body.manualStartDate !== undefined && !isISODate(body.manualStartDate)) {
      return res.status(400).json({ error: 'validation', message: 'Pick the date that balance was true.' });
    }
    sets.push('manual_start_date = ?');
    vals.push(body.manualStartDate ?? null);
  }
  if ('cashThreshold' in body) {
    if (!isFiniteNumber(body.cashThreshold) || body.cashThreshold < 0 || body.cashThreshold > 1e9) {
      return res.status(400).json({ error: 'validation', message: 'Type a number, 0 or more.' });
    }
    sets.push('cash_threshold = ?');
    vals.push(body.cashThreshold);
  }
  /* The daily low-cash reminder (round 33): on by default, saved on
     the household owner's row next to the warning amount it reads. */
  if ('lowAlertDaily' in body) {
    sets.push('low_alert_daily = ?');
    vals.push(body.lowAlertDaily ? 1 : 0);
  }
  /* The dot's glasses are the one setting that is NOT the household's:
     they're how the signed-in user's own dot looks, so they save on
     the signed-in user's row even in a shared household (a buddy's
     glasses never change the owner's, or the other way round). */
  let glasses = null;
  if ('glassesStyle' in body) {
    if (!['none', 'round', 'square', 'sun', 'star', 'heart', 'aviator', 'readers'].includes(body.glassesStyle)) {
      return res.status(400).json({ error: 'validation', message: 'Pick one of the glasses styles.' });
    }
    glasses = body.glassesStyle;
  }
  /* Round 50 (B-H3): the timezone is personal in the same way —
     it names where the SIGNED-IN user's day begins, and the
     server figures that account's "today" in it (due-day pushes,
     archive/restore, balanceToday). The client reports it on
     sign-in and whenever it changes; it saves on the caller's own
     row, never the household owner's. */
  let timezone; // undefined = not mentioned in this update
  if ('timezone' in body) {
    if (body.timezone !== null && body.timezone !== undefined && !engine.isValidTimeZone(body.timezone)) {
      return res.status(400).json({ error: 'validation', message: 'That timezone did not come through — try again.' });
    }
    timezone = body.timezone ?? null;
  }
  if (!sets.length && glasses === null && timezone === undefined) {
    return res.status(400).json({ error: 'validation', message: 'Nothing to update.' });
  }
  if (sets.length) {
    getDb()
      .prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`)
      .run(...vals, req.household.ownerId);
  }
  if (glasses !== null) {
    getDb().prepare('UPDATE users SET glasses_style = ? WHERE id = ?').run(glasses, req.user.id);
  }
  if (timezone !== undefined) {
    getDb().prepare('UPDATE users SET timezone = ? WHERE id = ?').run(timezone, req.user.id);
  }
  res.json({
    user: auth.publicUser(auth.getUserById(req.user.id)),
    owner: auth.publicUser(auth.getUserById(req.household.ownerId)),
  });
});

/* ------------------------------------------------------------------ */
/* Bills CRUD — every query is scoped by user_id; a row owned by       */
/* another user is indistinguishable from a missing row (404).         */
/* ------------------------------------------------------------------ */

/* Payday timing (round 22, third choice added round 35):
   0 = on its own date, 1 = on the closest payday,
   2 = on the payday before it's due (the floor rule).
   A legacy boolean true still means 1. */
/** Coerce a request's payday_timing to the stored tri-state:
 *  0 = its own date, 1 = closest payday, 2 = payday before it's
 *  due. Anything unrecognized means 0 — the bill's own date. */
function paydayTimingValue(v) {
  if (v === 2 || v === '2') return 2;
  if (v === 1 || v === '1' || v === true) return 1;
  return 0;
}

/**
 * The one validator for bill/income writes (create and edit both
 * come through here). Takes the raw request body, returns either
 * { bill } — the normalized row shape, ready to store — or
 * { error } with a plain-words sentence the client can show as-is.
 * Every rule the engine assumes (positive amount, a real frequency,
 * custom intervals within their caps, end not before start) is
 * enforced here, at the boundary, so stored data is always sane.
 */
function validateBill(body) {
  const b = {
    name: typeof body.name === 'string' ? body.name.trim() : '',
    amount: body.amount,
    kind: body.kind === 'income' ? 'income' : 'bill',
    frequency: body.frequency,
    anchor_date: body.anchor_date,
    end_date: body.end_date || null,
    category: typeof body.category === 'string' ? body.category.trim() || null : null,
    // Round 22: land on a payday instead of its own date, and
    // pay-it-myself (the app alerts visually — the dot's wow
    // face — never by email). Round 35: payday_timing is 0/1/2.
    payday_timing: paydayTimingValue(body.payday_timing),
    pay_self: body.pay_self ? 1 : 0,
    // Round 44: custom repeat. Only a 'custom' frequency carries a
    // count/unit; every preset stores NULLs so its meaning is
    // untouched.
    interval_count: null,
    interval_unit: null,
  };
  if (!b.name) return { error: 'Give it a name.' };
  // Round 50 (audit S-L7): text fields get plain length caps — the
  // only bound before was the global request-size limit.
  if (b.name.length > 120) return { error: 'That name is very long — shorten it a little.' };
  if (b.category && b.category.length > 60) return { error: 'That category name is very long — shorten it a little.' };
  if (!isFiniteNumber(b.amount) || b.amount <= 0) return { error: 'Type an amount bigger than 0.' };
  if (!engine.FREQUENCIES.includes(b.frequency)) return { error: 'That isn\'t one of the choices for how often.' };
  if (b.frequency === 'custom') {
    const count = Number(body.interval_count);
    const unit = body.interval_unit;
    if (!engine.INTERVAL_UNITS.includes(unit)) return { error: 'Pick days, weeks, months or years.' };
    if (!Number.isInteger(count) || count < 1) return { error: 'Type a whole number for how often — 1 or more, like 8.' };
    if (count > engine.INTERVAL_CAPS[unit]) {
      return { error: `That's a very long time between repeats — the most is ${engine.INTERVAL_CAPS[unit]} ${unit}.` };
    }
    b.interval_count = count;
    b.interval_unit = unit;
  }
  if (!isISODate(b.anchor_date)) return { error: 'Pick the first date.' };
  if (b.end_date && !isISODate(b.end_date)) return { error: 'Pick the last date — or leave it blank.' };
  /* Round 50 (audit B-L5): a last date before the first date used
     to be accepted silently, leaving a bill that exists, lists,
     and never lands. Say so instead. */
  if (b.end_date && b.end_date < b.anchor_date) {
    return { error: 'The last date is before the first date — pick a last date on or after it, or leave it blank.' };
  }
  return { bill: b };
}

router.get('/bills', auth.requireAuth, household.resolveHousehold, (req, res) => {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM bills WHERE user_id = ? ORDER BY anchor_date, id')
    .all(req.household.ownerId);
  attachArchiveSpans(db, rows);
  res.json({ bills: rows });
});

router.post('/bills', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const v = validateBill(req.body || {});
  if (v.error) return res.status(400).json({ error: 'validation', message: v.error });
  const b = v.bill;
  const info = getDb()
    .prepare(
      `INSERT INTO bills (user_id, name, amount, kind, frequency, interval_count, interval_unit, anchor_date, end_date, category, payday_timing, pay_self)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(req.household.ownerId, b.name, b.amount, b.kind, b.frequency, b.interval_count, b.interval_unit, b.anchor_date, b.end_date, b.category, b.payday_timing, b.pay_self);
  res.status(201).json({ bill: getDb().prepare('SELECT * FROM bills WHERE id = ? AND user_id = ?').get(info.lastInsertRowid, req.household.ownerId) });
});

router.put('/bills/:id', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const v = validateBill(req.body || {});
  if (v.error) return res.status(400).json({ error: 'validation', message: v.error });
  const b = v.bill;
  const db = getDb();
  /* Round 50 (audit B-L8): optimistic concurrency. A save may name
     the version it read (`version` rides along with the card's
     payload); if the bill has moved since — a buddy, or the same
     person on a second device, saved first — the stale save is
     refused with 409 instead of silently overwriting EVERY field
     with its older copy. Saves that name no version (older
     clients) keep working exactly as before. */
  const current = db
    .prepare('SELECT version FROM bills WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.household.ownerId);
  if (!current) return res.status(404).json({ error: 'not_found' });
  const named = (req.body || {}).version;
  if (Number.isInteger(named) && named !== current.version) {
    return res.status(409).json({
      error: 'conflict',
      message: 'This one was just changed by someone else — the newest version is on its way back to you.',
    });
  }
  const info = db
    .prepare(
      `UPDATE bills SET name = ?, amount = ?, kind = ?, frequency = ?, interval_count = ?, interval_unit = ?, anchor_date = ?,
       end_date = ?, category = ?, payday_timing = ?, pay_self = ?, version = version + 1
       WHERE id = ? AND user_id = ?`
    )
    .run(b.name, b.amount, b.kind, b.frequency, b.interval_count, b.interval_unit, b.anchor_date, b.end_date, b.category, b.payday_timing, b.pay_self, req.params.id, req.household.ownerId);
  if (info.changes === 0) return res.status(404).json({ error: 'not_found' });
  res.json({ bill: db.prepare('SELECT * FROM bills WHERE id = ? AND user_id = ?').get(req.params.id, req.household.ownerId) });
});

router.delete('/bills/:id', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const info = getDb().prepare('DELETE FROM bills WHERE id = ? AND user_id = ?').run(req.params.id, req.household.ownerId);
  if (info.changes === 0) return res.status(404).json({ error: 'not_found' });
  // Its one-time changes and paid marks go with it (the FK cascades too; explicit is safer).
  getDb().prepare('DELETE FROM bill_overrides WHERE bill_id = ? AND user_id = ?').run(req.params.id, req.household.ownerId);
  getDb().prepare('DELETE FROM paid_marks WHERE bill_id = ? AND user_id = ?').run(req.params.id, req.household.ownerId);
  res.json({ ok: true });
});

/* Round 44 (archive): file a bill away / bring it back. Filing away
   keeps the bill's past — occurrences before today still count —
   and stops its future: occurrences from today on never count,
   and it never alerts. Bringing it back resumes the schedule from
   today forward; the filed-away gap stays uncounted (the span in
   bill_archive_spans is the record the engine reads). Both are
   household writes: edit buddies may, read buddies may not. */
router.post('/bills/:id/archive', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const db = getDb();
  const bill = db
    .prepare('SELECT * FROM bills WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.household.ownerId);
  if (!bill) return res.status(404).json({ error: 'not_found' });
  if (!bill.archived_at) {
    const today = todayFor(req.household.owner); // round 50 (B-H3): the owner's local day
    db.prepare('UPDATE bills SET archived_at = ? WHERE id = ? AND user_id = ?')
      .run(today, bill.id, req.household.ownerId);
    db.prepare('INSERT INTO bill_archive_spans (bill_id, user_id, archived_on) VALUES (?, ?, ?)')
      .run(bill.id, req.household.ownerId, today);
    bill.archived_at = today;
  }
  attachArchiveSpans(db, [bill]);
  res.json({ bill });
});

router.post('/bills/:id/restore', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const db = getDb();
  const bill = db
    .prepare('SELECT * FROM bills WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.household.ownerId);
  if (!bill) return res.status(404).json({ error: 'not_found' });
  if (bill.archived_at) {
    const today = todayFor(req.household.owner); // round 50 (B-H3): the owner's local day
    db.prepare('UPDATE bills SET archived_at = NULL WHERE id = ? AND user_id = ?')
      .run(bill.id, req.household.ownerId);
    db.prepare('UPDATE bill_archive_spans SET restored_on = ? WHERE bill_id = ? AND user_id = ? AND restored_on IS NULL')
      .run(today, bill.id, req.household.ownerId);
    bill.archived_at = null;
  }
  attachArchiveSpans(db, [bill]);
  res.json({ bill });
});

/* ------------------------------------------------------------------ */
/* One-time changes to a single occurrence ("just this once")          */
/* ------------------------------------------------------------------ */

function getOwnedBill(req) {
  const db = getDb();
  const bill = db
    .prepare('SELECT * FROM bills WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.household.ownerId);
  if (bill) attachArchiveSpans(db, [bill]);
  return bill;
}

const PLAIN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PLAIN_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** An ISO date in plain words — "Tue, Dec 22" — for the punt
 *  guardrail messages, which name the days they are talking about. */
function plainDay(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${PLAIN_DAYS[wd]}, ${PLAIN_MONTHS[m - 1]} ${d}`;
}

/** The series' next occurrence strictly after `date`, or null when
    the series has none (a "once" bill, or its last day before the
    end date). The search window is sized off the bill's own
    interval — the next occurrence can never be further out than
    one full interval — so even a slow series answers in one pass. */
function nextOccurrenceAfter(bill, date) {
  const spec = engine.intervalSpec(bill);
  if (!spec) return null; // 'once' — there is no next one
  const spanDays = spec.unit === 'days' ? spec.count + 1
    : spec.unit === 'weeks' ? spec.count * 7 + 1
      : spec.unit === 'months' ? spec.count * 32 + 2
        : spec.count * 367 + 2;
  const occ = engine.generateOccurrences(bill, engine.addDays(date, 1), engine.addDays(date, spanDays));
  return occ.length ? occ[0] : null;
}

/** The series' occurrence right BEFORE `date`, or null when
    `date` is the first one (or the series is a "once"). Same
    one-interval window as nextOccurrenceAfter, walked back. */
function prevOccurrenceBefore(bill, date) {
  const spec = engine.intervalSpec(bill);
  if (!spec) return null; // 'once' — there is no previous one
  const spanDays = spec.unit === 'days' ? spec.count + 1
    : spec.unit === 'weeks' ? spec.count * 7 + 1
      : spec.unit === 'months' ? spec.count * 32 + 2
        : spec.count * 367 + 2;
  const occ = engine.generateOccurrences(bill, engine.addDays(date, -spanDays), engine.addDays(date, -1));
  return occ.length ? occ[occ.length - 1] : null;
}

router.put('/bills/:id/override', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const bill = getOwnedBill(req);
  if (!bill) return res.status(404).json({ error: 'not_found' });
  const { date, amount, skipped, movedTo } = req.body || {};
  if (!isISODate(date)) {
    return res.status(400).json({ error: 'validation', message: 'Pick the date this change is for.' });
  }
  // The date must be a real day of this series — asking the engine for
  // that single day's occurrences answers anchor/frequency/end
  // in one shot.
  if (!engine.generateOccurrences(bill, date, date).includes(date)) {
    return res.status(400).json({ error: 'validation', message: 'That date is not one of this bill\'s days.' });
  }
  const isSkip = skipped === true;
  // Round 45 (punt): movedTo moves THIS ONE occurrence to a later
  // date. The series and its next occurrence do not move.
  const isPunt = movedTo !== undefined && movedTo !== null && movedTo !== '';
  const hasAmount = amount !== undefined && amount !== null;
  if (isSkip && isPunt) {
    return res.status(400).json({ error: 'validation', message: 'Pick one for this day: skip it, or punt it — not both.' });
  }
  if (isPunt) {
    if (!isISODate(movedTo)) {
      return res.status(400).json({ error: 'validation', message: 'Pick the day to move it to.' });
    }
    if (movedTo <= date) {
      return res.status(400).json({ error: 'validation', message: 'Pick a day after the day it was due.' });
    }
    /* Round 71 (Daniel, Jan 1, 2027): round 45 refused to punt
       an occurrence whose day had already gone by at all — but
       an overdue, still-unpaid bill is the very one a person
       wants to push a few days later, and the refusal made the
       one-time move impossible exactly there. The rule now
       guards the TARGET, not the occurrence: a punt may not
       LAND on a day that has gone by (that would rewrite a day
       already lived), but a past occurrence may be rescued
       forward, to today or any later day the other rules
       allow. */
    if (movedTo < todayFor(req.household.owner)) {
      return res.status(400).json({ error: 'validation', message: 'That day has gone by too — pick a day from today on.' });
    }
    // No doubling up: the punted day must land before the series'
    // next occurrence — at the latest, the day before it.
    const next = nextOccurrenceAfter(bill, date);
    if (next && movedTo >= next) {
      return res.status(400).json({ error: 'validation', message: `That would land it on top of the next one. Pick a day before ${plainDay(next)}.` });
    }
    /* Round 50 (audit B-M2): when there IS no next occurrence (a
       "once" bill, or the last day before the end date), the
       series' own end is the bound — a punt may not stretch a
       bill past its last day. (With a next occurrence the rule
       above already keeps the punt inside the series.) */
    if (!next && bill.end_date && movedTo > bill.end_date) {
      return res.status(400).json({ error: 'validation', message: `That lands after this bill's last day, ${plainDay(bill.end_date)} — it has to land on or before then.` });
    }
    if (hasAmount && !isFiniteNumber(amount)) {
      return res.status(400).json({ error: 'validation', message: 'Give an amount, or skip this once.' });
    }
    if (hasAmount && amount <= 0) {
      return res.status(400).json({ error: 'validation', message: 'Amount must be more than 0 — to make it nothing, skip this once.' });
    }
  } else if (!isSkip) {
    if (!isFiniteNumber(amount)) {
      return res.status(400).json({ error: 'validation', message: 'Give an amount, or skip this once.' });
    }
    if (amount <= 0) {
      return res.status(400).json({ error: 'validation', message: 'Amount must be more than 0 — to make it nothing, skip this once.' });
    }
  }
  /* One row per (bill, day) carries every one-time change for that
     day, so the three request shapes MERGE with what is already
     there instead of wiping it: changing the amount keeps an
     existing punt, punting keeps an existing amount change, and
     skipping clears both (a skipped day neither lands nor moves). */
  const db = getDb();
  const existing = db
    .prepare('SELECT * FROM bill_overrides WHERE user_id = ? AND bill_id = ? AND date = ?')
    .get(req.household.ownerId, bill.id, date);
  let finalAmount = existing ? existing.amount : null;
  let finalSkipped = existing ? existing.skipped : 0;
  let finalMovedTo = existing ? existing.moved_to : null;
  if (isSkip) {
    finalAmount = null; finalSkipped = 1; finalMovedTo = null;
  } else if (isPunt) {
    finalSkipped = 0; finalMovedTo = movedTo;
    if (hasAmount) finalAmount = amount;
  } else {
    finalAmount = amount; finalSkipped = 0;
  }
  db.prepare(
    `INSERT INTO bill_overrides (user_id, bill_id, date, amount, skipped, moved_to) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, bill_id, date) DO UPDATE SET amount = excluded.amount, skipped = excluded.skipped, moved_to = excluded.moved_to`
  ).run(req.household.ownerId, bill.id, date, finalAmount, finalSkipped, finalMovedTo);
  res.json({ ok: true });
});

router.delete('/bills/:id/override/:date', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const bill = getOwnedBill(req);
  if (!bill) return res.status(404).json({ error: 'not_found' });
  getDb()
    .prepare('DELETE FROM bill_overrides WHERE user_id = ? AND bill_id = ? AND date = ?')
    .run(req.household.ownerId, bill.id, req.params.date);
  res.json({ ok: true });
});

/* Round 73: move a bill's day FOR GOOD — the date change under
   "Every time" in the change-one-day card. The person names
   one occurrence (`date`, its own series day) and the day it
   should land on instead (`newDate`); from that occurrence on,
   the bill lands on the new day.
   The engine generates forward from the anchor, so moving the
   anchor in place would silently DROP every earlier
   occurrence and rewrite balances already lived. Instead the
   schedule is split at the named occurrence, in one
   transaction: the old bill keeps every day before it (its
   end date becomes the day before), and a new bill — same
   name, kind, repeat, category, payday timing, pay-it-myself,
   and last day — starts on the new day carrying the amount
   the card names. The past is byte-for-byte the past.
   Two shapes need no split and stay in place: a "once" bill
   (its anchor IS its only day — nothing else exists to drop)
   and a series' FIRST occurrence (nothing stands before it).
   Refusals are plain and write nothing: a day already lived,
   a day on top of a neighbor, a day past the bill's last day,
   a one-time change already filed for a LATER day of the old
   schedule (it would be stranded — it belongs to days the old
   schedule no longer reaches), or a paid mark on the old
   schedule from this occurrence on. The named occurrence's
   OWN one-time change is not stranded: the move supersedes
   it, so it is cleared as part of the move. */
router.post('/bills/:id/reschedule', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const bill = getOwnedBill(req);
  if (!bill) return res.status(404).json({ error: 'not_found' });
  if (bill.archived_at) {
    return res.status(400).json({ error: 'validation', message: 'This bill is filed away — bring it back before changing its days.' });
  }
  const { date, newDate, amount, landingDate } = req.body || {};
  if (!isISODate(date)) {
    return res.status(400).json({ error: 'validation', message: 'Pick the date this change is for.' });
  }
  if (!engine.generateOccurrences(bill, date, date).includes(date)) {
    return res.status(400).json({ error: 'validation', message: 'That date is not one of this bill\'s days.' });
  }
  if (!isISODate(newDate)) {
    return res.status(400).json({ error: 'validation', message: 'Pick the day it should land on.' });
  }
  if (newDate === date) {
    return res.status(400).json({ error: 'validation', message: 'That is the day it already lands on — pick a different day to move it.' });
  }
  if (newDate < todayFor(req.household.owner)) {
    return res.status(400).json({ error: 'validation', message: 'That day has gone by — pick a day from today on.' });
  }
  const hasAmount = amount !== undefined && amount !== null;
  if (hasAmount && !isFiniteNumber(amount)) {
    return res.status(400).json({ error: 'validation', message: 'Give an amount, or skip this once.' });
  }
  if (hasAmount && amount <= 0) {
    return res.status(400).json({ error: 'validation', message: 'Amount must be more than 0 — to make it nothing, skip this once.' });
  }
  /* Round 50 (B-L8), same as the bill save: a reschedule naming
     a stale version is refused rather than overwriting a
     newer edit. */
  const named = (req.body || {}).version;
  if (Number.isInteger(named) && named !== bill.version) {
    return res.status(409).json({
      error: 'conflict',
      message: 'This one was just changed by someone else — the newest version is on its way back to you.',
    });
  }
  const db = getDb();
  const owner = req.household.ownerId;
  const newAmount = hasAmount ? amount : bill.amount;
  const clearOwnOverride = () => db
    .prepare('DELETE FROM bill_overrides WHERE user_id = ? AND bill_id = ? AND date = ?')
    .run(owner, bill.id, date);

  if (!engine.intervalSpec(bill)) {
    // 'once': the anchor is the only day there is.
    db.transaction(() => {
      db.prepare('UPDATE bills SET anchor_date = ?, amount = ?, version = version + 1 WHERE id = ? AND user_id = ?')
        .run(newDate, newAmount, bill.id, owner);
      clearOwnOverride();
    })();
    return res.json({ bill: db.prepare('SELECT * FROM bills WHERE id = ? AND user_id = ?').get(bill.id, owner), split: false });
  }

  const prev = prevOccurrenceBefore(bill, date);
  const next = nextOccurrenceAfter(bill, date);
  if (prev && newDate <= prev) {
    return res.status(400).json({ error: 'validation', message: `That would land it on top of the one before. Pick a day after ${plainDay(prev)}.` });
  }
  if (next && newDate >= next) {
    return res.status(400).json({ error: 'validation', message: `That would land it on top of the next one. Pick a day before ${plainDay(next)}.` });
  }
  if (bill.end_date && newDate > bill.end_date) {
    return res.status(400).json({ error: 'validation', message: `That lands after this bill's last day, ${plainDay(bill.end_date)} — it has to land on or before then.` });
  }
  const strandedChange = db
    .prepare('SELECT date FROM bill_overrides WHERE user_id = ? AND bill_id = ? AND date > ? ORDER BY date LIMIT 1')
    .get(owner, bill.id, date);
  if (strandedChange) {
    return res.status(400).json({ error: 'validation', message: `You already changed ${plainDay(strandedChange.date)} just this once — that change belongs to the old schedule. Undo it first, then move the day.` });
  }
  /* Paid marks key by the day an occurrence LANDS, which can
     sit a few days either side of its own day (payday timing),
     so this occurrence's own mark is matched by the landing
     day the client names as well as by the series day. */
  const strandedMark = db
    .prepare('SELECT occurrence_date FROM paid_marks WHERE user_id = ? AND bill_id = ? AND (occurrence_date >= ? OR occurrence_date = ?) ORDER BY occurrence_date LIMIT 1')
    .get(owner, bill.id, date, isISODate(landingDate) ? landingDate : date);
  if (strandedMark) {
    return res.status(400).json({ error: 'validation', message: `You marked ${plainDay(strandedMark.occurrence_date)} as paid on the old schedule — that mark belongs to the old schedule. Unmark it first, then move the day.` });
  }

  const outcome = db.transaction(() => {
    if (!prev) {
      // The first occurrence: nothing stands before it, so the
      // anchor moves in place and drops nothing.
      db.prepare('UPDATE bills SET anchor_date = ?, amount = ?, version = version + 1 WHERE id = ? AND user_id = ?')
        .run(newDate, newAmount, bill.id, owner);
      clearOwnOverride();
      return { billId: bill.id, split: false };
    }
    db.prepare('UPDATE bills SET end_date = ?, version = version + 1 WHERE id = ? AND user_id = ?')
      .run(engine.addDays(date, -1), bill.id, owner);
    clearOwnOverride();
    const info = db.prepare(
      `INSERT INTO bills (user_id, name, amount, kind, frequency, interval_count, interval_unit, anchor_date, end_date, category, payday_timing, pay_self)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(owner, bill.name, newAmount, bill.kind, bill.frequency, bill.interval_count, bill.interval_unit,
      newDate, bill.end_date, bill.category, bill.payday_timing, bill.pay_self);
    return { billId: Number(info.lastInsertRowid), split: true };
  })();
  const fresh = db.prepare('SELECT * FROM bills WHERE id = ? AND user_id = ?').get(outcome.billId, owner);
  res.json({ bill: fresh, split: outcome.split });
});

/* ------------------------------------------------------------------ */
/* "Mark as paid" — a per-occurrence done mark for pay-it-myself      */
/* bills, keyed by the occurrence's LANDING date (the payday it       */
/* lands on, when payday-timed): the day the person sees in the       */
/* app and actually pays. Marking is forgiving: PUT records it,       */
/* DELETE takes it back. The date comes from a rendered due item,     */
/* so beyond owning the bill and a well-formed date there is          */
/* nothing to validate — a mark that matches no occurrence simply     */
/* never applies.                                                     */
/* ------------------------------------------------------------------ */

router.put('/bills/:id/paid', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const bill = getOwnedBill(req);
  if (!bill) return res.status(404).json({ error: 'not_found' });
  const { date } = req.body || {};
  if (!isISODate(date)) {
    return res.status(400).json({ error: 'validation', message: 'Pick the date this payment is for.' });
  }
  getDb()
    .prepare(
      `INSERT INTO paid_marks (bill_id, user_id, occurrence_date) VALUES (?, ?, ?)
       ON CONFLICT (bill_id, occurrence_date) DO NOTHING`
    )
    .run(bill.id, req.household.ownerId, date);
  res.json({ ok: true });
});

router.delete('/bills/:id/paid/:date', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const bill = getOwnedBill(req);
  if (!bill) return res.status(404).json({ error: 'not_found' });
  getDb()
    .prepare('DELETE FROM paid_marks WHERE user_id = ? AND bill_id = ? AND occurrence_date = ?')
    .run(req.household.ownerId, bill.id, req.params.date);
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Ad-hoc CRUD — amount is SIGNED cash flow (positive in, negative out) */
/* ------------------------------------------------------------------ */

function validateAdhoc(body) {
  const a = {
    date: body.date,
    description: typeof body.description === 'string' ? body.description.trim() : '',
    amount: body.amount,
    note: typeof body.note === 'string' ? body.note.trim() || null : null,
  };
  if (!isISODate(a.date)) return { error: 'Pick a date.' };
  if (!a.description) return { error: 'Say what it was — a word or two is fine.' };
  // Round 50 (audit S-L7): length caps, as on bills.
  if (a.description.length > 200) return { error: 'That description is very long — shorten it a little.' };
  if (a.note && a.note.length > 500) return { error: 'That note is very long — shorten it a little.' };
  if (!isFiniteNumber(a.amount) || a.amount === 0) return { error: 'Type an amount — money in or money out, but not 0.' };
  return { adhoc: a };
}

/* Round 70: the ids of the one-off entries Matches created —
   the adhoc_id of every 'oneoff' op in every checkpoint journal
   this household carries. Those entries are part of their
   match's reversal record: taking the match off its day deletes
   them by id (see match.reverseJournal), so they are marked
   wherever entries are listed and may not turn into bills. */
function matchOneoffIds(db, ownerId) {
  const ids = new Set();
  const rows = db.prepare('SELECT note FROM balance_checkpoints WHERE user_id = ?').all(ownerId);
  for (const row of rows) {
    const journal = match.journalOf(row);
    if (!journal) continue;
    for (const op of journal) {
      if (op && op.type === 'oneoff' && Number.isInteger(op.adhoc_id)) ids.add(op.adhoc_id);
    }
  }
  return ids;
}

/* Round 70: may this one-time entry turn into a bill anchored
   on `targetDate`? Returns null when it may, or the refusal's
   key ('match' | 'checkpoint'). The engine's checkpoint law
   decides (projectDaily + loadCheckpoints — read, never
   changed): on a checkpoint day the balance is SET to the
   bank's number, and the day's flows are absorbed — EXCEPT
   one-time entries that ride on top of it: ids above the
   checkpoint's watermark (typed in after the match) that are
   not the match's own one-offs. A bill occurrence on that day
   is absorbed like every bill, so converting a rides-on-top
   entry would silently stop its money moving on the matched
   day — the round-67 law ("ad hoc should still come out")
   read in reverse. Entries at or below the watermark are
   absorbed either way, so converting one leaves the matched
   day's balance exactly as it was. Days that carry no
   checkpoint treat a bill occurrence and a one-time entry
   alike, and a checkpoint on any OTHER day sets its own day
   outright either way — neither interacts. */
function adhocConversionBlock(db, ownerId, entry, targetDate) {
  if (matchOneoffIds(db, ownerId).has(entry.id)) return 'match';
  const cp = loadCheckpoints(db, ownerId).find((c) => c.date === targetDate);
  if (cp && !(cp.adhocExcludeIds || []).includes(entry.id) && entry.id > cp.adhocWatermark) {
    return 'checkpoint';
  }
  return null;
}

router.get('/adhoc', auth.requireAuth, household.resolveHousehold, (req, res) => {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM adhoc WHERE user_id = ? ORDER BY date, id')
    .all(req.household.ownerId);
  const oneoffs = matchOneoffIds(db, req.household.ownerId);
  res.json({ adhoc: rows.map((r) => ({ ...r, from_match: oneoffs.has(r.id) })) });
});

router.post('/adhoc', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const v = validateAdhoc(req.body || {});
  if (v.error) return res.status(400).json({ error: 'validation', message: v.error });
  const a = v.adhoc;
  const info = getDb()
    .prepare('INSERT INTO adhoc (user_id, date, description, amount, note) VALUES (?, ?, ?, ?, ?)')
    .run(req.household.ownerId, a.date, a.description, a.amount, a.note);
  res.status(201).json({ adhoc: getDb().prepare('SELECT * FROM adhoc WHERE id = ? AND user_id = ?').get(info.lastInsertRowid, req.household.ownerId) });
});

router.put('/adhoc/:id', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const v = validateAdhoc(req.body || {});
  if (v.error) return res.status(400).json({ error: 'validation', message: v.error });
  const a = v.adhoc;
  const info = getDb()
    .prepare('UPDATE adhoc SET date = ?, description = ?, amount = ?, note = ? WHERE id = ? AND user_id = ?')
    .run(a.date, a.description, a.amount, a.note, req.params.id, req.household.ownerId);
  if (info.changes === 0) return res.status(404).json({ error: 'not_found' });
  res.json({ adhoc: getDb().prepare('SELECT * FROM adhoc WHERE id = ? AND user_id = ?').get(req.params.id, req.household.ownerId) });
});

router.delete('/adhoc/:id', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const info = getDb().prepare('DELETE FROM adhoc WHERE id = ? AND user_id = ?').run(req.params.id, req.household.ownerId);
  if (info.changes === 0) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true });
});

/* Round 70 (Daniel): turn an EXISTING one-time entry into a
   bill on the spot — round 69 gave the ADD form a Repeats
   control; the edit form's Save with a repeat picked lands
   here. The body carries the entry as the form now has it
   (the PUT's fields) plus the picked repeat (the bill form's
   frequency fields). The bill is built by the one validator
   and the ordinary insert, anchored on the entry's date, and
   the entry row is deleted in the SAME transaction — there
   is no state where both exist (a double count) or neither
   does (a lost entry): the entry becomes the series' first
   occurrence, counted exactly once. Two kinds of entry may
   not convert (see adhocConversionBlock): a match's own
   one-offs, which are part of that match's reversal record,
   and entries riding on top of a matched day, whose money a
   bill could not keep moving on that day. */
router.post('/adhoc/:id/convert', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const db = getDb();
  const ownerId = req.household.ownerId;
  const entry = db.prepare('SELECT * FROM adhoc WHERE id = ? AND user_id = ?').get(req.params.id, ownerId);
  if (!entry) return res.status(404).json({ error: 'not_found' });
  const body = req.body || {};
  const v = validateAdhoc(body);
  if (v.error) return res.status(400).json({ error: 'validation', message: v.error });
  const a = v.adhoc;
  const block = adhocConversionBlock(db, ownerId, entry, a.date);
  if (block === 'match') {
    return res.status(400).json({
      error: 'validation',
      message: 'This entry came from Match the bank, so it has to stay a one-time entry.',
    });
  }
  if (block === 'checkpoint') {
    return res.status(400).json({
      error: 'validation',
      message: 'This entry counts on top of a day that was matched to the bank, so it has to stay a one-time entry.',
    });
  }
  const bv = validateBill({
    name: a.description,
    amount: Math.abs(a.amount),
    kind: a.amount > 0 ? 'income' : 'bill',
    frequency: body.frequency,
    interval_count: body.interval_count,
    interval_unit: body.interval_unit,
    anchor_date: a.date,
    end_date: null,
    category: null,
    payday_timing: 0,
    pay_self: false,
  });
  if (bv.error) return res.status(400).json({ error: 'validation', message: bv.error });
  const b = bv.bill;
  const bill = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO bills (user_id, name, amount, kind, frequency, interval_count, interval_unit, anchor_date, end_date, category, payday_timing, pay_self)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(ownerId, b.name, b.amount, b.kind, b.frequency, b.interval_count, b.interval_unit, b.anchor_date, b.end_date, b.category, b.payday_timing, b.pay_self);
    const del = db.prepare('DELETE FROM adhoc WHERE id = ? AND user_id = ?').run(entry.id, ownerId);
    if (del.changes !== 1) throw new Error('the entry vanished mid-conversion');
    return db.prepare('SELECT * FROM bills WHERE id = ? AND user_id = ?').get(info.lastInsertRowid, ownerId);
  })();
  res.status(201).json({ bill });
});

/* ------------------------------------------------------------------ */
/* Match the bank (round 65; the interview, round 66) — line the app   */
/* up with the real bank balance by ASKING, not guessing: lists hands  */
/* the interview its two occurrence lists (read-only), preview runs    */
/* the answers collected so far and reports what today would come to   */
/* (read-only — it applies inside a transaction it always rolls        */
/* back), and apply files the same answers for real and plants         */
/* today's balance checkpoint, all in ONE transaction. The math and    */
/* the ops live in src/match.js. All three routes are household        */
/* writes — a look-only buddy can't match someone else's money.        */
/* ------------------------------------------------------------------ */

function matchBankValue(body) {
  const bank = (body || {}).bank_balance;
  return isFiniteNumber(bank) ? match.round2(bank) : null;
}

/** The ops array's outer shape. The deep checks — that each op
 *  names a real occurrence of this household's window, that
 *  amounts and days are sane — happen in match.applyMatchOps,
 *  against the server's own reading of the data. */
function matchOpsValue(body) {
  const ops = (body || {}).ops;
  if (!Array.isArray(ops) || ops.length > 200) return null;
  return ops;
}

const matchCandidateJson = (c) => ({
  bill_id: c.billId,
  date: c.date,
  key_date: c.keyDate,
  name: c.name,
  kind: c.kind,
  amount: c.amount,
  flow: c.flow,
  direction: c.direction,
  pay_it_myself: c.paySelf,
});

router.post('/match/lists', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  const owner = req.household.owner;
  const today = todayFor(owner);
  const ctx = match.matchContext(getDb(), owner, today);
  res.json({
    today,
    model_today: ctx.modelToday,
    past: ctx.candidates.filter((c) => c.direction === 'past').map(matchCandidateJson),
    future: ctx.candidates.filter((c) => c.direction === 'future').map(matchCandidateJson),
  });
});

/* Preview: the interview's last step, before anything is
   filed. The ops are applied inside a transaction that is
   ALWAYS rolled back (the sentinel below), so the expected
   number comes from the very code path apply will use —
   the two can never drift apart — and cancelling the whole
   interview still writes nothing at all. */
const MATCH_PREVIEW_ROLLBACK = Symbol('match-preview-rollback');

router.post('/match/preview', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res, next) => {
  const bankToday = matchBankValue(req.body);
  if (bankToday === null) {
    return res.status(400).json({ error: 'validation', message: 'Type the balance your bank shows — just a number, like 1250 or 1250.75.' });
  }
  const ops = matchOpsValue(req.body);
  if (ops === null) {
    return res.status(400).json({ error: 'validation', message: 'That match did not come through — try again.' });
  }
  const owner = req.household.owner;
  const today = todayFor(owner);
  const db = getDb();
  let expected;
  try {
    db.transaction(() => {
      match.applyMatchOps(db, owner, today, ops);
      expected = match.expectedToday(db, owner, today);
      throw MATCH_PREVIEW_ROLLBACK;
    })();
  } catch (err) {
    if (err === MATCH_PREVIEW_ROLLBACK) {
      // The expected number is in hand and nothing was written.
    } else if (err instanceof match.MatchValidation) {
      return res.status(400).json({ error: 'validation', message: err.message });
    } else {
      return next(err);
    }
  }
  res.json({ today, bank_balance: bankToday, expected_today: expected, leftover: match.round2(bankToday - expected) });
});

router.post('/match/apply', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res, next) => {
  const bankToday = matchBankValue(req.body);
  if (bankToday === null) {
    return res.status(400).json({ error: 'validation', message: 'Type the balance your bank shows — just a number, like 1250 or 1250.75.' });
  }
  const ops = matchOpsValue(req.body);
  if (ops === null) {
    return res.status(400).json({ error: 'validation', message: 'That match did not come through — try again.' });
  }
  const owner = req.household.owner;
  const today = todayFor(owner);
  const db = getDb();
  let residue;
  try {
    residue = db.transaction(() => {
      /* Re-derive the world on the server's own reading of the
         data — the client's answers are a claim, never the
         record. Every named occurrence must be a candidate of
         THIS window in THIS household, or the whole match is
         refused and nothing is written. */
      const journal = match.applyMatchOps(db, owner, today, ops);
      /* The residue, recomputed from the final applied state —
         never taken from the client: the bank's number minus
         today's balance in the world the person just described,
         read without leaning on a checkpoint planted earlier
         the same day. */
      const finalResidue = match.round2(bankToday - match.expectedToday(db, owner, today));
      /* The journal rides on the checkpoint's note column, so
         taking the match off its day can undo exactly what it
         did (see the delete below). Matching again the same
         day replaces the checkpoint — and the journal with it.
         Round 67: the note also carries the ad-hoc watermark,
         taken AFTER the interview's one-offs are filed — the
         line between "already inside the bank's number" and
         "typed in later, rides on top" (see match.js). */
      const watermark = match.adhocWatermark(db, owner.id);
      db.prepare(
        `INSERT INTO balance_checkpoints (user_id, date, balance, residue, note) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (user_id, date) DO UPDATE SET balance = excluded.balance, residue = excluded.residue, note = excluded.note, created_at = datetime('now')`
      ).run(owner.id, today, bankToday, finalResidue, match.checkpointNote(journal, watermark));
      return finalResidue;
    })();
  } catch (err) {
    if (err instanceof match.MatchValidation) {
      return res.status(400).json({ error: 'validation', message: err.message });
    }
    return next(err);
  }
  const now = todayBalance(owner, today);
  res.json({ ok: true, today, balance_today: now.balance, residue });
});

/* Removing a day's match (the day view's undo): the match's
   journal plays backwards first — its one-offs are deleted,
   its one-time changes restored, its "from now on" amounts
   given back (guarded, see match.reverseJournal) — and only
   then does the checkpoint go. A round-65 checkpoint carries
   no journal; removing one still just removes the checkpoint,
   as it always did. */
router.delete('/match/checkpoint/:date', auth.requireAuth, household.resolveHousehold, household.requireHouseholdWrite, (req, res) => {
  if (!isISODate(req.params.date)) {
    return res.status(400).json({ error: 'validation', message: 'Pick the day to take the match off of.' });
  }
  const db = getDb();
  const ownerId = req.household.ownerId;
  const row = db
    .prepare('SELECT * FROM balance_checkpoints WHERE user_id = ? AND date = ?')
    .get(ownerId, req.params.date);
  if (!row) return res.status(404).json({ error: 'not_found' });
  db.transaction(() => {
    const journal = match.journalOf(row);
    if (journal) match.reverseJournal(db, ownerId, journal);
    db.prepare('DELETE FROM balance_checkpoints WHERE user_id = ? AND date = ?').run(ownerId, req.params.date);
  })();
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Accounts + projection                                               */
/* ------------------------------------------------------------------ */

router.get('/accounts', auth.requireAuth, household.resolveHousehold, (req, res) => {
  const rows = getDb()
    .prepare('SELECT id, name, mask, type, subtype, current_balance, available_balance, updated_at FROM accounts WHERE user_id = ? ORDER BY id')
    .all(req.household.ownerId);
  res.json({ accounts: rows });
});

/* The projection's starting point is shared with the daily
   low-cash reminder — see src/projection.js. */

router.get('/projection', auth.requireAuth, household.resolveHousehold, (req, res) => {
  const requested = Number.parseInt(req.query.days, 10);
  const days = Number.isFinite(requested) ? Math.min(730, Math.max(1, requested)) : 180;
  const owner = req.household.owner;
  // Round 50 (B-H3): "today" is the household owner's local day.
  const today = todayFor(owner);
  const start = projectionStart(owner, today);
  /* Round 25: the road is WINDOWED. A request may name the slice it
     wants with ?from=YYYY-MM-DD&to=YYYY-MM-DD (the client keeps the
     previous 3 months through the next 1 month around the day in
     view, extending a month at a time as the dot travels). The walk
     itself still runs over the full range — from the account's true
     start through the usual horizon — because that is what keeps
     every balance the honest running balance; only the SHIPPED rows
     are windowed. Each shipped row also carries `lowAfter`: the
     lowest balance on any day strictly after it, over the whole
     walk (with the first day that reaches it), so the client's
     "next low" figure stays exact without the whole road on board.
     Requests without from/to behave exactly as before. */
  const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
  const winFrom = ISO_RE.test(req.query.from || '') ? req.query.from : null;
  const winTo = ISO_RE.test(req.query.to || '') ? req.query.to : null;
  /* Round 50 (audit B-H1): the requested window is CLAMPED to the
     road's own cap before it is allowed to size the walk. It used
     to be taken at face value, so one request naming a far-future
     `to` (the year 9999 was the audit's probe) made the server
     walk millions of days synchronously and froze it for everyone.
     The shipped rows were always sliced to ±730 days of today;
     now the walk is bounded by the same cap. A window clamped to
     nothing (asked for entirely outside the road) simply behaves
     as an ordinary unwindowed request. */
  const WINDOW_DAYS = 730;
  const winStart = engine.addDays(today, -WINDOW_DAYS);
  const winEnd = engine.addDays(today, WINDOW_DAYS);
  let effFrom = null;
  let effTo = null;
  if (winFrom && winTo && winFrom <= winTo) {
    effFrom = winFrom < winStart ? winStart : winFrom;
    effTo = winTo > winEnd ? winEnd : winTo;
    if (effTo > engine.addDays(effFrom, WINDOW_DAYS)) effTo = engine.addDays(effFrom, WINDOW_DAYS);
  }
  const windowed = Boolean(effFrom && effTo && effFrom <= effTo);
  // The walk always reaches at least the classic horizon — the old
  // unwindowed walk's last day, today + `days` − 1 — and at least
  // the window's far edge when one is named beyond it.
  const horizonEnd = windowed
    ? engine.addDays(today, Math.max(days - 1, engine.diffDays(today, effTo)))
    : null;
  const walkDays = windowed
    ? engine.diffDays(start.startDate, horizonEnd) + 1
    : null;
  // If the (manual) start date is in the past, extend the walk so the
  // window still covers `days` days from today.
  const leadIn = start.startDate < today ? engine.diffDays(start.startDate, today) : 0;
  const projDb = getDb();
  const bills = attachArchiveSpans(projDb, projDb.prepare('SELECT * FROM bills WHERE user_id = ?').all(req.household.ownerId));
  const adhoc = getDb().prepare('SELECT * FROM adhoc WHERE user_id = ?').all(req.household.ownerId);
  const overrideRows = getDb().prepare('SELECT * FROM bill_overrides WHERE user_id = ?').all(req.household.ownerId);
  const overrides = new Map(
    overrideRows.map((o) => [`${o.bill_id}|${o.date}`, { amount: o.amount, skipped: o.skipped === 1, movedTo: o.moved_to ?? null }])
  );
  const paidRows = getDb().prepare('SELECT bill_id, occurrence_date, created_at FROM paid_marks WHERE user_id = ?').all(req.household.ownerId);
  const paidMarks = new Set(paidRows.map((r) => `${r.bill_id}|${r.occurrence_date}`));
  /* Round 59: the day each mark was made, in the owner's own
     timezone — the panel's All paid list is about today, so a
     paid occurrence carries the local day it was paid on
     (`paidOn`). created_at is SQLite's UTC stamp; a stamp that
     can't be read simply leaves the mark without a day, and
     the occurrence then follows the due-today rule alone. */
  const paidMarkDays = new Map();
  for (const r of paidRows) {
    if (!r.created_at) continue;
    const when = new Date(`${r.created_at.replace(' ', 'T')}Z`);
    if (Number.isNaN(when.getTime())) continue;
    paidMarkDays.set(`${r.bill_id}|${r.occurrence_date}`, engine.dateISOInZone(owner.timezone, when));
  }
  /* Round 65 (Match the bank): the household's checkpoints ride
     the same walk — a checkpoint day's row carries the match
     ({balance, residue}) so the day view can show it, and every
     balance from that day forward counts from the bank's number. */
  const checkpoints = loadCheckpoints(projDb, req.household.ownerId);
  const { rows: walkedRows, summary } = engine.projectDaily({
    startingBalance: start.startingBalance,
    startDate: start.startDate,
    days: windowed ? walkDays : leadIn + days,
    bills,
    adhoc,
    overrides,
    paidMarks,
    paidMarkDays,
    checkpoints,
  });
  // The road is capped for performance: the walk above always runs
  // from the account's true start date, however old, so every
  // balance is the honest running balance — but only two years
  // either side of today is sent and rendered. An account whose
  // start date sits eight years back would otherwise ship thousands
  // of rows nobody can usefully scroll. Rows carry their cumulative
  // balance, so the first visible day already holds the true
  // balance as of that day; nothing is re-anchored at the edge.
  let rows = walkedRows.filter((r) => r.date >= winStart && r.date <= winEnd);
  // The engine's summary is anchored at the walk's start. When the
  // walk starts in the past (a manual start date — and every guest
  // demo), the headline low point must describe the CURRENT cycle:
  // the lowest balance from today up to the next income day. It is
  // figured from the WALKED rows (round 25), not the shipped slice —
  // a windowed request may not even include today in its rows, and
  // the summary must not depend on which slice was asked for.
  let lowPoint = summary.lowPoint;
  if (leadIn > 0) {
    const ti = walkedRows.findIndex((r) => r.date === today);
    if (ti >= 0) {
      let lowEnd = walkedRows.length;
      for (let i = ti + 1; i < walkedRows.length; i++) {
        if (walkedRows[i].incomeIn > 0) { lowEnd = i; break; }
      }
      lowPoint = null;
      for (let i = ti; i < lowEnd; i++) {
        if (lowPoint === null || walkedRows[i].balance < lowPoint.amount) {
          lowPoint = { date: walkedRows[i].date, amount: walkedRows[i].balance };
        }
      }
    }
  }
  /* Round 25: windowed requests ship only their slice — with each
     row's `lowAfter` attached (see the note at the top of this
     route). The backward pass folds each day into the running low
     with <=, so among equal lowest days the FIRST one is named,
     matching the client's old whole-road scan exactly. */
  let windowEcho = null;
  if (windowed) {
    let best = null;
    const lowAfterByDate = new Map();
    for (let i = walkedRows.length - 1; i >= 0; i--) {
      lowAfterByDate.set(walkedRows[i].date, best);
      const r = walkedRows[i];
      if (best === null || r.balance <= best.amount) best = { amount: r.balance, date: r.date };
    }
    rows = walkedRows
      .filter((r) => r.date >= effFrom && r.date <= effTo)
      .map((r) => ({ ...r, lowAfter: lowAfterByDate.get(r.date) ?? null }));
    windowEcho = {
      from: rows.length ? rows[0].date : effFrom,
      to: rows.length ? rows[rows.length - 1].date : effTo,
    };
  }
  /* Round 50 (audit B-L2): dueNext7Days is re-anchored to TODAY.
     The engine's summary value covers the first 7 days of the
     WALK — which starts at the account's start date, possibly
     years back — while lowPoint just above is recomputed from
     today for the same reason. Figure it from the walked rows so
     the API means what its name says. (The client doesn't read
     this field today; the API should still tell the truth.) */
  let dueNext7Days = summary.dueNext7Days;
  {
    const ti = walkedRows.findIndex((r) => r.date === today);
    if (ti >= 0) {
      dueNext7Days = walkedRows.slice(ti, ti + 7).flatMap((r) =>
        r.due
          .filter((d) => d.kind === 'bill' || d.kind === 'income')
          .map((d) => ({ date: r.date, ...d }))
      );
    }
  }
  res.json({
    source: start.source,
    startDate: start.startDate,
    startingBalance: start.startingBalance,
    // False for a brand-new account with nothing entered yet — the
    // home screen shows its getting-started invitation instead of
    // a flat $0 line.
    hasData:
      bills.length > 0 ||
      adhoc.length > 0 ||
      start.source === 'plaid' ||
      owner.manual_start_balance !== null,
    // Whose money this is, and what the caller may do with it — the
    // client keys its read-only UI and its warning line off this.
    household: {
      ownerId: req.household.ownerId,
      ownerEmail: owner.email,
      role: req.household.role,
    },
    cashThreshold: owner.cash_threshold ?? 500,
    lowAlertDaily: (owner.low_alert_daily ?? 1) !== 0,
    // Round 25: which slice was shipped, and where the road itself
    // truly begins and ends (the walk's bounds) — the client grows
    // its window toward these edges and no further.
    window: windowEcho,
    horizon: {
      startDate: walkedRows.length ? walkedRows[0].date : start.startDate,
      endDate: walkedRows.length ? walkedRows[walkedRows.length - 1].date : start.startDate,
    },
    rows,
    summary: {
      startDate: summary.startDate,
      endDate: summary.endDate,
      lowPoint,
      dueNext7Days,
      balanceToday: summary.balanceOn(today) ?? summary.startingBalance,
    },
  });
});

/* ------------------------------------------------------------------ */
/* Excel export — one click, a working sheet (see src/export.js).      */
/* The owner and their edit buddies may download; a read buddy is      */
/* refused (looking is all their share allows), and a guest is         */
/* refused like every other account action. The workbook is built      */
/* from the household OWNER's rows, whoever of the two is asking.      */
/* ------------------------------------------------------------------ */

router.get('/export.xlsx', auth.requireAuth, household.resolveHousehold, async (req, res, next) => {
  if (req.user.is_guest) {
    return res.status(403).json({
      error: 'guest_demo',
      message: 'You are playing with the demo — make your free account first, then your data is yours to download.',
    });
  }
  if (req.household.role === 'read') {
    return res.status(403).json({
      error: 'read_only',
      message: 'You can look at this money, but downloading it is for the owner and their change-it buddies.',
    });
  }
  try {
    const ownerId = req.household.ownerId;
    const db = getDb();
    const bills = attachArchiveSpans(db, db.prepare('SELECT * FROM bills WHERE user_id = ? ORDER BY anchor_date, id').all(ownerId));
    const adhoc = db.prepare('SELECT * FROM adhoc WHERE user_id = ? ORDER BY date, id').all(ownerId);
    const overrides = db
      .prepare(
        `SELECT o.*, b.name AS billName, b.kind AS billKind
         FROM bill_overrides o JOIN bills b ON b.id = o.bill_id AND b.user_id = o.user_id
         WHERE o.user_id = ? ORDER BY o.date`
      )
      .all(ownerId);
    const { buildExportWorkbook } = require('../export');
    const buffer = await buildExportWorkbook({
      bills,
      adhoc,
      overrides,
      start: projectionStart(req.household.owner, todayFor(req.household.owner)),
      today: todayFor(req.household.owner),
    });
    res
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .set('Content-Disposition', 'attachment; filename="mycashdot-export.xlsx"')
      .send(buffer);
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ */
/* Buddies — the owner shares their household by email. 'read'        */
/* buddies can look; 'edit' buddies can change bills, entries,         */
/* one-time changes and the warning line. Buddy management itself is   */
/* owner-only: these routes always act on the CALLER's own shares,     */
/* and the write routes refuse a foreign X-Household outright. A       */
/* share is matched to a person by email when they sign in, so it      */
/* can be created before the buddy has an account. Removing a share    */
/* cuts access immediately (resolveHousehold finds no row).            */
/* ------------------------------------------------------------------ */

function requireRealAccount(req, res, next) {
  if (req.user.is_guest) {
    return res.status(403).json({
      error: 'guest_demo',
      message: 'You are playing with the demo — make your free account first, then add buddies.',
    });
  }
  next();
}

router.get('/buddies', auth.requireAuth, (req, res) => {
  res.json({
    buddies: household.buddiesFor(req.user.id),
    sharedWithMe: household.sharedWithMe(req.user),
  });
});

router.post('/buddies', auth.requireAuth, requireRealAccount, household.refuseForeignHousehold, (req, res) => {
  const email = normalizeEmail(req.body);
  const role = req.body && req.body.role === 'edit' ? 'edit' : 'read';
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ error: 'validation', message: 'A valid email is required.' });
  }
  if (email === req.user.email) {
    return res.status(400).json({ error: 'validation', message: 'That\'s your own email — you already see everything.' });
  }
  getDb()
    .prepare(
      `INSERT INTO shares (owner_user_id, buddy_email, role) VALUES (?, ?, ?)
       ON CONFLICT (owner_user_id, buddy_email) DO UPDATE SET role = excluded.role`
    )
    .run(req.user.id, email, role);
  const buddy = household.buddiesFor(req.user.id).find((b) => b.email === email);
  res.status(201).json({ buddy });
});

router.put('/buddies/:id', auth.requireAuth, requireRealAccount, household.refuseForeignHousehold, (req, res) => {
  const role = req.body && req.body.role === 'edit' ? 'edit' : 'read';
  const info = getDb()
    .prepare('UPDATE shares SET role = ? WHERE id = ? AND owner_user_id = ?')
    .run(role, req.params.id, req.user.id);
  if (info.changes === 0) return res.status(404).json({ error: 'not_found' });
  res.json({ buddy: household.buddiesFor(req.user.id).find((b) => b.id === Number(req.params.id)) });
});

router.delete('/buddies/:id', auth.requireAuth, requireRealAccount, household.refuseForeignHousehold, (req, res) => {
  const info = getDb()
    .prepare('DELETE FROM shares WHERE id = ? AND owner_user_id = ?')
    .run(req.params.id, req.user.id);
  if (info.changes === 0) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Nonprofit declaration — MyCashDot is free for nonprofit workers.       */
/* Self-declared and attestation-based: the user names their           */
/* organization and we store it with the declaration time; no          */
/* verification is performed for now. These routes are intentionally   */
/* NOT behind requireWriteAccess — declaring is how a lapsed user      */
/* regains full access. Declaring never touches any Stripe             */
/* subscription the user may also have (they can cancel it themselves  */
/* via the billing portal).                                            */
/* ------------------------------------------------------------------ */

router.post('/account/nonprofit', auth.requireAuth, household.refuseForeignHousehold, (req, res) => {
  const org = typeof req.body?.organization === 'string' ? req.body.organization.trim() : '';
  if (org.length < 2 || org.length > 120) {
    return res.status(400).json({
      error: 'validation',
      message: 'Please name the nonprofit you work for (2–120 characters).',
    });
  }
  getDb()
    .prepare('UPDATE users SET nonprofit_org = ?, nonprofit_declared_at = ? WHERE id = ?')
    .run(org, new Date().toISOString(), req.user.id);
  res.json({ user: auth.publicUser(auth.getUserById(req.user.id)) });
});

router.post('/account/nonprofit/remove', auth.requireAuth, household.refuseForeignHousehold, (req, res) => {
  getDb()
    .prepare('UPDATE users SET nonprofit_org = NULL, nonprofit_declared_at = NULL WHERE id = ?')
    .run(req.user.id);
  res.json({ user: auth.publicUser(auth.getUserById(req.user.id)) });
});

/* ------------------------------------------------------------------ */
/* Account deletion — removes Plaid items and any Stripe subscription  */
/* through the integration modules (best effort), then deletes every   */
/* local row via ON DELETE CASCADE. Always available, even read-only.   */
/* ------------------------------------------------------------------ */

router.delete('/account', auth.requireAuth, household.refuseForeignHousehold, async (req, res, next) => {
  try {
    try {
      const plaid = require('../plaid');
      await plaid.removeAllItemsForUser(req.user.id);
    } catch { /* plaid module unavailable or unconfigured — local rows still cascade */ }
    try {
      const billing = require('../billing');
      await billing.cancelAllSubscriptionsForUser(req.user);
    } catch { /* billing module unavailable or unconfigured */ }
    getDb().prepare('DELETE FROM users WHERE id = ?').run(req.user.id);
    auth.clearSessionCookie(res);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ */
/* "I would pay for this" votes (round 20) — the FREE edition's quiet  */
/* feedback layer. Seven candidate features carry a small button in   */
/* the place the feature would live; one tap votes, another un-votes. */
/* Votes are personal (the signed-in user, never the household being  */
/* viewed), guests can't vote, and no counts are ever shown to users  */
/* — the only tally is Daniel's, behind ADMIN_EMAIL. In the full      */
/* edition the whole layer 404s: there the features are purchasable   */
/* instead of votable. The tally route stays readable in both         */
/* editions (admin-only, read-only) so the counts survive a flip.     */
/* ------------------------------------------------------------------ */

const VOTE_FEATURES = [
  'bank-sync', 'auto-sort', 'low-alerts', 'morning-note',
  'debt-planner', 'spending-buckets', 'more-roads',
];

/** The vote buttons exist only in the free edition (they ask
 *  what people would pay for); in the full edition these routes
 *  answer 404, as if they were never built. */
function votesGate(req, res, next) {
  if (require('../edition').freeEdition()) return next();
  return res.status(404).json({ error: 'not_found' });
}

router.get('/votes', votesGate, auth.requireAuth, (req, res) => {
  const rows = getDb().prepare('SELECT feature_key FROM votes WHERE user_id = ?').all(req.user.id);
  res.json({ votes: rows.map((r) => r.feature_key) });
});

router.post('/votes/:feature', votesGate, auth.requireAuth, (req, res) => {
  const feature = req.params.feature;
  if (!VOTE_FEATURES.includes(feature)) return res.status(404).json({ error: 'not_found' });
  if (req.user.is_guest) return res.status(403).json({ error: 'sign_in_required' });
  const db = getDb();
  const existing = db.prepare('SELECT 1 AS x FROM votes WHERE user_id = ? AND feature_key = ?')
    .get(req.user.id, feature);
  if (existing) {
    db.prepare('DELETE FROM votes WHERE user_id = ? AND feature_key = ?').run(req.user.id, feature);
    return res.json({ feature, voted: false });
  }
  db.prepare('INSERT INTO votes (user_id, feature_key) VALUES (?, ?)').run(req.user.id, feature);
  return res.status(201).json({ feature, voted: true });
});

/* Phone alerts (round 23) — a device signs itself up for push.
   Guests can't: an alert needs an account to belong to. Works in
   both editions (a manual-product feature, like the votes). */
router.post('/push/subscribe', auth.requireAuth, (req, res) => {
  if (req.user.is_guest) {
    return res.status(403).json({
      error: 'sign_in_required',
      message: 'Make your free account first — then alerts can find your phone.',
    });
  }
  const { endpoint, keys } = req.body || {};
  if (
    typeof endpoint !== 'string' || !endpoint.startsWith('https://') ||
    !keys || typeof keys.p256dh !== 'string' || !keys.p256dh ||
    typeof keys.auth !== 'string' || !keys.auth
  ) {
    return res.status(400).json({ error: 'validation', message: 'That sign-up did not come through — try again.' });
  }
  /* Round 50 (audit S-L5): the endpoint must belong to a known
     push service. The server POSTs to this URL when an alert
     fires, so an arbitrary https:// address would make it a
     (limited, fixed-shape) request proxy. Browsers only ever
     hand out endpoints on their platform's push host. */
  let host = null;
  try { host = new URL(endpoint).hostname; } catch { host = null; }
  const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'];
  const PUSH_HOST_SUFFIXES = ['.push.apple.com', '.notify.windows.com', '.push.services.mozilla.com'];
  if (!host || !(PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s)))) {
    return res.status(400).json({ error: 'validation', message: 'That sign-up did not come through — try again.' });
  }
  require('../push').saveSubscription(req.user.id, { endpoint, keys });
  res.status(201).json({ ok: true });
});

router.post('/push/unsubscribe', auth.requireAuth, (req, res) => {
  const { endpoint } = req.body || {};
  if (typeof endpoint === 'string' && endpoint) {
    require('../push').removeSubscription(req.user.id, endpoint);
  }
  res.json({ ok: true });
});

router.get('/admin/vote-tally', auth.requireAuth, (req, res) => {
  const admin = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (!admin || String(req.user.email).toLowerCase() !== admin) {
    return res.status(404).json({ error: 'not_found' });
  }
  const tally = {};
  for (const f of VOTE_FEATURES) tally[f] = 0;
  const rows = getDb().prepare('SELECT feature_key, COUNT(*) AS n FROM votes GROUP BY feature_key').all();
  for (const r of rows) if (r.feature_key in tally) tally[r.feature_key] = r.n;
  const voters = getDb().prepare('SELECT COUNT(DISTINCT user_id) AS n FROM votes').get().n;
  res.json({ tally, voters });
});

module.exports = router;
