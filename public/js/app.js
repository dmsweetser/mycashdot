'use strict';

/* MyCashDot app wiring: auth, projection, bills, ad-hoc,
   accounts (Plaid Link / manual), billing. */

/* Small shared helpers: element lookup by id, and the money/date
   formatting every view uses, so a figure reads the same way
   everywhere it appears. */
const $ = (id) => document.getElementById(id);
const money = (n) =>
  n === null || n === undefined ? '—' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function prettyDate(iso) {
  if (!iso) return '—';
  /* Accept both date-only ("2027-01-14") and full ISO timestamps
     ("2027-01-14T05:00:00.000Z", which is how trial_ends_at is stored) —
     without the slice, the day parses as NaN and the UI prints
     "undefined, Jan NaN, 2027". */
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${WEEKDAYS[dt.getUTCDay()]}, ${MONTHS[m - 1]} ${d}, ${y}`;
}
/** The day this device is living, in ISO form — the client's
    "today". The server keeps its own per-account timezone (see
    src/engine.js) and the two agree for the account's owner. */
function todayISO() {
  const n = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${n.getFullYear()}-${p(n.getMonth() + 1)}-${p(n.getDate())}`;
}
/* ISO date arithmetic in UTC, mirroring the engine's rules (month
   steps keep the day-of-month, clamped to shorter months). Used by
   the windowed road (round 25) to name the slice it wants. */
const DAY_MS = 24 * 60 * 60 * 1000;
function isoToMs(iso) {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}
function msToISO(ms) {
  const t = new Date(ms);
  const p = (x) => String(x).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`;
}
function addDaysISO(iso, n) { return msToISO(isoToMs(iso) + n * DAY_MS); }
function diffDaysISO(a, b) { return Math.round((isoToMs(b) - isoToMs(a)) / DAY_MS); }
function addMonthsISO(iso, n) {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  const total = (m - 1) + n;
  const ny = y + Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12 + 1;
  const dim = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  const p = (x) => String(x).padStart(2, '0');
  return `${ny}-${p(nm)}-${p(Math.min(d, dim))}`;
}

let csrfToken = null;
let me = null;
let isGuest = false; // true while playing in the auto-created demo account
let appConfig = { mockMode: false, edition: 'full' };

/* The EDITION flag (see src/edition.js): 'free' is the manual-only
   product — no Billing view, no plan labels or toasts, no bank
   connect — and the server already refuses those routes; this side
   only hides what is already gone. The pre-config default and the
   config-fetch fallback are 'full' (the app exactly as it was), so
   a config hiccup can never hide things by accident. */
function freeEdition() {
  return appConfig.edition === 'free';
}

/* Shape the shell to the edition, once the config is known. Free
   edition: the Billing door leaves the drawer, the whole bank area
   leaves Accounts (manual entry is the only way in), and the few
   standing sentences that mention trials, banks, or subscriptions
   say the free truth instead. Everything else is untouched — and
   in the full edition this function changes nothing at all. */
function applyEdition() {
  const free = freeEdition();
  const billingDoor = document.querySelector('[data-view="billing"]');
  if (billingDoor) billingDoor.classList.toggle('hidden', free);
  const plaidArea = $('plaidArea');
  if (plaidArea) plaidArea.classList.toggle('hidden', free);
  const billingView = $('viewBilling');
  if (billingView && free) billingView.classList.add('hidden');
  // The "I would pay for this" vote slots exist only on the free
  // side — on the full side those features are purchasable instead.
  document.querySelectorAll('.vote-slot').forEach((el) => el.classList.toggle('hidden', !free));
  if (free) {
    const note = $('authPlanNote');
    if (note) note.textContent = 'MyCashDot is free — no card, nothing to pay for. You run it by hand, with your own numbers.';
    const blurb = $('deleteBlurb');
    if (blurb) blurb.textContent = 'Permanently deletes your account and all of its data.';
    const modalBody = $('deleteModalBody');
    if (modalBody) modalBody.textContent = 'This can\'t be undone. All of your bills, one-time entries, and account data will be permanently deleted.';
    const buddyNote = $('buddySafetyNote');
    if (buddyNote) buddyNote.textContent = 'Buddies can never change this list or delete your account — those stay yours alone. Taking a buddy off the list cuts their access right away.';
    const mh = $('manualHeading');
    if (mh) mh.textContent = 'Start by hand';
  }
}

/* ----------------- "I would pay for this" votes ----------------- */
/* Free edition only (applyEdition keeps the slots hidden on the
   full side, and the server 404s the routes there). One tap votes,
   another tap takes it back; the button itself carries the state —
   "You voted for this ✓" — and no counts are ever shown. Guests
   can't vote: a tap just shows the quiet sign-in note in the slot.
   Votes belong to the signed-in user, never to a shared household
   being viewed. A failure here must never disturb the app, so
   loadVotes swallows its errors. */

function setVoteState(btn, voted) {
  if (!btn.dataset.copy) btn.dataset.copy = btn.textContent.trim();
  btn.classList.toggle('voted', voted);
  btn.textContent = voted ? 'You voted for this ✓' : btn.dataset.copy;
}

async function loadVotes() {
  if (!freeEdition() || !me) return;
  try {
    const data = await api('/api/votes');
    const mine = new Set(data.votes || []);
    document.querySelectorAll('[data-vote]').forEach((btn) => setVoteState(btn, mine.has(btn.dataset.vote)));
  } catch { /* decoration, never a blocker */ }
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-vote]');
  if (!btn || !freeEdition() || !me) return;
  const slot = btn.closest('.vote-slot');
  const note = slot ? slot.querySelector('.vote-note') : null;
  if (me.isGuest) {
    if (note) { note.textContent = 'Sign in first — then your tap counts.'; note.classList.remove('hidden'); }
    return;
  }
  btn.disabled = true;
  try {
    const r = await api(`/api/votes/${btn.dataset.vote}`, { method: 'POST' });
    setVoteState(btn, r.voted);
    if (note) {
      note.textContent = r.voted ? 'Thanks — noted.' : '';
      note.classList.toggle('hidden', !r.voted);
    }
  } catch (err) { showToast(err.message, 'warn'); }
  finally { btn.disabled = false; }
});

/* ------------------------- analytics ------------------------- */
/* GoatCounter pageviews, only when the server says a site code is
   configured (appConfig.goatcounterCode from /api/config) — with no
   code, no script loads at all. Privacy-strict by construction: the
   only thing ever counted is a clean view path like /app/bills —
   never query strings, emails, amounts, or anything about the
   money. View switches count as pageviews because the app is one
   page; the on-load auto-count is disabled so the first counted
   path is the first real view, not /app.html. */
let gcScriptReady = false;
let gcPendingPath = null;

function setupAnalytics() {
  const code = appConfig.goatcounterCode;
  if (!code) return;
  window.goatcounter = { no_onload: true };
  const s = document.createElement('script');
  s.async = true;
  s.src = 'https://gc.zgo.at/count.js';
  s.dataset.goatcounter = `https://${code}.goatcounter.com/count`;
  s.addEventListener('load', () => {
    gcScriptReady = true;
    if (gcPendingPath) { const p = gcPendingPath; gcPendingPath = null; countViewPath(p); }
  });
  document.head.appendChild(s);
}

function countViewPath(path) {
  if (!appConfig.goatcounterCode) return;
  if (gcScriptReady && window.goatcounter && typeof window.goatcounter.count === 'function') {
    window.goatcounter.count({ path });
  } else {
    gcPendingPath = path; // the script is still loading; count on arrival
  }
}
// Households (buddies): whose money the app is showing. 'owner' is
// your own; a shared household carries the owner's id + email and a
// role — 'read' (can look) or 'edit' (can change things).
let householdList = [];
let currentHousehold = { ownerId: null, ownerEmail: null, role: 'owner' };
function isSharedHousehold() { return currentHousehold.role !== 'owner'; }
function householdReadOnly() { return currentHousehold.role === 'read'; }

/** The one door to the server: JSON in, JSON out. Attaches the
    CSRF token on writes and the household header when viewing a
    buddy's money, and turns any non-2xx answer into a thrown
    Error carrying the server's plain-words message. */
async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (method !== 'GET' && csrfToken) headers['X-CSRF-Token'] = csrfToken;
  // Name the household we're acting on when it's someone else's; the
  // server resolves the share and scopes every answer to the owner.
  if (currentHousehold.ownerId && me && currentHousehold.ownerId !== me.id) {
    headers['X-Household'] = String(currentHousehold.ownerId);
  }
  const res = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data.error;
    throw err;
  }
  return data;
}

/* One quiet toast at a time (bottom-center pill, auto-dismiss) —
   it carries everything the old top banners used to: the demo
   notice, trial/subscription news, and save/error confirmations. */
let toastTimer = null;
function showToast(text, kind) {
  const el = $('toast');
  if (!el) return;
  el.textContent = text;
  el.className = `toast ${kind || ''}`.trim();
  // On Home the verse bar owns the bottom edge — park the toast
  // just above it instead of on top of the words.
  const verse = document.querySelector('.verse-bar');
  const onHome = document.body.classList.contains('home-view') && !$('viewHome').classList.contains('hidden');
  el.style.bottom = onHome && verse ? `${verse.offsetHeight + 14}px` : '';
  void el.offsetWidth; // restart the fade-in if a toast is already up
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}

/* ------------------------------- auth ------------------------------- */

/* Passwordless sign-in: step 1 collects an email and requests a code;
   step 2 collects the 6-digit code from that email. Signup and login
   are the same flow — a new email's account is created when its first
   code verifies. */

let pendingEmail = null;
let resendReadyAt = 0;
let resendTimer = null;

function stopResendCooldown() {
  if (resendTimer) {
    clearInterval(resendTimer);
    resendTimer = null;
  }
}

function startResendCooldown() {
  stopResendCooldown();
  // Matches the server-side 60s per-email cooldown in auth.js.
  resendReadyAt = Date.now() + 60 * 1000;
  const tick = () => {
    const left = Math.ceil((resendReadyAt - Date.now()) / 1000);
    if (left <= 0) {
      $('authResend').disabled = false;
      $('authResendNote').textContent = '';
      stopResendCooldown();
    } else {
      $('authResend').disabled = true;
      $('authResendNote').textContent = `You can resend in ${left}s.`;
    }
  };
  tick();
  resendTimer = setInterval(tick, 500);
}

function showCodeStep(email) {
  pendingEmail = email;
  $('authCodeEmail').textContent = email;
  $('authStepEmail').classList.add('hidden');
  $('authStepCode').classList.remove('hidden');
  $('authCode').value = '';
  $('authCodeError').textContent = '';
  $('authCode').focus();
  startResendCooldown();
}

function showEmailStep() {
  pendingEmail = null;
  stopResendCooldown();
  $('authStepCode').classList.add('hidden');
  $('authStepEmail').classList.remove('hidden');
}

$('authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!pendingEmail) {
    $('authError').textContent = '';
    const email = $('authEmail').value.trim();
    try {
      await api('/api/auth/request-code', { method: 'POST', body: { email } });
      showCodeStep(email);
    } catch (err) {
      $('authError').textContent = err.message;
    }
    return;
  }
  $('authCodeError').textContent = '';
  const code = $('authCode').value.trim();
  if (!/^\d{6}$/.test(code)) {
    $('authCodeError').textContent = 'Enter the 6-digit code from the email.';
    return;
  }
  try {
    const data = await api('/api/auth/verify-code', {
      method: 'POST',
      body: { email: pendingEmail, code },
    });
    csrfToken = data.csrfToken;
    me = data.user;
    stopResendCooldown();
    enterApp();
  } catch (err) {
    $('authCodeError').textContent = err.message;
  }
});

$('authResend').addEventListener('click', async () => {
  if (!pendingEmail || Date.now() < resendReadyAt) return;
  $('authCodeError').textContent = '';
  try {
    await api('/api/auth/request-code', { method: 'POST', body: { email: pendingEmail } });
    startResendCooldown();
  } catch (err) {
    $('authCodeError').textContent = err.message;
  }
});

$('authBack').addEventListener('click', showEmailStep);

/* Mock mode only (the button is hidden otherwise, and the endpoint
   itself 404s unless MOCK_MODE is on): skip the code entirely. */
$('authMockLogin').addEventListener('click', async () => {
  $('authError').textContent = '';
  const email = $('authEmail').value.trim();
  try {
    const data = await api('/api/auth/mock-login', { method: 'POST', body: { email } });
    csrfToken = data.csrfToken;
    me = data.user;
    enterApp();
  } catch (err) {
    $('authError').textContent = err.message;
  }
});

async function doLogout() {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  location.reload();
}
$('logoutBtn').addEventListener('click', doLogout);
$('drawerLogout').addEventListener('click', doLogout);

/* ------------------------------- app ------------------------------- */

async function enterApp() {
  isGuest = Boolean(me && me.isGuest);
  // A fresh sign-in always starts on your own money.
  currentHousehold = { ownerId: null, ownerEmail: null, role: 'owner' };
  document.body.classList.remove('household-shared', 'household-readonly');
  $('authView').classList.add('hidden');
  $('appView').classList.remove('hidden');
  // The demo bar is gone; its two doors live at the top of the
  // drawer, and only while a guest session lasts.
  $('drawerGetStarted').classList.toggle('hidden', !isGuest);
  $('drawerLogin').classList.toggle('hidden', !isGuest);
  initPushUI(); // the Phone alerts group depends on who is signed in
  // Guests get no buddy list — there's no one to share demo money with.
  $('drawerBuddies').classList.toggle('hidden', isGuest);
  $('logoutBtn').classList.toggle('hidden', isGuest);
  $('drawerLogout').classList.toggle('hidden', isGuest);
  $('drawerUser').classList.toggle('hidden', isGuest);
  $('drawerUser').textContent = isGuest ? '' : me.email;
  if (dragHintRetired) $('dotHint').classList.add('faded', 'hidden');
  $('menuBtn').classList.remove('hidden');
  document.body.classList.add('home-view'); // Home is the landing view
  syncAppbarH(); // the buttons (and the title-bar border) just changed the header's height — re-measure for the home frame
  $('statUser').textContent = isGuest ? '' : me.email;
  renderSubStatus();
  cashThreshold = me.cashThreshold ?? 500;
  thresholdSavedValue = cashThreshold;
  $('thresholdAmount').value = cashThreshold;
  glassesStyle = me.glassesStyle || 'none';
  applyGlasses();
  if (typeof me.lowAlertDaily === 'boolean') $('lowAlertDaily').checked = me.lowAlertDaily;
  reportTimezone();
  showSubscriptionNotice();
  await refreshHouseholds();
  await Promise.all([loadProjection(), loadBills(), loadAdhoc(), loadAccounts(), loadBilling(), loadVotes()]);
  showEntryNotices();
  playDotIntro();
}

/* Round 50 (audit B-H3): tell the server the timezone this device
   lives in, so the server's "today" for the account — due-day
   pushes, archive/restore, today's balance — is the same day the
   screen shows. Reported on entry whenever it differs from what
   the server last heard; saved on the caller's own row. Quiet on
   failure: a device that can't name its zone, or a buddy whose
   share is look-only, simply leaves the server as it was. */
function reportTimezone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!tz || !me || me.timezone === tz) return;
    api('/api/settings', { method: 'PUT', body: { timezone: tz } })
      .then((data) => { if (data && data.user) me = data.user; })
      .catch(() => {});
  } catch { /* no zone to report */ }
}

/* The subscription status as small, quiet text by the email at the
   top right of the header — a label, not a banner or a pill. Guests
   show no email up there, so they show no status either. Re-run
   whenever `me` is refreshed (sign-in, nonprofit on/off, …) so the
   label never goes stale. */
function renderSubStatus() {
  const el = $('statSub');
  if (!el) return;
  let text = '';
  if (isSharedHousehold()) {
    // Whose money this is matters more up here than your own plan.
    text = currentHousehold.role === 'read' ? 'Shared · can look' : 'Shared · can change things';
  } else if (me && !isGuest && !freeEdition()) {
    // Plan labels (trial, nonprofit, past due) exist only in the
    // full edition; the free side has no plan to name.
    if (me.nonprofitOrg) text = 'Nonprofit · free';
    else if (me.subscriptionStatus === 'trialing') {
      text = me.trialDaysLeft === null || me.trialDaysLeft === undefined
        ? 'Free trial'
        : `Free trial · ${me.trialDaysLeft} day${me.trialDaysLeft === 1 ? '' : 's'} left`;
    } else if (me.subscriptionStatus === 'active') text = 'Active';
    else if (me.subscriptionStatus === 'past_due') text = 'Payment missed';
    else text = 'Trial ended';
  }
  el.textContent = text;
}

/* Trial/subscription news, as a toast instead of a standing banner.
   Guests and nonprofit users hear nothing here — the drawer doors
   and the demo toast say everything they need. */
function showSubscriptionNotice() {
  if (freeEdition()) return; // no plans on the free side — nothing to announce
  if (isGuest || me.nonprofitOrg) return;
  if (me.subscriptionStatus === 'trialing') {
    showToast(`Free trial: ${me.trialDaysLeft} day${me.trialDaysLeft === 1 ? '' : 's'} left (ends ${prettyDate(me.trialEndsAt)}).`);
  } else if (me.subscriptionStatus === 'past_due') {
    showToast('Your last payment didn\'t go through — update your card in Billing to keep editing.', 'warn');
  } else if (me.subscriptionStatus !== 'active') {
    showToast('Your free trial ended. You can still look at everything — to add or change things, subscribe, or tell us you work at a nonprofit and it\'s free.', 'warn');
  }
}

/* One-time hellos when the app first opens: the demo notice for a
   guest, and (for a signed-in user, after any subscription toast
   has had its moment) the mock-mode notice. Once per page load. */
let entryNoticesShown = false;
function showEntryNotices() {
  if (entryNoticesShown) return;
  entryNoticesShown = true;
  if (isGuest) {
    showToast('Demo money — nothing here is real. Play all you want!');
  } else if (appConfig.mockMode) {
    setTimeout(() => showToast(freeEdition()
      ? 'Mock mode — email is simulated.'
      : 'Mock mode — Plaid, Stripe and email are simulated.'), 3800);
  }
}

/* ---------------- the road, windowed (round 25) ----------------
   The client no longer hauls the whole road. It keeps a WINDOW of
   rows — the previous 3 months through the next 1 month around the
   day in view — and grows it a month at a time, on whichever side
   the dot is travelling toward, as the dot nears an edge. The
   server still walks the full range from the account's true start,
   so every balance in the window is the exact running balance; it
   also stamps each row with `lowAfter` (the lowest balance still
   ahead of that day over the whole walk), so the "next low" figure
   stays exact without the whole road on board. A fetched window is
   only APPLIED while the dot is at rest: a drag or a glide holds
   indices into the rows, and swapping the array mid-flight would
   move the road under the finger — the merge waits for the next
   settle. The window is trimmed back toward [viewed day − 3
   months, + 1 month] once it has grown well past that, always
   keeping today aboard: the "!" badge and the Coming up card
   answer for today, wherever the dot has wandered. */
let projFrom = null; // first loaded row's date
let projTo = null; // last loaded row's date
let projStartDate = null; // where the road itself begins (server horizon)
let projHorizonEnd = null; // where the road itself ends
let winFetchInFlight = false;
let winPending = null; // a fetched window waiting for a quiet moment
const WIN_EDGE_DAYS = 12; // reach for the next month when the dot gets this close to an edge
const WIN_MAX_SPAN = 215; // days of rows to keep aboard before trimming the far side

/** The working window around a day: 3 months back, 1 ahead. */
function windowAround(iso) {
  return { from: addMonthsISO(iso, -3), to: addMonthsISO(iso, 1) };
}

/** Ask the server for one window of the road (see the banner). */
async function fetchProjectionWindow(from, to) {
  return api(`/api/projection?days=370&from=${from}&to=${to}`);
}

/** The response's standing facts (household, warning line, low
    point, horizon) — shared by the fresh load and window merges. */
function takeProjectionMeta(data) {
  // The projection answers for the household being viewed: keep the
  // local picture (role, warning line) in step with the server's.
  if (data.household) {
    currentHousehold.ownerId = data.household.ownerId;
    currentHousehold.ownerEmail = data.household.ownerEmail;
    currentHousehold.role = data.household.role;
    document.body.classList.toggle('household-shared', isSharedHousehold());
    document.body.classList.toggle('household-readonly', householdReadOnly());
    renderSubStatus();
  }
  if (typeof data.cashThreshold === 'number') {
    cashThreshold = data.cashThreshold;
    thresholdSavedValue = cashThreshold;
    $('thresholdAmount').value = cashThreshold;
  }
  /* The reminder toggle answers for the household on screen (the
     owner's row), the same way the warning amount does. */
  if (typeof data.lowAlertDaily === 'boolean') {
    $('lowAlertDaily').checked = data.lowAlertDaily;
  }
  // The home readouts (current cash, next low) are renderDot's
  // job — it derives both from the rows themselves.
  projHasData = data.hasData !== false;
  if (data.horizon) {
    projStartDate = data.horizon.startDate;
    projHorizonEnd = data.horizon.endDate;
  }
}

/* Where the dot is, in dates — the only terms that survive a
   window swap. Rows are consecutive days, so an index is just a
   day count from the window's first date. */
function posToDate(pos) {
  if (!projRows.length || !projFrom) return null;
  return addDaysISO(projFrom, Math.round(pos));
}
function dateToPos(iso, frac) {
  if (!projRows.length || !projFrom || !iso) return 0;
  const i = diffDaysISO(projFrom, iso);
  return Math.min(projRows.length - 1, Math.max(0, i + (frac || 0)));
}
function captureDotPos() {
  const i = Math.floor(dotPos);
  return {
    date: posToDate(i),
    frac: dotPos - i,
    zeroDate: posToDate(dotRollZero),
    destDate: posToDate(dotDest),
  };
}
function applyDotPos(saved) {
  if (!saved || !saved.date) return;
  dotPos = dateToPos(saved.date, saved.frac);
  dotIdx = Math.round(dotPos);
  dotDest = dateToPos(saved.destDate, 0);
  if (saved.zeroDate) dotRollZero = dateToPos(saved.zeroDate, 0);
}

/* Round 50 (audit B-M4): a load-sequence counter. loadProjection
   used to apply whatever response arrived LAST, so a slow stale
   response (issued before a save) could land after the save's own
   reload and resurrect the pre-save road until the next reload.
   Now only the newest load may apply; a window fetch that was in
   flight across a reload is dropped the same way. */
let projEpoch = 0;
/* When the road last landed (round 58): the resume refresher
   below measures the projection's age against this stamp. */
let lastProjLoadAt = 0;

/** A full, fresh load of the road: fetch the window around
    today, adopt its rows, and put the dot back on the day it
    was standing on, upright and at rest. Runs at boot, after
    every edit, and on resume (refreshProjectionOnResume).
    Only the newest load applies — see the epoch note above.

    Round 68 (Daniel: "when you do an action on a future day,
    it always moves the dot back to today. me no want that"):
    this load used to re-anchor the dot to today unconditionally,
    so every action that reloads the road — marking a bill paid,
    punting it, adding or editing an entry — yanked the view
    home from whatever day was being looked at. Now the day in
    view is captured by date before the fetch (the same capture
    the window merge uses) and restored onto the fresh road;
    the fetch covers the union of today's window and the viewed
    day's window, so today stays aboard for the badge and the
    Coming up card while the viewed day stays aboard for the
    dot. At boot there is no road yet, nothing is captured, and
    the dot lands on today exactly as it always has. The
    round-58 resume refresh rides this same load, so a healed
    road keeps the day in view too — the data refreshes, the
    anchor doesn't move. */
async function loadProjection() {
  const epoch = ++projEpoch;
  const saved = captureDotPos();
  try {
    const todayWin = windowAround(todayISO());
    let { from, to } = todayWin;
    if (saved && saved.date) {
      const viewWin = windowAround(saved.date);
      if (viewWin.from < from) from = viewWin.from;
      if (viewWin.to > to) to = viewWin.to;
    }
    const data = await fetchProjectionWindow(from, to);
    if (epoch !== projEpoch) return; // a newer load owns the road now
    takeProjectionMeta(data);
    projRows = data.rows;
    lastProjLoadAt = Date.now();
    projFrom = data.window ? data.window.from : (projRows.length ? projRows[0].date : from);
    projTo = data.window ? data.window.to : (projRows.length ? projRows[projRows.length - 1].date : to);
    winPending = null;
    if (saved && saved.date && projRows.some((r) => r.date === saved.date)) {
      // The day in view survived the reload: stand the dot
      // back on it (position, destination and roll anchor all
      // restored by date, as the window merge does).
      applyDotPos(saved);
    } else {
      dotIdx = projRows.findIndex((r) => r.date === todayISO());
      if (dotIdx < 0) dotIdx = 0;
      dotPos = dotIdx;
      dotDest = dotIdx;
      // A fresh road starts with the dot upright, anchored here:
      // rotation is a pure function of travel away from this day.
      dotRollZero = dotIdx;
    }
    dotMoving = false;
    if (dotSettleTimer) { clearTimeout(dotSettleTimer); dotSettleTimer = null; }
    if (dotRollAnim) { cancelAnimationFrame(dotRollAnim); dotRollAnim = null; }
    dotGlide = false;
    dotGlideSlope = 0;
    applyRoll(rollFor(dotPos));
    syncWowBadge();
    syncPayPrompt();
    renderDot();
    if (data.source === 'manual' && !me.manualStartBalance && !data.rows.length) {
      showToast('Set a starting balance under Accounts in the menu to see MyCashDot in action.', 'ok');
    }
  } catch (err) {
    if (epoch !== projEpoch) return; // stale loads fail silently too
    if (err.status === 404 && isSharedHousehold()) {
      // The share went away (the owner took us off their list).
      showToast('That shared money isn\'t available anymore — back to your own.', 'warn');
      await switchHousehold(null);
      return;
    }
    showToast(`Couldn't load your money: ${err.message}`, 'warn');
  }
}

