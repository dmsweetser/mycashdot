'use strict';

const bcrypt = require('bcrypt');
const { getDb } = require('./db');
const { hashToken, randomToken } = require('./crypto');

const BCRYPT_COST = 12;
const MIN_PASSWORD_LENGTH = 10;
const SESSION_TTL_DAYS = 30;
const TRIAL_DAYS = 30;
const COOKIE_NAME = 'mc_session';

const isProd = () => process.env.NODE_ENV === 'production';

function hashPassword(password) {
  return bcrypt.hash(password, BCRYPT_COST);
}

function checkPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

/** Create a user in the local 30-day trial state. */
function createUser(email, passwordHash) {
  const db = getDb();
  const trialEnds = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const info = db
    .prepare(
      `INSERT INTO users (email, password_hash, subscription_status, trial_ends_at)
       VALUES (?, ?, 'trialing', ?)`
    )
    .run(email, passwordHash, trialEnds);
  return getUserById(info.lastInsertRowid);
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
function requireWriteAccess(req, res, next) {
  if (req.user && req.user.nonprofit_org) return next();
  const status = req.user && req.user.subscription_status;
  if (status === 'trialing' || status === 'active') return next();
  return res.status(402).json({
    error: 'subscription_required',
    message: 'Your trial has ended. Subscribe to make changes; your data stays viewable.',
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
  };
}

module.exports = {
  BCRYPT_COST,
  MIN_PASSWORD_LENGTH,
  COOKIE_NAME,
  hashPassword,
  checkPassword,
  createUser,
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
  requireCsrf,
  publicUser,
};
