'use strict';

const crypto = require('node:crypto');
const { getDb } = require('./db');
const { hashToken, randomToken } = require('./crypto');

const SESSION_TTL_DAYS = 30;
const TRIAL_DAYS = 30;
const COOKIE_NAME = 'mc_session';

const isProd = () => process.env.NODE_ENV === 'production';

/** Create a user in the local 30-day trial state. */
function createUser(email) {
  const db = getDb();
  const trialEnds = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const info = db
    .prepare(
      `INSERT INTO users (email, subscription_status, trial_ends_at)
       VALUES (?, 'trialing', ?)`
    )
    .run(email, trialEnds);
  return getUserById(info.lastInsertRowid);
}

/**
 * Create a guest demo account: no email, no trial — just a row the
 * demo data can hang off, so a visitor lands straight in the app and
 * can play. Guests pass the write gate (playing is the point) but are
 * blocked from billing, and signing in for real discards the guest
 * (see discardGuest). Abandoned guests are swept after a week.
 */
function createGuestUser() {
  const db = getDb();
  const email = `guest-${crypto.randomBytes(8).toString('hex')}@demo.mycashdot.local`;
  const info = db
    .prepare(
      `INSERT INTO users (email, subscription_status, is_guest)
       VALUES (?, 'none', 1)`
    )
    .run(email);
  return getUserById(info.lastInsertRowid);
}

/**
 * If the request rides on a guest session, delete the guest account
 * (every row cascades). Called when a guest signs in for real — the
 * demo was a toy; the real account starts clean. Best effort.
 */
function discardGuest(req) {
  if (req.user && req.user.is_guest) {
    try {
      getDb().prepare('DELETE FROM users WHERE id = ?').run(req.user.id);
    } catch { /* the real sign-in matters more than the cleanup */ }
    req.user = null;
    req.session = null;
  }
}

/* ------------------------------------------------------------------ */
/* Passwordless sign-in: emailed one-time codes.                       */
/*                                                                     */
/* There are no passwords anywhere in MyCashDot. A user enters their      */
/* email, we email a 6-digit code, they type it back. Signup and       */
/* login are the same flow: the account is created at the moment a     */
/* code verifies for an email we have never seen.                      */
/*                                                                     */
/* Abuse controls (this flow IS the credential now, so these are the   */
/* security core):                                                     */
/*   - only an HMAC-SHA256 hash of the code is stored, keyed by a      */
/*     server secret, so a database copy alone cannot recover codes    */
/*   - codes expire in 10 minutes and are single-use                   */
/*   - at most 5 verify attempts per code, then the code is dead       */
/*   - requesting a new code supersedes every earlier unused one       */
/*   - 60-second cooldown between code requests per email, and at      */
/*     most 5 code requests per email per hour (plus the stricter      */
/*     per-IP rate limiters on the endpoints in server.js)             */
/*   - request-code answers identically whether or not the email has   */
/*     an account, so it cannot be used to enumerate users             */
/* ------------------------------------------------------------------ */

const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
const LOGIN_CODE_COOLDOWN_MS = 60 * 1000;
const LOGIN_CODE_MAX_PER_HOUR = 5;
const LOGIN_CODE_MAX_ATTEMPTS = 5;

function codeHashSecret() {
  // A dedicated secret if set; otherwise reuse the Plaid-token key;
  // otherwise a dev-only constant (codes are still rate-limited, but a
  // real secret must be set in production — see README go-live list).
  return (
    process.env.CODE_HASH_SECRET ||
    process.env.TOKEN_ENCRYPTION_KEY ||
    'mycash-dev-only-code-secret'
  );
}

function hashLoginCode(email, code) {
  return crypto.createHmac('sha256', codeHashSecret()).update(`${email}:${code}`).digest('hex');
}

/**
 * Issue a login code for an email (account or not — the caller cannot
 * tell the difference). Returns { issued: true, code } or
 * { issued: false, reason: 'cooldown' | 'hourly_cap' }; on a refusal
 * the previously issued code (if still live) remains valid.
 */