/* Round 58 (Daniel: "I saw old bills in today as Needs paying
   that were already paid"): the marks were never wrong. Every
   paid mark on his account sits under the exact landing date
   the engine reads, and a fresh load shows the panel right.
   What was stale was the PAGE: the app loaded its projection
   at boot and after its own edits, but never when it was
   simply brought back to the front — so an app left open on
   the phone kept telling the road as it was before a mark
   made anywhere else (another device, a buddy's phone) had
   landed, and Needs paying went on listing paid bills as
   waiting. Now, when the app becomes visible again and its
   road is more than a minute old, it quietly loads the
   projection afresh — the same reload every edit already
   makes — so the panel speaks from the marks as they are. */
const PROJ_RESUME_MIN_AGE_MS = 60 * 1000;

function refreshProjectionOnResume() {
  if (document.hidden) return;
  if ($('appView').classList.contains('hidden')) return; // signed out, or still booting
  if (Date.now() - lastProjLoadAt < PROJ_RESUME_MIN_AGE_MS) return; // just loaded — nothing to heal
  loadProjection().catch(() => {});
}
document.addEventListener('visibilitychange', refreshProjectionOnResume);
window.addEventListener('focus', refreshProjectionOnResume);

/** Grow the window one month on the side the dot is heading for.
    The fetch runs whenever it's asked for; the MERGE waits for
    the dot to be at rest (see applyPendingWindow). */
async function extendWindow(side) {
  if (winFetchInFlight || !projRows.length || !projFrom || !projTo) return;
  const from = side === 'back' ? addMonthsISO(projFrom, -1) : projFrom;
  const to = side === 'fwd' ? addMonthsISO(projTo, 1) : projTo;
  if (from === projFrom && to === projTo) return;
  winFetchInFlight = true;
  const epoch = projEpoch;
  try {
    const data = await fetchProjectionWindow(from, to);
    // Round 50 (B-M4): a full reload landed while this reach was
    // out — its window describes the old road (maybe the old
    // household); drop it instead of merging it over the new one.
    if (epoch !== projEpoch) { winFetchInFlight = false; return; }
    winPending = { data };
  } catch { /* a failed reach changes nothing — the road just ends where it did */ }
  winFetchInFlight = false;
  applyPendingWindow();
}

/** Merge a fetched window into the road — but only at rest,
    and preserving the dot's day by date across the swap. */
function applyPendingWindow() {
  if (!winPending) return;
  if (dotMoving || dotAnim) return; // never swap the road mid-drag or mid-glide
  const { data } = winPending;
  winPending = null;
  const saved = captureDotPos();
  takeProjectionMeta(data);
  projRows = data.rows;
  if (data.window) { projFrom = data.window.from; projTo = data.window.to; }
  applyDotPos(saved);
  trimWindow();
  syncWowBadge();
  syncPayPrompt();
  renderDot();
  maybeExtendWindow(); // still near an edge? reach for the next month too
}

/** Trim the far side once the window has grown well past the
    working span, keeping [viewed day − 3 months, + 1 month] plus a
    small margin — and always keeping today aboard. Pure slicing:
    no fetch, and the dot's day is preserved by date. */
function trimWindow() {
  if (!projRows.length || !projFrom || !projTo) return;
  if (diffDaysISO(projFrom, projTo) <= WIN_MAX_SPAN) return;
  const dotDate = posToDate(Math.round(dotPos));
  if (!dotDate) return;
  const today = todayISO();
  let keepFrom = addDaysISO(addMonthsISO(dotDate, -3), -10);
  let keepTo = addDaysISO(addMonthsISO(dotDate, 1), 10);
  if (keepFrom > today) keepFrom = today; // today never leaves the road
  if (keepTo < today) keepTo = today;
  if (keepFrom <= projFrom && keepTo >= projTo) return;
  const saved = captureDotPos();
  const from = keepFrom > projFrom ? keepFrom : projFrom;
  const to = keepTo < projTo ? keepTo : projTo;
  projRows = projRows.filter((r) => r.date >= from && r.date <= to);
  if (!projRows.length) return;
  projFrom = projRows[0].date;
  projTo = projRows[projRows.length - 1].date;
  applyDotPos(saved);
}

/** Is the dot near an edge it can grow past? Called whenever the
    dot settles on a day; starts the fetch (the merge itself waits
    for rest — and this is also the retry for a pending merge). */
function maybeExtendWindow() {
  if (!projRows.length) return;
  if (winPending) { applyPendingWindow(); return; }
  if (winFetchInFlight) return;
  const idx = Math.round(dotPos);
  if (idx >= projRows.length - 1 - WIN_EDGE_DAYS && projHorizonEnd && projTo < projHorizonEnd) {
    extendWindow('fwd');
  } else if (idx <= WIN_EDGE_DAYS && projStartDate && projFrom > projStartDate) {
    extendWindow('back');
  }
}

/* --------------------- dot-first home + views --------------------- */
/* The home view is the dot — and the dot never moves. It sits pinned
   to the center of the stage while the background (one thick line:
   the trending cash) pans beneath it; the line's height where it
   passes under the dot is the selected day's balance. Home ends at
   the verse bar; every other panel lives behind the drawer. */
let projRows = [];
let projHasData = true; // false until the account has anything in it
let dotIdx = 0;
let dotPos = 0; // fractional day position — the background pans, the dot never moves
let dotDest = 0; // where the current glide is headed
let dotRollDeg = 0; // the rotation actually on the ball right now, in degrees
let dotRollZero = 0; // the dotPos where the ball's rotation is 0 (its rest anchor)
let dotMoving = false; // a drag gesture is in progress — recompute is deferred
let dotSettleTimer = null; // fires when a drag pauses (~120ms without a move)
let dotRollAnim = null; // rAF id of the roll-settle tween, when one is running
let dotGlide = false; // a dotGo glide is animating — it owns the roll meanwhile
let dotGlideK = 0; // the running glide's eased progress, for the roll lerp
let dotGlideRollFrom = 0; // the roll the running glide started from
let dotGlideRollTo = 0; // the roll the running glide is headed to
const PX_PER_DAY = 120; // stage pixels per day — the dot-drag and the canvas share this (40 → 60 in round 26; round 27 first quadrupled it to 240, then Daniel halved the jump: 120, double the old 60)
const ROAD_TOP_PAD = 56; // scale only since round 28: the road's range is spread over the
const ROAD_BOT_PAD = 56; // stage height minus these two pads to get px-per-dollar — the world then pans so the dot sits at centre, so the pads no longer place anything on screen
let dotAnim = null;
let cashThreshold = 500; // below this much cash, the line turns red (user setting)
let thresholdSavedValue = null; // the warning amount the server last confirmed (settings auto-save)
let glassesStyle = 'none'; // the dot's glasses: 'none' | 'round' | 'square' | 'sun' (user setting)

/** Put the chosen glasses on the dot (and in step in Settings). */
function applyGlasses() {
  const dot = $('bigDot');
  if (dot) dot.dataset.glasses = glassesStyle;
  const sel = $('glassesSelect');
  if (sel) sel.value = glassesStyle;
  setFaviconForGlasses();
}

const FAVICON_GLASSES = ['round', 'square', 'sun', 'star', 'heart', 'aviator', 'readers'];

/** The browser tab wears the same glasses as the dot (Daniel,
 *  round 27): point the SVG tab icon at the pre-drawn variant for
 *  the saved style. Runs wherever applyGlasses runs — on load and
 *  the moment glasses change in Settings — so no reload is needed.
 *  Signed-out (and anyone whose style is "none") keeps the plain
 *  /favicon.svg the page shipped with. The .ico link stays the
 *  plain face: browsers that take the SVG (all modern ones) get
 *  the styled icon; the .ico is only the no-SVG fallback. The PWA
 *  and apple-touch icons stay the plain face too — an installed
 *  app's icon can't follow a per-user setting. */
function setFaviconForGlasses() {
  const link = document.querySelector('link#faviconSvg');
  if (!link) return;
  const want = FAVICON_GLASSES.includes(glassesStyle)
    ? `/favicon-glasses-${glassesStyle}.svg`
    : '/favicon.svg';
  if (link.getAttribute('href') !== want) link.setAttribute('href', want);
}
let currentView = 'home';
const VIEW_IDS = {
  home: 'viewHome',
  bills: 'viewBills',
  adhoc: 'viewAdhoc',
  addBill: 'viewAddBill',
  addAdhoc: 'viewAddAdhoc',
  accounts: 'accountsPanel',
  billing: 'viewBilling',
  buddies: 'viewBuddies',
  export: 'viewExport',
  settings: 'viewSettings',
};

function showView(name) {
  if (!VIEW_IDS[name]) return;
  // Free edition has no Billing view at all — anywhere the full
  // edition would send someone there, Home is the honest landing.
  if (name === 'billing' && freeEdition()) name = 'home';
  currentView = name;
  // The header is the framed Home screen's title bar (hairline
  // under it) only while Home is the view on show.
  document.body.classList.toggle('home-view', name === 'home');
  if (name !== 'home') closeDotPanel();
  for (const [key, id] of Object.entries(VIEW_IDS)) {
    $(id).classList.toggle('hidden', key !== name);
  }
  document.querySelectorAll('.drawer-item').forEach((b) =>
    b.classList.toggle('active', b.dataset.view === name));
  closeDrawer();
  countViewPath(`/app/${name}`);
  if (name === 'home') renderDot();
  if (name === 'buddies') loadBuddies();
  window.scrollTo(0, 0);
}

function openDrawer() {
  $('drawer').classList.add('open');
  $('scrim').classList.remove('hidden');
}
function closeDrawer() {
  $('drawer').classList.remove('open');
  $('scrim').classList.add('hidden');
}
$('menuBtn').addEventListener('click', openDrawer);
$('scrim').addEventListener('click', closeDrawer);
document.querySelectorAll('.drawer-item').forEach((b) =>
  b.addEventListener('click', () => {
    showView(b.dataset.view);
    if (b.dataset.view === 'home') playDotIntro(); // coming home re-forms the drop
  }));

/* Round 25: every view that isn't Home carries the same way back —
   a "← Home" button at its top — so nobody has to open the drawer
   just to get home. The Add panels (their own views now) carry it
   too, plus a "Back to the list" for the list they came from. */
document.querySelectorAll('.back-home').forEach((b) =>
  b.addEventListener('click', () => { showView('home'); playDotIntro(); }));
$('addBillBtn').addEventListener('click', () => showView('addBill'));
$('addAdhocBtn').addEventListener('click', () => showView('addAdhoc'));
$('billAddBack').addEventListener('click', () => showView('bills'));
$('adhocAddBack').addEventListener('click', () => showView('adhoc'));

/** Scale for the dot stage: fit to THIS pay cycle — a few days back
    through the low point and the payday that ends it — so a dip toward
    the low point moves the dot a clearly visible distance. (Fitting to
    months of accumulating paychecks stretched the scale until a $370
    dip moved the dot ~15px.) Balances beyond the cycle clamp at the
    stage edges; the number still reads. */
function dotScale() {
  const rows = projRows;
  const t = rows.findIndex((r) => r.date === todayISO());
  const ti = t >= 0 ? t : 0;
  // Round 27 (Daniel): the graph's vertical bounds are the road's
  // own — 0 at the bottom and the highest balance anywhere on the
  // loaded road at the top. The old scale zoomed to a window
  // around today, so a higher stretch further along could shoot
  // clean off the top of the stage. If the road dips below zero,
  // the bottom follows it to the lowest point instead (and
  // drawDotCanvas draws a zero hairline), so the line still never
  // leaves the stage.
  let lo = 0;
  let hi = 0;
  for (const r of rows) {
    if (r.balance < lo) lo = r.balance;
    if (r.balance > hi) hi = r.balance;
  }
  // A nearly flat road still gets a readable span.
  if (hi - lo < 100) hi = lo + 100;
  // Daniel's refinement (round 27): not flush. A 5%-of-the-range
  // buffer at both ends — 0 floats a little above the stage's
  // bottom edge, and the road's highest point sits a little below
  // its top — so the road lives inside the view with air around
  // it, never painted edge to edge.
  const pad = (hi - lo) * 0.05;
  return { lo: lo - pad, hi: hi + pad, todayBal: rows[ti] ? rows[ti].balance : 0 };
}

/** Index of today's row in the projection (rows can start in the past). */
function todayIdx() {
  const t = projRows.findIndex((r) => r.date === todayISO());
  return t >= 0 ? t : 0;
}

/** The next low after a given row (today, unless one is passed):
    the lowest balance on any day strictly AFTER that row, across
    the whole projection — not just the dip before the next payday
    (the server's summary figure is that narrower thing). The first
    day that reaches the minimum is the one named. Round 25: the
    road is windowed, so the days after this one may not be loaded
    — the server stamps every row with `lowAfter`, this same figure
    computed over its full walk, and that is what answers. Rows
    from an older server (no stamp) fall back to the local scan. */
function nextFutureLow(fromIdx) {
  if (!projRows.length) return null;
  const from = fromIdx === undefined ? todayIdx() : fromIdx;
  const row = projRows[from];
  if (row && row.lowAfter !== undefined) {
    return row.lowAfter ? { amount: row.lowAfter.amount, date: row.lowAfter.date } : null;
  }
  let best = null;
  for (let i = from + 1; i < projRows.length; i++) {
    if (!best || projRows[i].balance < best.amount) {
      best = { amount: projRows[i].balance, date: projRows[i].date };
    }
  }
  return best;
}

/* ---------------- the dot's face, and its roll ----------------
   The dot is a paint drop with a face, and the whole ball — face
   and glasses alike — is what rolls. The roll itself is rolling
   without slipping, and it is a pure function of position: the
   rotation that belongs to a day is its travel away from the rest
   anchor (dotRollZero) at PX_PER_DAY stage pixels per day, divided
   by the radius. There is no per-frame delta accumulation and no
   shared anchor for the drags and glides to desync — an earlier
   build accumulated deltas through one, and a poisoned frame (a
   NaN slipping into dotPos on the backward path) froze the dot
   solid for good. A pure function can't drift, can't freeze, and
   runs to any angle in either direction; and should a bad position
   ever slip in, renderDot resets it to today rather than letting
   it stick.

   While a drag is actively moving, the expensive recompute waits:
   renderDot only pans the canvas (cheap drawing — earlier rounds
   require the line to track the finger live). The figures and
   the roll are applied once, when the movement
   stops — on release (the snap glide rolls through the whole
   drag's accumulated turn as it settles) or after a ~120ms pause
   mid-drag. When the roll settles, the dot eases the last partial
   turn out, so at rest it always sits upright, face up, on
   whatever day it stopped. */
function prefersReduced() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
/** The dot's radius in px, measured from the laid-out element
    (CSS owns the size; the roll math needs the number). */
function dotRadius() {
  return ($('bigDot').offsetHeight || 96) / 2;
}
/** The rotation that belongs to a (fractional) day position. */
function rollFor(pos) {
  if (prefersReduced()) return 0;
  return ((pos - dotRollZero) * PX_PER_DAY * 180) / (Math.PI * dotRadius());
}
function applyRoll(deg) {
  dotRollDeg = deg;
  const ball = $('dotBall');
  if (ball) ball.style.transform = prefersReduced() || deg === 0 ? '' : `rotate(${deg}deg)`;
}
let dotGlideSlope = 0; // the running glide's slope (hill physics): > 0 climbing, < 0 descending, 0 when no glide

/** The dot's mood, read off the signals that already exist: while
    a glide runs, its slope speaks — happy-effort climbing (happy,
    but working hard), sad rolling down — and at rest the day
    under the dot speaks: worried when it sits under the warning
    line, content when it doesn't. During a drag the recompute
    defers like everything else, so the face keeps the mood it
    had until the settle — with one exception (round 43 audit):
    grabbing the dot mid-glide resets the face to the standing
    day's rest mood at the grab, so a transient glide face never
    rides through a whole drag. */
/** The wow test (round 22, narrowed round 46): is a pay-it-myself
    bill due ON the day at index `idx` itself — that day only?
    Round 22 gave the face a 7-day window from the standing day,
    so the dot stayed surprised all week over a bill due days
    later. Daniel (Dec 18, 2026): "I want the surprise face to go
    away if all the bills are paid that are due today" — the
    window is revoked. The face now judges the standing day
    exactly like the worried face does: an occurrence due on the
    standing day, unpaid and unskipped, triggers it; an overdue
    occurrence from an earlier day does NOT (the badge and the
    pay prompt still cover overdue — the face is per-standing-day),
    and neither does one due later in the week. Paying the last
    bill due on the standing day clears the face at once. */
function wowDueFrom(idx) {
  if (!projRows.length || idx < 0) return false;
  for (const item of projRows[idx].due || []) {
    if (item.paySelf && item.kind === 'bill' && !item.skipped && !item.paid) return true;
  }
  return false;
}

function updateDotExpr() {
  let expr = 'content';
  if (dotGlide && dotGlideSlope > 0.04) expr = 'happy-effort';
  else if (dotGlide && dotGlideSlope < -0.04) expr = 'sad';
  else if (wowDueFrom(dotIdx)) expr = 'wow';
  else {
    const row = projRows[dotIdx];
    if (row && row.balance < cashThreshold) expr = 'worried';
  }
  const dot = $('bigDot');
  if (dot && dot.dataset.expr !== expr) dot.dataset.expr = expr;
}

/** The badge's test (round 36, Daniel: "make the ! only show if
    something is due TODAY, not tomorrow"): is a pay-it-myself
    bill due TODAY or already OVERDUE — any overdue age — still
    unpaid and unskipped? The badge means "act today," never
    "something's coming": a bill due tomorrow must not light it.
    Overdue stays lit at any age — a bill that came due and was
    never paid must not lose its alarm. (Daniel named only the
    future exclusion; the overdue inclusion is the reading this
    ships with, flagged to him.) The scan walks the loaded road
    from its first day through today. */
function badgeDueNow() {
  if (!projRows.length) return false;
  const t = todayIdx();
  if (t < 0) return false;
  for (let i = 0; i <= t; i++) {
    for (const item of projRows[i].due || []) {
      if (item.paySelf && item.kind === 'bill' && !item.skipped && !item.paid) return true;
    }
  }
  return false;
}

/** The "!" badge answers for TODAY, wherever the dot is browsing:
    it shows when a pay-it-myself bill is due today or overdue
    (badgeDueNow). The wow FACE (round 46) judges the standing
    day the same way for dues ON that day — surprise no longer
    runs ahead of the calendar. The one divergence left: an
    OVERDUE bill lights the badge but not the face, because the
    face reads only the day under the dot. */
function syncWowBadge() {
  const badge = $('dotWowBadge');
  if (badge) badge.classList.toggle('hidden', !badgeDueNow());
}

/** The pay prompt (round 29, Daniel): the badge and the wow face
    lit up for his UR Medicine bill, but he "can't see any prompts
    indicating I need to pay" — because the only words about it
    lived inside the hover panel: "Needs paying" there only names
    bills due today or just overdue (his was 4 days out), and the
    Coming up list's 6 slots were filled by tomorrow's payday crowd
    before its turn. So the prompt stands on the stage itself,
    under the figures, on a fresh load with no tap at all.
    Round 29 gave it a window of its own (3 days overdue through 6
    ahead) and round 36 narrowed only the BADGE to due-today-or-
    overdue, leaving the prompt wider. Round 40 (Daniel's phone
    screenshot, Dec 17: the prompt naming a TOMORROW bill —
    "I still see alerts for tomorrow") aligns the two: the prompt
    answers to badgeDueNow's rule exactly — pay-it-myself bills
    due TODAY or OVERDUE (any age), unpaid and unskipped, soonest
    first — so the prompt is up exactly when the badge is lit,
    names the same soonest bill, and its "+ N more to pay" counts
    only that set. Paying from it steps within that set only,
    never to a tomorrow bill. The wow FACE joined the same
    standing-day rule in round 46 (see wowDueFrom). */
function payCandidates() {
  if (!projRows.length || !projHasData) return [];
  const t = todayIdx();
  if (t < 0) return [];
  const out = [];
  for (let i = 0; i <= t; i++) {
    for (const item of projRows[i].due || []) {
      if (item.paySelf && item.kind === 'bill' && !item.skipped && !item.paid && item.billId) {
        out.push({ item, date: projRows[i].date });
      }
    }
  }
  return out; // rows walk forward in time, so this is soonest-first
}

let payPromptSig = '';
function syncPayPrompt() {
  const box = $('payPrompt');
  if (!box) return;
  const cands = payCandidates();
  const stage = $('dotStage');
  if (!cands.length) {
    box.classList.add('hidden');
    stage.classList.remove('has-pay-prompt');
    payPromptSig = '';
    return;
  }
  const { item, date } = cands[0];
  const sig = `${item.billId}|${date}|${cands.length}`;
  box.classList.remove('hidden');
  stage.classList.add('has-pay-prompt');
  if (sig === payPromptSig) return; // same prompt — leave the DOM (and its focus) alone
  payPromptSig = sig;
  const today = todayISO();
  const when = date === today ? 'due today'
    : date < today ? `was due ${shortDay(date)}`
      : `due ${shortDay(date)}`;
  const text = $('payPromptText');
  text.textContent = '';
  const strong = document.createElement('strong');
  strong.textContent = item.name;
  text.append(
    document.createTextNode('You pay this one yourself: '),
    strong,
    document.createTextNode(` — ${money(item.amount)}, ${when}.`),
  );
  const more = $('payPromptMore');
  if (cands.length > 1) {
    more.textContent = `+ ${cands.length - 1} more to pay`;
    more.classList.remove('hidden');
  } else {
    more.textContent = '';
    more.classList.add('hidden');
  }
  const btn = $('payPromptBtn');
  btn.classList.toggle('hidden', householdReadOnly());
  btn.disabled = false;
}

$('payPromptBtn').addEventListener('click', async () => {
  const cands = payCandidates();
  if (!cands.length) return;
  const { item, date } = cands[0];
  const btn = $('payPromptBtn');
  btn.disabled = true;
  try {
    await api(`/api/bills/${item.billId}/paid`, { method: 'PUT', body: { date } });
    showToast('Paid — nice and done.');
    await loadProjection();
  } catch (err) {
    showToast(err.message, 'warn');
    btn.disabled = false;
  }
});

/** The badge is a button (round 27, Daniel): tapping it must GUIDE
    the person into what to do, not just sit there meaning
    something. So a tap opens the dot panel on the Needs paying
    list — where the next step is written out in plain words —
    flashes that list so the eye lands on it, and puts keyboard
    focus on the first "Mark as paid" still waiting, so Enter does
    the thing. Marking it paid clears the badge (syncWowBadge runs
    on every projection load). */
function guideToNeedsPaying() {
  // Round 29: the guidance lands on the stage's own pay prompt —
  // the plain-words card that is already sitting under the figures
  // naming the bill and carrying its Mark as paid button. Flash it
  // and put the button under the user's finger. (The panel route
  // below remains as the fallback for the rare moment the prompt
  // isn't up — e.g. a look-only buddy, whose prompt has no button
  // to focus, still gets the flash on the prompt itself.)
  const box = $('payPrompt');
  if (box && !box.classList.contains('hidden')) {
    box.classList.remove('dp-guided');
    void box.offsetWidth; // restart the flash if it's tapped twice
    box.classList.add('dp-guided');
    setTimeout(() => box.classList.remove('dp-guided'), 1900);
    const btn = $('payPromptBtn');
    if (btn && !btn.classList.contains('hidden')) btn.focus({ preventScroll: true });
    return;
  }
  openDotPanel();
  // Land on the row that actually needs doing. Since round 36
  // the badge means due today or overdue, and Needs paying holds
  // exactly those bills — so its first waiting "Mark as paid" is
  // the target. (Coming up is checked second, belt and braces —
  // since round 45 it never repeats a Needs paying row, so a hit
  // there is a future self-paid bill, still a sane place to land.)
  // Either way: scroll the row into view inside the card, flash
  // it, and put its Mark as paid under the user's finger
  // (keyboard focus included).
  const panel = $('dotPanel');
  const btn = panel.querySelector('#dpNeedsList .n7-paid-btn:not(.is-paid)')
    || panel.querySelector('#dpBills .n7-paid-btn:not(.is-paid)');
  if (!btn) return;
  const row = btn.closest('.n7-row') || btn;
  row.scrollIntoView({ block: 'nearest' });
  row.classList.remove('dp-guided');
  void row.offsetWidth; // restart the flash if it's tapped twice
  row.classList.add('dp-guided');
  setTimeout(() => row.classList.remove('dp-guided'), 1900);
  btn.focus({ preventScroll: true });
}
$('dotWowBadge').addEventListener('click', guideToNeedsPaying);
/** Tween the shown rotation to a target, easing out. */
function animateRollTo(targetDeg, ms, onDone) {
  if (dotRollAnim) { cancelAnimationFrame(dotRollAnim); dotRollAnim = null; }
  const from = dotRollDeg;
  if (prefersReduced() || !ms || from === targetDeg) {
    applyRoll(targetDeg);
    if (onDone) onDone();
    return;
  }
  const start = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - start) / ms);
    applyRoll(from + (targetDeg - from) * (1 - Math.pow(1 - k, 3)));
    if (k < 1) dotRollAnim = requestAnimationFrame(step);
    else { dotRollAnim = null; if (onDone) onDone(); }
  };
  dotRollAnim = requestAnimationFrame(step);
}
/** Movement has stopped: ease the roll upright (the nearest
    whole turn to the rotation the travel earned), and re-anchor
    there — so the resting dot is always upright, and the next
    trip rolls from exactly here. */
