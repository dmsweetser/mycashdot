'use strict';

require('dotenv').config();

const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');

const { getDb } = require('./db');
const auth = require('./auth');
const mock = require('./mock');
const coreRoutes = require('./routes/core');

const app = express();
const PORT = Number.parseInt(process.env.PORT, 10) || 8080;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

app.disable('x-powered-by');
app.set('trust proxy', 1); // behind a TLS reverse proxy on DigitalOcean

/* Request log: method, path, status, duration only. Never bodies,
   headers, tokens, or balances. */
app.use((req, res, next) => {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    console.log(`${req.method} ${req.path} ${res.statusCode} ${ms.toFixed(1)}ms`);
  });
  next();
});

/* upgrade-insecure-requests (a helmet CSP default) tells browsers to
   rewrite every request to HTTPS. That is right when the app is served
   over HTTPS — and fatal when it is not (e.g. an HTTP try-out
   deployment): the browser upgrades the stylesheet, the scripts, and
   even form posts to an HTTPS port nothing listens on, leaving the
   site unstyled and its forms dead. Keep the directive only when the
   public base URL is HTTPS. */
const servedOverHttps = (process.env.APP_BASE_URL || '').startsWith('https://');

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // 'wasm-unsafe-eval' (round 30) is for the on-device voice
        // entry only: Chrome refuses to compile WebAssembly under a
        // CSP without it. It permits WASM compilation, not eval() of
        // strings — script injection stays blocked. The model and
        // runtime are served from this origin, so 'self' covers them.
        scriptSrc: ["'self'", "'wasm-unsafe-eval'", 'https://cdn.plaid.com', 'https://gc.zgo.at'],
        workerSrc: ["'self'", 'blob:'],
        frameSrc: ['https://cdn.plaid.com'],
        connectSrc: ["'self'", 'https://cdn.plaid.com', 'https://*.plaid.com', 'https://*.goatcounter.com'],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'https://*.goatcounter.com'],
        ...(servedOverHttps ? {} : { upgradeInsecureRequests: null }),
      },
    },
  })
);

app.get('/healthz', (req, res) => res.json({ ok: true }));

/* Stripe webhook needs the RAW body for signature verification, so it is
   mounted before the JSON parser. */
try {
  const billing = require('./billing');
  app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), billing.webhookHandler);
} catch {
  app.post('/webhooks/stripe', (req, res) => res.status(503).json({ error: 'billing_not_configured' }));
}

app.use(express.json({ limit: '100kb' }));
app.use(cookieParser());
app.use(auth.attachSession);

const apiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 600, standardHeaders: true, legacyHeaders: false });
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
/* Login codes are the credential now, so the two code endpoints get
   tighter per-IP caps on top of authLimiter — request-code especially,
   since each issued code can cost an email send. The per-email
   cooldown and hourly cap live in auth.js (requestLoginCode). */
const requestCodeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 15, standardHeaders: true, legacyHeaders: false });
const verifyCodeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
/* Guest demos are free to create but not free to farm: a handful per
   hour per IP is plenty for a household trying the app. The cap is
   an env knob mainly so the test suite can create its many guests. */
const guestLimit = Number.parseInt(process.env.GUEST_RATE_LIMIT_PER_HOUR, 10);
const guestLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: Number.isFinite(guestLimit) && guestLimit > 0 ? guestLimit : 5, standardHeaders: true, legacyHeaders: false });

app.use('/api/auth/request-code', requestCodeLimiter);
app.use('/api/auth/verify-code', verifyCodeLimiter);
app.use('/api/auth/guest', guestLimiter);
app.use('/api/auth', authLimiter);
app.use('/api', apiLimiter, auth.requireCsrf, coreRoutes);

try {
  const plaidRoutes = require('./plaid').router;
  app.use('/api/plaid', plaidRoutes);
} catch { /* plaid module failed to load; core app still runs */ }

try {
  const billingRoutes = require('./billing').router;
  app.use('/api/billing', billingRoutes);
} catch { /* billing module failed to load; core app still runs */ }

