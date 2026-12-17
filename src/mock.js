'use strict';

const { getDb } = require('./db');

/**
 * MOCK MODE — try-out only. NEVER enable in production.
 *
 * When the MOCK_MODE env var is "1" (or "true"), the three external
 * integrations are simulated so the app can be tried end to end with no
 * Plaid, Stripe, or Resend accounts:
 *
 *   - Email: sign-in codes are written to the mock_outbox table (and
 *     the server log) instead of being sent, and are readable on the
 *     unauthenticated /mock-outbox page. Anyone who can reach the
 *     server can read anyone's sign-in code — that is exactly why this
 *     mode must never run in production.
 *   - Plaid: POST /api/plaid/mock-connect creates a fake bank item and
 *     account through the same tables the real exchange uses.
 *   - Stripe: checkout/portal resolve locally; checkout flips the
 *     user's subscription_status to 'active' without any payment.
 *
 * When MOCK_MODE is off, none of this exists: the mock endpoints
 * answer 404, the mailer behaves exactly as it does without mock code,
 * and billing goes through Stripe as before.
 *
 * The flag is read on every call (not cached at require time) so tests
 * can toggle it within one process.
 */

function mockMode() {
  const v = process.env.MOCK_MODE;
  return v === '1' || v === 'true';
}

/**
 * Mock mail transport, matching the mailer.js transport signature.
 * Records the code in mock_outbox (plaintext — mock mode only, see the
 * warning above) and logs it server-side.
 */
async function mockMailTransport(message) {
  const db = getDb();
  // The outbox's second column is the sign-in code for code mail;
  // other mail (reminders) parks its subject there so the try-out
  // page still shows that something was "sent".
  db.prepare('INSERT INTO mock_outbox (email, code) VALUES (?, ?)').run(message.to, message.code || message.subject || '');
  // Opportunistic prune: the outbox page only shows 15 minutes anyway.
  db.prepare("DELETE FROM mock_outbox WHERE created_at < datetime('now', '-1 day')").run();
  console.log(`[mock] mail for ${message.to}: ${message.code || message.subject || ''}`);
  return { delivered: false, reason: 'mock_outbox' };
}

/** Codes issued in the last `minutes` minutes, newest first. */
function recentMockCodes(minutes = 15) {
  return getDb()
    .prepare(
      `SELECT email, code, created_at FROM mock_outbox
       WHERE created_at > datetime('now', ?) ORDER BY id DESC`
    )
    .all(`-${minutes} minutes`);
}

module.exports = { mockMode, mockMailTransport, recentMockCodes };