function settleRoll() {
  // A window merge that was waiting for the dot to rest lands
  // BEFORE the roll settles, so the settle works on the new rows.
  applyPendingWindow();
  updateDotExpr();
  const target = Math.round(rollFor(dotPos) / 360) * 360;
  animateRollTo(target, 260, () => {
    dotRollZero = dotPos;
    applyRoll(0);
  });
}
/** The deferred recompute, painted for the day under the dot: the
    quiet date line, the two headline figures (current cash as of
    that day, and the lowest balance still ahead of it), the warn
    states, and the way back to today. */
function paintDotFigures() {
  const row = projRows[dotIdx];
  if (!row) return;
  const isToday = row.date === todayISO();
  $('dotDate').textContent = prettyDate(row.date) + (isToday ? ' (today)' : '');
  $('figCurrent').textContent = money(row.balance);
  // The label names the day you're standing on (round 27, Daniel):
  // today's money is "Current cash"; a future day's money is the
  // cash that will be available then, so it says "Available Cash";
  // a past day gets its own plain words instead of borrowing
  // today's. (The dot panel's cash row follows the same rule —
  // round 29 made it show the day you're standing on too.)
  const figLabel = $('figCurrentLabel');
  if (figLabel) {
    const today = todayISO();
    figLabel.textContent = row.date > today ? 'Available Cash' : row.date < today ? 'Cash that day' : 'Current cash';
  }
  $('dotFigTop').classList.toggle('below', row.balance < cashThreshold);
  const low = nextFutureLow(dotIdx);
  const figLow = $('figLow');
  figLow.textContent = low ? money(low.amount) : 'No lower days ahead';
  figLow.classList.toggle('none-ahead', !low);
  $('figLowSub').textContent = low ? `Next low · ${shortDay(low.date)}` : '';
  $('dotFigBottom').classList.toggle('below', !!low && low.amount < cashThreshold);
  $('bigDot').classList.toggle('warn', row.balance < cashThreshold);
  $('dotToday').classList.toggle('hidden', isToday);
  updateDotExpr();
  // The dot is resting on this day: if a window edge is close,
  // reach for the next month (the fetch may already be in flight;
  // the merge waits for true rest inside applyPendingWindow).
  maybeExtendWindow();
}
/** A drag has paused (~120ms without a move): settle everything
    for the day it's resting on, even though the finger is still
    down. If the drag resumes, the recompute defers again. */
function dragPauseSettle() {
  dotSettleTimer = null;
  if (!dotMoving || !projRows.length) return;
  paintDotFigures();
  if (dotPanelOpen) refreshDotPanel();
  settleRoll();
}
function armSettleTimer() {
  if (dotSettleTimer) clearTimeout(dotSettleTimer);
  dotSettleTimer = setTimeout(dragPauseSettle, 120);
}

/** The verse grows with the distance (round 29, Daniel): "as you
    scroll further to the right, can the verse text get bolder and
    bigger subtly? Not a lot, but enough to notice." The growth is
    tied to how far AHEAD of today the dot is standing: nothing at
    today (or in the past), easing to full effect at 35 days out —
    +55% size, weight 600 → 700. (The ramp's history: round 29
    +11% at 80 days; round 60 +22% at 50; round 61 +30% at 40 —
    and +30% was a fit ceiling, not a pick: the line-height was
    locked in px so the bar's height could never move, and a
    wrapped sentence would have moved it. Round 62, Daniel asked
    for "even more obvious" a second time and took the trade he
    had been offered: the bar MAY grow taller now. style.css
    scales the line-height with this same variable, so the whole
    passage zooms proportionally and the bar grows smoothly with
    the ramp; the stage above gives up the room through the
    frame's flex layout, and the canvas refits from the stage's
    live height on every draw — the round-56 machinery. +55% at
    35 days is probe-chosen (round62-probe.js, reference
    browser): at full growth the desktop bar goes 156 -> 209px
    at 1280 wide (no wraps, stage 679 -> 626) and 156 -> 283px
    at 1024 wide (two sentences wrap near the top of the ramp —
    the accepted trade — stage 547 -> 420, panel still opens
    and scrolls); the phone bar goes 144 -> 253px (stage
    643 -> 534; with the panel open the bar hides, round 56, so
    the panel gets the full stage). Nothing clips and nothing
    overflows sideways at any scale on any of the three
    viewports. +60% also fit, but at 1024x768 it left the dot
    panel's scroll window a ~44px sliver; +55% keeps the stage
    at 420px there and sits mid-band of the ask.) It rides
    --verse-scale, a CSS variable the verse bar's blockquote
    multiplies its size and line-height by. dotPos is
    fractional, so the growth tracks glides and drags smoothly
    rather than jumping at the settle; the write itself is
    guarded so a steady position costs nothing per frame. */
let verseScaleShown = 1;
function updateVerseGrowth() {
  const bar = document.querySelector('.verse-bar');
  if (!bar) return;
  let scale = 1;
  let weight = 600;
  if (projRows.length) {
    const ahead = Math.max(0, dotPos - todayIdx());
    const t = Math.min(1, ahead / 35);
    scale = 1 + 0.55 * t;
    weight = Math.round(600 + 100 * t);
  }
  if (Math.abs(scale - verseScaleShown) < 0.0005) return;
  verseScaleShown = scale;
  bar.style.setProperty('--verse-scale', scale.toFixed(4));
  const bq = bar.querySelector('blockquote');
  if (bq) bq.style.fontWeight = String(weight);
}

function renderDot() {
  const has = projRows.length > 0 && projHasData;
  updateVerseGrowth();
  $('dotEmpty').classList.toggle('hidden', has);
  $('bigDot').classList.toggle('hidden', !has);
  $('dotDetail').classList.toggle('hidden', !has);
  $('dotFigs').classList.toggle('hidden', !has);
  syncDragHint();
  if (!has) {
    $('payPrompt').classList.add('hidden');
    $('dotStage').classList.remove('has-pay-prompt');
    $('dotDate').textContent = '—';
    $('figCurrent').textContent = '—';
    $('figLow').textContent = '—';
    $('figLowSub').textContent = '';
    drawDotCanvas();
    return;
  }
  dotPos = Math.min(projRows.length - 1, Math.max(0, dotPos));
  if (!Number.isFinite(dotPos)) dotPos = todayIdx(); // never let a bad position freeze the dot
  dotIdx = Math.round(dotPos);
  if (!dotMoving) {
    paintDotFigures();
    if (dotGlide) {
      // The running glide owns the roll: it lerps from the
      // rotation the drag left behind to the rotation the target
      // day earns, on the glide's own eased progress — so a
      // release rolls through the whole drag's accumulated turn.
      applyRoll(dotGlideRollFrom + (dotGlideRollTo - dotGlideRollFrom) * dotGlideK);
    } else if (!dotRollAnim) {
      applyRoll(rollFor(dotPos));
    }
    if (dotPanelOpen) refreshDotPanel();
  }
  drawDotCanvas();
}

/** The stage's background: one thick, smooth line — the trending
    cash — over a soft fill, with a faint hairline at today's balance
    level. The world pans sideways under the dot for the days; up
    and down it pans too (round 28): the dot is pinned to the
    stage's vertical centre, and the line is drawn to the road's
    own scale (0 at the bottom of the range, the highest balance
    at the top) but shifted so the day under the dot sits exactly
    at centre height — so the dot is always exactly ON the line.
    Wherever the cash drops below the warning amount
    (cashThreshold, default $500), the line turns red. */
function drawDotCanvas() {
  const cv = $('dotCanvas');
  const stage = $('dotStage');
  if (!cv || !stage) return;
  const W = stage.clientWidth;
  const H = stage.clientHeight;
  if (!W || !H) return;
  const dpr = window.devicePixelRatio || 1;
  const pw = Math.round(W * dpr);
  const ph = Math.round(H * dpr);
  if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  // No data yet (a brand-new account): paint NOTHING. The projection
  // still returns rows for such an account — all-zero balances — and
  // drawing them laid a flat red line (zero is under the warning
  // amount) behind the translucent empty-state veil, where it showed
  // through as a stray pink bar. The veil owns the stage until the
  // account has something in it (the same test renderDot makes).
  if (!projRows.length || !projHasData) return;
  const { lo, hi, todayBal } = dotScale();
  // The balance under the dot right now (between days while gliding).
  const iA = Math.floor(dotPos);
  const iB = Math.min(projRows.length - 1, iA + 1);
  const selBal = projRows[iA].balance + (projRows[iB].balance - projRows[iA].balance) * (dotPos - iA);
  // Round 28 (Daniel): the dot stays at the stage's vertical
  // CENTRE and the world pans up and down behind it. The round-27
  // scale is untouched — it still sets px-per-dollar (the road's
  // range, 5% buffer at both ends, spread over the stage height
  // between the two pads). What changed is only the viewport
  // offset: the whole mapping shifts by whatever puts the
  // selected day's point at centre height. It's recomputed from
  // the dot's animated position every frame, so glides and drags
  // carry the world with the dot, locked to it — no lag, no
  // spring. The road's far peak or dip leaving the stage while
  // the dot sits at the opposite extreme is the model Daniel
  // asked for, not a bug. The stage learns the dot's height
  // through --dot-y — now always the centre — and the dot, its
  // "!" badge and its figures all anchor to it in the CSS.
  const pxPer = (H - ROAD_TOP_PAD - ROAD_BOT_PAD) / (hi - lo); // stage pixels per dollar
  const yAbs = (bal) => ROAD_TOP_PAD + (hi - bal) * pxPer;
  const offY = H / 2 - yAbs(selBal);
  const y = (bal) => yAbs(bal) + offY;
  const yDot = H / 2;
  stage.style.setProperty('--dot-y', `${yDot.toFixed(1)}px`);

  // Today's level: a faint hairline across the graph, so the line
  // crossing above or below it reads as up or down from today.
  ctx.beginPath();
  ctx.setLineDash([5, 6]);
  ctx.moveTo(0, y(todayBal));
  ctx.lineTo(W, y(todayBal));
  ctx.strokeStyle = 'rgba(100, 116, 139, 0.38)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.setLineDash([]);

  // When the road dips under water, zero gets its own solid
  // hairline — that's the line that matters down there.
  if (lo < 0) {
    ctx.beginPath();
    ctx.moveTo(0, y(0));
    ctx.lineTo(W, y(0));
    ctx.strokeStyle = 'rgba(100, 116, 139, 0.55)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  const cx = W / 2;
  const px = PX_PER_DAY; // stage pixels per day while panning
  const i0 = Math.max(0, Math.floor(dotPos - cx / px) - 2);
  const i1 = Math.min(projRows.length - 1, Math.ceil(dotPos + cx / px) + 2);
  const pt = (i) => [cx + (i - dotPos) * px, y(projRows[i].balance)];
  const trace = () => {
    ctx.beginPath();
    let p = pt(i0);
    ctx.moveTo(p[0], p[1]);
    for (let i = i0 + 1; i <= i1; i++) {
      const q = pt(i);
      ctx.quadraticCurveTo(p[0], p[1], (p[0] + q[0]) / 2, (p[1] + q[1]) / 2);
      p = q;
    }
    ctx.lineTo(p[0], p[1]);
  };
  const fillUnder = (style) => {
    trace();
    const a = pt(i0);
    const b = pt(i1);
    ctx.lineTo(b[0], H);
    ctx.lineTo(a[0], H);
    ctx.closePath();
    ctx.fillStyle = style;
    ctx.fill();
  };
  const strokeLine = (style) => {
    trace();
    ctx.strokeStyle = style;
    ctx.lineWidth = 10;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
  };
  // Below the warning amount, everything is red. Drawing the same
  // path again, clipped to the strip under the warning level, puts
  // the color change exactly where the line crosses it.
  const ty = y(cashThreshold);
  const clippedBelow = (fn) => {
    if (ty >= H) return; // the whole view is under the line — nothing to tint
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, Math.max(0, ty), W, H);
    ctx.clip();
    fn();
    ctx.restore();
  };
  fillUnder('rgba(96, 155, 240, 0.10)');
  strokeLine('#6fa8ec');
  clippedBelow(() => strokeLine('#e05252'));

  // Every bill and paycheck, marked where it actually lands: a
  // small dot riding the line at that day — green just above the
  // line for money in, red just below it for money out. A day with
  // several stacks them a step further out instead of hiding them
  // behind each other. One-time entries get a small neutral dot on
  // the line itself; a skipped bill shows as a faint grey dot.
  const marker = (x, yy, r, style) => {
    ctx.beginPath();
    ctx.arc(x, yy, r, 0, Math.PI * 2);
    ctx.fillStyle = style;
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.stroke();
  };
  for (let i = i0; i <= i1; i++) {
    const due = projRows[i].due || [];
    if (!due.length) continue;
    const [mx, my] = pt(i);
    let up = 0;
    let down = 0;
    for (const d of due) {
      if (d.kind === 'income') {
        marker(mx, my - 11 - up * 8, 3.6, d.skipped ? 'rgba(100, 116, 139, 0.45)' : 'rgba(21, 128, 61, 0.9)');
        up++;
      } else if (d.kind === 'bill') {
        marker(mx, my + 11 + down * 8, 3.6, d.skipped ? 'rgba(100, 116, 139, 0.45)' : 'rgba(224, 82, 82, 0.88)');
        down++;
      } else {
        marker(mx, my, 2.8, 'rgba(100, 116, 139, 0.7)');
      }
    }
  }

  // Day numbers (round 38, Daniel: "label the days in the timeline
  // somehow / minimalistic, so you know what day number at least"):
  // the day-of-month in small, quiet type just under the line at
  // each day — no boxes, no badges. They are drawn with the world,
  // so they pan in both axes with their day. Three placement rules
  // keep them collision-free: they sit under the day's own stack of
  // bill markers (however deep that stack runs — payday is the
  // deep case), they step aside for the dot itself (the day under
  // the dot is covered by it, and that day's full date is already
  // printed under the dot in the DOM), and the first of a month
  // quietly carries its month ("Jan 1"). Today's number, when it's
  // on stage and not under the dot, takes a touch more weight as
  // an anchor. At 120px per day a number is ~12px wide, so nothing
  // crowds even on a phone — no thinning needed.
  const todayI = todayIdx();
  const dotR = dotRadius();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let i = i0; i <= i1; i++) {
    const [lx, ly] = pt(i);
    if (lx < 14 || lx > W - 14) continue;
    if (Math.abs(lx - cx) < dotR + 16) continue; // the dot's own day
    let below = 0;
    for (const d of projRows[i].due || []) if (d.kind === 'bill') below++;
    const yy = ly + (below ? 11 + (below - 1) * 8 + 15 : 26);
    if (yy > H - 8) continue;
    const date = projRows[i].date;
    const dom = Number(date.slice(8, 10));
    const label = dom === 1 ? `${MONTHS[Number(date.slice(5, 7)) - 1]} 1` : String(dom);
    const strong = i === todayI;
    ctx.font = `${strong ? '600 ' : ''}11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif`;
    ctx.fillStyle = strong ? 'rgba(71, 85, 105, 0.92)' : 'rgba(100, 116, 139, 0.78)';
    ctx.fillText(label, lx, yy);
  }
}

/* ------- the paint-drop entrance: paint swirls in from every side
   of the stage and becomes the dot. Drawn on the stage canvas over
   the scene while the real (DOM) dot is hidden in its .forming
   state; when the swirl lands, the DOM drop pops in and takes over.
   Plays on sign-in, when sample data first gives the stage a dot,
   and whenever the user comes back Home from the menu. ------- */
let dotIntro = null;

function playDotIntro() {
  if (!projRows.length || !projHasData || currentView !== 'home') return;
  if ($('appView').classList.contains('hidden')) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const stage = $('dotStage');
  const W = stage.clientWidth;
  const H = stage.clientHeight;
  if (!W || !H) return;
  const shades = ['#a9cdf5', '#8fbdf2', '#c3ddfa', '#7fb0ec', '#bcd8f7'];
  const drops = [];
  const R0 = Math.hypot(W, H) / 2;
  for (let i = 0; i < 16; i++) {
    drops.push({
      a0: (i / 16) * Math.PI * 2 + (Math.random() - 0.5) * 0.6,
      r0: R0 * (0.8 + Math.random() * 0.4),
      rad: 6 + Math.random() * 11,
      delay: Math.random() * 140,
      sweep: 2.6 + Math.random() * 1.8,
      color: shades[i % shades.length],
    });
  }
  // The drops gather where the dot will rest: the exact centre of
  // the stage, both ways — since round 28 the dot is pinned to the
  // middle and the world moves behind it, so home is always centre.
  dotIntro = { start: performance.now(), drops, cx: W / 2, cy: H / 2, dotR: ($('bigDot').offsetHeight || 96) / 2 };
  $('bigDot').classList.add('forming');
  const frame = (t) => {
    if (!dotIntro) return; // cancelled (a drag grabbed the stage)
    drawDotCanvas();
    if (drawDotSwirl(t)) requestAnimationFrame(frame);
    else {
      dotIntro = null;
      $('bigDot').classList.remove('forming');
      drawDotCanvas();
    }
  };
  requestAnimationFrame(frame);
}

/** One swirl frame. Returns true while the animation is still going. */
function drawDotSwirl(t) {
  const cv = $('dotCanvas');
  const ctx = cv.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const { start, drops, cx, cy, dotR } = dotIntro;
  const elapsed = t - start;
  const DUR = 880;
  const posOf = (d, local) => {
    const e = 1 - Math.pow(1 - local, 3);
    const r = d.r0 * (1 - e);
    const a = d.a0 - d.sweep * e;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  };
  let allDone = elapsed > 420;
  for (const d of drops) {
    const local = Math.min(1, Math.max(0, (elapsed - d.delay) / DUR));
    if (local < 1) allDone = false;
    if (local <= 0) continue;
    // Paint streak: the arc of the path just travelled.
    ctx.beginPath();
    const steps = 6;
    for (let s = 0; s <= steps; s++) {
      const l = Math.max(0, local - (steps - s) * 0.022);
      const [x, y] = posOf(d, l);
      if (s === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = d.color;
    ctx.globalAlpha = 0.32;
    ctx.lineWidth = d.rad * 1.15;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.globalAlpha = 1;
    // The drop itself, shrinking a little as it pours in.
    const [x, y] = posOf(d, local);
    const rad = d.rad * (1 - 0.3 * local);
    const g = ctx.createRadialGradient(x - rad * 0.3, y - rad * 0.3, rad * 0.15, x, y, rad);
    g.addColorStop(0, '#eef6fe');
    g.addColorStop(0.45, d.color);
    g.addColorStop(1, d.color);
    ctx.beginPath();
    ctx.arc(x, y, rad, 0, Math.PI * 2);
    ctx.fillStyle = g;
    ctx.fill();
  }
  // The drop forming at the center: grows with a soft overshoot as
  // the swirl lands, like paint plopping into place.
  const g0 = Math.min(1, Math.max(0, (elapsed - 330) / 620));
  if (g0 > 0) {
    const e = 1 - Math.pow(1 - g0, 3);
    const over = 1 + 0.07 * Math.sin(g0 * Math.PI) * (1 - g0);
    const R = dotR * e * over;
    const g = ctx.createRadialGradient(cx - R * 0.35, cy - R * 0.35, R * 0.1, cx, cy, R);
    g.addColorStop(0, '#e8f2fd');
    g.addColorStop(0.55, '#bcd8f7');
    g.addColorStop(1, '#a3c8f2');
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fillStyle = g;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.lineWidth = 5;
    ctx.stroke();
  }
  return !(allDone && g0 >= 1);
}

window.addEventListener('resize', () => {
  if (currentView === 'home' && !$('appView').classList.contains('hidden')) drawDotCanvas();
});

/* The home frame sizes itself to the viewport minus the header —
   measured, not guessed, because the header wraps taller on
   narrow screens. */
function syncAppbarH() {
  const h = document.querySelector('header.appbar');
  if (h) document.documentElement.style.setProperty('--appbar-h', `${h.offsetHeight}px`);
}
syncAppbarH();
window.addEventListener('resize', syncAppbarH);
window.addEventListener('load', syncAppbarH);

/** A compact day label — "Tue, Dec 22" — for panel rows and
    headings (prettyDate is the long form). */
function shortDay(iso) {
  const [yy, mm, dd] = String(iso).slice(0, 10).split('-').map(Number);
  const wd = new Date(Date.UTC(yy, mm - 1, dd)).getUTCDay();
  return `${WEEKDAYS[wd].slice(0, 3)}, ${MONTHS[mm - 1]} ${dd}`;
}

/** One due-item row (day, name, signed amount) for the dot
    panel's "Coming up" card, editors and clickable affordance
    included. */
function buildN7Row(row, item) {
  const div = document.createElement('div');
  div.className = 'n7-row';
  const signed = item.kind === 'income' || (item.kind === 'adhoc' && item.amount > 0);
  const day = document.createElement('span');
  day.className = 'n7-day';
  day.textContent = shortDay(row.date);
  const name = document.createElement('span');
  name.className = 'n7-name';
  name.textContent = item.name;
  const amt = document.createElement('span');
  if (item.skipped) {
    div.classList.add('n7-skipped');
    amt.className = 'n7-amt n7-skip-label';
    amt.textContent = 'skipped';
  } else {
    amt.className = `n7-amt ${signed ? 'pos' : 'neg'}`;
    amt.textContent = `${signed ? '+' : '−'}${money(Math.abs(item.amount))}`;
  }
  div.append(day, name);
  // A bill the person pays by hand says so, right on the row —
  // with the same "!" the dot wears when one is coming due — and
  // carries its Mark as paid button. Once paid, the "!" goes away
  // and the button becomes the way back ("Paid ✓" undoes it).
  // Round 45 (Daniel's screenshot): a paid row once wore BOTH the
  // "paid ✓" pill and the "Paid ✓" button stacked together — two
  // markers for one fact. A paid row now shows exactly ONE paid
  // indicator: the button when there is one (it is also the undo),
  // and the pill only where no button can render (a look-only
  // buddy's rows carry no buttons at all).
  let paidBtn = null;
  if (item.paySelf && !item.skipped) {
    const canToggle = !householdReadOnly() && !!item.billId;
    if (item.paid) {
      if (!canToggle) {
        const tag = document.createElement('span');
        tag.className = 'n7-tag n7-paid';
        tag.textContent = 'paid ✓';
        div.append(tag);
      }
    } else {
      const tag = document.createElement('span');
      tag.className = 'n7-tag n7-wow';
      tag.textContent = '! you pay this one';
      div.append(tag);
    }
    if (canToggle) {
      paidBtn = document.createElement('button');
      paidBtn.type = 'button';
      paidBtn.className = `n7-paid-btn${item.paid ? ' is-paid' : ''}`;
      paidBtn.textContent = item.paid ? 'Paid ✓' : 'Mark as paid';
      paidBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        paidBtn.disabled = true;
        try {
          if (item.paid) {
            await api(`/api/bills/${item.billId}/paid/${row.date}`, { method: 'DELETE' });
            showToast('Marked not paid — the reminder is back on.');
          } else {
            await api(`/api/bills/${item.billId}/paid`, { method: 'PUT', body: { date: row.date } });
            showToast('Paid — nice and done.');
          }
          await loadProjection();
        } catch (err) {
          showToast(err.message, 'warn');
          paidBtn.disabled = false;
        }
      });
    }
  }
  // Round 45 (punt): a punted occurrence says where it came from,
  // right on the row — the day it is listed under is its NEW day,
  // and this tag names the day it was moved off of.
  if (item.punted) {
    const tag = document.createElement('span');
    tag.className = 'n7-tag n7-punted';
    tag.textContent = `punted from ${shortDay(item.puntedFrom)}`;
    div.append(tag);
  }
  div.append(amt);
  if (paidBtn) div.append(paidBtn);
  const open = householdReadOnly()
    ? null // look-only buddies: rows are just rows, no editors
    : item.billId
      ? () => openOccEditor(item, row.date)
      : item.adhocId
        ? () => openAdhocEditor(item.adhocId)
        : null;
  if (open) {
    div.classList.add('n7-clickable');
    div.setAttribute('role', 'button');
    div.setAttribute('tabindex', '0');
    div.title = 'Tap to change this one';
    div.addEventListener('click', open);
    div.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  }
  return div;
}

/** Occurrence identity shared by the panel's lists (round 45):
    the bill and the day it lands on. Needs paying records every
    occurrence it lists here; On this day (round 54) and Coming
    up read the set and never repeat one — an occurrence lives
    in exactly ONE section, and Needs paying wins. */
let needsOccKeys = new Set();

