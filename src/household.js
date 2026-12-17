'use strict';

const { getDb } = require('./db');
const auth = require('./auth');

/**
 * Households and buddies.
 *
 * Every account is a household of one by default. The owner can share
 * their household with a buddy by email (see the shares table):
 *   - 'read' buddies can look at everything and change nothing.
 *   - 'edit' buddies can change bills, one-time entries, one-time
 *     changes and the low-cash warning — but never billing, the buddy
 *     list itself, bank connections, or account deletion. Those stay
 *     owner-only, enforced in the billing/plaid routers and on the
 *     account routes in core.js.
 *
 * The client names the household it is acting on with the
 * X-Household header (the owner's user id); no header means "my own".
 * resolveHousehold turns that into req.household = { owner, ownerId,
 * role } and every data query then scopes by ownerId, so a buddy sees
 * exactly the owner's rows and a made-up owner id is a 404 — the same
 * answer a stranger gets, so ids can't be probed.
 *
 * The owner's subscription/nonprofit status governs the shared
 * household's write gate, exactly as it governs the owner's own use.
 */

function resolveHousehold(req, res, next) {
  req.household = { owner: req.user, ownerId: req.user.id, role: 'owner' };
  const raw = req.get('x-household');
  if (!raw) return next();
  const ownerId = Number.parseInt(raw, 10);
  if (!Number.isFinite(ownerId) || ownerId === req.user.id) return next();
  // Guests can neither share nor be shared with.
  if (req.user.is_guest) return res.status(404).json({ error: 'not_found' });
  const share = getDb()
    .prepare('SELECT * FROM shares WHERE owner_user_id = ? AND buddy_email = ?')
    .get(ownerId, req.user.email);
  if (!share) return res.status(404).json({ error: 'not_found' });
  const owner = auth.getUserById(ownerId);
  if (!owner || owner.is_guest) return res.status(404).json({ error: 'not_found' });
  owner.subscription_status = auth.effectiveStatus(owner);
  req.household = { owner, ownerId, role: share.role };
  next();
}

/**
 * Write gate for household data: read buddies are refused outright;
 * everyone else is judged by the OWNER's standing (trial / active /
 * nonprofit), because it is the owner's household and the owner's
 * plan that covers it.
 */
function requireHouseholdWrite(req, res, next) {
  if (req.household && req.household.role === 'read') {
    return res.status(403).json({
      error: 'read_only',
      message: 'You can look at this money, but only the owner and their change-it buddies can change things.',
    });
  }
  const owner = (req.household && req.household.owner) || req.user;
  if (auth.checkWriteAccess(owner)) return next();
  return res.status(402).json({
    error: 'subscription_required',
    message: 'Your free trial has ended. You can still look at everything — subscribe to add or change things.',
  });
}

/**
 * For routes that must only ever act on the caller's OWN account
 * (billing-adjacent account actions, buddy management, deletion):
 * if the request claims to act on someone else's household, refuse.
 */
function refuseForeignHousehold(req, res, next) {
  const raw = req.get('x-household');
  if (raw && Number.parseInt(raw, 10) !== req.user.id) {
    return res.status(403).json({
      error: 'owner_only',
      message: 'That belongs to the account owner — it can only be done from their own sign-in.',
    });
  }
  next();
}

/** Every household this user can open: their own, plus shares to them. */
function householdsFor(user) {
  const list = [{ ownerId: user.id, ownerEmail: user.email, role: 'owner' }];
  if (user.is_guest) return list;
  const rows = getDb()
    .prepare(
      `SELECT s.owner_user_id AS ownerId, s.role AS role, u.email AS ownerEmail
       FROM shares s JOIN users u ON u.id = s.owner_user_id
       WHERE s.buddy_email = ? AND u.is_guest = 0
       ORDER BY u.email`
    )
    .all(user.email);
  for (const r of rows) list.push(r);
  return list;
}

/** The owner's buddy list, as the API presents it. */
function buddiesFor(ownerId) {
  return getDb()
    .prepare(
      `SELECT id, buddy_email AS email, role, created_at AS createdAt
       FROM shares WHERE owner_user_id = ? ORDER BY buddy_email`
    )
    .all(ownerId);
}

/** Households shared WITH this user (for the buddy list page). */
function sharedWithMe(user) {
  if (user.is_guest) return [];
  return getDb()
    .prepare(
      `SELECT s.owner_user_id AS ownerId, u.email AS ownerEmail, s.role AS role
       FROM shares s JOIN users u ON u.id = s.owner_user_id
       WHERE s.buddy_email = ? AND u.is_guest = 0
       ORDER BY u.email`
    )
    .all(user.email);
}

module.exports = {
  resolveHousehold,
  requireHouseholdWrite,
  refuseForeignHousehold,
  householdsFor,
  buddiesFor,
  sharedWithMe,
};