function requestLoginCode(email) {
  const db = getDb();
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  const last = db
    .prepare('SELECT created_at FROM login_codes WHERE email = ? ORDER BY id DESC LIMIT 1')
    .get(email);
  if (last && now - Date.parse(last.created_at) < LOGIN_CODE_COOLDOWN_MS) {
    return { issued: false, reason: 'cooldown' };
  }
  const hourAgo = new Date(now - 60 * 60 * 1000).toISOString();
  const { n } = db
    .prepare('SELECT COUNT(*) AS n FROM login_codes WHERE email = ? AND created_at > ?')
    .get(email, hourAgo);
  if (n >= LOGIN_CODE_MAX_PER_HOUR) {
    return { issued: false, reason: 'hourly_cap' };
  }

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const expires = new Date(now + LOGIN_CODE_TTL_MS).toISOString();
  db.transaction(() => {
    // A new code supersedes every earlier unused one for this email.
    db.prepare('UPDATE login_codes SET used_at = ? WHERE email = ? AND used_at IS NULL').run(nowIso, email);
    db.prepare(
      'INSERT INTO login_codes (email, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?)'
    ).run(email, hashLoginCode(email, code), nowIso, expires);
    // Prune history older than a day (recent rows feed the hourly cap).
    db.prepare('DELETE FROM login_codes WHERE created_at < ?').run(
      new Date(now - 24 * 60 * 60 * 1000).toISOString()
    );
  })();
  return { issued: true, code };
}

/**
 * Verify a login code. On success returns { user, created } — creating
 * the account (with its 30-day trial) if this email has never signed
 * in. Every failure returns null; the caller answers with one generic
 * "invalid or expired code" message so nothing distinguishes a wrong
 * code from an expired, exhausted, or nonexistent one.
 */
function verifyLoginCode(email, code) {
  if (!email || typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
  const db = getDb();
  const row = db
    .prepare(
      'SELECT * FROM login_codes WHERE email = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1'
    )
    .get(email);
  if (!row) return null;
  if (new Date(row.expires_at) <= new Date()) return null;
  if (row.attempts >= LOGIN_CODE_MAX_ATTEMPTS) return null;

  const expected = Buffer.from(row.code_hash, 'hex');
  const actual = Buffer.from(hashLoginCode(email, code), 'hex');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    db.prepare('UPDATE login_codes SET attempts = attempts + 1 WHERE id = ?').run(row.id);
    return null;
  }

  // Single-use: consume the code before anything else happens.
  db.prepare('UPDATE login_codes SET used_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
  const existing = getUserByEmail(email);
  if (existing) return { user: existing, created: false };
  return { user: createUser(email), created: true };
}

/**
 * Mock-mode-only sign-in (Daniel's try-out request): skip the code
 * entirely and sign in with just an email, creating the account (with
 * its trial) if needed. The route that calls this answers 404 unless
 * MOCK_MODE is on — this door does not exist in a real deployment.
 */
function mockLogin(email) {
  const existing = getUserByEmail(email);
  if (existing) return { user: existing, created: false };
  return { user: createUser(email), created: true };
}

function getUserById(id) {
  return getDb().prepare('SELECT * FROM users WHERE id = ?').get(id);
}

function getUserByEmail(email) {
  return getDb().prepare('SELECT * FROM users WHERE email = ?').get(email);
}

/**
 * The local trial record lets the app work before Stripe is configured.
 * If the trial window has passed and no Stripe subscription exists, the
 * status lapses to 'none' (read-only). Webhook updates from Stripe keep
 * stripe_subscription_id/status current once billing is live.
 */
function effectiveStatus(user) {
  if (
    user.subscription_status === 'trialing' &&
    !user.stripe_subscription_id &&
    user.trial_ends_at &&
    new Date(user.trial_ends_at) < new Date()
  ) {
    getDb()
      .prepare("UPDATE users SET subscription_status = 'none' WHERE id = ?")
      .run(user.id);
    return 'none';
  }
  return user.subscription_status;
}

function createSession(userId) {
  const token = randomToken(32);
  const csrfToken = randomToken(32);
  const expires = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
  getDb()
    .prepare('INSERT INTO sessions (id, user_id, csrf_token, expires_at) VALUES (?, ?, ?, ?)')
    .run(hashToken(token), userId, csrfToken, expires);
  return { token, csrfToken };
}

function setSessionCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd(),
    path: '/',
    maxAge: SESSION_TTL_DAYS * 24 * 60 * 60 * 1000,
  });
}

function clearSessionCookie(res) {
  res.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: 'lax', secure: isProd(), path: '/' });
}

function destroySession(token) {
  if (!token) return;
  getDb().prepare('DELETE FROM sessions WHERE id = ?').run(hashToken(token));
}