/** The dot panel's "Coming up" card: the next several occurrences
    AFTER the day you're standing on. Round 27 first made it
    follow the dot into the future, title and all ("Coming up
    from Dec 28"). Round 54 (Daniel) split the standing day out
    into its own "On this day" section (below), so Coming up now
    starts strictly after the standing day wherever the dot is —
    today, past or future — and the title says so: "Coming up
    after Sun, Dec 27" on any day but today. "Needs paying"
    (built above this card) is NOT moved: it always answers for
    real today, which is where the "!" badge points. Round 45
    (Daniel: "coming up and needs paying include the same stuff
    sometimes") draws the boundary between them: an occurrence
    already listed in Needs paying — a pay-it-myself bill due
    today or overdue, paid ones included — is never repeated
    here; the 6 slots backfill with the next items beyond that
    set. Needs paying stays anchored to real today wherever the
    dot stands, so the exclusion holds from a future standing
    day too.
    Round 55 (Daniel: "Do the same for coming up."): the
    Coming up heading is a collapse toggle exactly like On
    this day's — a real button on the round-49 pattern,
    carrying the count of rows actually shown, the capped
    count ("Coming up (6)", "Coming up after Sun, Dec 27
    (6)") — and it likewise starts OPEN: dpComingExpanded
    starts true and the fresh entries (a change of standing
    day, a panel close) return it to open. Never stored. */
let dpComingExpanded = true;

function buildPanelBills() {
  buildNeedsPaying();
  buildOnThisDay();
  const wrap = $('dpBills');
  wrap.innerHTML = '';
  const t = todayIdx();
  const from = dotIdx + 1;
  let n = 0;
  for (let i = from; i < projRows.length && n < 6; i++) {
    for (const item of projRows[i].due || []) {
      if (n >= 6) break;
      if (item.billId && needsOccKeys.has(`${item.billId}|${projRows[i].date}`)) continue;
      wrap.appendChild(buildN7Row(projRows[i], item));
      n++;
    }
  }
  if (!n) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'Nothing coming up.';
    wrap.appendChild(p);
  }
  const title = $('dpComingTitle');
  if (title) {
    const base = dotIdx === t ? 'Coming up' : `Coming up after ${shortDay(projRows[dotIdx].date)}`;
    title.textContent = `${base} (${n})`;
    title.setAttribute('aria-expanded', String(dpComingExpanded));
  }
  const comingBlock = $('dpComing');
  if (comingBlock) comingBlock.classList.toggle('collapsed', !dpComingExpanded);
}

/* Round 55: the Coming up heading is its collapse toggle,
   the same in-place flip as On this day's — class + aria,
   no rebuild, so the rows keep their exact selves. */
function toggleComingUp() {
  dpComingExpanded = !dpComingExpanded;
  $('dpComing').classList.toggle('collapsed', !dpComingExpanded);
  $('dpComingTitle').setAttribute('aria-expanded', String(dpComingExpanded));
}

/** "On this day" (round 54, Daniel): the standing day's own
    section — EVERY bill occurrence and one-time entry landing
    on the day the dot is on, bills and one-timers together, in
    the projection's own order, with NO cap. They used to be
    folded into Coming up, whose 6 slots (and the scroll) cut
    the day's one-time entries off — the very entries a person
    standing on that day most needs to see whole. The section
    renders only when the day has something after the round-45
    dedup: an occurrence Needs paying lists (a pay-it-myself
    bill due today or overdue, standing on today or on its own
    past day) lives there alone and never repeats here. The
    title is "On this day" on today itself and names the day
    anywhere else ("On Sun, Dec 27"). Rows are the panel's
    ordinary rows — same tags, same paid markers, same tap-to-
    change — built by buildN7Row like everywhere else.
    Round 55 (Daniel: "Can you make them collapsable but
    default to open?"): the heading is a collapse toggle on
    the round-49 pattern — a real button, a chevron, aria-
    expanded kept honest — and it carries the day's count
    ("On this day (5)"). The default is the opposite of the
    all-paid section's: OPEN. dpDayExpanded starts true, a
    manual fold persists across rebuilds of the same day,
    and the fresh entries reset it to open — a change of
    standing day (refreshDotPanel, on dpDayKey) and a panel
    close (closeDotPanel). The state is never stored
    anywhere: a collapse is an in-the-moment tidying. */
let dpDayExpanded = true;
let dpDayKey = null;

/** A matched day's anchor row (round 65): the day the person
    lined the app up with the bank. It names the balance the bank
    showed; the part of the difference the match couldn't explain
    gets its own quiet line under it. Tapping the row (writers
    only) offers to take the match off — and since round 66 that
    is a true undo: the match's journal plays backwards (its
    moves, fixes and one-offs are reversed) before the
    checkpoint itself goes. */
function buildCheckpointRow(row) {
  const cp = row.checkpoint;
  const div = document.createElement('div');
  div.className = 'n7-row n7-checkpoint';
  const day = document.createElement('span');
  day.className = 'n7-day';
  day.textContent = shortDay(row.date);
  const name = document.createElement('span');
  name.className = 'n7-name';
  name.textContent = 'Matched the bank';
  const amt = document.createElement('span');
  amt.className = 'n7-amt';
  amt.textContent = money(cp.balance);
  div.append(day, name, amt);
  if (!householdReadOnly()) {
    div.classList.add('n7-clickable');
    div.setAttribute('role', 'button');
    div.setAttribute('tabindex', '0');
    div.title = 'Tap to take the match off this day';
    const open = async () => {
      if (!await askConfirm({
        title: `Take the match off ${shortDay(row.date)}?`,
        body: 'The changes this match made are undone — bills it moved move back, amounts it fixed go back, one-offs it added are removed — and this day counts from the bills alone again.',
        yesLabel: 'Take it off', noLabel: 'Keep it',
      })) return;
      try {
        await api(`/api/match/checkpoint/${row.date}`, { method: 'DELETE' });
        await loadProjection();
        showToast('Match taken off — this day counts from the bills again.');
      } catch (err) { showToast(err.message, 'warn'); }
    };
    div.addEventListener('click', open);
    div.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  }
  return div;
}

function buildOnThisDay() {
  const block = $('dpDay');
  const list = $('dpDayList');
  list.innerHTML = '';
  const row = projRows[dotIdx];
  let n = 0;
  if (row) {
    // Round 65: a matched day leads with its match — the anchor
    // the day's balance stands on — then the day's own items.
    if (row.checkpoint) {
      list.appendChild(buildCheckpointRow(row));
      n++;
      if (row.checkpoint.residue) {
        const note = document.createElement('p');
        note.className = 'dp-checkpoint-note';
        note.textContent = `${money(Math.abs(row.checkpoint.residue))} of the difference couldn't be explained — it's inside the matched number either way.`;
        list.appendChild(note);
      }
    }
    for (const item of row.due || []) {
      if (item.billId && needsOccKeys.has(`${item.billId}|${row.date}`)) continue;
      list.appendChild(buildN7Row(row, item));
      n++;
    }
  }
  block.classList.toggle('hidden', n === 0);
  block.classList.toggle('collapsed', !dpDayExpanded);
  const title = $('dpDayTitle');
  if (title && row) {
    const base = dotIdx === todayIdx() ? 'On this day' : `On ${shortDay(row.date)}`;
    title.textContent = `${base} (${n})`;
    title.setAttribute('aria-expanded', String(dpDayExpanded));
  }
}

/* Round 55: the On this day heading is the section's
   collapse toggle. The flip is a class + aria change, no
   rebuild — so the folded rows keep their exact selves
   (editors, paid buttons) for when they unfold again. */
function toggleOnThisDay() {
  dpDayExpanded = !dpDayExpanded;
  $('dpDay').classList.toggle('collapsed', !dpDayExpanded);
  $('dpDayTitle').setAttribute('aria-expanded', String(dpDayExpanded));
}

/** "Needs paying" (round 22): the pay-it-myself bills that are due
    today or overdue. Round 36 widened the reach from "up to three
    days late" to any overdue age, so this list always holds what
    the "!" badge means — the badge's tap guidance lands here, and
    a bill that came due weeks ago and was never paid must not
    drop off the one list that can still act on it. The whole
    block hides when there's nothing waiting.
    Round 48 (Daniel): paid rows stay listed (their "Paid ✓" is
    the undo), so with everything paid the section still sat
    there headed "Needs paying" — a to-do list with nothing to
    do. Now, when the section is non-empty and EVERY row in it
    is paid, the heading flips to "All paid ✓" and the block
    takes the all-paid class, whose CSS tucks the rows into a
    quiet, compact state (they stay tappable — the undo still
    lives on them). The flip rides this rebuild, so it happens
    in place the moment the last waiting bill is marked paid —
    and flips back the moment one is un-paid or a new one comes
    due. A mixed section keeps the "Needs paying" heading and
    the live rows, exactly as before.
    Round 49 (Daniel: "Can all paid be collapsable, and default
    to collapsed?"): in the all-paid state the section is
    COLLAPSIBLE and starts COLLAPSED — only the heading row
    shows, wearing the paid count ("All paid ✓ (3)") and a
    chevron; the heading itself is the toggle (a real button,
    aria-expanded kept honest). Tapping it unfolds the tucked
    rows (the undo still lives on them); tapping again folds
    them away. Collapsed is the default whenever the all-paid
    state is freshly entered — the flip into it, a panel
    reopen, a change of standing day — while a manual unfolding
    persists across rebuilds that keep the state, until the
    state flips away or the panel closes. "Needs paying" is
    NOT collapsible: its heading button sits disabled, a plain
    heading as before. */
let dpNeedsExpanded = false;
let dpNeedsWasAllPaid = false;
let dpNeedsDayKey = null;

function buildNeedsPaying() {
  const block = $('dpNeeds');
  const list = $('dpNeedsList');
  list.innerHTML = '';
  needsOccKeys = new Set();
  const t = todayIdx();
  const todayStr = t >= 0 && t < projRows.length ? projRows[t].date : todayISO();
  let n = 0;
  let anyUnpaid = false;
  const dueRows = [];
  for (let i = 0; i <= t && i < projRows.length; i++) {
    for (const item of projRows[i].due || []) {
      if (!item.paySelf || item.skipped || !item.billId) continue;
      // Paid ones stay listed too, wearing their "paid ✓" — that's
      // where the undo lives for a just-paid overdue bill.
      if (!item.paid) anyUnpaid = true;
      dueRows.push([projRows[i], item]);
      // Round 45: Coming up must not repeat this occurrence.
      needsOccKeys.add(`${item.billId}|${projRows[i].date}`);
      n++;
    }
  }
  const allPaid = n > 0 && !anyUnpaid;
  /* Round 59 (Daniel: "I don't want old things in the All Paid
     list either" — and "if there are no bills due, don't show
     the section please"): the All paid list speaks about TODAY
     only. In the all-paid state a row stands only when its bill
     was due today or was marked paid today (the row's `paidOn`,
     stamped by the server from the mark's own day); a bill paid
     on an earlier day leaves the list once its day has passed,
     and the heading count counts exactly the rows standing.
     (The undo for an older paid bill still lives on its own
     day's row, over in On this day.) And when neither state has
     anything to say — nothing waiting, nothing paid today —
     the section is not rendered at all: no heading, no empty
     line. The Needs paying state is untouched: every waiting
     row, with the paid rows mixed among them, exactly as
     rounds 22–49 built it. */
  let shown = 0;
  for (const [row, item] of dueRows) {
    if (allPaid && row.date !== todayStr && item.paidOn !== todayStr) continue;
    list.appendChild(buildN7Row(row, item));
    shown++;
  }
  block.classList.toggle('hidden', shown === 0);
  block.classList.toggle('all-paid', allPaid);
  // Round 49: entering the all-paid state (from a mixed or
  // waiting build) starts it collapsed; staying in it across a
  // rebuild keeps a manual unfolding. Leaving the state always
  // resets, so the next entry starts collapsed too.
  if (!allPaid || !dpNeedsWasAllPaid) dpNeedsExpanded = false;
  dpNeedsWasAllPaid = allPaid;
  block.classList.toggle('collapsed', allPaid && !dpNeedsExpanded);
  const needsTitle = $('dpNeedsTitle');
  if (needsTitle) {
    needsTitle.textContent = allPaid ? `All paid ✓ (${shown})` : 'Needs paying';
    needsTitle.disabled = !allPaid;
    if (allPaid) needsTitle.setAttribute('aria-expanded', String(dpNeedsExpanded));
    else needsTitle.removeAttribute('aria-expanded');
  }
}

/* Round 49: the all-paid heading is the collapse toggle. It
   only answers in the all-paid state (the button is disabled
   otherwise, and this guards the same fact); the flip is a
   class + aria change, no rebuild — so the tucked rows keep
   their exact round-48 selves for the undo. */
function toggleNeedsAllPaid() {
  const block = $('dpNeeds');
  if (!block.classList.contains('all-paid')) return;
  dpNeedsExpanded = !dpNeedsExpanded;
  block.classList.toggle('collapsed', !dpNeedsExpanded);
  $('dpNeedsTitle').setAttribute('aria-expanded', String(dpNeedsExpanded));
}

/* ------- changing one single bill day: "just this once" ------- */
let billsById = new Map();
let adhocById = new Map();
let occEdit = null; // { item, date } while the change-one-day card is open
/* Round 73: the day the "Lands on" field OPENED with — the day
   this occurrence currently lands on. The field always opens
   showing a day, so a value that differs from this one is a
   day the person picked — and a pick must never be dropped in
   silence (round 72's rule, kept under the new field). */
let occOpenedWith = null;

/** Open the change-one-day card for one occurrence. Round 73
    (Daniel): the card is TWO fields — the Amount and the day
    it "Lands on" — with the two scopes under them, "Just this
    once" and "Every time", each carrying both fields' changes.
    There is no separate punt choice anymore: moving the day
    just this once IS the date change under "Just this once",
    and moving it for good is the date change under "Every
    time" (the server moves the schedule from this occurrence
    on — see the /reschedule route). `date` is the day the
    occurrence lands on the road. */
function openOccEditor(item, date) {
  if (householdReadOnly()) return; // look-only buddies get no editor
  occEdit = { item, date };
  $('occTitle').textContent = item.name;
  $('occWhen').textContent = prettyDate(date);
  $('occAmount').value = item.amount;
  $('occDate').value = date;
  const ownDate = item.seriesDate || date;
  const note = $('occNote');
  if (item.punted) {
    note.textContent = `You punted this one from ${prettyDate(item.puntedFrom)}. It lands here instead — the rest of the series didn't move.`;
    note.classList.remove('hidden');
  } else if (item.skipped) {
    note.textContent = `You skipped this one. The usual amount is ${money(item.seriesAmount)}.`;
    note.classList.remove('hidden');
  } else if (item.overridden) {
    note.textContent = `You changed this one. The usual amount is ${money(item.seriesAmount)}.`;
    note.classList.remove('hidden');
  } else if (item.paydayShifted) {
    // This occurrence landed on a payday; its own date is the
    // series day a "just this once" change has to name.
    note.textContent = `This one lands on the payday. Its own date is ${prettyDate(item.seriesDate)}.`;
    note.classList.remove('hidden');
  } else if (ownDate < todayISO()) {
    // Round 71: the day has gone by and nothing was changed —
    // say so plainly, and say the move is still open (the
    // "Lands on" field offers it under "Just this once").
    note.textContent = 'This day has gone by. You can still move just this one to a later day — pick the day under “Lands on” and tap “Just this once”.';
    note.classList.remove('hidden');
  } else {
    note.classList.add('hidden');
  }
  // A punted day's undo is a move-back: same button, honest words.
  $('occUndo').textContent = item.punted ? 'Move it back' : 'Undo my change';
  $('occUndoHelp').textContent = item.punted
    ? 'Put this one day back on its usual day.'
    : 'Put this one day back to the usual amount.';
  $('occUndoWrap').classList.toggle('hidden', !(item.overridden || item.skipped || item.punted));
  /* The "Lands on" field's bounds state the rules up front.
     One field serves both scopes, so its bounds are the union
     of what either scope allows: from today on (no change may
     land on a day already lived — round 71's rule), after the
     series' previous occurrence, and before its next one (no
     change lands on top of a neighbor). Each scope's tighter
     rules are enforced again at the tap, in the open, by the
     server. The series' own previous and next days are read
     off the loaded road. (Round 45's punt field opened on the
     next payday as a suggestion; this field means something
     plainer — the day this occurrence lands on — so it opens
     on the day it already lands.) */
  const today = todayISO();
  let prevOwn = null;
  let nextOwn = null;
  for (const row of projRows) {
    for (const d of row.due || []) {
      if (item.billId && d.billId === item.billId) {
        const dOwn = d.seriesDate || row.date;
        if (dOwn < ownDate && (prevOwn === null || dOwn > prevOwn)) prevOwn = dOwn;
        if (dOwn > ownDate && (nextOwn === null || dOwn < nextOwn)) nextOwn = dOwn;
      }
    }
  }
  const bill = billsById.get(item.billId);
  const earliest = prevOwn && addDaysISO(prevOwn, 1) > today ? addDaysISO(prevOwn, 1) : today;
  const lastTarget = nextOwn ? addDaysISO(nextOwn, -1) : (bill && bill.end_date ? bill.end_date : null);
  const dateField = $('occDate');
  dateField.min = earliest;
  dateField.max = lastTarget || '';
  // Round 73: remember the day it opened with (see above).
  occOpenedWith = date;
  $('occError').textContent = '';
  occSyncHelp();
  $('occModal').classList.remove('hidden');
  // Start the person in the amount — it's why they're here.
  $('occAmount').focus();
  $('occAmount').select();
}

/** Close the change-one-day card and forget what was open. */
function closeOccEditor() {
  $('occModal').classList.add('hidden');
  occEdit = null;
  occOpenedWith = null;
}

/** The editor's amount, or null with the reason showing. */
function occAmountOrError() {
  const v = Number($('occAmount').value);
  if (!Number.isFinite(v) || v <= 0) {
    $('occError').textContent = 'Type an amount bigger than 0 — or use "Skip this once".';
    return null;
  }
  return v;
}

/** The date a one-time change is filed under: the bill's OWN date.
    A payday-timed occurrence is displayed on the payday it lands
    on, but the change belongs to the series day it came from. */
function occKeyDate() {
  return occEdit.item.seriesDate || occEdit.date;
}

/** The day the person picked in "Lands on", or null (round 73,
    round 72's rule under the new field): only a value different
    from the one the field opened with is a pick. An emptied
    field is no pick — the scopes then act on the amount alone
    and the day stands where it stands. */
function occDatePicked() {
  if (!occEdit) return null;
  const v = $('occDate').value;
  if (!v || v === occOpenedWith) return null;
  return v;
}

/** Keep the line under each scope button telling the truth
    about what that scope will do with the fields as they
    stand — stated on the card, before the tap, where the hand
    lands (round 73). A changed day is the consequential case:
    "Just this once" names the day this one day moves to;
    "Every time" names the day the bill lands on from now on,
    and says the days before stay as they were. */
function occSyncHelp() {
  if (!occEdit) return;
  const picked = occDatePicked();
  const ownDate = occKeyDate();
  if (picked && occEdit.item.punted && picked === ownDate) {
    $('occOnceHelp').textContent = `Put this one day back on ${prettyDate(picked)} — the rest stay the same.`;
  } else if (picked) {
    $('occOnceHelp').textContent = `Move only this one day to ${prettyDate(picked)} — the rest stay the same.`;
  } else {
    $('occOnceHelp').textContent = 'Change only this one day — the rest stay the same.';
  }
  if (picked && picked !== ownDate) {
    $('occSeriesHelp').textContent = `This bill lands on ${prettyDate(picked)} from now on — this one and every one after it. The days before stay as they were.`;
  } else {
    $('occSeriesHelp').textContent = 'Change this one and every one after it.';
  }
}
$('occDate').addEventListener('input', occSyncHelp);
$('occDate').addEventListener('change', occSyncHelp);

/** File a one-time change (amount, skip, or punt) for the open
    occurrence, then reload the road and say what happened. */
async function occSave(body, doneText) {
  try {
    await api(`/api/bills/${occEdit.item.billId}/override`, { method: 'PUT', body: { date: occKeyDate(), ...body } });
    closeOccEditor();
    await loadProjection();
    showToast(doneText);
  } catch (err) { $('occError').textContent = err.message; }
}

$('occOnce').addEventListener('click', async () => {
  const v = occAmountOrError();
  if (v === null) return;
  const picked = occDatePicked();
  const ownDate = occKeyDate();
  /* Round 73: setting a punted day's "Lands on" back to its
     own day is a move-back, not a move — clear the one-time
     change, then re-file the amount if the field names a
     different one than the usual, so the amount change the
     person made rides along while the day goes home. */
  if (picked && occEdit.item.punted && picked === ownDate) {
    const bill = billsById.get(occEdit.item.billId);
    if (!bill) { $('occError').textContent = "Couldn't find that bill."; return; }
    try {
      await api(`/api/bills/${occEdit.item.billId}/override/${ownDate}`, { method: 'DELETE' });
      if (v !== Number(bill.amount)) {
        await api(`/api/bills/${occEdit.item.billId}/override`, {
          method: 'PUT', body: { date: ownDate, amount: v },
        });
      }
      closeOccEditor();
      await loadProjection();
      showToast(`Back on its usual day — this one lands on ${prettyDate(ownDate)}.`);
    } catch (err) { $('occError').textContent = err.message; }
    return;
  }
  /* Round 72 (kept): a picked day rides along. Before round
     72 this button read only the amount field, so a person
     could set the day, tap the card's primary button, and
     watch nothing change. The pick is part of the save now —
     the server has honored a combined amount + movedTo save
     since round 45's merge rule — and the toast names the
     landing day; a day the server refuses answers in the
     card's error line instead of vanishing. */
  if (picked) {
    occSave({ amount: v, movedTo: picked }, `Saved — this one now lands on ${prettyDate(picked)}.`);
  } else {
    occSave({ amount: v }, 'Saved — just this one day.');
  }
});
$('occSkip').addEventListener('click', () => occSave({ skipped: true }, "Skipped — that day won't happen."));
$('occUndo').addEventListener('click', async () => {
  try {
    await api(`/api/bills/${occEdit.item.billId}/override/${occKeyDate()}`, { method: 'DELETE' });
    closeOccEditor();
    await loadProjection();
    showToast('Back to the usual amount.');
  } catch (err) { $('occError').textContent = err.message; }
});
$('occSeries').addEventListener('click', async () => {
  const v = occAmountOrError();
  if (v === null) return;
  const b = billsById.get(occEdit.item.billId);
  if (!b) { $('occError').textContent = "Couldn't find that bill."; return; }
  /* Round 73: a picked day under "Every time" is a schedule
     change for good, and it goes through the reschedule
     endpoint: the server ends the old schedule the day before
     this occurrence and starts the bill again on the picked
     day, so the days before stay exactly as they were (an
     anchor moved in place would silently drop them — the
     engine generates forward from the anchor). The picked
     day is never dropped and never half-applied: a refusal
     (on top of a neighbor, a day already lived, a one-time
     change filed for a later day of the old schedule) answers
     in the card's error line and nothing is written. (Round
     72 made this button refuse a picked day outright, because
     then a move could only be just this once; now the move
     has an every-time home.) A field set back to the series'
     own day is no schedule change at all — the standing
     amount save below is the whole of it. */
  const picked = occDatePicked();
  if (picked && picked !== occKeyDate()) {
    try {
      await api(`/api/bills/${b.id}/reschedule`, {
        method: 'POST',
        body: {
          date: occKeyDate(), newDate: picked, amount: v, landingDate: occEdit.date,
          // Round 50 (B-L8): name the version read, like the cards do.
          ...(b.version != null ? { version: b.version } : {}),
        },
      });
      closeOccEditor();
      await Promise.all([loadBills(), loadProjection()]);
      showToast(`Saved — this bill lands on ${prettyDate(picked)} from now on.`);
    } catch (err) { $('occError').textContent = err.message; }
    return;
  }
  try {
    await api(`/api/bills/${b.id}`, {
      method: 'PUT',
      body: {
        name: b.name, amount: v, kind: b.kind, frequency: b.frequency,
        interval_count: b.interval_count ?? null, interval_unit: b.interval_unit ?? null,
        anchor_date: b.anchor_date, end_date: b.end_date, category: b.category,
        payday_timing: b.payday_timing, pay_self: b.pay_self,
        // Round 50 (B-L8): name the version read, like the cards do.
        ...(b.version != null ? { version: b.version } : {}),
      },
    });
    closeOccEditor();
    await Promise.all([loadBills(), loadProjection()]);
    showToast('Saved — every time from now on.');
  } catch (err) { $('occError').textContent = err.message; }
});
$('occCancel').addEventListener('click', closeOccEditor);
$('occModal').addEventListener('click', (e) => { if (e.target === $('occModal')) closeOccEditor(); });

/* ------- changing a one-time entry (it is already just once) ------- */
let adhocEditId = null;

/* Round 70: the edit form's "Every [N] [unit]" row shows only
   while Custom… is the picked repeat — the add form's pattern
   (round 69), in its words. */
function syncAdhocEditCustom() {
  $('adhocEditCustom').classList.toggle('hidden', $('adhocEditFreq').value !== 'custom');
}
$('adhocEditFreq').addEventListener('change', syncAdhocEditCustom);

