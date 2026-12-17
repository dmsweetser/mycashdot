'use strict';

/**
 * Transactional email via the Resend HTTPS API.
 *
 * Why an API and not SMTP: DigitalOcean droplets commonly have outbound
 * SMTP ports (25/465/587) blocked, so sending mail directly from the
 * droplet is unreliable. An HTTPS API sidesteps that entirely.
 *
 * Configuration (environment only, never in the repo):
 *   RESEND_API_KEY  API key from resend.com
 *   MAIL_FROM       verified sender, e.g. "MyCashDot <no-reply@mycashdot.com>"
 *                   (the domain must be verified in Resend — SPF/DKIM DNS
 *                   records — or mail will land in spam / be rejected)
 *
 * The transport is injectable (setTransport) so tests can capture mail
 * without any network access.
 *
 * When Resend is not configured:
 *   - non-production: the sign-in code is printed to the server console,
 *     clearly marked dev-only, so local development and testing work.
 *     Codes are NEVER logged in production.
 *   - production: a server-side error is logged and the send reports
 *     not_configured. Callers must not change their response based on
 *     this — the login-code endpoint answers generically either way, so
 *     a misconfiguration never leaks to clients (and never enumerates
 *     accounts).
 */

let injectedTransport = null;

/** Test hook: replace the mail transport. Pass null to restore. */
function setTransport(fn) {
  injectedTransport = fn;
}

function mailConfigured() {
  return Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
}

/**
 * The one delivery chain every message goes through: an injected
 * transport (tests) wins, then mock mode's outbox, then — when
 * Resend isn't configured — a dev-only console line outside
 * production or a quiet not_configured in it, and finally Resend.
 * `kind` only words the fallback log lines.
 */
async function deliver(message, kind) {
  if (injectedTransport) return injectedTransport(message);

  // Mock mode (try-out only, never production): the message goes to
  // the mock outbox table + server log instead of being emailed. See
  // src/mock.js. Lazy require to keep module load order irrelevant.
  const { mockMode, mockMailTransport } = require('./mock');
  if (mockMode()) return mockMailTransport(message);

  if (!mailConfigured()) {
    if (process.env.NODE_ENV !== 'production') {
      console.log(
        `[dev] MyCashDot ${kind} for ${message.to}: ${message.subject} ` +
          '(email not configured — dev only; codes are never logged in production)'
      );
      return { delivered: false, reason: 'dev_log' };
    }
    console.error(`${kind} requested but email is not configured (RESEND_API_KEY / MAIL_FROM)`);
    return { delivered: false, reason: 'not_configured' };
  }

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: process.env.MAIL_FROM,
      to: [message.to],
      subject: message.subject,
      text: message.text,
    }),
  });

  if (!res.ok) {
    // Status only — never log the address, the contents, or the API key.
    throw new Error(`email provider rejected ${kind} email (HTTP ${res.status})`);
  }
  return { delivered: true };
}

async function sendLoginCodeEmail(email, code) {
  const message = {
    to: email,
    subject: 'Your MyCashDot sign-in code',
    text: [
      `Your MyCashDot sign-in code is ${code}.`,
      '',
      'It expires in 10 minutes and works once.',
      '',
      "If you didn't request this code, ignore this email — no one can",
      'sign in to your account without it.',
    ].join('\n'),
    code,
  };
  return deliver(message, 'sign-in code');
}

/** "$1,450" for whole dollars, "$1,450.50" when there are cents. */
function moneyWords(amount) {
  const fixed = Number(amount).toFixed(2);
  const [whole, cents] = fixed.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return cents === '00' ? `$${grouped}` : `$${grouped}.${cents}`;
}

/**
 * The "I pay it myself" reminder (round 22): short and plain — the
 * bill, the amount, the day. daysBefore is 0 (due today) or 1 (due
 * tomorrow), matching the bill's "Remind me" choice.
 */
async function sendReminderEmail(email, { name, amount, dueDate, daysBefore }) {
  const when = daysBefore === 1 ? 'Tomorrow' : 'Today';
  const money = moneyWords(amount);
  const message = {
    to: email,
    subject: `${when}: pay ${name} — ${money}`,
    text: [
      `This is your MyCashDot reminder.`,
      '',
      `${name} — ${money} — is due ${daysBefore === 1 ? 'tomorrow' : 'today'} (${dueDate}).`,
      'You marked this one "I pay it myself", so it will not come out on its own.',
      '',
      '— MyCashDot',
    ].join('\n'),
  };
  return deliver(message, 'reminder');
}

module.exports = { mailConfigured, sendLoginCodeEmail, sendReminderEmail, setTransport };
