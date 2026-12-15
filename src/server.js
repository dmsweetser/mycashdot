'use strict';

require('dotenv').config();

const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');

const { getDb } = require('./db');
const auth = require('./auth');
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

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://cdn.plaid.com'],
        frameSrc: ['https://cdn.plaid.com'],
        connectSrc: ["'self'", 'https://cdn.plaid.com', 'https://*.plaid.com'],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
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

app.use('/api/auth/request-code', requestCodeLimiter);
app.use('/api/auth/verify-code', verifyCodeLimiter);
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

/* Pages */
app.get('/', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
app.get('/app', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'app.html')));
app.get('/privacy', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'privacy.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'terms.html')));
app.use(express.static(PUBLIC_DIR, { index: false }));

app.use('/api', (req, res) => res.status(404).json({ error: 'not_found' }));

/* Generic errors to clients; details stay server-side without sensitive values. */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(`error on ${req.method} ${req.path}: ${err.message}`);
  if (res.headersSent) return;
  res.status(500).json({ error: 'internal_error', message: 'Something went wrong. Please try again.' });
});

function start() {
  getDb(); // create/open the database and apply the schema
  app.listen(PORT, () => {
    console.log(`MyCash listening on port ${PORT}`);
  });
}

if (require.main === module) start();

module.exports = { app, start };