/** Open the editor for one existing one-time entry. */
function openAdhocEditor(id) {
  if (householdReadOnly()) return; // look-only buddies get no editor
  const a = adhocById.get(id);
  if (!a) return;
  adhocEditId = id;
  $('adhocEditTitle').textContent = `Change "${a.description}"`;
  $('adhocEditDesc').value = a.description;
  $('adhocEditAmount').value = Math.abs(a.amount);
  $('adhocEditDir').value = a.amount > 0 ? 'in' : 'out';
  $('adhocEditDate').value = a.date;
  $('adhocEditError').textContent = '';
  /* Round 70: Repeats starts on "Just this once" — the standing
     state, meaning no change. An entry a match created
     (from_match) is part of that match's reversal record, so
     it never offers conversion: the control steps aside and
     one quiet line says why. */
  $('adhocEditFreq').value = 'once';
  syncAdhocEditCustom();
  $('adhocEditRepeat').classList.toggle('hidden', Boolean(a.from_match));
  $('adhocEditMatchNote').classList.toggle('hidden', !a.from_match);
  $('adhocModal').classList.remove('hidden');
  $('adhocEditDesc').focus();
  $('adhocEditDesc').select();
}

/** Close the one-time-entry editor. */
function closeAdhocEditor() {
  $('adhocModal').classList.add('hidden');
  adhocEditId = null;
}

$('adhocEditSave').addEventListener('click', async () => {
  const desc = $('adhocEditDesc').value.trim();
  const amt = Number($('adhocEditAmount').value);
  const date = $('adhocEditDate').value;
  if (!desc) { $('adhocEditError').textContent = 'Give it a name.'; return; }
  if (!Number.isFinite(amt) || amt <= 0) { $('adhocEditError').textContent = 'Type an amount bigger than 0.'; return; }
  if (!date) { $('adhocEditError').textContent = 'Pick a date.'; return; }
  const freq = $('adhocEditFreq').value;
  const amount = amt * ($('adhocEditDir').value === 'in' ? 1 : -1);
  try {
    /* Round 70 (Daniel): a repeat picked here turns the entry
       into a bill on the spot — the server converts it in one
       transaction (the bill is created through the ordinary
       bill path, anchored on the entry's date, and the entry
       itself is deleted), so the entry becomes the series'
       first occurrence and counts exactly once. The save
       lands on the Bills list, where the new bill's card is —
       round 69's landing. Entries that may not convert (a
       match's own one-offs; entries riding on top of a matched
       day) are refused by the server with one plain sentence,
       which lands in the error line below like any other. */
    if (freq !== 'once') {
      await api(`/api/adhoc/${adhocEditId}/convert`, {
        method: 'POST',
        body: {
          date, description: desc, amount,
          frequency: freq,
          interval_count: freq === 'custom' ? Number($('adhocEditEveryN').value) : null,
          interval_unit: freq === 'custom' ? $('adhocEditEveryUnit').value : null,
        },
      });
      closeAdhocEditor();
      await Promise.all([loadBills(), loadAdhoc(), loadProjection()]);
      showToast('Saved — every time from now on.');
      showView('bills'); // to the list, where the new bill's card is
      return;
    }
    await api(`/api/adhoc/${adhocEditId}`, {
      method: 'PUT',
      body: { date, description: desc, amount },
    });
    closeAdhocEditor();
    await Promise.all([loadAdhoc(), loadProjection()]);
    showToast('Saved.');
  } catch (err) { $('adhocEditError').textContent = err.message; }
});
$('adhocEditDelete').addEventListener('click', async () => {
  const a = adhocById.get(adhocEditId);
  if (!await askConfirm({
    title: `Delete "${a ? a.description : 'this entry'}"?`,
    body: 'This one-time entry will be gone for good.',
    yesLabel: 'Delete entry', noLabel: 'Keep it',
  })) return;
  try {
    await api(`/api/adhoc/${adhocEditId}`, { method: 'DELETE' });
    closeAdhocEditor();
    await Promise.all([loadAdhoc(), loadProjection()]);
  } catch (err) { $('adhocEditError').textContent = err.message; }
});
$('adhocEditCancel').addEventListener('click', closeAdhocEditor);
$('adhocModal').addEventListener('click', (e) => { if (e.target === $('adhocModal')) closeAdhocEditor(); });

/* ------- Match the bank (round 66: the interview) -------
   The panel's quiet last row opens this card. Round 65 guessed
   an explanation and asked for check-offs; Daniel called that
   gross, so round 66 asks instead — four steps, all questions.
   The bank's number; the bills that should have already come
   out (tap one only if it didn't happen the way the app has
   it); the bills that shouldn't have come out yet (tap one
   only if it did); then the leftover, said out loud, with the
   choice to name what else hit the account or just match
   anyway. Every action says what it means, in the interview,
   before it is chosen. Nothing is written until "Match the
   bank" on the last step: the lists and the leftover preview
   are read-only server calls, and the apply files every answer
   in one transaction and plants today's checkpoint. */
let matchState = null;
// While the card is open:
// { bank, today, past: [], future: [], answers: Map, oneoffs: [] }
// answers maps `${bill_id}|${key_date}` -> {
//   open: bool,                       the row's panel is showing
//   mode: null | 'fix' | 'notyet' | 'cameout',
//   fixAmount: number | null,         mode 'fix'
//   fixScope: 'once' | 'forward',     mode 'fix'
//   moveTo: 'YYYY-MM-DD' | null,      mode 'notyet'
// }

const MATCH_STEPS = ['matchStepAsk', 'matchStepPast', 'matchStepFuture', 'matchStepLeftover'];

function showMatchStep(id) {
  for (const s of MATCH_STEPS) {
    $(s).classList.toggle('hidden', s !== id);
  }
}

function openMatch() {
  if (householdReadOnly()) return; // look-only buddies get no match
  closeDotPanel();
  matchState = null;
  $('matchBank').value = '';
  $('matchErrorAsk').textContent = '';
  showMatchStep('matchStepAsk');
  $('matchModal').classList.remove('hidden');
  $('matchBank').focus();
}

function closeMatch() {
  $('matchModal').classList.add('hidden');
  matchState = null;
}

const matchKeyOf = (item) => `${item.bill_id}|${item.key_date}`;

function matchAnswer(item) {
  const key = matchKeyOf(item);
  if (!matchState.answers.has(key)) {
    matchState.answers.set(key, { open: false, mode: null, fixAmount: null, fixScope: 'once', moveTo: null });
  }
  return matchState.answers.get(key);
}

function addDaysISO(isoDate, n) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** What a row's answer currently says, in one short line —
    shown under the row so a closed row still tells the truth
    about what will happen when the match is filed. */
function matchAnswerSummary(item, a) {
  if (!a.mode) return '';
  if (a.mode === 'notyet') return `Hasn't come out yet — moves to ${shortDay(a.moveTo)}`;
  if (a.mode === 'cameout') return 'Already came out — counts today';
  if (a.mode === 'fix') {
    const scope = a.fixScope === 'forward' ? 'from now on' : 'just this time';
    return item.direction === 'future'
      ? `Already came out at ${money(a.fixAmount)} — ${scope}`
      : `Came out at ${money(a.fixAmount)} — ${scope}`;
  }
  return '';
}

/** The amount/scope fields a "different amount" answer wears,
    shared by both lists: the amount itself, then the scope —
    each scope carrying, in plain words, what choosing it does. */
function buildMatchFixFields(item, a, rerender) {
  const wrap = document.createElement('div');
  wrap.className = 'match-fix-fields';
  const amtLabel = document.createElement('label');
  amtLabel.className = 'occ-amount';
  amtLabel.textContent = 'It really came out at ($)';
  const amt = document.createElement('input');
  amt.type = 'number';
  amt.step = '0.01';
  amt.min = '0';
  amt.value = a.fixAmount != null ? a.fixAmount : item.amount;
  amt.setAttribute('aria-label', `Real amount for ${item.name}`);
  amt.addEventListener('change', () => {
    const v = Number(amt.value);
    if (Number.isFinite(v) && v > 0) a.fixAmount = Math.round(v * 100) / 100;
    rerender();
  });
  amtLabel.appendChild(amt);
  wrap.appendChild(amtLabel);
  const scopes = [
    ['once', 'Just this time', "Only this one changes. The bill itself stays the same, so next month I'll expect the old amount again."],
    ['forward', 'From now on', "This payment and every future one use the new amount. I'm changing the bill itself."],
  ];
  for (const [value, label, help] of scopes) {
    const row = document.createElement('label');
    row.className = 'match-scope';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = `match-scope-${item.bill_id}-${item.key_date}`;
    radio.value = value;
    radio.checked = a.fixScope === value;
    radio.addEventListener('change', () => { a.fixScope = value; rerender(); });
    const texts = document.createElement('span');
    const head = document.createElement('span');
    head.className = 'match-scope-head';
    head.textContent = label;
    const sub = document.createElement('span');
    sub.className = 'match-scope-help';
    sub.textContent = help;
    texts.append(head, sub);
    row.append(radio, texts);
    wrap.appendChild(row);
  }
  return wrap;
}

function buildMatchItem(item, rerender) {
  const a = matchAnswer(item);
  const div = document.createElement('div');
  div.className = 'match-item';
  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'match-row-head';
  const main = document.createElement('span');
  main.className = 'match-row-main';
  const name = document.createElement('span');
  name.className = 'match-row-name';
  name.textContent = item.name;
  const sub = document.createElement('span');
  sub.className = 'match-row-sub';
  sub.textContent = shortDay(item.date);
  main.append(name, sub);
  const amt = document.createElement('span');
  amt.className = 'match-amt-static';
  amt.textContent = `${item.flow >= 0 ? '+' : '−'}${money(Math.abs(item.flow))}`;
  if (item.flow >= 0) amt.classList.add('pos');
  head.append(main, amt);
  head.addEventListener('click', () => { a.open = !a.open; rerender(); });
  div.appendChild(head);
  const summary = matchAnswerSummary(item, a);
  if (summary) {
    const line = document.createElement('p');
    line.className = 'match-answer';
    line.textContent = summary;
    div.appendChild(line);
  }
  if (!a.open) return div;

  const panel = document.createElement('div');
  panel.className = 'match-panel';
  const choice = (label, mode) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'match-choice' + (a.mode === mode ? ' selected' : '');
    b.textContent = label;
    b.addEventListener('click', () => {
      a.mode = mode;
      if (mode === 'fix' && a.fixAmount == null) a.fixAmount = item.amount;
      if (mode === 'notyet' && !a.moveTo) a.moveTo = addDaysISO(matchState.today, 2);
      rerender();
    });
    return b;
  };
  if (item.direction === 'past') {
    panel.appendChild(choice('It came out, but for a different amount', 'fix'));
    panel.appendChild(choice("It hasn't come out yet", 'notyet'));
    if (a.mode === 'fix') panel.appendChild(buildMatchFixFields(item, a, rerender));
    if (a.mode === 'notyet') {
      const wrap = document.createElement('div');
      wrap.className = 'match-fix-fields';
      const dateLabel = document.createElement('label');
      dateLabel.className = 'occ-amount';
      dateLabel.textContent = 'When should it come out?';
      const date = document.createElement('input');
      date.type = 'date';
      date.min = addDaysISO(matchState.today, 1);
      date.value = a.moveTo;
      date.setAttribute('aria-label', `New day for ${item.name}`);
      date.addEventListener('change', () => {
        if (date.value > matchState.today) a.moveTo = date.value;
        rerender();
      });
      dateLabel.appendChild(date);
      const help = document.createElement('p');
      help.className = 'match-scope-help';
      help.textContent = "I'll move it to that date. Until then I won't count it as spent.";
      wrap.append(dateLabel, help);
      panel.appendChild(wrap);
    }
  } else {
    panel.appendChild(choice('It already came out', 'cameout'));
    if (a.mode === 'cameout') {
      const help = document.createElement('p');
      help.className = 'match-scope-help';
      help.textContent = "I'll count it as spent today instead of on its due date.";
      panel.appendChild(help);
    }
    panel.appendChild(choice('It came out, but for a different amount', 'fix'));
    if (a.mode === 'fix') panel.appendChild(buildMatchFixFields(item, a, rerender));
  }
  if (a.mode) {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'match-choice match-clear';
    clear.textContent = 'Leave it as it is';
    clear.addEventListener('click', () => { a.mode = null; rerender(); });
    panel.appendChild(clear);
  }
  div.appendChild(panel);
  return div;
}

function renderMatchList(which) {
  const items = which === 'past' ? matchState.past : matchState.future;
  const list = $(which === 'past' ? 'matchPastList' : 'matchFutureList');
  list.innerHTML = '';
  for (const item of items) list.appendChild(buildMatchItem(item, () => renderMatchList(which)));
  $(which === 'past' ? 'matchPastEmpty' : 'matchFutureEmpty').classList.toggle('hidden', items.length > 0);
}

/** The interview's answers as ops — the exact payload preview
    and apply share, so the leftover the last step shows is
    figured from what finishing will file. A future item fixed
    at a different amount necessarily came out, so it files
    its move to today alongside the fix. */
function buildMatchOps() {
  const ops = [];
  for (const item of [...matchState.past, ...matchState.future]) {
    const a = matchState.answers.get(matchKeyOf(item));
    if (!a || !a.mode) continue;
    if (a.mode === 'notyet') {
      ops.push({ type: 'not_yet', bill_id: item.bill_id, date: item.key_date, move_to: a.moveTo });
    } else if (a.mode === 'cameout') {
      ops.push({ type: 'came_out', bill_id: item.bill_id, date: item.key_date });
    } else if (a.mode === 'fix') {
      if (item.direction === 'future') {
        ops.push({ type: 'came_out', bill_id: item.bill_id, date: item.key_date });
      }
      ops.push({
        type: a.fixScope === 'forward' ? 'fix_forward' : 'fix_once',
        bill_id: item.bill_id,
        date: item.key_date,
        amount: a.fixAmount,
      });
    }
  }
  ops.push(...matchState.oneoffs);
  return ops;
}

/** The last step: the leftover, said out loud. Recomputed by
    the server from the answers as they stand (its preview
    applies them in a transaction it rolls back), every time
    the step is entered and every time a one-off is added. */
async function refreshMatchLeftover() {
  const data = await api('/api/match/preview', {
    method: 'POST',
    body: { bank_balance: matchState.bank, ops: buildMatchOps() },
  });
  matchState.expected = data.expected_today;
  matchState.leftover = data.leftover;
  const line = $('matchExpectedLine');
  if (data.leftover === 0) {
    line.textContent = `After those fixes, I expected ${money(data.expected_today)}. You told me ${money(matchState.bank)}. We're matched.`;
    $('matchOneoffBlock').classList.add('hidden');
  } else {
    line.textContent = `After those fixes, I expected ${money(data.expected_today)}. You told me ${money(matchState.bank)}.`;
    $('matchOneoffBlock').classList.remove('hidden');
    $('matchAnywayLine').textContent = `Or just match it anyway — I'll take your word for the balance. The ${money(Math.abs(data.leftover))} difference stays unexplained, and from today forward I count from your number.`;
    // The next one-off starts from what's still unexplained:
    // its amount, and the way the money must have moved.
    $('matchOneoffAmount').value = Math.abs(data.leftover);
    $('matchOneoffDir').value = data.leftover > 0 ? 'in' : 'out';
  }
}

$('dpMatch').addEventListener('click', openMatch);
$('matchCancelAsk').addEventListener('click', closeMatch);
$('matchModal').addEventListener('click', (e) => { if (e.target === $('matchModal')) closeMatch(); });

$('matchCheck').addEventListener('click', async () => {
  const raw = $('matchBank').value.trim();
  const bank = Number(raw);
  if (raw === '' || !Number.isFinite(bank)) {
    $('matchErrorAsk').textContent = 'Type the balance your bank shows.';
    return;
  }
  $('matchErrorAsk').textContent = '';
  try {
    const data = await api('/api/match/lists', { method: 'POST', body: {} });
    matchState = {
      bank: Math.round(bank * 100) / 100,
      today: data.today,
      past: data.past,
      future: data.future,
      answers: new Map(),
      oneoffs: [],
      expected: null,
      leftover: null,
    };
    renderMatchList('past');
    showMatchStep('matchStepPast');
  } catch (err) { $('matchErrorAsk').textContent = err.message; }
});

$('matchBackAsk').addEventListener('click', () => showMatchStep('matchStepAsk'));
$('matchPastNext').addEventListener('click', () => {
  renderMatchList('future');
  showMatchStep('matchStepFuture');
});
$('matchBackPast').addEventListener('click', () => {
  renderMatchList('past');
  showMatchStep('matchStepPast');
});
$('matchFutureNext').addEventListener('click', async () => {
  $('matchErrorFuture').textContent = '';
  try {
    await refreshMatchLeftover();
    $('matchErrorLeftover').textContent = '';
    showMatchStep('matchStepLeftover');
  } catch (err) { $('matchErrorFuture').textContent = err.message; }
});
$('matchBackFuture').addEventListener('click', () => {
  renderMatchList('future');
  showMatchStep('matchStepFuture');
});

$('matchOneoffAdd').addEventListener('click', async () => {
  const name = $('matchOneoffName').value.trim();
  const amount = Number($('matchOneoffAmount').value);
  if (!name) {
    $('matchErrorLeftover').textContent = 'Say what it was — a word or two is fine.';
    return;
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    $('matchErrorLeftover').textContent = 'Type an amount bigger than 0.';
    return;
  }
  matchState.oneoffs.push({
    type: 'oneoff',
    name,
    amount: Math.round(amount * 100) / 100,
    direction: $('matchOneoffDir').value === 'in' ? 'in' : 'out',
  });
  $('matchOneoffName').value = '';
  $('matchErrorLeftover').textContent = '';
  try {
    await refreshMatchLeftover();
  } catch (err) { $('matchErrorLeftover').textContent = err.message; }
});

$('matchFinish').addEventListener('click', async () => {
  if (!matchState) return;
  $('matchErrorLeftover').textContent = '';
  try {
    const data = await api('/api/match/apply', {
      method: 'POST',
      body: { bank_balance: matchState.bank, ops: buildMatchOps() },
    });
    closeMatch();
    await loadProjection();
    showToast(data.residue
      ? `Matched — ${money(Math.abs(data.residue))} of it couldn't be explained, but it's counted in.`
      : 'Matched — the app now lines up with your bank.');
  } catch (err) { $('matchErrorLeftover').textContent = err.message; }
});

/* The first-screen lesson: the drag hint (and the red-line note)
   show until the first real drag or glide, then retire for good —
   remembered on this device, so returning users are not re-taught. */
let dragHintRetired = false;
try { dragHintRetired = localStorage.getItem('mcDragHintDone') === '1'; } catch { /* private mode: teach every visit */ }
function retireDragHint() {
  if (!dragHintRetired) {
    dragHintRetired = true;
    try { localStorage.setItem('mcDragHintDone', '1'); } catch { /* nothing to remember in */ }
    const hint = $('dotHint');
    if (hint) {
      hint.classList.add('faded');
      setTimeout(() => hint.classList.add('hidden'), 700);
    }
  }
  $('dotStage').classList.remove('hint-live');
}
/** Keep the first-screen lesson honest: the drag hint shows
    only while there is a road to drag and the lesson hasn't
    retired; the red-line note names the warning amount whenever
    any day on the road dips under it. */
function syncDragHint() {
  const has = projRows.length > 0 && projHasData;
  if (!has) $('dotHint').classList.add('hidden');
  else if (!dragHintRetired) $('dotHint').classList.remove('hidden');
  $('dotStage').classList.toggle('hint-live', has && !dragHintRetired);
  const note = $('redNote');
  const red = has && projRows.some((r) => r.balance < cashThreshold);
  note.textContent = red ? `Red means under your ${money(cashThreshold)} warning line — you can change it in Settings.` : '';
  note.classList.toggle('hidden', !red || dragHintRetired);
}

/** Send the dot gliding to a day index: the single entry point
    for animated travel (taps on Today, arrow keys, panel jumps).
    Interrupts any glide in flight; the physics are inline below. */
function dotGo(idx) {
  if (!projRows.length) return;
  const target = Math.min(projRows.length - 1, Math.max(0, idx));
  dotDest = target;
  retireDragHint();
  if (dotAnim) cancelAnimationFrame(dotAnim);
  dotGlide = false;
  dotGlideSlope = 0;
  if (dotSettleTimer) { clearTimeout(dotSettleTimer); dotSettleTimer = null; }
  const from = dotPos;
  if (from === target) {
    // No travel — but a drag may have left the roll unsettled
    // behind it. Settle that (the tween starts first, so renderDot
    // paints the figures without snapping the roll); otherwise
    // just refresh the face for the day it's already on.
    if (dotRollDeg !== rollFor(target)) settleRoll();
    renderDot();
    return;
  }
  // Hill physics: the dot is rolling along the line, so a glide
  // UPHILL (toward a higher balance) takes longer and strains
  // evenly, while DOWNHILL it accelerates away and arrives sooner.
  // The slope is the trip's elevation change measured against the
  // stage's whole visible range, so a climb that fills the screen
  // counts as a proper hill. Duration also grows with distance,
  // and the whole thing is capped so even the steepest climb
  // never feels stuck.
  const balAt = (p) => {
    const a = Math.floor(p);
    const b = Math.min(projRows.length - 1, a + 1);
    return projRows[a].balance + (projRows[b].balance - projRows[a].balance) * (p - a);
  };
  const { lo, hi } = dotScale();
  const slope = hi > lo ? (balAt(target) - balAt(from)) / (hi - lo) : 0;
  const dist = Math.abs(target - from);
  let dur = 170 + dist * 55;
  if (slope > 0) dur *= 1 + Math.min(1, slope) * 0.9; // uphill: work at it
  else if (slope < 0) dur *= 1 + Math.max(-1, slope) * 0.45; // downhill: let it roll
  dur = Math.round(Math.min(1200, Math.max(110, dur)));
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) dur = 0;
  const ease =
    slope > 0.04 ? (k) => (k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2) // steady strain
    : slope < -0.04 ? (k) => Math.pow(k, 1.6) // gravity takes it
    : (k) => 1 - Math.pow(1 - k, 2); // level ground: the old ease
  // The glide owns the roll: renderDot lerps it from the rotation
  // currently shown (a drag leaves it frozen wherever the trip
  // started) to the rotation the target day earns, on this glide's
  // eased progress — so the whole trip, drag included, rolls.
  dotGlide = true;
  dotGlideK = 0;
  dotGlideRollFrom = dotRollDeg;
  dotGlideRollTo = rollFor(target);
  dotGlideSlope = slope; // the face reads the hill too (see updateDotExpr)
  const start = performance.now();
  const stepFn = (t) => {
    const k = dur === 0 ? 1 : Math.min(1, (t - start) / dur);
    dotGlideK = ease(k);
    dotPos = from + (target - from) * ease(k);
    renderDot();
    if (k < 1) dotAnim = requestAnimationFrame(stepFn);
    else { dotAnim = null; dotGlide = false; dotGlideSlope = 0; settleRoll(); }
  };
  dotAnim = requestAnimationFrame(stepFn);
}

$('dotToday').addEventListener('click', async () => {
  let t = projRows.findIndex((r) => r.date === todayISO());
  if (t < 0) {
    // The dot wandered far enough that the window trimmed today
    // off the road — reload the window centered back on today.
    await loadProjection();
    t = projRows.findIndex((r) => r.date === todayISO());
  }
  if (t >= 0) dotGo(t);
});
/* Arrow keys: a tap steps one day (Shift: a week). HOLDING the key
   keeps the dot moving — the key's own auto-repeat drives the
   steps, and every step retargets from wherever the dot is right
   now (dotGo interrupts any glide still in flight), so there is
   never a queue or a backlog of steps waiting to run out. Letting
   go of a HOLD stops it on the spot: the keyup cancels the glide
   mid-flight and snaps the dot onto the nearest day — zero drift
   after release. A lone TAP is different: its single step is the
   whole ask, so the keyup leaves that step's glide alone to land
   on its day (cancelling it would snap the dot straight back to
   where the tap started, and the tap would do nothing). (Round 14
   ignored the repeats outright, which killed the hold along with
   the pile-up; this keeps the hold and kills only the pile-up.) */
let arrowHold = null; // { dir: -1 | 1, steps: n } while an arrow key is down

function stopArrowHold() {
  if (!arrowHold) return;
  const steps = arrowHold.steps;
  arrowHold = null;
  if (!projRows.length || steps <= 1) return; // a tap's one glide lands on its own
  if (dotAnim) { cancelAnimationFrame(dotAnim); dotAnim = null; }
  dotGlide = false;
  dotGlideSlope = 0;
  // Stop right here: the nearest day is home. Snap onto it, paint
  // it, and let the roll settle upright — nothing runs out after.
  dotPos = Math.min(projRows.length - 1, Math.max(0, Math.round(dotPos)));
  dotDest = dotPos;
  renderDot();
  settleRoll();
}

document.addEventListener('keydown', (e) => {
  if (currentView !== 'home' || $('appView').classList.contains('hidden')) return;
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault(); // the arrows move the dot, never the page
    const dir = e.key === 'ArrowLeft' ? -1 : 1;
    if (!arrowHold || arrowHold.dir !== dir) arrowHold = { dir, steps: 0 };
    arrowHold.steps++;
    // The first press and every auto-repeat alike: one step,
    // retargeted from the dot's current position.
    const step = (e.shiftKey ? 7 : 1) * dir;
    dotGo(Math.round(dotPos) + step);
  }
  if (e.key === 'Escape') closeDotPanel();
});
document.addEventListener('keyup', (e) => {
  if (!arrowHold) return;
  if ((e.key === 'ArrowLeft' && arrowHold.dir === -1) ||
      (e.key === 'ArrowRight' && arrowHold.dir === 1)) stopArrowHold();
});
window.addEventListener('blur', stopArrowHold);

