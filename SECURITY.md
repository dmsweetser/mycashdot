# MyCashDot — Security

MyCashDot handles financial data. This document records the threat model and
the controls in place. It is a living document — update it whenever a
control changes.

## Assets we protect

- User sign-in: email addresses + one-time 6-digit login codes (MyCashDot
  has no passwords — there is no password database to breach)
- Plaid access tokens (these can read bank balances and transactions)
- Financial data: balances, transactions, bills, projections
- Stripe customer/subscription identifiers (never card data — see below)
- Session tokens

## Threat model (summary)

| Threat | Control |
|---|---|
| Login-code guessing / brute force | 6-digit codes stored only as HMAC-SHA256 hashes keyed by a server secret (`CODE_HASH_SECRET`, falling back to `TOKEN_ENCRYPTION_KEY`); 10-minute expiry; single-use; max 5 verify attempts per code, then the code is dead; a new code supersedes earlier ones; 60-second per-email resend cooldown and 5 code requests/hour/email; stricter per-IP limiters on the code endpoints (15 requests, 30 verifies / 15 min) on top of the `/api/auth/*` limit; one generic "invalid or expired code" error for every failure |
| Account enumeration via sign-in | `request-code` returns the identical response whether or not the email has an account (and whether or not a code was actually issued or email is configured). Accounts are created only when a code verifies |
| Email account compromise | Email is the trust root of passwordless sign-in: whoever controls the mailbox controls the MyCashDot account. Mitigations on our side: short-lived single-use codes, attempt caps, and 30-day hashed sessions; users are told (Terms) to keep their email account secure. A second channel (phone/SMS codes) is planned as a future addition |
| Stolen session cookie | Opaque 256-bit token; only its SHA-256 hash is stored; `httpOnly`, `SameSite=Lax`, `Secure` in production; 30-day expiry |
| CSRF | Per-session synchronizer token required on every mutating API call |
| Cross-user data access (IDOR) | Every query is scoped by `user_id`; another user's row is indistinguishable from a missing one (404). Covered in code review of `src/routes/core.js` and smoke-tested |
| Plaid token theft from the database | Access tokens are AES-256-GCM encrypted at rest (`TOKEN_ENCRYPTION_KEY`, 32-byte key held only in the environment). A database copy alone does not yield tokens |
| Bank credential exposure | Bank credentials are entered only inside Plaid Link, directly with Plaid/the bank. They never touch this server |
| Card data exposure | Checkout and billing management are hosted by Stripe. Card numbers never touch this server; PCI scope is Stripe's |
| Subscription state spoofing | Subscription status derives only from signature-verified Stripe webhooks (raw body + `STRIPE_WEBHOOK_SECRET`), never from redirect parameters |
| Injection | All SQL is parameterized (better-sqlite3 prepared statements). No string-built queries |
| Oversized / abusive requests | JSON body limit 100kb; global API rate limit (600 / 15 min / IP) plus the stricter auth limit; helmet headers incl. a CSP that only allows the Plaid CDN |
| Sensitive data in logs | Logs record method, path, status, and duration only. Request bodies, tokens, headers, and balances are never logged. Error responses are generic; details stay server-side without sensitive values |
| Data loss | SQLite database lives on a mounted volume (`/data`) outside the container. Back up the volume (see below) |

## Design notes

- **Passwordless by design:** sign-in is an emailed one-time code, so
  the database holds no password hashes at all — the entire class of
  credential-stuffing and password-reuse attacks has nothing to aim
  at. The residual risks move to code guessing and mailbox compromise,
  which the controls in the table above address. Login codes are
  delivered via the Resend HTTPS API (droplet SMTP is unreliable);
  in production a missing Resend configuration fails closed — codes
  cannot be delivered, the endpoint still answers generically, and
  the failure appears only in server logs. Codes are logged to the
  console in development only, never in production.
- **Encryption at rest:** Plaid access tokens are the only long-lived
  third-party secrets stored, and the only field-level encrypted column
  (`plaid_items.access_token_enc`). Account numbers are never stored —
  Plaid account masks (last digits) only.
- **Trial / subscription gate:** Plaid connection and all data edits
  require `trialing` or `active` status. Lapsed accounts are read-only:
  data stays viewable, nothing can change.
- **Account deletion:** `DELETE /api/account` removes the user's Plaid
  items at Plaid (`itemRemove`), cancels Stripe subscriptions, and then
  deletes the user row; foreign-key cascades remove sessions, items,
  accounts, bills, ad-hoc entries, and transactions.
- **Secrets management:** all secrets come from environment variables.
  Nothing secret is committed to the repository (`.env` is git-ignored;
  only `.env.example` with placeholders is tracked).

## Operational responsibilities (owner)

- Generate `TOKEN_ENCRYPTION_KEY` once and store it in a password
  manager. **If it is lost, stored Plaid tokens cannot be decrypted and
  every user must reconnect their bank.** If it is rotated, the same
  applies — plan a reconnect campaign.
- Back up the `/data` volume regularly (e.g., DigitalOcean volume
  snapshots) and test a restore.
- Keep the droplet, Docker image, and dependencies patched; review
  Stripe/Plaid dashboard alerts for anomalous activity.
- Use Plaid production and Stripe live keys only on the production
  droplet, never in development.

## Responsible disclosure

Security reports: security@mycashdot.com (forwards to the owner's
monitored mailbox; delivery verified Dec 18, 2026). Please give us a reasonable
window to fix an issue before disclosing it publicly.