/** Resolve req.user / req.session from the session cookie. Never rejects. */
function attachSession(req, res, next) {
  req.user = null;
  req.session = null;
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if (token) {
    const row = getDb()
      .prepare(
        `SELECT s.id AS session_id, s.csrf_token, s.expires_at, u.*
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id = ?`
      )
      .get(hashToken(token));
    if (row && new Date(row.expires_at) > new Date()) {
      const { session_id, csrf_token, expires_at, ...user } = row;
      user.subscription_status = effectiveStatus(user);
      req.user = user;
      req.session = { id: session_id, csrfToken: csrf_token, expiresAt: expires_at };
    }
  }
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'unauthorized' });
  next();
}

/**
 * Subscription gate for mutations: editing requires an active or trialing
 * subscription. Lapsed/canceled/past_due accounts stay read-only (all GETs
 * keep working). Billing and account-deletion routes are exempt and do not
 * use this middleware.
 *
 * Nonprofit exception (Daniel's policy): a user who has declared that
 * they work at a nonprofit (users.nonprofit_org set) gets full access,
 * free, regardless of subscription status. Declaration is
 * ATTESTATION-BASED for now — the user states their organization and we
 * take their word for it; no verification is performed. If verification
 * is ever required, this is the single place the gate would change.
 */
/** True when this user may make changes (see requireWriteAccess). */
function checkWriteAccess(user) {
  if (!user) return false;
  // Free edition (see src/edition.js): there are no plans, so there
  // is nothing to gate — manual editing is always allowed, exactly
  // as the pricing model specifies for the free tier. (The read-only
  // BUDDY refusal is a separate check in household.js and still
  // applies before this one is ever reached.)
  if (require('./edition').freeEdition()) return true;
  if (user.is_guest) return true; // the demo is for playing with
  if (user.nonprofit_org) return true;
  return user.subscription_status === 'trialing' || user.subscription_status === 'active';
}

function requireWriteAccess(req, res, next) {
  if (checkWriteAccess(req.user)) return next();
  return res.status(402).json({
    error: 'subscription_required',
    message: 'Your free trial has ended. You can still look at everything — subscribe to add or change things.',
  });
}

/**
 * CSRF synchronizer-token check for mutating API calls. The token is
 * per-session, issued at login/signup, and must be echoed in the
 * X-CSRF-Token header. Auth endpoints are exempt (no session exists yet).
 */
function requireCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.path.startsWith('/auth/')) return next();
  const sent = req.get('x-csrf-token');
  if (!req.session || !sent || sent !== req.session.csrfToken) {
    return res.status(403).json({ error: 'csrf_failed' });
  }
  next();
}

/** Public shape of a user for API responses — never includes the hash. */
function publicUser(user) {
  const trialEnds = user.trial_ends_at ? new Date(user.trial_ends_at) : null;
  const trialDaysLeft =
    user.subscription_status === 'trialing' && trialEnds
      ? Math.max(0, Math.ceil((trialEnds - new Date()) / (24 * 60 * 60 * 1000)))
      : null;
  return {
    id: user.id,
    email: user.email,
    subscriptionStatus: user.subscription_status,
    trialEndsAt: user.trial_ends_at,
    trialDaysLeft,
    hasStripeCustomer: Boolean(user.stripe_customer_id),
    nonprofitOrg: user.nonprofit_org || null,
    nonprofitDeclaredAt: user.nonprofit_declared_at || null,
    manualStartBalance: user.manual_start_balance,
    manualStartDate: user.manual_start_date,
    isGuest: user.is_guest === 1,
    cashThreshold: user.cash_threshold ?? 500,
    lowAlertDaily: (user.low_alert_daily ?? 1) !== 0,
    glassesStyle: user.glasses_style || 'none',
  };
}

module.exports = {
  COOKIE_NAME,
  createUser,
  createGuestUser,
  discardGuest,
  requestLoginCode,
  verifyLoginCode,
  mockLogin,
  hashLoginCode,
  LOGIN_CODE_TTL_MS,
  LOGIN_CODE_COOLDOWN_MS,
  LOGIN_CODE_MAX_PER_HOUR,
  LOGIN_CODE_MAX_ATTEMPTS,
  getUserById,
  getUserByEmail,
  effectiveStatus,
  createSession,
  setSessionCookie,
  clearSessionCookie,
  destroySession,
  attachSession,
  requireAuth,
  requireWriteAccess,
  checkWriteAccess,
  requireCsrf,
  publicUser,
};
