'use strict';

const express = require('express');
const Stripe = require('stripe');
const { getDb } = require('./db');
const auth = require('./auth');
const { mockMode } = require('./mock');

/**
 * Stripe billing. Card data never touches this server — checkout and the
 * billing portal are hosted by Stripe. Subscription state is derived
 * ONLY from verified webhooks, never from the checkout success redirect.
 *
 * If Stripe env vars are unset, billing endpoints answer 503 and the app
 * runs on the local trial record alone.
 */

function billingConfigured() {
  return Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PRICE_ID);
}

let stripeClient = null;
/** The Stripe client (lazy singleton), or null when no secret key
 *  is configured — callers treat null as "billing is off". */
function stripe() {
  if (!process.env.STRIPE_SECRET_KEY) return null;
  if (!stripeClient) stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY);
  return stripeClient;
}

function baseUrl() {
  return (process.env.APP_BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
}

/** Gate for the paid routes: 503 when Stripe isn't configured. */
function requireBilling(req, res, next) {
  if (!billingConfigured()) return res.status(503).json({ error: 'billing_not_configured' });
  next();
}

/* ------------------------- mock mode (try-out) ------------------------- */
/* Only when MOCK_MODE is on (see src/mock.js): checkout flips the local
   subscription_status to 'active' with no Stripe involved, and the
   portal simply returns the user to the app. With mock mode off these
   middlewares pass straight through to the real Stripe handlers. */

function mockCheckout(req, res, next) {
  if (!mockMode()) return next();
  getDb()
    .prepare("UPDATE users SET subscription_status = 'active' WHERE id = ?")
    .run(req.user.id);
  res.json({ mock: true, url: '/app' });
}

function mockPortal(req, res, next) {
  if (!mockMode()) return next();
  res.json({ mock: true, url: '/app' });
}

/** The user's Stripe customer id, creating the customer (and
 *  remembering the id on their row) the first time it's needed. */
async function ensureCustomer(user) {
  const s = stripe();
  if (user.stripe_customer_id) return user.stripe_customer_id;
  const customer = await s.customers.create({ email: user.email, metadata: { user_id: String(user.id) } });
  getDb().prepare('UPDATE users SET stripe_customer_id = ? WHERE id = ?').run(customer.id, user.id);
  return customer.id;
}

const router = express.Router();
router.use(auth.requireAuth, auth.requireCsrf);
// Free edition (see src/edition.js): there is no billing — status,
// checkout, and portal all answer 404, like routes that don't exist.
// (The Stripe WEBHOOK handler is mounted separately in server.js and
// stays live in both editions: it can only record what Stripe says
// about subscriptions, and a full-edition return needs it working.)
router.use((req, res, next) => {
  if (require('./edition').freeEdition()) return res.status(404).json({ error: 'not_found' });
  next();
});
// Billing belongs to the signed-in account, always: a request that
// claims to act on someone else's household can never check out,
// open the portal, or otherwise touch money here.
router.use((req, res, next) => {
  if (req.method === 'GET') return next();
  const raw = req.get('x-household');
  if (raw && Number.parseInt(raw, 10) !== req.user.id) {
    return res.status(403).json({
      error: 'owner_only',
      message: 'Billing belongs to the account owner — buddies can\'t change it.',
    });
  }
  next();
});
// Guest demo accounts play with the app, but money is where play
// stops: no checkout, no portal until they make a real account.
router.use((req, res, next) => {
  if (req.user && req.user.is_guest && req.method === 'POST') {
    return res.status(403).json({
      error: 'guest_demo',
      message: 'You are playing with the demo — tap Get started at the top to make your free account first.',
    });
  }
  next();
});

router.get('/status', (req, res) => {
  res.json({
    configured: billingConfigured(),
    mock: mockMode(),
    subscriptionStatus: req.user.subscription_status,
    trialEndsAt: req.user.trial_ends_at,
  });
});

router.post('/checkout', mockCheckout, requireBilling, async (req, res, next) => {
  try {
    const s = stripe();
    const customerId = await ensureCustomer(req.user);
    const session = await s.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      line_items: [{ price: process.env.STRIPE_PRICE_ID, quantity: 1 }],
      subscription_data: { trial_period_days: 30 },
      success_url: `${baseUrl()}/app?billing=success`,
      cancel_url: `${baseUrl()}/app?billing=cancelled`,
    });
    res.json({ url: session.url });
  } catch (err) {
    next(err);
  }
});

