'use strict';

/**
 * THE EDITION FLAG — one switch, two products (Daniel, Dec 17, 2026).
 *
 *   EDITION=free  The free product: the full manual app — dot, bills,
 *                 one-time entries, buddies, export — with NO commerce
 *                 or bank surfaces anywhere. No plans, no trial, no
 *                 subscription gate (manual editing is always allowed),
 *                 no Plaid routes, no Stripe routes. The Billing view
 *                 and the bank-connect flow don't exist.
 *   EDITION=full  The app exactly as it was before the flag: plans,
 *                 trial, subscription gates, Plaid, Stripe.
 *
 * FREE IS THE DEFAULT: an unset or unrecognized EDITION means free —
 * a fresh deploy is the free product unless the operator deliberately
 * asks for the full one. The flag is read on every call (not cached
 * at require time), like mockMode, so tests can toggle it within one
 * process.
 *
 * Enforcement is server-side first (routes refuse, the write gate
 * opens); the client only hides what the server has already removed.
 */

function edition() {
  return String(process.env.EDITION || '').trim().toLowerCase() === 'full' ? 'full' : 'free';
}

function freeEdition() {
  return edition() === 'free';
}

function fullEdition() {
  return edition() === 'full';
}

module.exports = { edition, freeEdition, fullEdition };