/* Mock-mode try-out page: lists sign-in codes from the last 15 minutes
   out of the mock outbox. NO AUTH, deliberately — this is how you sign
   in when email is simulated. The handler answers 404 unless mock mode
   is on, so with MOCK_MODE off the page is indistinguishable from a
   route that doesn't exist. NEVER enable mock mode in production:
   anyone who can reach this page can sign in as anyone. */
app.get('/mock-outbox', (req, res) => {
  if (!mock.mockMode()) return res.status(404).send('Not found');
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const rows = mock
    .recentMockCodes(15)
    .map(
      (r) =>
        `<tr><td>${esc(r.email)}</td><td><strong>${esc(r.code)}</strong></td><td>${esc(r.created_at)} UTC</td></tr>`
    )
    .join('');
  res.type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Mock outbox — MyCashDot</title></head>
<body style="font-family:system-ui,sans-serif;margin:2rem;max-width:44rem">
<h1>Mock outbox</h1>
<p style="background:#fef2f2;border:1px solid #fecaca;color:#7f1d1d;padding:.75rem 1rem">
<strong>Warning:</strong> this page exists <strong>only in mock mode</strong> (try-out only).
Sign-in codes are shown here instead of being emailed. Anyone who can open this page can
sign in as anyone — <strong>never enable mock mode in production</strong>.</p>
<p>Codes from the last 15 minutes, newest first. Codes expire 10 minutes after they are issued.</p>
<table border="1" cellspacing="0" cellpadding="6">
<thead><tr><th>Email</th><th>Code</th><th>Issued</th></tr></thead>
<tbody>${rows || '<tr><td colspan="3">No codes yet — request one from the sign-in form.</td></tr>'}</tbody>
</table>
</body></html>`);
});

/* Pages. The root lands you straight in the app (which opens into a
   playable guest demo when you're signed out) — there is no separate
   landing page anymore. */
/* PWA pieces, served explicitly so their types and caching are
   exact: the manifest must be application/manifest+json, and the
   service worker must never itself be cached by the browser's HTTP
   cache (a stale worker would pin an old shell forever).
   Round 39 — Cache-Control: no-transform, scoped to DOCUMENTS:
   Daniel's Android Edge intermittently served the app through a
   transforming layer (its simplified/translated view; he had to
   choose "Show original content" before voice entry would start,
   because the transformed copy rewrites the page and its
   resources and the on-device model can't run in it).
   no-transform (RFC 9111 §5.2.2.6) is the standards-based opt-out
   a site can send — transforming intermediaries (Web Light-class
   transcoders document exactly this page-level opt-out) must not
   modify the response's body, Content-Encoding, Content-Range, or
   Content-Type. It rides on the HTML documents (the app shell,
   /privacy, /terms), the manifest, and the worker script — all
   small, where it costs nothing measurable.
   It is deliberately NOT on the static assets (JS/CSS, the voice
   model, the runtime wasm): the first cut of this round put it
   there too, and the live check caught the conflict — Caddy, as
   the reverse proxy in front of this app, honors no-transform
   itself and stops compressing those responses, which would have
   sent the ~22MB runtime wasm uncompressed on every first voice
   run (measured live: app.js back to full size, no
   Content-Encoding). Proven compression beats a speculative
   header on the heavy files; the document-level opt-out is the
   control point, because a transcoder that leaves the document
   alone never gets to rewrite the URLs inside it. Whether Edge's
   on-device view honors the directive can't be proven from here;
   "show original content" remains the fallback. */
app.get('/manifest.webmanifest', (req, res) => {
  res.type('application/manifest+json');
  res.set('Cache-Control', 'no-transform');
  res.sendFile(path.join(PUBLIC_DIR, 'manifest.webmanifest'));
});
app.get('/sw.js', (req, res) => {
  res.set('Cache-Control', 'no-cache, no-transform');
  res.sendFile(path.join(PUBLIC_DIR, 'sw.js'));
});

app.get('/', (req, res) => res.redirect('/app'));
/* The app shell. In the FREE edition (see src/edition.js) the Plaid
   Link library tag is stripped server-side: the client can hide the
   connect buttons, but a parser-loaded third-party script is already
   running by the time app.js could touch it — so on the free side
   the tag simply never reaches the browser. The full edition serves
   the file untouched. Both variants are cached in memory. */
const PLAID_TAG = '<script src="https://cdn.plaid.com/link/v2/stable/link-initialize.js"></script>';
const appShellCache = new Map();
function appShell(editionName) {
  if (!appShellCache.has(editionName)) {
    let html = require('node:fs').readFileSync(path.join(PUBLIC_DIR, 'app.html'), 'utf8');
    if (editionName === 'free') html = html.replace(PLAID_TAG, '');
    appShellCache.set(editionName, html);
  }
  return appShellCache.get(editionName);
}
app.get(['/app', '/app.html'], (req, res) => {
  const { edition } = require('./edition');
  res.set('Cache-Control', 'no-transform');
  res.type('html').send(appShell(edition()));
});
app.get('/privacy', (req, res) => { res.set('Cache-Control', 'no-transform'); res.sendFile(path.join(PUBLIC_DIR, 'privacy.html')); });
app.get('/terms', (req, res) => { res.set('Cache-Control', 'no-transform'); res.sendFile(path.join(PUBLIC_DIR, 'terms.html')); });
app.use(express.static(PUBLIC_DIR, { index: false }));

app.use('/api', (req, res) => res.status(404).json({ error: 'not_found' }));

/* Generic errors to clients; details stay server-side without sensitive values. */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(`error on ${req.method} ${req.path}: ${err.message}`);
  if (res.headersSent) return;
  res.status(500).json({ error: 'internal_error', message: 'Something went wrong. Please try again.' });
});

/** Boot: verify the code secret, open the database, run the
 *  housekeeping once (then daily), start listening, and arm the
 *  hourly phone-alert pass. */
function start() {
  /* Round 50 (audit S-M1): in production the app refuses to boot
     without a real sign-in-code secret — a public fallback would
     make stored code hashes brute-forceable from a database copy.
     (Outside production this is a no-op; dev keeps its constant.) */
  auth.assertCodeSecretConfigured();
  getDb(); // create/open the database and apply the schema
  /* Round 50 (audit B-L3/B-L4): housekeeping that used to depend
     on traffic — the guest sweep ran only when a new guest
     arrived, and expired sessions / old send records were never
     pruned at all. Run both at boot and on a daily timer. */
  try {
    auth.sweepExpiredGuests();
    auth.pruneHousekeeping();
  } catch (err) {
    console.error('housekeeping failed:', err.message);
  }
  setInterval(() => {
    try {
      auth.sweepExpiredGuests();
      auth.pruneHousekeeping();
    } catch (err) {
      console.error('housekeeping failed:', err.message);
    }
  }, 24 * 60 * 60 * 1000).unref();
  app.listen(PORT, () => {
    console.log(`MyCashDot listening on port ${PORT}`);
  });
  /* Phone-alert check (round 23): once shortly after boot, then
     hourly. Sends are recorded in push_sends, so extra passes are
     harmless. Runs in mock mode too (alerts land in the mock
     outbox there); in real mode it needs the VAPID keys set. */
  const push = require('./push');
  if (mock.mockMode() || push.pushConfigured()) {
    const runCheck = () => {
      push.runPushAlertCheck()
        .then((s) => { if (s.sent) console.log(`[push] sent ${s.sent} phone alert(s)`); })
        .catch((err) => console.error('[push] alert check failed:', err.message));
      /* The daily low-cash reminder rides the same pass (round 33);
         its own sends record keeps it to one a day. */
      push.runLowCashCheck()
        .then((s) => { if (s.sent) console.log(`[push] sent ${s.sent} low-cash reminder(s)`); })
        .catch((err) => console.error('[push] low-cash check failed:', err.message));
    };
    setTimeout(runCheck, 60 * 1000).unref();
    setInterval(runCheck, 60 * 60 * 1000).unref();
  }
}

if (require.main === module) start();

module.exports = { app, start };
