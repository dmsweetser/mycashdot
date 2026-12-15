'use strict';

/* MyCashDot app wiring: auth, projection + timeline, bills, ad-hoc,
   accounts (Plaid Link / manual), billing. */

const $ = (id) => document.getElementById(id);
const money = (n) =>
  n === null || n === undefined ? '—' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
/* MONTHS comes from timeline.js, which app.html loads before this file.
   Do NOT redeclare it here: both are classic scripts sharing one global
   scope, and a duplicate const is a SyntaxError that kills this file. */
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
function todayISO() {
  const n = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${n.getFullYear()}-${p(n.getMonth() + 1)}-${p(n.getDate())}`;
}

let csrfToken = null;
let me = null;
let appConfig = { mockMode: false };
let timeline = null;
let editingBillId = null;

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (method !== 'GET' && csrfToken) headers['X-CSRF-Token'] = csrfToken;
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

function showBanner(el, text, kind) {
  el.textContent = text;
  el.className = `banner ${kind || ''}`.trim();
  el.classList.remove('hidden');
}
function hideBanner(el) { el.classList.add('hidden'); }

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

$('logoutBtn').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  location.reload();
});

/* ------------------------------- app ------------------------------- */

async function enterApp() {
  $('authView').classList.add('hidden');
  $('appView').classList.remove('hidden');
  $('logoutBtn').classList.remove('hidden');
  $('statUser').textContent = me.email;
  if (!timeline) {
    timeline = new CashTimeline($('timeline'), renderDayDetail);
    $('todayBtn').addEventListener('click', () => timeline.centerOn(todayISO()));
    $('zoomInBtn').addEventListener('click', () => { timeline.pxPerDay = Math.min(64, timeline.pxPerDay * 1.3); timeline.draw(); });
    $('zoomOutBtn').addEventListener('click', () => { timeline.pxPerDay = Math.max(4, timeline.pxPerDay / 1.3); timeline.draw(); });
  }
  renderSubscriptionBanner();
  await Promise.all([loadProjection(), loadBills(), loadAdhoc(), loadAccounts(), loadBilling()]);
}

function renderSubscriptionBanner() {
  const el = $('subBanner');
  if (me.nonprofitOrg) {
    // Nonprofit access is free and full — no trial/subscription banners.
    hideBanner(el);
  } else if (me.subscriptionStatus === 'trialing') {
    showBanner(el, `Free trial: ${me.trialDaysLeft} day${me.trialDaysLeft === 1 ? '' : 's'} left (ends ${prettyDate(me.trialEndsAt)}).`, '');
  } else if (me.subscriptionStatus === 'active') {
    hideBanner(el);
  } else if (me.subscriptionStatus === 'past_due') {
    showBanner(el, 'Your subscription payment is past due. Update billing to restore editing.', 'warn');
  } else {
    showBanner(el, 'Your trial has ended — MyCashDot is read-only until you subscribe. Your data is still here.', 'warn');
  }
}

async function loadProjection() {
  try {
    const data = await api('/api/projection?days=370');
    $('statBalance').textContent = money(data.summary.balanceToday);
    $('statLow').textContent = data.summary.lowPoint
      ? `${money(data.summary.lowPoint.amount)} on ${prettyDate(data.summary.lowPoint.date)}`
      : '—';
    timeline.setData(data.rows, {
      lowPoint: data.summary.lowPoint,
      todayISO: todayISO(),
      centerDate: todayISO(),
    });
    if (data.source === 'manual' && !me.manualStartBalance && !data.rows.length) {
      showBanner($('infoBanner'), 'Set a starting balance below, or load the sample data to see the timeline in action.', 'ok');
    }
  } catch (err) {
    showBanner($('infoBanner'), `Could not load the projection: ${err.message}`, 'warn');
  }
}

function renderDayDetail(row) {
  if (!row) return;
  $('ddDate').textContent = prettyDate(row.date) + (row.date === todayISO() ? ' (today)' : '');
  $('ddBalance').textContent = money(row.balance);
  const parts = [];
  if (row.incomeIn) parts.push(`+${money(row.incomeIn)} in`);
  if (row.billsOut) parts.push(`−${money(row.billsOut)} bills`);
  if (row.adhocNet) parts.push(`${row.adhocNet > 0 ? '+' : '−'}${money(Math.abs(row.adhocNet))} one-offs`);
  $('ddNet').textContent = parts.length ? parts.join(' · ') : 'No activity';
  const ul = $('ddDue');
  ul.innerHTML = '';
  const due = row.due || [];
  $('ddNone').classList.toggle('hidden', due.length > 0);
  for (const item of due) {
    const li = document.createElement('li');
    const signed = item.kind === 'income' || (item.kind === 'adhoc' && item.amount > 0);
    li.textContent = `${item.name} — ${signed ? '+' : '−'}${money(Math.abs(item.amount))}`;
    li.className = signed ? 'pos' : 'neg';
    ul.appendChild(li);
  }
}

/* ------------------------------- bills ------------------------------- */

async function loadBills() {
  const { bills } = await api('/api/bills');
  const body = $('billsBody');
  body.innerHTML = '';
  for (const b of bills) {
    const tr = document.createElement('tr');
    const cells = [
      b.name + (b.active ? '' : ' (paused)'),
      b.kind,
      null,
      b.frequency,
      prettyDate(b.anchor_date) + (b.end_date ? ` → ${prettyDate(b.end_date)}` : ''),
    ];
    cells.forEach((c, i) => {
      const td = document.createElement('td');
      if (i === 2) { td.className = 'num'; td.textContent = money(b.amount); }
      else td.textContent = c;
      tr.appendChild(td);
    });
    const td = document.createElement('td');
    td.className = 'row-actions';
    const edit = document.createElement('button');
    edit.className = 'link-btn'; edit.textContent = 'Edit';
    edit.addEventListener('click', () => fillBillForm(b));
    const del = document.createElement('button');
    del.className = 'link-btn danger'; del.textContent = 'Delete';
    del.addEventListener('click', async () => {
      if (!confirm(`Delete "${b.name}"?`)) return;
      await api(`/api/bills/${b.id}`, { method: 'DELETE' });
      await Promise.all([loadBills(), loadProjection()]);
    });
    td.append(edit, del);
    tr.appendChild(td);
    body.appendChild(tr);
  }
}

function fillBillForm(b) {
  editingBillId = b.id;
  $('billName').value = b.name;
  $('billAmount').value = b.amount;
  $('billKind').value = b.kind;
  $('billFreq').value = b.frequency;
  $('billAnchor').value = b.anchor_date;
  $('billEnd').value = b.end_date || '';
  $('billCategory').value = b.category || '';
  $('billFormTitle').textContent = `Edit: ${b.name}`;
  $('billSubmit').textContent = 'Save changes';
  $('billCancel').classList.remove('hidden');
}

function resetBillForm() {
  editingBillId = null;
  $('billForm').reset();
  $('billFormTitle').textContent = 'Add a bill or income';
  $('billSubmit').textContent = 'Add';
  $('billCancel').classList.add('hidden');
}
$('billCancel').addEventListener('click', resetBillForm);

$('billForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {
    name: $('billName').value,
    amount: Number($('billAmount').value),
    kind: $('billKind').value,
    frequency: $('billFreq').value,
    anchor_date: $('billAnchor').value,
    end_date: $('billEnd').value || null,
    category: $('billCategory').value || null,
    active: true,
  };
  try {
    if (editingBillId) await api(`/api/bills/${editingBillId}`, { method: 'PUT', body: payload });
    else await api('/api/bills', { method: 'POST', body: payload });
    resetBillForm();
    await Promise.all([loadBills(), loadProjection()]);
  } catch (err) {
    alert(err.message);
  }
});

/* ------------------------------- ad-hoc ------------------------------- */

async function loadAdhoc() {
  const { adhoc } = await api('/api/adhoc');
  const body = $('adhocBody');
  body.innerHTML = '';
  const recent = [...adhoc].sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 25);
  for (const a of recent) {
    const tr = document.createElement('tr');
    const d = document.createElement('td'); d.textContent = prettyDate(a.date);
    const desc = document.createElement('td'); desc.textContent = a.description;
    const amt = document.createElement('td');
    amt.className = `num ${a.amount > 0 ? 'pos' : 'neg'}`;
    amt.textContent = `${a.amount > 0 ? '+' : '−'}${money(Math.abs(a.amount))}`;
    const td = document.createElement('td');
    const del = document.createElement('button');
    del.className = 'link-btn danger'; del.textContent = 'Delete';
    del.addEventListener('click', async () => {
      if (!confirm(`Delete "${a.description}"?`)) return;
      await api(`/api/adhoc/${a.id}`, { method: 'DELETE' });
      await Promise.all([loadAdhoc(), loadProjection()]);
    });
    td.appendChild(del);
    tr.append(d, desc, amt, td);
    body.appendChild(tr);
  }
}

$('adhocForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const amount = Math.abs(Number($('adhocAmount').value)) * ($('adhocDir').value === 'in' ? 1 : -1);
  try {
    await api('/api/adhoc', {
      method: 'POST',
      body: { date: $('adhocDate').value, description: $('adhocDesc').value, amount },
    });
    $('adhocDesc').value = '';
    $('adhocAmount').value = '';
    await Promise.all([loadAdhoc(), loadProjection()]);
  } catch (err) {
    alert(err.message);
  }
});

/* ------------------------------- accounts ------------------------------- */

async function loadAccounts() {
  const status = await api('/api/plaid/status').catch(() => ({ configured: false, connected: false }));
  const { accounts } = await api('/api/accounts');
  const statusEl = $('plaidStatus');
  const mock = appConfig.mockMode;
  $('connectBtn').classList.toggle('hidden', mock || !status.configured || status.connected);
  $('mockConnectBtn').classList.toggle('hidden', !mock || status.connected);
  $('syncBtn').classList.toggle('hidden', !status.connected);
  $('disconnectBtn').classList.toggle('hidden', !status.connected);
  if (mock) {
    statusEl.textContent = status.connected
      ? `Connected: ${status.items.map((i) => i.institution_name || 'Bank').join(', ')} (simulated).`
      : 'Mock mode: connect the simulated bank to try the full flow, or use manual mode below.';
  } else if (!status.configured) {
    statusEl.textContent = 'Bank connection (Plaid) is not configured on this server — manual mode is fully available below.';
  } else if (status.connected) {
    statusEl.textContent = `Connected: ${status.items.map((i) => i.institution_name || 'Bank').join(', ')}.`;
  } else {
    statusEl.textContent = 'No bank connected yet. Connect through Plaid, or use manual mode below.';
  }
  const table = $('accountsTable');
  const body = $('accountsBody');
  body.innerHTML = '';
  table.classList.toggle('hidden', accounts.length === 0);
  for (const a of accounts) {
    const tr = document.createElement('tr');
    const name = document.createElement('td'); name.textContent = `${a.name || 'Account'}${a.mask ? ` ••${a.mask}` : ''}`;
    const type = document.createElement('td'); type.textContent = a.type || '';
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

$('connectBtn').addEventListener('click', async () => {
  try {
    const { link_token } = await api('/api/plaid/link-token', { method: 'POST' });
    if (typeof Plaid === 'undefined') { alert('Plaid Link failed to load. Check your connection and reload.'); return; }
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
    alert(err.message);
  }
});

$('mockConnectBtn').addEventListener('click', async () => {
  try {
    await api('/api/plaid/mock-connect', { method: 'POST' });
    await Promise.all([loadAccounts(), loadProjection()]);
  } catch (err) {
    alert(err.message);
  }
});

$('syncBtn').addEventListener('click', async () => {
  try {
    await api('/api/plaid/sync', { method: 'POST' });
    await Promise.all([loadAccounts(), loadProjection()]);
  } catch (err) { alert(err.message); }
});

$('disconnectBtn').addEventListener('click', async () => {
  if (!confirm('Disconnect your bank and remove its accounts and transactions from MyCashDot?')) return;
  try {
    await api('/api/plaid/disconnect', { method: 'POST' });
    await Promise.all([loadAccounts(), loadProjection()]);
  } catch (err) { alert(err.message); }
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
  } catch (err) { alert(err.message); }
});

/* ------------------------------- billing ------------------------------- */

async function loadBilling() {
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
      ? `Billing is not configured on this server yet; your local free trial runs until ${prettyDate(me.trialEndsAt)}.`
      : 'Billing is not configured on this server.';
  } else if (me.subscriptionStatus === 'trialing') {
    el.textContent = `Free trial — ${me.trialDaysLeft} days left. Subscribe any time to keep editing after the trial.`;
  } else if (me.subscriptionStatus === 'active') {
    el.textContent = 'Subscription active. Thank you!';
  } else {
    el.textContent = `Subscription status: ${me.subscriptionStatus}. Subscribe to restore editing.`;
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
    renderSubscriptionBanner();
    await loadBilling();
    showBanner($('infoBanner'), `Nonprofit access is on for ${me.nonprofitOrg} — full access, free. Thank you for the work you do.`, 'ok');
  } catch (err) { alert(err.message); }
});

$('nonprofitRemoveBtn').addEventListener('click', async () => {
  if (!confirm('Remove nonprofit access? If your trial has ended and you have no subscription, MyCashDot becomes read-only again.')) return;
  try {
    const data = await api('/api/account/nonprofit/remove', { method: 'POST' });
    me = data.user;
    $('nonprofitOrg').value = '';
    renderSubscriptionBanner();
    await loadBilling();
  } catch (err) { alert(err.message); }
});

$('subscribeBtn').addEventListener('click', async () => {
  try {
    const { url } = await api('/api/billing/checkout', { method: 'POST' });
    location.href = url;
  } catch (err) { alert(err.message); }
});

$('portalBtn').addEventListener('click', async () => {
  try {
    const { url } = await api('/api/billing/portal', { method: 'POST' });
    location.href = url;
  } catch (err) { alert(err.message); }
});

/* ------------------------------- misc ------------------------------- */

$('seedBtn').addEventListener('click', async () => {
  try {
    const data = await api('/api/demo/seed', { method: 'POST' });
    if (data.seeded) {
      const meData = await api('/api/me');
      me = meData.user;
      await Promise.all([loadProjection(), loadBills(), loadAdhoc(), loadAccounts()]);
      showBanner($('infoBanner'), 'Sample data loaded — a paycheck, eight bills, and a few one-offs. Edit or delete any of them.', 'ok');
    } else {
      showBanner($('infoBanner'), 'Sample data only loads into an empty account — you already have bills.', 'warn');
    }
  } catch (err) { alert(err.message); }
});

$('deleteAccountBtn').addEventListener('click', async () => {
  if (!confirm('Permanently delete your account and ALL of its data? This cannot be undone.')) return;
  if (!confirm('Are you sure? Your bank will be disconnected and any subscription canceled.')) return;
  try {
    await api('/api/account', { method: 'DELETE' });
    location.href = '/';
  } catch (err) { alert(err.message); }
});

/* ------------------------------- boot ------------------------------- */

(async function boot() {
  $('adhocDate').value = todayISO();
  $('manualDate').value = todayISO();
  try {
    appConfig = await api('/api/config');
  } catch { appConfig = { mockMode: false }; }
  if (appConfig.mockMode) {
    $('mockBanner').classList.remove('hidden');
    $('authMockWrap').classList.remove('hidden');
  }
  try {
    const data = await api('/api/me');
    csrfToken = data.csrfToken;
    me = data.user;
    enterApp();
  } catch {
    $('authView').classList.remove('hidden');
    showEmailStep();
  }
})();