/* ------- the dot's panel: totals in a card above the dot, the
   upcoming bills in a card below it, and "+ Add one-time" folded
   into the bottom card for the day you're standing on.
   Round 48 (Daniel: "make it so you X out of the dot view —
   have to click to see, then X to get out, rather than using
   hover"): a click or tap on the dot opens it, and it then
   STAYS open until the X on the panel closes it. Hover opens
   and closes it nowhere. A drag is still just a drag — the
   world pans under the open panel, and the panel refreshes to
   the day the drag lands on (refreshDotPanel runs on settle
   whenever the panel is open). Escape closes it too, as it
   always has.
   Round 57 (Daniel): a tap on the stage away from the panel
   closes it too — the tap-away, wired in initDotDrag below.
   The X and Escape are untouched, and a drag still never
   closes it. ------- */
let dotPanelOpen = false;

/** Rebuild the dot panel for the day the dot is standing on:
    the cash figures plus the three lists (buildPanelBills). */
function refreshDotPanel() {
  if (!projRows.length) return;
  // Round 49: a change of standing day re-enters the panel's
  // states fresh — the all-paid section returns to collapsed.
  const dayKey = projRows[dotIdx] ? projRows[dotIdx].date : null;
  if (dayKey !== dpNeedsDayKey) { dpNeedsDayKey = dayKey; dpNeedsExpanded = false; }
  // Round 55: On this day and Coming up share the same
  // fresh-entry discipline, the other way up — a change of
  // standing day returns both sections to OPEN.
  if (dayKey !== dpDayKey) { dpDayKey = dayKey; dpDayExpanded = true; dpComingExpanded = true; }
  $('optAddSub').textContent = `on ${shortDay(projRows[dotIdx].date)}`;
  // Round 65: Match the bank is a writer's row — a look-only
  // buddy never sees it.
  $('dpMatch').classList.toggle('hidden', householdReadOnly());
  // The panel's cash row speaks for the day you're standing on
  // (round 29, Daniel: "in the hover view, Current cash should be
  // Available cash too after today") — the same amount and the
  // same label rule as the big figure over the dot. (Until now it
  // always showed today's real balance under a fixed "Current
  // cash" label, which read as the selected day's money wearing
  // today's name.) The Next low row follows the day too, so the
  // card repeats the two figures the stage is showing.
  const row = projRows[dotIdx];
  $('dpCurrent').textContent = money(row.balance);
  const lbl = $('dpCurrentLabel');
  if (lbl) {
    const today = todayISO();
    lbl.textContent = row.date > today ? 'Available cash' : row.date < today ? 'Cash that day' : 'Current cash';
  }
  const low = nextFutureLow(dotIdx);
  $('dpLow').textContent = low ? `${money(low.amount)} on ${shortDay(low.date)}` : '—';
  buildPanelBills();
}
/** Open the dot panel (tap the dot) — see the round-48 banner
    above for how it opens and closes. */
function openDotPanel() {
  if (!projRows.length || !projHasData) return;
  refreshDotPanel();
  $('dotPanel').classList.add('show');
  $('dotPanel').setAttribute('aria-hidden', 'false');
  $('dotStage').classList.add('panel-open');
  // Round 56: the frame carries the state too — on a phone
  // (CSS, ≤700px) the verse bar hides while the panel is open
  // and the stage grows into its place, so the panel's lists
  // get the room. Desktop never hides it.
  $('homeFrame').classList.add('panel-open');
  dotPanelOpen = true;
  // The stage just changed size (on a phone): refit the
  // canvas through the same draw the window-resize path uses,
  // so the road redraws at the new height with the dot still
  // centred — never stretched.
  drawDotCanvas();
}
/** Close the dot panel — every close path lands here. */
function closeDotPanel() {
  $('dotPanel').classList.remove('show');
  $('dotPanel').setAttribute('aria-hidden', 'true');
  $('dotStage').classList.remove('panel-open');
  // Round 56: every close (the X, Escape, leaving Home) lands
  // here, so the verse bar comes back with all of them — and
  // the canvas refits to the stage's restored height.
  $('homeFrame').classList.remove('panel-open');
  dotPanelOpen = false;
  drawDotCanvas();
  // Round 49: a reopened panel finds the all-paid section
  // collapsed again, whatever state it was left in.
  dpNeedsExpanded = false;
  // Round 55: a reopened panel finds On this day and
  // Coming up OPEN again, whatever they were left as.
  dpDayExpanded = true;
  dpComingExpanded = true;
}
/** The panel's "+ Add one-time" pill: close the panel and open
    the Add form with its date set to the standing day. */
function dotOptAdd() {
  closeDotPanel();
  const row = projRows[dotIdx];
  if (!row) return;
  $('adhocDate').value = row.date;
  $('adhocDesc').value = '';
  $('adhocAmount').value = '';
  $('adhocDir').value = 'out';
  $('adhocFreq').value = 'once';
  syncAdhocCustom();
  showView('addAdhoc');
  $('adhocDesc').focus();
}
$('optAdd').addEventListener('click', dotOptAdd);

/* The way out (round 48): the X on the panel's top card.
   Round 57 added one more close beside it — the tap-away on
   the stage (see initDotDrag) — so the panel now answers to
   the X, Escape, leaving Home, and a tap on the stage away
   from the panel. Still no hover-out anywhere. */
$('dotPanelClose').addEventListener('click', closeDotPanel);

/* Round 49: the Needs paying heading doubles as the all-paid
   section's collapse toggle (disabled outside that state). */
$('dpNeedsTitle').addEventListener('click', toggleNeedsAllPaid);

/* Round 55: the On this day and Coming up headings are
   collapse toggles too — always armed, defaulting open. */
$('dpDayTitle').addEventListener('click', toggleOnThisDay);
$('dpComingTitle').addEventListener('click', toggleComingUp);

(function initDotGestures() {
  const dot = $('bigDot');
  let g = null;
  dot.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    // Grabbing the dot mid-glide cancels the glide — and the face
    // must drop its glide mood (happy-effort / sad) right here
    // (round 43 audit): a drag defers the recompute, so without
    // this the dot would keep straining or moping through the
    // whole drag, whatever day or direction the drag takes.
    // Reset the slope and let the standing day's rest face speak.
    if (dotAnim) { cancelAnimationFrame(dotAnim); dotAnim = null; dotGlide = false; dotGlideSlope = 0; updateDotExpr(); }
    if (dotIntro) { dotIntro = null; dot.classList.remove('forming'); drawDotCanvas(); }
    dotDest = Math.round(dotPos);
    g = { x: e.clientX, startPos: dotPos, preview: dotIdx, dragging: false, t: performance.now() };
    try { dot.setPointerCapture(e.pointerId); } catch { /* older engines */ }
  });
  dot.addEventListener('pointermove', (e) => {
    if (!g || !projRows.length) return;
    const rawDx = e.clientX - g.x;
    if (!g.dragging && Math.abs(rawDx) > 7) {
      g.dragging = true;
      dotMoving = true; // the recompute defers until the movement stops
      dot.classList.add('dragging');
      if (dotRollAnim) { cancelAnimationFrame(dotRollAnim); dotRollAnim = null; }
      // Round 48: the panel no longer closes for a drag — it
      // stays open (the X is the way out) and refreshes to the
      // day the drag lands on when the movement settles.
    }
    if (g.dragging) {
      // The dot stays pinned to the center and the WORLD moves:
      // the fractional day tracks the finger 1:1, so the cash line
      // pans continuously under the dot while you drag. renderDot
      // only draws the canvas mid-drag — the figures and the roll
      // wait for the movement to stop (release, or a ~120ms pause
      // re-armed by every move).
      const frac = Math.max(0, Math.min(projRows.length - 1, g.startPos + rawDx / PX_PER_DAY));
      dotPos = frac;
      dotDest = Math.round(frac);
      g.preview = dotDest;
      retireDragHint();
      armSettleTimer();
      renderDot();
    }
  });
  const settle = (target) => {
    dot.classList.remove('dragging');
    if (dotSettleTimer) { clearTimeout(dotSettleTimer); dotSettleTimer = null; }
    dotMoving = false;
    dotGo(target); // snap: the world glides the last fraction to the day
  };
  dot.addEventListener('pointerup', () => {
    if (!g) return;
    const wasDrag = g.dragging;
    const target = g.preview;
    const tapMs = performance.now() - g.t;
    g = null;
    if (wasDrag) settle(target);
    else if (tapMs < 500) {
      // Round 48 (Daniel): a click or tap on the dot — mouse,
      // touch or pen alike — opens the panel (hover used to do
      // the mouse's job). If the panel is already open the tap
      // is a no-op: the panel's X is the way out, never the dot.
      if (!dotPanelOpen) openDotPanel();
    }
  });
  dot.addEventListener('pointercancel', () => {
    if (!g) return;
    const wasDrag = g.dragging;
    const target = g.preview;
    g = null;
    if (wasDrag) settle(target);
    else dot.classList.remove('dragging');
  });
})();

/* Drag pans the BACKGROUND under the fixed dot (PX_PER_DAY px per
   day, the dominant axis wins — drag left or up to go forward).
   Releasing settles on the nearest day. Like the dot drag, the
   recompute defers while the pan is moving.

   A press that never travels is NOT a command (round 47,
   Daniel): releasing it leaves the dot exactly where it stands.
   Only a real drag or swipe moves the day. Round 15's
   click-to-move — a click glided the dot to the day under the
   click — is gone: a stray tap on empty stage used to send the
   dot sailing across the road. The pan only starts once the
   press has moved a few pixels, so a still press costs nothing.
   Presses that land on the panel cards or on a control (the
   Back to today button, say) keep their own jobs and never
   start a pan.

   Round 57 (Daniel: "let me click away from the dot to close
   out the dot menu"): a press that never travels IS now one
   thing — a tap-away. Released while the dot panel is open,
   it closes the panel, the third way out beside the X and
   Escape, through the one shared close — so the round-56
   verse-bar return and canvas refit come with it. A drag is
   never a tap-away: past the slop the press is a pan, and a
   pan under the open panel behaves exactly as round 48 left
   it. Presses on the panel cards, on controls and on the pay
   prompt never reach the tap-away at all — the pointerdown
   below returns before any press is tracked, so their taps
   keep their own jobs. (The one-day editor modal sits over
   the whole stage while it is open, so its taps land on the
   modal, never here.) */
(function initDotDrag() {
  const stage = $('dotStage');
  const CLICK_SLOP = 6; // px of travel before a press becomes a drag
  let drag = null;
  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.dot-panel-card')) return; // panel taps are taps, not pans
    if (e.target.closest('#payPrompt')) return; // the pay prompt's taps are its own
    // A press on a control is that control's business entirely:
    // no capture, no drag tracking. (Capturing the pointer here
    // retargets the release — and with it the click — to the
    // stage, which silently ate the Back to today button's clicks.)
    // The dot itself never reaches this handler at all (its own
    // pointerdown stops propagation).
    if (e.target.closest('button, a, input, select, textarea')) return;
    // Same round-43 fix as the dot's own press above: a press
    // that cancels a glide resets the face to the standing day's
    // rest mood instead of leaving a glide face on through the pan.
    if (dotAnim) { cancelAnimationFrame(dotAnim); dotAnim = null; dotGlide = false; dotGlideSlope = 0; updateDotExpr(); }
    if (dotIntro) { dotIntro = null; $('bigDot').classList.remove('forming'); drawDotCanvas(); }
    // Round 48: a stage press did not close the panel — the X
    // was the way out. Round 57 adds the tap-away on RELEASE
    // (see the end handler below): a press that stays a press
    // closes the panel; a press that becomes a pan never does.
    // A pan moves the world under the open panel, which
    // refreshes to the landing day on settle.
    dotDest = Math.round(dotPos);
    drag = { x: e.clientX, y: e.clientY, pos: dotPos, panning: false };
    try { stage.setPointerCapture(e.pointerId); } catch { /* older engines */ }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!drag || !projRows.length) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.panning && Math.max(Math.abs(dx), Math.abs(dy)) <= CLICK_SLOP) return;
    drag.panning = true;
    const main = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
    if (!dotMoving) {
      dotMoving = true;
      if (dotRollAnim) { cancelAnimationFrame(dotRollAnim); dotRollAnim = null; }
    }
    dotPos = Math.min(projRows.length - 1, Math.max(0, drag.pos - main / PX_PER_DAY));
    retireDragHint();
    armSettleTimer();
    renderDot();
  });
  const end = (e, cancelled) => {
    if (!drag) return;
    const wasTap = !drag.panning;
    drag = null;
    if (dotSettleTimer) { clearTimeout(dotSettleTimer); dotSettleTimer = null; }
    dotMoving = false;
    // Round 47: whether the press panned or never travelled at
    // all, the release settles on the day the dot is standing on
    // — for a still press that is the day it never left. There is
    // no click branch any more: a click is not a move.
    dotGo(Math.round(dotPos));
    // Round 57: the tap-away. A press that never became a pan,
    // released over the stage while the panel is open, closes
    // the panel — through closeDotPanel itself, so every close
    // behaves the same. A cancelled press (the finger slid off,
    // the browser took the gesture) is not a tap-away.
    if (!cancelled && wasTap && dotPanelOpen) closeDotPanel();
  };
  stage.addEventListener('pointerup', (e) => end(e, false));
  stage.addEventListener('pointercancel', (e) => end(e, true));
})();

/* ------------------------------- bills ------------------------------- */

/* Round 24: the Bills & income list and the One-time entries list
   are ALWAYS-EDITABLE CARDS. There is no Edit button and no editor
   popup in these two views: every entry is shown as its own little
   form — all fields on the card, laid out over two rows — and
   typing is detected as it's made. The card says "Not saved yet…"
   while a change waits, saves after a short pause (never one
   request per keystroke), and confirms with a quiet "Saved ✓".
   A value that can't save gets a plain note under the card the
   moment it's typed, and nothing is sent. Sorting moved from the
   old table headers to a small "Sort by" control per view; the
   order rules are the ones the headers used. Read-only buddies get
   the same cards with every control disabled — the owner's real
   list, it just won't take changes. (The change-one-day card and
   the one-time-entry card on Home are untouched: they answer a
   different question — "just this once?" — and still open from
   the dot panel.) */

let billsCache = [];
const billSort = { key: null, dir: 1 };

/* Round 57 (Daniel): type-to-filter on the two list views.
   One matching rule for both: the typed words — lower-cased,
   with $ and commas stripped — must appear in the card's own
   words (a bill's name and category; an entry's what-it-was
   and its date) or in its amount, which is offered both ways
   people write it ("64.7" and "64.70"), so "64.7", "$64.70"
   and "1,850" all find their card. Case never matters.
   The two filter texts live only in these variables: never
   saved, never in the URL, and each view keeps its own. */
let billFilterText = '';
let adhocFilterText = '';
function filterQuery(text) {
  return String(text || '').toLowerCase().replace(/[$,]/g, '').trim();
}
function filterHaystack(parts, amount) {
  const n = Math.abs(Number(amount));
  return filterQuery([...parts, n.toFixed(2), String(n)].join(' '));
}
function billFilterHay(b) { return filterHaystack([b.name, b.category || ''], b.amount); }
function adhocFilterHay(a) { return filterHaystack([a.description, a.date], a.amount); }
// "How often" sorts by how soon it repeats, not alphabetically.
// Round 44: the order key is the repeat's length in days (months
// and years at their average lengths), so a custom repeat sorts
// by its real spacing among the presets.
const FREQ_PERIOD_DAYS = { once: 0, weekly: 7, biweekly: 14, monthly: 30.44, quarterly: 91.31, annual: 365.25 };
const UNIT_DAYS = { days: 1, weeks: 7, months: 30.44, years: 365.25 };
function freqPeriodDays(b) {
  if (b.frequency === 'custom') {
    const n = Number(b.interval_count);
    if (!Number.isInteger(n) || n < 1) return 366;
    return n * (UNIT_DAYS[b.interval_unit] || 30.44);
  }
  return FREQ_PERIOD_DAYS[b.frequency] ?? 999;
}
/* Custom repeat (round 44): the same caps the server enforces,
   and the plain-words label a custom bill wears — "Every 8
   months", "Every month" when the count is 1. */
const INTERVAL_CAPS = { days: 366, weeks: 260, months: 240, years: 100 };
const INTERVAL_UNITS = ['days', 'weeks', 'months', 'years'];
const UNIT_SINGULAR = { days: 'day', weeks: 'week', months: 'month', years: 'year' };
function customFreqLabel(count, unit) {
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1 || !UNIT_SINGULAR[unit]) return 'Custom…';
  if (n === 1) return `Every ${UNIT_SINGULAR[unit]}`;
  return `Every ${n} ${unit}`;
}
const BILL_COMPARE = {
  name: (a, b) => a.name.localeCompare(b.name),
  kind: (a, b) => a.kind.localeCompare(b.kind),
  amount: (a, b) => a.amount - b.amount,
  frequency: (a, b) => freqPeriodDays(a) - freqPeriodDays(b),
  anchor_date: (a, b) => (a.anchor_date < b.anchor_date ? -1 : a.anchor_date > b.anchor_date ? 1 : 0),
};

/* ---- small DOM builders for the cards ---- */
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function ecField(labelText, control, grow) {
  const wrap = el('div', `ec-field${grow ? ' ec-grow' : ''}`);
  const lab = el('label', null, labelText);
  if (control.id) lab.htmlFor = control.id;
  wrap.append(lab, control);
  return wrap;
}
function ecInput(type, value) {
  const i = document.createElement('input');
  i.type = type;
  i.value = value;
  return i;
}
function ecSelect(options, value) {
  const s = document.createElement('select');
  for (const [v, label] of options) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    s.appendChild(o);
  }
  s.value = value;
  return s;
}

/* ---- the shared auto-save wiring ----
   read() builds the payload from the card's fields; validate()
   returns '' or the plain-words problem (the server's own words);
   save() sends it; onSaved() folds the server's record back into
   the caches. The projection reload is coalesced across cards, so
   a burst of edits costs one reload at the end. */
let projectionReloadTimer = null;
function scheduleProjectionReload() {
  if (projectionReloadTimer) clearTimeout(projectionReloadTimer);
  projectionReloadTimer = setTimeout(() => {
    projectionReloadTimer = null;
    loadProjection().catch(() => {});
  }, 700);
}

function wireCardAutoSave({ card, read, validate, save, onSaved }) {
  const noteEl = card.querySelector('.ec-note');
  const stateEl = card.querySelector('.ec-state');
  let saved = read(); // the payload the card opened with
  let timer = null;
  let inFlight = false;
  let again = false; // edited again while a save was in flight
  let flashTimer = null;

  function setState(text, ok) {
    if (flashTimer) { clearTimeout(flashTimer); flashTimer = null; }
    stateEl.textContent = text || '';
    stateEl.classList.toggle('ok', !!ok);
    if (text === 'Saved ✓') {
      flashTimer = setTimeout(() => { stateEl.textContent = ''; stateEl.classList.remove('ok'); }, 2500);
    }
  }
  function setNote(msg) {
    noteEl.textContent = msg || '';
    noteEl.classList.toggle('hidden', !msg);
  }

  async function flush() {
    timer = null;
    const payload = read();
    if (validate(payload) || JSON.stringify(payload) === JSON.stringify(saved)) {
      if (!inFlight) setState('');
      return;
    }
    if (inFlight) { again = true; return; }
    inFlight = true;
    setState('Saving…');
    try {
      const record = await save(payload);
      saved = payload;
      if (onSaved) onSaved(record);
      setNote('');
      scheduleProjectionReload();
      if (again) {
        again = false;
        inFlight = false;
        check();
      } else {
        setState('Saved ✓', true);
      }
    } catch (err) {
      setNote(`Couldn't save that: ${err.message}`);
      setState('');
    } finally {
      inFlight = false;
    }
  }

  function check() {
    const payload = read();
    const problem = validate(payload);
    if (problem) {
      if (timer) { clearTimeout(timer); timer = null; }
      setNote(problem);
      setState('');
      return;
    }
    setNote('');
    if (JSON.stringify(payload) === JSON.stringify(saved)) {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!inFlight) setState('');
      return;
    }
    setState('Not saved yet…');
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, 600);
  }

  card.addEventListener('input', check);
  card.addEventListener('change', check);
}

async function loadBills() {
  const { bills } = await api('/api/bills');
  billsById = new Map(bills.map((b) => [b.id, b]));
  billsCache = bills;
  renderBills();
}

function sortedBills() {
  // The active list only — filed-away bills render separately
  // (renderArchived), in their own order.
  const bills = billsCache.filter((b) => !b.archived_at);
  if (billSort.key && BILL_COMPARE[billSort.key]) {
    const cmp = BILL_COMPARE[billSort.key];
    bills.sort((a, b) => billSort.dir * (cmp(a, b) || a.name.localeCompare(b.name) || a.id - b.id));
  }
  return bills;
}

function paintBillSortTools() {
  $('billSortSel').value = billSort.key || '';
  $('billSortDir').textContent = billSort.dir === 1 ? '▲' : '▼';
}
$('billSortSel').addEventListener('change', () => {
  billSort.key = $('billSortSel').value || null;
  paintBillSortTools();
  reorderBillCards();
});
$('billSortDir').addEventListener('click', () => {
  billSort.dir *= -1;
  paintBillSortTools();
  reorderBillCards();
});
/* Sorting the cards MOVES the existing card elements instead of
   rebuilding them, so a half-typed edit (and its save timer)
   survives a sort untouched. */
function reorderBillCards() {
  const list = $('billsList');
  for (const b of sortedBills()) {
    const card = list.querySelector(`[data-bill-id="${b.id}"]`);
    if (card) list.appendChild(card);
  }
}

/* Round 57: filtering the bills list HIDES cards — it never
   rebuilds them, the same discipline as the sort above — so a
   half-typed edit and its save timer survive filtering, and a
   save that lands while a filter is on simply re-runs this:
   a card whose new words no longer match steps out of the
   filtered view, and it is never lost from the list itself.
   The archived section answers to the same words: its cards
   hide the same way, its heading counts what is shown, and
   the whole section steps aside when nothing in it matches. */
function applyBillFilter() {
  const q = filterQuery(billFilterText);
  let shown = 0;
  for (const card of $('billsList').querySelectorAll('.edit-card')) {
    const b = billsById.get(Number(card.dataset.billId));
    const hit = !q || !b || billFilterHay(b).includes(q);
    card.classList.toggle('hidden', !hit);
    if (hit) shown += 1;
  }
  // The "No bills yet" line is list furniture, not a card —
  // it steps aside while a filter is on.
  for (const p of $('billsList').querySelectorAll(':scope > p')) {
    p.classList.toggle('hidden', !!q);
  }
  let archShown = 0;
  for (const card of $('archivedList').querySelectorAll('.edit-card')) {
    const b = billsById.get(Number(card.dataset.billId));
    const hit = !q || !b || billFilterHay(b).includes(q);
    card.classList.toggle('hidden', !hit);
    if (hit) archShown += 1;
  }
  const total = billsCache.filter((b) => !b.archived_at).length;
  const archTotal = billsCache.length - total;
  $('archivedWrap').classList.toggle('hidden', archTotal === 0 || (!!q && archShown === 0));
  paintArchivedToggle();
  $('billFilterClear').classList.toggle('hidden', !q);
  const count = $('billFilterCount');
  count.classList.toggle('hidden', !q);
  if (q) count.textContent = `${shown} of ${total} bills`;
  const empty = $('billFilterEmpty');
  empty.classList.toggle('hidden', !(q && shown === 0));
  if (q && shown === 0) empty.textContent = `Nothing matches '${billFilterText.trim()}'.`;
}
$('billFilter').addEventListener('input', () => {
  billFilterText = $('billFilter').value;
  applyBillFilter();
});
$('billFilterClear').addEventListener('click', () => {
  $('billFilter').value = '';
  billFilterText = '';
  applyBillFilter();
  $('billFilter').focus();
});

function renderBills() {
  const list = $('billsList');
  list.innerHTML = '';
  paintBillSortTools();
  const ro = householdReadOnly();
  $('billsReadonlyNote').classList.toggle('hidden', !ro);
  if (ro) {
    $('billsReadonlyNote').textContent =
      `This is ${currentHousehold.ownerEmail}'s money — you can look, but not change things. The cards show everything just as it is.`;
  }
  const bills = sortedBills();
  for (const b of bills) list.appendChild(buildBillCard(b));
  if (!bills.length) list.appendChild(el('p', 'muted', 'No bills yet — add your first one with the Add button above.'));
  renderArchived();
  applyBillFilter();
}

/* ---- filed-away bills (round 44) ----
   An archived bill keeps its past on the road and counts for
   nothing from the day it was filed away. Its card here is a
   record, not a form: name, amount, how often, when it was filed
   away — and Restore, which brings the schedule back from today
   forward (the filed-away days stay uncounted). */
const FREQ_TEXT = {
  once: 'Once', weekly: 'Every week', biweekly: 'Every 2 weeks',
  monthly: 'Every month', quarterly: 'Every 3 months', annual: 'Yearly',
};
function freqText(b) {
  if (b.frequency === 'custom') return customFreqLabel(b.interval_count, b.interval_unit);
  return FREQ_TEXT[b.frequency] || b.frequency;
}

let archivedOpen = false;
$('archivedToggle').addEventListener('click', () => {
  archivedOpen = !archivedOpen;
  paintArchivedToggle();
});
function paintArchivedToggle() {
  // Round 57: while a filter is on, the heading counts the
  // filed-away bills the filter leaves standing — the number
  // always says how many cards opening the section would show.
  const q = filterQuery(billFilterText);
  const archived = billsCache.filter((b) => b.archived_at);
  const n = q ? archived.filter((b) => billFilterHay(b).includes(q)).length : archived.length;
  $('archivedToggle').textContent = `Archived (${n}) ${archivedOpen ? '▾' : '▸'}`;
  $('archivedToggle').setAttribute('aria-expanded', String(archivedOpen));
  $('archivedList').classList.toggle('hidden', !archivedOpen);
}

