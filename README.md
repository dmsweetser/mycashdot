# MyCashDot

**Know where your money is — and where it's going.**

**[Try it live →](https://mycashdot.com)**

MyCashDot reproduces, as a web app, the cash-flow process behind a
hand-built spreadsheet budget: recurring bills and income project
forward day by day, one-off entries adjust the picture, and you can see
today's balance, the low point before the next payday, and what's due
this week — before any of it happens.

Repository: `dmsweetser/mycashdot` · Production domain: **mycashdot.com**

## The "you are here" idea

The signature view is a map, not a calendar. A blue **"you are here"
dot sits fixed in the center of the screen** and rides the projected
balance curve, while the days scroll beneath it — drag, scroll, swipe,
or use the arrow keys. The readout under the dot always shows the day
you're standing on: its date, its projected balance, and everything due
that day. Income appears as green dots above the curve, bills as red
ticks below it, and the lowest point before payday is flagged so a
tight week never sneaks up on you.

The road runs horizontally at every size — past on the left, future
on the right — with the dot fixed at the center and the days scrolling
beneath it (the renderer lives with the rest of the home wiring in
`public/js/app.js`).

## How the engine thinks (read this before changing it)

The cash-flow engine (`src/engine.js`) is pure functions with two
semantics inherited from the original spreadsheet, and both are
load-bearing:

1. **Forward from anchor.** Every recurring bill/income is an *anchor
   date + frequency* (`once`, `weekly`, `biweekly`, `monthly`,
   `quarterly`, `annual`). Occurrences generate **forward from the
   anchor — the anchor is the series start**. Nothing is ever
   generated before it. Monthly series keep the anchor's day-of-month,
   clamped to shorter months (Jan 31 → Feb 28 → Mar 31, no drift).
2. **Signed ad-hoc.** One-off entries carry a **signed cash-flow
   amount: positive = money in, negative = money out**. (Bill rows are
   the opposite shape: amount is always positive and `kind` —
   `bill`/`income` — gives the direction. Plaid's own convention stays
   at the Plaid boundary and is converted when surfaced.)

`projectDaily` walks from a starting balance day by day and returns
per-day rows plus a summary: balance on any date, the **low point**
(lowest balance before the next income day), and **bills due in the
next 7 days**.

## Architecture

```
src/
  server.js      Express app: helmet/CSP, rate limits, logging, routes
  engine.js      Pure cash-flow engine (no I/O) — heavily tested
  db.js          SQLite (better-sqlite3) schema + connection
  auth.js        Passwordless email-code sign-in, hashed session tokens, CSRF, trial gate
  mailer.js      Resend HTTPS email for sign-in codes (injectable transport)
  crypto.js      AES-256-GCM encryption for Plaid tokens
  plaid.js       Plaid Link token / exchange / sync / disconnect
  billing.js     Stripe Checkout, Billing Portal, webhook (source of truth)
  mock.js        Mock mode (MOCK_MODE=1): simulated email/Plaid/Stripe for try-outs
  routes/core.js Auth, bills, ad-hoc, projection, accounts, demo, deletion
public/          Vanilla HTML/CSS/JS — no build step
  js/app.js      All client wiring, incl. the home dot stage
test/            node:test suites
```

- **Stack:** Node 20 + Express, SQLite via better-sqlite3, vanilla JS +
  Canvas. No frontend framework, no build step.
- **Data:** one SQLite file at `$DATA_DIR/mycash.db` (default `/data`
  in production, `./data` in dev). On DigitalOcean, `/data` is a
  mounted block-storage volume so data survives container replacement.
- **Manual mode:** a user with no Plaid connection sets a starting
  balance + date and gets the full app. This is also the trial
  experience.
- **Passwordless sign-in:** there are no passwords in MyCashDot — nothing
  to forget, reuse, or breach. Signing up and logging in are the same
  flow: enter an email, we email a 6-digit code, type it back. The
  account (and its 30-day trial) is created the moment a code first
  verifies for an email. Codes are stored only as HMAC-SHA256 hashes,
  expire in 10 minutes, are single-use, allow at most 5 verify
  attempts, and sit behind a 60-second resend cooldown, a
  5-codes-per-hour-per-email cap, and stricter per-IP rate limits;
  the request endpoint answers identically whether or not the email
  has an account. Email is sent via the **Resend** HTTPS API (SMTP is
  commonly blocked on droplets); without `RESEND_API_KEY`/`MAIL_FROM`,
  development logs codes to the server console (never in production),
  and production cannot deliver sign-in codes until they are set.
  Phone (SMS) codes are a planned future addition — the code table
  and flow are email-only for now.
- **Trials & billing:** signup starts a 30-day local trial. Stripe
  Checkout (with a 30-day trial period) and the Billing Portal handle
  payment; **subscription state comes only from verified Stripe
  webhooks**. When a trial lapses with no subscription, the account
  becomes read-only — data stays viewable, edits stop.
- **Free for nonprofit workers:** anyone who works at a nonprofit gets
  MyCashDot free — full access, no Stripe subscription. It works by
  **self-declaration**: in the Billing panel the user names their
  organization (`POST /api/account/nonprofit`), and we store the org
  name and declaration timestamp on the account
  (`users.nonprofit_org`, `users.nonprofit_declared_at`). The
  subscription gate (`requireWriteAccess` in `src/auth.js`) treats a
  declared user as fully subscribed. Declaration is
  **attestation-based (honor system) for now** — no verification is
  performed; the gate is the single place to tighten if that changes.
  Declaring does **not** cancel an existing Stripe subscription; the
  billing panel tells the user they can cancel it via the billing
  portal if they wish. Users can remove the declaration
  (`POST /api/account/nonprofit/remove`), after which normal
  trial/subscription rules apply again.
- **Security:** see [SECURITY.md](SECURITY.md). Short version: bank
  credentials only ever go to Plaid, card data only to Stripe, Plaid
  tokens are AES-256-GCM encrypted at rest, sessions are hashed opaque
  tokens in httpOnly cookies, every query is scoped per user.

## Operating the production site

Deploying, backups, the service-worker version rule, email and push
at a systems level, and troubleshooting live in the maintainer's
guide: **[docs/OPERATIONS.md](docs/OPERATIONS.md)**. It contains no
secrets — variables by name and purpose only.

## Environment variables

All secrets come from the environment. The repo ships `.env.example`
with placeholders only — **never commit a real `.env`.**

| Variable | Required | Purpose |
|---|---|---|
| `MOCK_MODE` | no | `1` = simulate Plaid/Stripe/email for try-outs (see "Mock / try-out mode") — **never in production** |
| `NODE_ENV` | no | `production` enables Secure cookies |
| `PORT` | no | Listen port (default 8080) |
| `APP_BASE_URL` | for billing | Public URL, used for Stripe redirect targets |
| `DATA_DIR` | no | Where `mycash.db` lives (default `/data` prod, `./data` dev) |
| `TOKEN_ENCRYPTION_KEY` | for Plaid | 32-byte base64 key for encrypting Plaid tokens at rest |
| `PLAID_CLIENT_ID` | for Plaid | Plaid client id |
| `PLAID_SECRET` | for Plaid | Plaid secret for `PLAID_ENV` |
| `PLAID_ENV` | no | `sandbox` (default), `development`, or `production` |
| `STRIPE_SECRET_KEY` | for billing | Stripe secret key |
| `STRIPE_PRICE_ID` | for billing | The subscription price users check out with |
| `STRIPE_WEBHOOK_SECRET` | for billing | Verifies webhook signatures |
| `RESEND_API_KEY` | **in production** | Resend API key — sign-in codes are emailed, so nobody can sign in without this in production |
| `MAIL_FROM` | **in production** | Verified sender for sign-in emails, e.g. `MyCashDot <no-reply@mycashdot.com>` |
| `CODE_HASH_SECRET` | recommended | Secret for HMAC-hashing stored login codes; falls back to `TOKEN_ENCRYPTION_KEY` |

Without Plaid variables the app runs in manual/demo mode and Plaid
endpoints answer `503 plaid_not_configured`. Without Stripe variables,
billing endpoints answer `503 billing_not_configured` and the local
trial record governs access. Without Resend variables, development
prints sign-in codes to the server console so local work is possible,
but production delivers no codes (the endpoint still answers
generically; the failure is only in the server log).

## Mock / try-out mode

Set `MOCK_MODE=1` to simulate all three external integrations, so the
app can be tried end to end with no Plaid, Stripe, or Resend accounts:

- **Email:** sign-in codes are not emailed. They are written to a
  `mock_outbox` table (and the server log as `[mock] code for …`) and
  listed on **`GET /mock-outbox`** — an unauthenticated page showing
  codes from the last 15 minutes. Request a code on the sign-in form,
  then read it there.
- **Plaid:** the Accounts panel shows **Connect mock bank**, which
  creates a fake "Mock Bank" item with a Mock Checking account
  (mask 1234, balance $2,847.16) and ten plausible transactions
  through the same tables the real Plaid exchange uses. Sync is a
  no-op success; Disconnect works normally.
- **Stripe:** Subscribe flips the account to a simulated `active`
  subscription locally (no card, no charge) and the billing portal
  button just returns to the app. The Billing panel says billing is
  simulated, and a banner in `/app` marks mock mode throughout.

`GET /api/config` exposes `{ mockMode }` so the frontend can adapt.
With `MOCK_MODE` off, none of this exists: the mock endpoints answer
404 and every integration behaves exactly as described elsewhere in
this README.

> **Warning:** mock mode is for trying the app out only. The
> /mock-outbox page is unauthenticated — anyone who can reach the
> server can read sign-in codes and sign in as anyone. **Never enable
> mock mode in production.**

## Local development

```bash
npm install
cp .env.example .env   # fill in what you have; empty is fine for manual mode
npm run dev            # node --watch, http://localhost:8080
npm test               # engine, login-code, and migration tests (node:test)
```

Generate an encryption key when you need one:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

## Docker

```bash
cp .env.example .env   # fill in real values for your environment
docker compose up --build
# app on http://localhost:8080, database in the mycash-data volume
```

The image (`node:20-slim`, multi-stage, non-root `node` user) exposes
`/healthz` and declares `VOLUME ["/data"]`.

## Deploying to DigitalOcean (sketch)

1. Create a droplet (Ubuntu LTS, Docker installed) and a **block
   storage volume**; mount it (e.g. at `/mnt/mycash-data`).
2. Point DNS for `mycashdot.com` (and `www`) at the droplet.
3. Clone this repo, create `.env` with production values
   (`NODE_ENV=production`, `APP_BASE_URL=https://mycashdot.com`).
4. In `docker-compose.yml`, replace the named volume with a bind mount:
   `/mnt/mycash-data:/data`.
5. Put **Caddy** (automatic TLS) or nginx + certbot in front as a
   reverse proxy to `127.0.0.1:8080`. The app sets `trust proxy` and
   issues Secure cookies in production, so TLS termination at the proxy
   is expected.
6. `docker compose up -d --build`. Verify `https://mycashdot.com/healthz`.
7. In Stripe, register the webhook endpoint
   `https://mycashdot.com/webhooks/stripe` for
   `customer.subscription.created/updated/deleted` and
   `invoice.payment_failed`, and put its signing secret in `.env`.
8. Schedule volume snapshots for backups.

## Going live — what the owner must supply

- [ ] **Plaid production credentials** (client id + production secret;
      complete Plaid's production access review) → `PLAID_CLIENT_ID`,
      `PLAID_SECRET`, `PLAID_ENV=production`
- [ ] **Stripe live keys + a price**: secret key, the subscription
      price id, and the webhook signing secret → `STRIPE_SECRET_KEY`,
      `STRIPE_PRICE_ID`, `STRIPE_WEBHOOK_SECRET`
- [ ] **`TOKEN_ENCRYPTION_KEY`** generated once and stored in a
      password manager (losing it means every user reconnects their bank)
- [ ] **Email for sign-in codes**: verify `mycashdot.com` in Resend
      (SPF/DKIM DNS records at Namecheap), then set `RESEND_API_KEY`
      and `MAIL_FROM` — sign-in is passwordless, so **nobody can sign
      in until this works**. Also set `CODE_HASH_SECRET` (or rely on
      `TOKEN_ENCRYPTION_KEY`) so stored code hashes are keyed by a
      real secret
- [ ] **Domain/TLS**: `mycashdot.com` DNS at the droplet + Caddy/nginx
      terminating HTTPS
- [ ] **Reviewed legal pages**: `public/privacy.html` and
      `public/terms.html` are honest drafts headed "DRAFT — pending
      owner review" — replace with reviewed text
- [ ] **Monitored contact addresses** for the placeholders in
      `SECURITY.md` (disclosure) and the privacy page

## License

No license file yet — the owner will decide. All rights reserved in the
meantime.