router.post('/portal', mockPortal, requireBilling, async (req, res, next) => {
  try {
    if (!req.user.stripe_customer_id) {
      return res.status(400).json({ error: 'no_customer', message: 'Subscribe first, then manage billing here.' });
    }
    const s = stripe();
    const session = await s.billingPortal.sessions.create({
      customer: req.user.stripe_customer_id,
      return_url: `${baseUrl()}/app`,
    });
    res.json({ url: session.url });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------ webhooks ------------------------------ */

/** Stripe's subscription status -> our stored status vocabulary. */
function mapStripeStatus(status) {
  switch (status) {
    case 'trialing': return 'trialing';
    case 'active': return 'active';
    case 'past_due':
    case 'unpaid': return 'past_due';
    case 'canceled':
    case 'incomplete_expired': return 'canceled';
    default: return 'none';
  }
}

function userByCustomer(customerId) {
  return getDb().prepare('SELECT * FROM users WHERE stripe_customer_id = ?').get(customerId);
}

/** Record a subscription's state on its owner's row. This is the
 *  ONLY way webhook events change subscription state — checkout
 *  redirects never write it (see the module header). */
function applySubscription(sub) {
  const user = userByCustomer(sub.customer);
  if (!user) return;
  getDb()
    .prepare('UPDATE users SET stripe_subscription_id = ?, subscription_status = ?, trial_ends_at = ? WHERE id = ?')
    .run(
      sub.id,
      mapStripeStatus(sub.status),
      sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : user.trial_ends_at,
      user.id
    );
}

/** Mounted in server.js with express.raw() BEFORE the JSON parser. */
async function webhookHandler(req, res) {
  const s = stripe();
  if (!s || !process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'billing_not_configured' });
  }
  let event;
  try {
    event = s.webhooks.constructEvent(req.body, req.get('stripe-signature'), process.env.STRIPE_WEBHOOK_SECRET);
  } catch {
    return res.status(400).json({ error: 'invalid_signature' });
  }

  try {
    switch (event.type) {
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
        applySubscription(event.data.object);
        break;
      case 'customer.subscription.deleted': {
        const sub = event.data.object;
        const user = userByCustomer(sub.customer);
        if (user) {
          getDb()
            .prepare("UPDATE users SET subscription_status = 'canceled', stripe_subscription_id = NULL WHERE id = ?")
            .run(user.id);
        }
        break;
      }
      case 'invoice.payment_failed': {
        const user = userByCustomer(event.data.object.customer);
        if (user) {
          getDb()
            .prepare("UPDATE users SET subscription_status = 'past_due' WHERE id = ?")
            .run(user.id);
        }
        break;
      }
      default:
        break;
    }
  } catch (err) {
    console.error(`stripe webhook handling failed for ${event.type}: ${err.message}`);
    return res.status(500).json({ error: 'webhook_handling_failed' });
  }
  res.json({ received: true });
}

/** Best-effort cancellation of every subscription a user owns (account deletion). */
async function cancelAllSubscriptionsForUser(user) {
  const s = stripe();
  if (!s || !user.stripe_customer_id) return;
  try {
    const subs = await s.subscriptions.list({ customer: user.stripe_customer_id, status: 'all', limit: 100 });
    for (const sub of subs.data) {
      if (sub.status !== 'canceled' && sub.status !== 'incomplete_expired') {
        try { await s.subscriptions.cancel(sub.id); } catch { /* best effort */ }
      }
    }
  } catch { /* best effort */ }
}

module.exports = { router, webhookHandler, billingConfigured, cancelAllSubscriptionsForUser };