function renderArchived() {
  const archived = billsCache
    .filter((b) => b.archived_at)
    .sort((a, b) => (a.archived_at < b.archived_at ? 1 : a.archived_at > b.archived_at ? -1 : a.name.localeCompare(b.name)));
  $('archivedWrap').classList.toggle('hidden', archived.length === 0);
  const list = $('archivedList');
  list.innerHTML = '';
  for (const b of archived) list.appendChild(buildArchivedCard(b));
  paintArchivedToggle();
}

function buildArchivedCard(b) {
  const ro = householdReadOnly();
  const card = el('div', 'edit-card archived-card');
  card.dataset.billId = b.id;
  const head = el('div', 'ec-row');
  head.append(
    el('strong', null, b.name),
    el('span', 'muted',
      `${money(b.amount)} · ${b.kind === 'income' ? 'Money in' : 'Money out'} · ${freqText(b)} · first ${b.anchor_date}`),
  );
  const foot = el('div', 'ec-row');
  foot.append(el('span', 'muted', `Filed away on ${b.archived_at} — its past still counts; nothing after that day does.`));
  if (!ro) {
    const restore = el('button', 'link-btn', 'Restore');
    restore.type = 'button';
    restore.addEventListener('click', async () => {
      try {
        const { bill } = await api(`/api/bills/${b.id}/restore`, { method: 'POST' });
        const i = billsCache.findIndex((x) => x.id === b.id);
        if (i >= 0) billsCache[i] = bill;
        billsById.set(b.id, bill);
        renderBills();
        await loadProjection();
        showToast(`"${bill.name}" is back — it counts again from today.`);
      } catch (err) { showToast(err.message, 'warn'); }
    });
    foot.append(restore);
  }
  card.append(head, foot);
  return card;
}

function validateBillPayload(p) {
  if (!p.name) return 'Give it a name.';
  if (!Number.isFinite(p.amount) || p.amount <= 0) return 'Type an amount bigger than 0.';
  if (p.frequency === 'custom') {
    // The server's own words, checked here first so the note
    // appears as it's typed and nothing invalid is ever sent.
    if (!INTERVAL_UNITS.includes(p.interval_unit)) return 'Pick days, weeks, months or years.';
    if (!Number.isInteger(p.interval_count) || p.interval_count < 1) return 'Type a whole number for how often — 1 or more, like 8.';
    if (p.interval_count > INTERVAL_CAPS[p.interval_unit]) {
      return `That's a very long time between repeats — the most is ${INTERVAL_CAPS[p.interval_unit]} ${p.interval_unit}.`;
    }
  }
  if (!p.anchor_date) return 'Pick the first date.';
  // Round 50 (audit B-L5): the server's rule, mirrored so the note
  // shows as it's typed — a last date before the first date would
  // make a bill that never lands.
  if (p.end_date && p.end_date < p.anchor_date) return 'The last date is before the first date — pick a last date on or after it, or leave it blank.';
  return '';
}

function buildBillCard(b) {
  const ro = householdReadOnly();
  const card = el('div', 'edit-card');
  card.dataset.billId = b.id;
  const p = `bill-${b.id}-`;
  let billVersion = b.version ?? null; // round 50 (B-L8): the version this card read

  const name = ecInput('text', b.name); name.id = `${p}name`;
  const amount = ecInput('number', b.amount); amount.id = `${p}amount`;
  amount.step = '0.01'; amount.min = '0';
  const kind = ecSelect(
    [['bill', 'Money out (bill)'], ['income', 'Money in (pay, etc.)']], b.kind);
  kind.id = `${p}kind`;
  const freq = ecSelect(
    [['once', 'Once'], ['weekly', 'Every week'], ['biweekly', 'Every 2 weeks'],
     ['monthly', 'Every month'], ['quarterly', 'Every 3 months'], ['annual', 'Yearly'],
     ['custom', 'Custom…']],
    b.frequency);
  freq.id = `${p}freq`;
  // Round 44: custom repeat fields — an "Every [8] [months]" pair
  // that lives beside How often and shows only while Custom is
  // picked. While it shows, the Custom choice itself wears the
  // composed label, so the card reads "Every 8 months" at rest.
  const customOpt = [...freq.options].find((o) => o.value === 'custom');
  const everyN = ecInput('number', b.interval_count ?? 2); everyN.id = `${p}everyN`;
  everyN.step = '1'; everyN.min = '1';
  const everyUnit = ecSelect(
    [['days', 'days'], ['weeks', 'weeks'], ['months', 'months'], ['years', 'years']],
    b.interval_unit || 'months');
  everyUnit.id = `${p}everyUnit`;
  const everyGroup = el('span', 'custom-repeat');
  everyGroup.append(everyN, everyUnit);
  const everyField = ecField('Every', everyGroup);
  const syncFreq = () => {
    const isCustom = freq.value === 'custom';
    everyField.classList.toggle('hidden', !isCustom);
    customOpt.textContent = isCustom ? customFreqLabel(everyN.value, everyUnit.value) : 'Custom…';
  };
  freq.addEventListener('change', syncFreq);
  everyN.addEventListener('input', syncFreq);
  everyUnit.addEventListener('change', syncFreq);
  syncFreq();
  const anchor = ecInput('date', b.anchor_date); anchor.id = `${p}anchor`;
  const end = ecInput('date', b.end_date || ''); end.id = `${p}end`;
  const category = ecInput('text', b.category || ''); category.id = `${p}category`;
  const when = ecSelect(
    [['own', 'On its own date'], ['payday', 'On the closest payday'], ['before', "On the payday before it's due"]],
    b.payday_timing === 2 ? 'before' : b.payday_timing ? 'payday' : 'own');
  when.id = `${p}when`;
  const how = ecSelect(
    [['auto', 'It comes out on its own'], ['self', 'I pay it myself']],
    b.pay_self ? 'self' : 'auto');
  how.id = `${p}how`;

  const row1 = el('div', 'ec-row');
  row1.append(
    ecField('Name', name, true),
    ecField('Amount ($)', amount),
    ecField('Type', kind),
  );
  // No on/off switch (round 34): a bill either exists and counts,
  // or it's deleted — Daniel: "it's either there or not." Row 2 is
  // just the schedule fields now.
  const row2 = el('div', 'ec-row');
  row2.append(
    ecField('How often', freq),
    everyField,
    ecField('First date', anchor),
    ecField('End date (optional)', end),
    ecField('Category (optional)', category, true),
  );
  const paydayTag = el('span', 'bill-tag', 'lands on payday');
  paydayTag.classList.toggle('hidden', !b.payday_timing);
  const selfTag = el('span', 'bill-tag', 'you pay this one');
  selfTag.classList.toggle('hidden', !b.pay_self);
  const state = el('span', 'ec-state');
  const opts = el('div', 'ec-row ec-opts');
  opts.append(ecField('When should it land?', when), ecField('How is it paid?', how), paydayTag, selfTag, state);
  if (!ro) {
    // Round 44: file it away — the gentler alternative to Delete.
    // The past stays on the road; from today on it counts for
    // nothing, and it waits under "Archived" in case it's wanted
    // back.
    const arch = el('button', 'link-btn', 'Archive');
    arch.type = 'button';
    arch.addEventListener('click', async () => {
      const shown = name.value.trim() || b.name;
      if (!await askConfirm({
        title: `File "${shown}" away?`,
        body: 'It stops counting from today, but everything it already did stays on your road. You can bring it back any time from the Archived list below.',
        yesLabel: 'File it away', noLabel: 'Keep it here',
      })) return;
      try {
        const { bill } = await api(`/api/bills/${b.id}/archive`, { method: 'POST' });
        const i = billsCache.findIndex((x) => x.id === b.id);
        if (i >= 0) billsCache[i] = bill;
        billsById.set(b.id, bill);
        renderBills();
        await loadProjection();
        showToast(`"${bill.name}" filed away.`);
      } catch (err) { showToast(err.message, 'warn'); }
    });
    opts.appendChild(arch);
    const del = el('button', 'link-btn danger', 'Delete');
    del.type = 'button';
    del.addEventListener('click', async () => {
      const shown = name.value.trim() || b.name;
      const shortName = shown.length > 24 ? `${shown.slice(0, 24)}…` : shown;
      if (!await askConfirm({
        title: `Delete "${shown}"?`,
        body: 'This bill and its one-time changes will be gone for good.',
        yesLabel: `Delete ${shortName}`, noLabel: 'Keep it',
      })) return;
      try {
        await api(`/api/bills/${b.id}`, { method: 'DELETE' });
        card.remove();
        billsCache = billsCache.filter((x) => x.id !== b.id);
        billsById.delete(b.id);
        applyBillFilter();
        await loadProjection();
      } catch (err) { showToast(err.message, 'warn'); }
    });
    opts.appendChild(del);
  }
  const note = el('p', 'ec-note error-text hidden');
  card.append(row1, row2, opts, note);

  // The two markers follow the fields live,
  // as they're changed — not just after a save.
  const syncDecor = () => {
    paydayTag.classList.toggle('hidden', when.value === 'own');
    selfTag.classList.toggle('hidden', how.value !== 'self');
  };
  card.addEventListener('input', syncDecor);
  card.addEventListener('change', syncDecor);

  if (ro) {
    for (const c of [name, amount, kind, freq, everyN, everyUnit, anchor, end, category, when, how]) c.disabled = true;
  } else {
    wireCardAutoSave({
      card,
      read: () => ({
        name: name.value.trim(),
        amount: Number(amount.value),
        kind: kind.value,
        frequency: freq.value,
        interval_count: freq.value === 'custom' ? Number(everyN.value) : null,
        interval_unit: freq.value === 'custom' ? everyUnit.value : null,
        anchor_date: anchor.value,
        end_date: end.value || null,
        category: category.value.trim() || null,
        payday_timing: when.value === 'payday' ? 1 : when.value === 'before' ? 2 : 0,
        pay_self: how.value === 'self',
      }),
      validate: validateBillPayload,
      /* Round 50 (audit B-L8): every save names the version it
         read; the server refuses a stale one (409) rather than
         letting this card's whole record overwrite a co-editor's
         newer save. On a conflict the list reloads, so the card
         is rebuilt from the newest data. */
      save: (payload) => api(`/api/bills/${b.id}`, {
        method: 'PUT',
        body: { ...payload, ...(billVersion !== null ? { version: billVersion } : {}) },
      }).then((r) => {
        billVersion = r.bill.version ?? billVersion;
        return r.bill;
      }).catch(async (err) => {
        if (err.status === 409) await loadBills().catch(() => {});
        throw err;
      }),
      onSaved: (record) => {
        const i = billsCache.findIndex((x) => x.id === b.id);
        if (i >= 0) billsCache[i] = record;
        billsById.set(b.id, record);
        // Round 57: a save under a live filter re-runs it — if
        // the card's new words no longer match, it steps out of
        // the filtered view (it stays in the list itself).
        applyBillFilter();
      },
    });
  }
  return card;
}

/* Round 44: the form's "Every [N] [unit]" fields show only while
   Custom… is the picked repeat. */
function syncBillCustom() {
  $('billCustom').classList.toggle('hidden', $('billFreq').value !== 'custom');
}
$('billFreq').addEventListener('change', syncBillCustom);
syncBillCustom();

$('billForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {
    name: $('billName').value,
    amount: Number($('billAmount').value),
    kind: $('billKind').value,
    frequency: $('billFreq').value,
    interval_count: $('billFreq').value === 'custom' ? Number($('billEveryN').value) : null,
    interval_unit: $('billFreq').value === 'custom' ? $('billEveryUnit').value : null,
    anchor_date: $('billAnchor').value,
    end_date: $('billEnd').value || null,
    category: $('billCategory').value || null,
    payday_timing: (() => {
      const v = document.querySelector('input[name="billWhen"]:checked')?.value;
      return v === 'payday' ? 1 : v === 'before' ? 2 : 0;
    })(),
    pay_self: document.querySelector('input[name="billHow"]:checked')?.value === 'self',
  };
  try {
    await api('/api/bills', { method: 'POST', body: payload });
    $('billForm').reset();
    syncBillCustom();
    await Promise.all([loadBills(), loadProjection()]);
    showToast('Added.');
    showView('bills'); // back to the list, where the new card is
  } catch (err) {
    showToast(err.message, 'warn');
  }
});

/* ------------------------------- ad-hoc ------------------------------- */

let adhocCache = [];
const adhocSort = { key: null, dir: 1 };
const ADHOC_COMPARE = {
  date: (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0),
  description: (a, b) => a.description.localeCompare(b.description),
  amount: (a, b) => a.amount - b.amount,
};

async function loadAdhoc() {
  const { adhoc } = await api('/api/adhoc');
  adhocById = new Map(adhoc.map((a) => [a.id, a]));
  adhocCache = adhoc;
  renderAdhoc();
}

function paintAdhocSortTools() {
  $('adhocSortSel').value = adhocSort.key || '';
  $('adhocSortDir').textContent = adhocSort.dir === 1 ? '▲' : '▼';
}
$('adhocSortSel').addEventListener('change', () => {
  adhocSort.key = $('adhocSortSel').value || null;
  renderAdhoc();
});
$('adhocSortDir').addEventListener('click', () => {
  adhocSort.dir *= -1;
  renderAdhoc();
});

/* Round 57: the filter's count line and clear X. The count is
   read off the cards actually standing in the list, so it can
   never disagree with what's on screen. */
function paintAdhocFilter() {
  const q = filterQuery(adhocFilterText);
  $('adhocFilterClear').classList.toggle('hidden', !q);
  const count = $('adhocFilterCount');
  count.classList.toggle('hidden', !q);
  if (q) {
    const shown = $('adhocList').querySelectorAll('.edit-card').length;
    count.textContent = `${shown} of ${adhocCache.length} entries`;
  }
}
$('adhocFilter').addEventListener('input', () => {
  adhocFilterText = $('adhocFilter').value;
  renderAdhoc();
});
$('adhocFilterClear').addEventListener('click', () => {
  $('adhocFilter').value = '';
  adhocFilterText = '';
  renderAdhoc();
  $('adhocFilter').focus();
});

function renderAdhoc() {
  const list = $('adhocList');
  list.innerHTML = '';
  paintAdhocSortTools();
  const ro = householdReadOnly();
  $('adhocReadonlyNote').classList.toggle('hidden', !ro);
  if (ro) {
    $('adhocReadonlyNote').textContent =
      `This is ${currentHousehold.ownerEmail}'s money — you can look, but not change things. The cards show everything just as it is.`;
  }
  const q = filterQuery(adhocFilterText);
  // Unsorted, the list is what it has always been: the 25 most
  // recent entries. Sorted, the chosen column orders the whole
  // list first, then the same 25-entry window applies.
  // Round 57: while a filter is on, the window opens all the
  // way — filtering looks through EVERY entry, oldest included,
  // and shows every match; the entry being hunted may be older
  // than the newest 25.
  let recent;
  if (q) {
    const all = [...adhocCache];
    if (adhocSort.key && ADHOC_COMPARE[adhocSort.key]) {
      const cmp = ADHOC_COMPARE[adhocSort.key];
      all.sort((a, b) => adhocSort.dir * (cmp(a, b) || a.id - b.id));
    } else {
      all.sort((a, b) => (a.date < b.date ? 1 : -1));
    }
    recent = all.filter((a) => adhocFilterHay(a).includes(q));
  } else if (adhocSort.key && ADHOC_COMPARE[adhocSort.key]) {
    const cmp = ADHOC_COMPARE[adhocSort.key];
    recent = [...adhocCache]
      .sort((a, b) => adhocSort.dir * (cmp(a, b) || a.id - b.id))
      .slice(0, 25);
  } else {
    recent = [...adhocCache].sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 25);
  }
  for (const a of recent) list.appendChild(buildAdhocCard(a));
  if (!recent.length) {
    list.appendChild(el('p', 'muted', q
      ? `Nothing matches '${adhocFilterText.trim()}'.`
      : 'No one-time entries yet — add your first one with the Add button above.'));
  }
  paintAdhocFilter();
}

function validateAdhocPayload(p) {
  if (!p.date) return 'Pick a date.';
  if (!p.description) return 'Say what it was — a word or two is fine.';
  if (!Number.isFinite(p.amount) || p.amount === 0) return 'Type an amount — money in or money out, but not 0.';
  return '';
}

function buildAdhocCard(a) {
  const ro = householdReadOnly();
  const card = el('div', 'edit-card');
  card.dataset.adhocId = a.id;
  const p = `adhoc-${a.id}-`;

  const desc = ecInput('text', a.description); desc.id = `${p}desc`;
  const date = ecInput('date', a.date); date.id = `${p}date`;
  const amount = ecInput('number', Math.abs(a.amount)); amount.id = `${p}amount`;
  amount.step = '0.01'; amount.min = '0';
  const dir = ecSelect(
    [['out', 'Money out'], ['in', 'Money in']], a.amount > 0 ? 'in' : 'out');
  dir.id = `${p}dir`;

  const row1 = el('div', 'ec-row');
  row1.append(ecField('What was it?', desc, true), ecField('Date', date));
  const state = el('span', 'ec-state');
  const row2 = el('div', 'ec-row ec-opts');
  row2.append(ecField('Amount ($)', amount), ecField('Which way?', dir), state);
  if (!ro) {
    const del = el('button', 'link-btn danger', 'Delete');
    del.type = 'button';
    del.addEventListener('click', async () => {
      const shown = desc.value.trim() || a.description;
      if (!await askConfirm({
        title: `Delete "${shown}"?`,
        body: 'This one-time entry will be gone for good.',
        yesLabel: 'Delete entry', noLabel: 'Keep it',
      })) return;
      try {
        await api(`/api/adhoc/${a.id}`, { method: 'DELETE' });
        card.remove();
        adhocCache = adhocCache.filter((x) => x.id !== a.id);
        adhocById.delete(a.id);
        paintAdhocFilter();
        await loadProjection();
      } catch (err) { showToast(err.message, 'warn'); }
    });
    row2.appendChild(del);
  }
  const note = el('p', 'ec-note error-text hidden');
  card.append(row1, row2, note);

  if (ro) {
    for (const c of [desc, date, amount, dir]) c.disabled = true;
  } else {
    wireCardAutoSave({
      card,
      // The entry's note (set by the daily review, never shown as a
      // field) rides along unchanged so saving a card can't erase it.
      read: () => ({
        date: date.value,
        description: desc.value.trim(),
        amount: Math.abs(Number(amount.value)) * (dir.value === 'in' ? 1 : -1),
        note: a.note || null,
      }),
      validate: validateAdhocPayload,
      save: (payload) => api(`/api/adhoc/${a.id}`, { method: 'PUT', body: payload }).then((r) => r.adhoc),
      onSaved: (record) => {
        const i = adhocCache.findIndex((x) => x.id === a.id);
        if (i >= 0) adhocCache[i] = record;
        adhocById.set(a.id, record);
        // Round 57: under a live filter, a card whose new words
        // no longer match steps out of the filtered view — the
        // entry itself stays in the list, one clear away.
        const q = filterQuery(adhocFilterText);
        if (q && !adhocFilterHay(record).includes(q)) {
          card.remove();
          paintAdhocFilter();
        }
      },
    });
  }
  return card;
}

/* Round 69: the form's "Every [N] [unit]" fields show only while
   Custom… is the picked repeat — the bill form's pattern, in its
   words. */
function syncAdhocCustom() {
  $('adhocCustom').classList.toggle('hidden', $('adhocFreq').value !== 'custom');
}
$('adhocFreq').addEventListener('change', syncAdhocCustom);
syncAdhocCustom();

$('adhocForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const amount = Math.abs(Number($('adhocAmount').value)) * ($('adhocDir').value === 'in' ? 1 : -1);
  const freq = $('adhocFreq').value;
  try {
    /* Round 69 (Daniel): a repeat picked here turns the entry
       into a bill on the spot. It is created through the
       ordinary bill path and anchored on the entry's own date,
       so this entry IS the series' first day and counts
       exactly once — no one-time entry is written alongside
       it, so nothing double-counts and the Match-the-bank
       watermark (which watches one-time entries only) never
       hears about it. */
    if (freq !== 'once') {
      await api('/api/bills', {
        method: 'POST',
        body: {
          name: $('adhocDesc').value,
          amount: Math.abs(amount),
          kind: amount > 0 ? 'income' : 'bill',
          frequency: freq,
          interval_count: freq === 'custom' ? Number($('adhocEveryN').value) : null,
          interval_unit: freq === 'custom' ? $('adhocEveryUnit').value : null,
          anchor_date: $('adhocDate').value,
          end_date: null,
          category: null,
          payday_timing: 0,
          pay_self: false,
        },
      });
      $('adhocDesc').value = '';
      $('adhocAmount').value = '';
      $('adhocFreq').value = 'once';
      syncAdhocCustom();
      await Promise.all([loadBills(), loadProjection()]);
      showToast('Added.');
      showView('bills'); // to the list, where the new bill's card is
      return;
    }
    await api('/api/adhoc', {
      method: 'POST',
      body: { date: $('adhocDate').value, description: $('adhocDesc').value, amount },
    });
    $('adhocDesc').value = '';
    $('adhocAmount').value = '';
    await Promise.all([loadAdhoc(), loadProjection()]);
    showView('home'); // straight back to the dot
  } catch (err) {
    showToast(err.message, 'warn');
  }
});

/* ------------------------------- accounts ------------------------------- */

async function loadAccounts() {
  // Free edition: no bank routes exist (they 404) and the bank area
  // is hidden — don't even ask; the manual form below is the way in.
  const status = freeEdition()
    ? { configured: false, connected: false, items: [] }
    : await api('/api/plaid/status').catch(() => ({ configured: false, connected: false }));
  const { accounts } = await api('/api/accounts');
  const statusEl = $('plaidStatus');
  // In a shared household the bank connection and the starting
  // balance are the owner's alone: no buttons, no form — just the
  // balances, and a plain note about whose they are.
  const shared = isSharedHousehold();
  $('manualForm').classList.toggle('hidden', shared);
  $('manualHeading').classList.toggle('hidden', shared);
  $('manualNote').classList.toggle('hidden', shared);
  if (shared) {
    $('connectBtn').classList.add('hidden');
    $('mockConnectBtn').classList.add('hidden');
    $('syncBtn').classList.add('hidden');
    $('disconnectBtn').classList.add('hidden');
    statusEl.textContent = `This is ${currentHousehold.ownerEmail}'s money — the bank connection and starting balance are theirs to manage.`;
  }
  const mock = appConfig.mockMode;
  $('connectBtn').classList.toggle('hidden', shared || mock || !status.configured || status.connected);
  $('mockConnectBtn').classList.toggle('hidden', shared || !mock || status.connected);
  $('syncBtn').classList.toggle('hidden', shared || !status.connected);
  $('disconnectBtn').classList.toggle('hidden', shared || !status.connected);
  if (shared) {
    // statusEl already carries the shared-household note above.
  } else if (mock) {
    statusEl.textContent = status.connected
      ? `Connected: ${status.items.map((i) => i.institution_name || 'Bank').join(', ')} (simulated).`
      : 'Mock mode: connect the simulated bank to try the full flow, or use manual mode below.';
  } else if (!status.configured) {
    statusEl.textContent = 'Bank connection isn\'t turned on yet — starting by hand below works just the same.';
  } else if (status.connected) {
    statusEl.textContent = `Connected: ${status.items.map((i) => i.institution_name || 'Bank').join(', ')}.`;
  } else {
    statusEl.textContent = 'No bank connected yet. Connect your bank, or start by hand below.';
  }
  const table = $('accountsTable');
  const body = $('accountsBody');
  body.innerHTML = '';
  table.classList.toggle('hidden', accounts.length === 0);
  $('accountsExplainer').classList.toggle('hidden', accounts.length === 0);
  $('plaidTrust').classList.toggle('hidden', shared || mock || !status.configured || status.connected);
  for (const a of accounts) {
    const tr = document.createElement('tr');
    const name = document.createElement('td'); name.textContent = `${a.name || 'Account'}${a.mask ? ` ••${a.mask}` : ''}`;
    const type = document.createElement('td'); type.textContent = accountTypeLabel(a);
    const av = document.createElement('td'); av.className = 'num'; av.textContent = money(a.available_balance);
    const cu = document.createElement('td'); cu.className = 'num'; cu.textContent = money(a.current_balance);
    tr.append(name, type, av, cu);
    body.appendChild(tr);
  }
  if (me.manualStartBalance !== null && me.manualStartBalance !== undefined) {
    $('manualBalance').value = me.manualStartBalance;
  }
  if (me.manualStartDate) $('manualDate').value = me.manualStartDate;
}

/* Plain words for the account type column: Plaid calls an ordinary
   bank account "depository", which means nothing to most people.
   Prefer the subtype when the bank told us ("Checking", "Savings"),
   and fall back to words anyone knows. */
function accountTypeLabel(a) {
  const sub = (a.subtype || '').toLowerCase();
  if (sub) {
    const special = { cd: 'CD', ira: 'IRA', hsa: 'HSA', '401k': '401(k)' };
    if (special[sub]) return special[sub];
    return sub.charAt(0).toUpperCase() + sub.slice(1);
  }
  switch ((a.type || '').toLowerCase()) {
    case 'depository': return 'Bank account';
    case 'credit': return 'Credit card';
    case 'loan': return 'Loan';
    case 'investment':
    case 'brokerage': return 'Investment';
    default: return 'Account';
  }
}

$('connectBtn').addEventListener('click', async () => {
  try {
    const { link_token } = await api('/api/plaid/link-token', { method: 'POST' });
    if (typeof Plaid === 'undefined') { showToast('The bank sign-in window didn\'t load. Check your connection and try again.', 'warn'); return; }
    const handler = Plaid.create({
      token: link_token,
      onSuccess: async (publicToken) => {
        await api('/api/plaid/exchange', { method: 'POST', body: { public_token: publicToken } });
        await api('/api/plaid/sync', { method: 'POST' }).catch(() => {});
        await Promise.all([loadAccounts(), loadProjection()]);
      },
      onExit: () => {},
    });
    handler.open();
  } catch (err) {
    showToast(err.message, 'warn');
  }
});

$('mockConnectBtn').addEventListener('click', async () => {
  try {
    await api('/api/plaid/mock-connect', { method: 'POST' });
    await Promise.all([loadAccounts(), loadProjection()]);
  } catch (err) {
    showToast(err.message, 'warn');
  }
});

$('syncBtn').addEventListener('click', async () => {
  try {
    await api('/api/plaid/sync', { method: 'POST' });
    await Promise.all([loadAccounts(), loadProjection()]);
  } catch (err) { showToast(err.message, 'warn'); }
});

$('disconnectBtn').addEventListener('click', async () => {
  if (!await askConfirm({
    title: 'Disconnect your bank?',
    body: 'Its accounts and transactions will be removed from MyCashDot.',
    yesLabel: 'Disconnect bank', noLabel: 'Keep my bank',
  })) return;
  try {
    await api('/api/plaid/disconnect', { method: 'POST' });
    await Promise.all([loadAccounts(), loadProjection()]);
  } catch (err) { showToast(err.message, 'warn'); }
});

$('manualForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const data = await api('/api/settings', {
      method: 'PUT',
      body: {
        manualStartBalance: $('manualBalance').value === '' ? null : Number($('manualBalance').value),
        manualStartDate: $('manualDate').value || null,
      },
    });
    me = data.user;
    await loadProjection();
  } catch (err) { showToast(err.message, 'warn'); }
});

/* --------------------- settings (auto-save) --------------------- */
/* Settings save themselves — there are no Save buttons. The
   warning amount saves on its own: a short pause after the last
   keystroke, or right away when the field loses focus (or Enter is
   pressed). The glasses save the moment a style is picked. A quiet
   "Saved ✓" beside the control is the confirmation; a value that
   can't save gets a plain note under the control instead, and
   nothing changes until it does. The <form> elements stay as
   wrappers (they keep the read-only-buddy CSS hiding working, and
   Enter in the amount field becomes "save now" instead of a page
   reload) — their submit handlers only ever preventDefault + save. */

function flashSaved(id) {
  const el = $(id);
  el.classList.remove('hidden');
  clearTimeout(el._hideTimer);
  el._hideTimer = setTimeout(() => el.classList.add('hidden'), 2500);
}

function settingNote(id, msg) {
  const el = $(id);
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
}

async function saveThreshold() {
  const raw = $('thresholdAmount').value.trim();
  const v = Number(raw);
  if (raw === '' || !Number.isFinite(v) || v < 0) {
    settingNote('thresholdError', 'Type a number — 0 or more. Nothing was saved.');
    return;
  }
  if (v === thresholdSavedValue) { settingNote('thresholdError', ''); return; }
  try {
    const data = await api('/api/settings', { method: 'PUT', body: { cashThreshold: v } });
    me = data.user;
    // In a shared household the number saved is the OWNER's — the
    // response carries it as data.owner.
    cashThreshold = (data.owner || data.user).cashThreshold ?? 500;
    thresholdSavedValue = cashThreshold;
    settingNote('thresholdError', '');
    flashSaved('thresholdSaved');
    renderDot();
  } catch (err) {
    settingNote('thresholdError', `Couldn't save that: ${err.message}`);
  }
}

let thresholdSaveTimer = null;
$('thresholdAmount').addEventListener('input', () => {
  clearTimeout(thresholdSaveTimer);
  thresholdSaveTimer = setTimeout(saveThreshold, 600);
});
$('thresholdAmount').addEventListener('change', () => {
  clearTimeout(thresholdSaveTimer);
  saveThreshold();
});
$('thresholdForm').addEventListener('submit', (e) => {
  e.preventDefault();
  clearTimeout(thresholdSaveTimer);
  saveThreshold();
});

$('glassesSelect').addEventListener('change', async () => {
  try {
    const data = await api('/api/settings', { method: 'PUT', body: { glassesStyle: $('glassesSelect').value } });
    me = data.user;
    // Glasses are personal: they live on the signed-in user's own
    // row, so the response's user (never the household owner) is
    // the one carrying the saved style.
    glassesStyle = data.user.glassesStyle || 'none';
    applyGlasses();
    settingNote('glassesError', '');
    flashSaved('glassesSaved');
  } catch (err) {
    settingNote('glassesError', `Couldn't save those: ${err.message}`);
  }
});
$('glassesForm').addEventListener('submit', (e) => e.preventDefault());

/* The daily low-cash reminder (round 33): a plain on/off switch,
   on by default, saved the moment it flips — like everything else
   in Settings, there is no Save button. It lives on the household
   owner's row, next to the warning amount it reads. */
$('lowAlertDaily').addEventListener('change', async () => {
  const box = $('lowAlertDaily');
  try {
    const data = await api('/api/settings', { method: 'PUT', body: { lowAlertDaily: box.checked } });
    if (data.owner && typeof data.owner.lowAlertDaily === 'boolean') box.checked = data.owner.lowAlertDaily;
    settingNote('lowAlertError', '');
    flashSaved('lowAlertSaved');
  } catch (err) {
    settingNote('lowAlertError', `Couldn't save that: ${err.message}`);
  }
});

/* One-click Excel export: the workbook is built by the server from
   the household on screen, so the fetch carries the same household
   header the API wrapper adds — a plain link would silently export
   the caller's own money instead of the shared household being
   viewed. Refusals (read-only buddies, the demo) come back as JSON
   and land as a plain note under the button. */
$('exportBtn').addEventListener('click', async () => {
  settingNote('exportError', '');
  try {
    const headers = {};
    if (currentHousehold.ownerId && me && currentHousehold.ownerId !== me.id) {
      headers['X-Household'] = String(currentHousehold.ownerId);
    }
    const res = await fetch('/api/export.xlsx', { headers, credentials: 'same-origin' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.message || 'The download didn\'t work — try again in a moment.');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mycashdot-export.xlsx';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    showToast('Your spreadsheet is downloading.');
  } catch (err) {
    settingNote('exportError', err.message);
  }
});

/* ------------------------------- billing ------------------------------- */

async function loadBilling() {
  if (freeEdition()) return; // there is no billing on the free side (the routes 404 too)
  const status = await api('/api/billing/status').catch(() => ({ configured: false }));
  const el = $('billingStatus');
  const nonprofit = Boolean(me.nonprofitOrg);
  // Declared nonprofit users never see the Subscribe CTA (access is
  // free); Manage billing stays available if they have a Stripe
  // customer, so they can cancel a subscription they no longer need.
  const canSubscribe = status.configured || status.mock;
  const canPortal = status.mock || (status.configured && me.hasStripeCustomer);
  $('subscribeBtn').classList.toggle('hidden', nonprofit || !canSubscribe || me.subscriptionStatus === 'active');
  $('portalBtn').classList.toggle('hidden', !canPortal);
  $('nonprofitDeclare').classList.toggle('hidden', nonprofit);
  $('nonprofitActive').classList.toggle('hidden', !nonprofit);
  if (nonprofit) {
    $('nonprofitOrgName').textContent = me.nonprofitOrg;
    $('nonprofitStripeNote').classList.toggle('hidden', !me.hasStripeCustomer);
    el.textContent = 'Nonprofit access — free. No subscription needed.';
    return;
  }
  if (status.mock) {
    el.textContent = me.subscriptionStatus === 'active'
      ? 'Mock mode — billing is simulated. Your subscription shows active (simulated; no charge was made).'
      : 'Mock mode — billing is simulated. Subscribe activates a simulated subscription — no card, no charge.';
  } else if (!status.configured) {
    el.textContent = me.subscriptionStatus === 'trialing'
      ? `Billing isn\'t turned on yet; your free trial runs until ${prettyDate(me.trialEndsAt)}.`
      : 'Billing isn\'t turned on yet.';
  } else if (me.subscriptionStatus === 'trialing') {
    el.textContent = `Free trial — ${me.trialDaysLeft} days left. Subscribe any time to keep editing after the trial.`;
  } else if (me.subscriptionStatus === 'active') {
    el.textContent = 'Subscription active. Thank you!';
  } else if (me.subscriptionStatus === 'past_due') {
    el.textContent = 'Your last payment didn\'t go through. Update your card with Manage billing to keep editing.';
  } else if (me.subscriptionStatus === 'canceled') {
    el.textContent = 'Your subscription has ended. Subscribe to make changes again — your data is still here.';
  } else {
    el.textContent = 'Your free trial has ended. Subscribe to make changes again — your data is still here.';
  }
}

$('nonprofitForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const data = await api('/api/account/nonprofit', {
      method: 'POST',
      body: { organization: $('nonprofitOrg').value },
    });
    me = data.user;
    renderSubStatus();
    showSubscriptionNotice();
    await loadBilling();
    showToast(`Nonprofit access is on for ${me.nonprofitOrg} — full access, free. Thank you for the work you do.`, 'ok');
  } catch (err) { showToast(err.message, 'warn'); }
});

$('nonprofitRemoveBtn').addEventListener('click', async () => {
  if (!await askConfirm({
    title: 'Remove nonprofit access?',
    body: 'If your free trial has ended and you don\'t have a subscription, you won\'t be able to add or change things — you can still look at everything.',
    yesLabel: 'Remove access', noLabel: 'Keep it',
  })) return;
  try {
    const data = await api('/api/account/nonprofit/remove', { method: 'POST' });
    me = data.user;
    renderSubStatus();
    $('nonprofitOrg').value = '';
    showSubscriptionNotice();
    await loadBilling();
  } catch (err) { showToast(err.message, 'warn'); }
});

$('subscribeBtn').addEventListener('click', async () => {
  try {
    const { url } = await api('/api/billing/checkout', { method: 'POST' });
    location.href = url;
  } catch (err) { showToast(err.message, 'warn'); }
});

$('portalBtn').addEventListener('click', async () => {
  try {
    const { url } = await api('/api/billing/portal', { method: 'POST' });
    location.href = url;
  } catch (err) { showToast(err.message, 'warn'); }
});

/* ------------------------------- confirm card ------------------------------- */

/* One in-app confirmation card for every "are you sure?" — the
   browser's OK/Cancel dialogs look like system warnings and their
   buttons don't say what they do. Here the button names the act
   ("Delete Rent", "Disconnect bank"), like the account-delete
   card. Resolves true when the act button is tapped. */
let confirmResolve = null;
function askConfirm({ title, body, yesLabel, noLabel = 'Cancel' }) {
  return new Promise((resolve) => {
    confirmResolve = resolve;
    $('confirmTitle').textContent = title;
    $('confirmBody').textContent = body || '';
    $('confirmBody').classList.toggle('hidden', !body);
    $('confirmYes').textContent = yesLabel;
    $('confirmNo').textContent = noLabel;
    $('confirmModal').classList.remove('hidden');
  });
}
function settleConfirm(value) {
  $('confirmModal').classList.add('hidden');
  if (confirmResolve) { const r = confirmResolve; confirmResolve = null; r(value); }
}
$('confirmYes').addEventListener('click', () => settleConfirm(true));
$('confirmNo').addEventListener('click', () => settleConfirm(false));
$('confirmModal').addEventListener('click', (e) => { if (e.target === $('confirmModal')) settleConfirm(false); });

/* ------------------------------- misc ------------------------------- */

/* Deleting an account is a deliberate two-step: the Settings
   button only opens the confirmation card, which spells out that
   it can't be undone; the red button on the card is the one that
   deletes. One click in Settings can never delete anything. */
$('deleteAccountBtn').addEventListener('click', () => {
  $('deleteError').textContent = '';
  $('deleteModal').classList.remove('hidden');
});
$('deleteCancelBtn').addEventListener('click', () => {
  $('deleteModal').classList.add('hidden');
});
$('deleteConfirmBtn').addEventListener('click', async () => {
  try {
    await api('/api/account', { method: 'DELETE' });
    location.href = '/';
  } catch (err) {
    $('deleteError').textContent = err.message;
  }
});

/* ------------------------------- buddies ------------------------------- */

/* Pull the household list (mine + the ones shared with me) and
   (re)build the drawer switcher. Runs at sign-in; the switcher only
   appears when somebody has actually shared with you. */
async function refreshHouseholds() {
  try {
    const data = await api('/api/me');
    me = data.user;
    if (data.csrfToken) csrfToken = data.csrfToken;
    householdList = data.households || [];
  } catch (err) {
    householdList = [];
  }
  buildHouseholdSwitcher();
}

function buildHouseholdSwitcher() {
  const wrap = $('householdSwitch');
  const sel = $('householdSelect');
  if (!wrap || !me) return;
  const shared = householdList.filter((h) => h.role !== 'owner');
  wrap.classList.toggle('hidden', shared.length === 0);
  sel.innerHTML = '';
  const own = document.createElement('option');
  own.value = String(me.id);
  own.textContent = 'Your money';
  sel.appendChild(own);
  for (const h of shared) {
    const o = document.createElement('option');
    o.value = String(h.ownerId);
    o.textContent = `Shared with you: ${h.ownerEmail}`;
    sel.appendChild(o);
  }
  sel.value = String(currentHousehold.ownerId || me.id);
  const note = $('householdNote');
  note.textContent = !isSharedHousehold()
    ? ''
    : currentHousehold.role === 'read'
      ? `You're looking at ${currentHousehold.ownerEmail}'s money. You can look, but not change things.`
      : `You're looking at ${currentHousehold.ownerEmail}'s money. You can change bills and entries; billing and the bank stay theirs.`;
}

/* Move the whole app to another household (or back to your own):
   every loader re-runs, and the server scopes the answers. */
async function switchHousehold(ownerId) {
  if (!ownerId || (me && ownerId === me.id)) {
    currentHousehold = { ownerId: null, ownerEmail: null, role: 'owner' };
  } else {
    const h = householdList.find((x) => x.ownerId === ownerId);
    if (!h) return;
    currentHousehold = { ownerId: h.ownerId, ownerEmail: h.ownerEmail, role: h.role };
  }
  document.body.classList.toggle('household-shared', isSharedHousehold());
  document.body.classList.toggle('household-readonly', householdReadOnly());
  buildHouseholdSwitcher();
  renderSubStatus();
  showView('home');
  await Promise.all([loadProjection(), loadBills(), loadAdhoc(), loadAccounts()]);
  if (isSharedHousehold()) {
    showToast(
      currentHousehold.role === 'read'
        ? `Looking at ${currentHousehold.ownerEmail}'s money — you can look, but not change things.`
        : `Looking at ${currentHousehold.ownerEmail}'s money — you can change things for them.`
    );
  }
}

$('householdSelect').addEventListener('change', (e) => {
  // Round 50 (audit B-L7): the loaders inside toast their own
  // failures; the catch keeps a surprise from becoming an
  // unhandled rejection.
  switchHousehold(Number(e.target.value)).catch(() => {});
});

/* The Buddies page: who can see MY money (and what they may do),
   plus whose money has been shared with me. */
async function loadBuddies() {
  if (isGuest) return;
  try {
    renderBuddies(await api('/api/buddies'));
  } catch (err) {
    /* leave the page as it was; the server said no */
  }
}

function renderBuddies(data) {
  const list = $('buddyList');
  list.innerHTML = '';
  if (!data.buddies.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'No buddies yet. Add someone above.';
    list.appendChild(p);
  }
  for (const b of data.buddies) {
    const row = document.createElement('div');
    row.className = 'buddy-row';
    const email = document.createElement('span');
    email.className = 'buddy-email';
    email.textContent = b.email;
    const sel = document.createElement('select');
    sel.setAttribute('aria-label', `What ${b.email} can do`);
    for (const [value, label] of [['read', 'Just look'], ['edit', 'Look and change things']]) {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = label;
      sel.appendChild(o);
    }
    sel.value = b.role;
    sel.addEventListener('change', async () => {
      try {
        await api(`/api/buddies/${b.id}`, { method: 'PUT', body: { role: sel.value } });
        showToast(`${b.email} can now ${sel.value === 'edit' ? 'look and change things' : 'just look'}.`, 'ok');
      } catch (err) {
        showToast(`Couldn't change that: ${err.message}`, 'warn');
        loadBuddies();
      }
    });
    const remove = document.createElement('button');
    remove.className = 'btn secondary small';
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.addEventListener('click', async () => {
      if (!await askConfirm({
        title: `Take ${b.email} off your buddy list?`,
        body: 'They\'ll lose access right away.',
        yesLabel: 'Remove buddy', noLabel: 'Keep them',
      })) return;
      try {
        await api(`/api/buddies/${b.id}`, { method: 'DELETE' });
        await loadBuddies();
        showToast(`${b.email} is off your buddy list.`, 'ok');
      } catch (err) {
        showToast(`Couldn't remove them: ${err.message}`, 'warn');
      }
    });
    row.append(email, sel, remove);
    list.appendChild(row);
  }
  const sharedWrap = $('sharedWithMe');
  sharedWrap.innerHTML = '';
  if (!data.sharedWithMe.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'Nobody has shared their money with you yet.';
    sharedWrap.appendChild(p);
  }
  for (const s of data.sharedWithMe) {
    const row = document.createElement('div');
    row.className = 'buddy-row';
    const label = document.createElement('span');
    label.textContent = `${s.ownerEmail} — ${s.role === 'edit' ? 'you can look and change things' : 'you can just look'}`;
    const open = document.createElement('button');
    open.className = 'btn secondary small';
    open.type = 'button';
    open.textContent = 'Open';
    open.addEventListener('click', () => switchHousehold(s.ownerId));
    row.append(label, open);
    sharedWrap.appendChild(row);
  }
}

$('buddyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('buddyError');
  errEl.classList.add('hidden');
  try {
    const data = await api('/api/buddies', {
      method: 'POST',
      body: { email: $('buddyEmail').value, role: $('buddyRole').value },
    });
    $('buddyEmail').value = '';
    await Promise.all([loadBuddies(), refreshHouseholds()]);
    showToast(`${data.buddy.email} is on your buddy list. When they sign in with that email, they'll see your money.`, 'ok');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

/* ------------------------------- PWA ------------------------------- */

/* Service worker: the shell is cached for fast/offline opens; the
   worker itself never caches API responses (see public/sw.js). */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => { /* the app works fine without it */ });
}

/* Phone alerts (round 23): the Settings "Phone alerts" group. One
   button signs THIS device up for push; the server sends two plain
   alerts per pay-it-myself bill (a week ahead, and on the day).
   iPhones only allow alerts for home-screen apps, so there the
   button gives way to the how-to. */
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function initPushUI() {
  const note = $('pushNote');
  const enableBtn = $('pushEnableBtn');
  const disableBtn = $('pushDisableBtn');
  const iosHint = $('pushIosHint');
  const onNote = $('pushOnNote');
  if (!note || !enableBtn) return;
  [enableBtn, disableBtn, iosHint, onNote].forEach((el) => el && el.classList.add('hidden'));
  if (!appConfig.vapidPublicKey) {
    note.textContent = 'Phone alerts are not switched on yet — check back soon.';
    return;
  }
  if (me && me.isGuest) {
    note.textContent = 'Make your free account first (it is just your email) — then alerts can find your phone.';
    return;
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    note.textContent = 'This browser cannot do phone alerts. The dot still shows its surprised face when something needs paying.';
    return;
  }
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent || '');
  if (isIos && !isInstalledApp()) {
    iosHint.classList.remove('hidden');
    return;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      disableBtn.classList.remove('hidden');
      onNote.classList.remove('hidden');
    } else {
      enableBtn.classList.remove('hidden');
    }
  } catch {
    enableBtn.classList.remove('hidden');
  }
}

const pushEnableBtn = $('pushEnableBtn');
if (pushEnableBtn) {
  pushEnableBtn.addEventListener('click', async () => {
    pushEnableBtn.disabled = true;
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        showToast('No problem — alerts stay off until you allow them.', 'warn');
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(appConfig.vapidPublicKey),
      });
      await api('/api/push/subscribe', { method: 'POST', body: sub.toJSON() });
      showToast('Alerts are on for this phone.');
    } catch (err) {
      showToast(`That did not work — ${err.message}`, 'warn');
    } finally {
      pushEnableBtn.disabled = false;
      initPushUI();
    }
  });
}
const pushDisableBtn = $('pushDisableBtn');
if (pushDisableBtn) {
  pushDisableBtn.addEventListener('click', async () => {
    pushDisableBtn.disabled = true;
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
        await sub.unsubscribe();
      }
      showToast('Alerts are off for this phone.');
    } catch (err) {
      showToast(`That did not work — ${err.message}`, 'warn');
    } finally {
      pushDisableBtn.disabled = false;
      initPushUI();
    }
  });
}

/* "Add to my phone": one tap where the browser offers a real
   install prompt (Chrome/Edge/Android), a short how-to card where
   it doesn't (iPhone Safari — Apple only offers Add to Home Screen
   from the Share menu). The buttons disappear once the app is
   running installed, and after a successful install. */
let deferredInstallPrompt = null;

function isInstalledApp() {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: fullscreen)').matches ||
    navigator.standalone === true // iOS Safari's way of saying it
  );
}
function isIosSafari() {
  const ua = navigator.userAgent || '';
  return /iphone|ipad|ipod/i.test(ua) && /safari/i.test(ua) && !/crios|fxios/i.test(ua);
}

function updateInstallButtons() {
  const show = !isInstalledApp() && (deferredInstallPrompt !== null || isIosSafari());
  document.querySelectorAll('.install-btn').forEach((b) => b.classList.toggle('hidden', !show));
  const group = document.querySelector('.install-group');
  if (group) group.classList.toggle('hidden', !show);
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); // we'll fire it from our own button, on the user's tap
  deferredInstallPrompt = e;
  updateInstallButtons();
});
window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  updateInstallButtons();
  showToast('MyCashDot is on your home screen. Welcome aboard!', 'ok');
});

async function installApp() {
  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice.catch(() => null);
    deferredInstallPrompt = null; // a prompt can only be spent once
    updateInstallButtons();
    if (choice && choice.outcome === 'accepted') closeDrawer();
    return;
  }
  if (isIosSafari()) {
    closeDrawer();
    $('installHelp').classList.remove('hidden');
  }
}
document.querySelectorAll('.install-btn').forEach((b) => b.addEventListener('click', installApp));
$('installHelpClose').addEventListener('click', () => $('installHelp').classList.add('hidden'));
$('installHelp').addEventListener('click', (e) => {
  if (e.target === $('installHelp')) $('installHelp').classList.add('hidden');
});
updateInstallButtons();

/* ------------------------------- boot ------------------------------- */

(async function boot() {
  $('adhocDate').value = todayISO();
  $('manualDate').value = todayISO();
  try {
    appConfig = await api('/api/config');
  } catch { appConfig = { mockMode: false, edition: 'full' }; }
  applyEdition();
  initPushUI();
  setupAnalytics();
  if (appConfig.mockMode) {
    $('authMockWrap').classList.remove('hidden');
  }
  try {
    const data = await api('/api/me');
    csrfToken = data.csrfToken;
    me = data.user;
    // Round 50 (audit B-L7): awaited, so a failure inside enterApp
    // lands in this catch (the guest fallback) instead of escaping
    // as an unhandled rejection that skips the entry notices.
    await enterApp();
  } catch {
    // Signed out: land straight in the app with demo money — past
    // and future both there to play with — instead of a form.
    try {
      // Round 50 (B-H3): name this device's timezone with the guest
      // request, so the demo is seeded around the visitor's today.
      let tz = null;
      try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { tz = null; }
      const data = await api('/api/auth/guest', { method: 'POST', body: { timezone: tz } });
      csrfToken = data.csrfToken;
      me = data.user;
      await enterApp();
    } catch {
      $('authView').classList.remove('hidden');
      showEmailStep();
      $('authError').textContent = 'The demo couldn\'t start just now. Sign in with your email — or try the demo again in a little while.';
    }
  }
})();

/* The drawer's two guest doors, and the way back. Both doors open
   the same sign-in card (one flow makes accounts and signs in); the
   card offers a path back to the demo while you're still a guest. */
function showAuthCard() {
  $('appView').classList.add('hidden');
  $('authView').classList.remove('hidden');
  document.body.classList.remove('home-view'); // the sign-in card isn't the framed Home screen
  $('demoBackWrap').classList.toggle('hidden', !isGuest);
  showEmailStep();
}
$('drawerGetStarted').addEventListener('click', () => { closeDrawer(); showAuthCard(); });
$('drawerLogin').addEventListener('click', () => { closeDrawer(); showAuthCard(); });
$('demoBack').addEventListener('click', () => {
  $('authView').classList.add('hidden');
  $('appView').classList.remove('hidden');
  document.body.classList.add('home-view');
});
