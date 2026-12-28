# MyCashDot — maintainer's operations guide

How to run, deploy, back up, and troubleshoot the production site at
**mycashdot.com**. This document deliberately contains **no secrets**:
environment variables are named with their purpose only — every value
lives in the production host's `.env` file and nowhere else.

## What the app is

MyCashDot turns a spreadsheet cash-flow process into a web app:
recurring bills and income project forward day by day from a starting
balance, one-time entries adjust the picture, and the home screen
shows a dot riding the projected balance line — today's cash, the
next low point, and what needs paying, all visible at a glance.

- **Stack:** Node 20 + Express, SQLite (better-sqlite3), vanilla
  HTML/CSS/JS + Canvas on the client. No framework, no build step.
- **Server** (`src/server.js`): builds the Express app — security
  headers, rate limits, the static shell, API routes — and boots it.
- **Engine** (`src/engine.js`): the pure cash-flow core. Occurrences
  generate **forward from each bill's anchor date** (the anchor is
  the series start), payday timing can shift an occurrence to a
  payday, per-occurrence changes (amount overrides, skips, punts)
  and paid marks are applied, and the walk returns one row per day
  with the running balance and that day's low-after point. It does
  no I/O and is the most heavily tested file in the repo — read its
  header comments before changing it.
- **Editions flag** (`src/edition.js`, env `EDITION`): the same code
  runs two products. `free` (the default — anything but the exact
  string `full`) is the manual-only product: no billing screens, no
  bank connect, the Plaid and Stripe routes answer 404 (the Stripe
  webhook stays mounted so subscription state can still land).
  `full` adds Plaid bank sync and Stripe subscriptions on top of the
  identical manual product. Production currently runs the free
  edition.

## The host (shared, from Dec 28, 2026)

The production droplet is named **UsefulThings** — both in
DigitalOcean (where it also sits in the **UsefulThings** project)
and as the machine's own hostname — because it is the shared host
for the owner's small apps, not a MyCashDot-only box. MyCashDot is
the first tenant. Ground rules for adding another app, so existing
users are never disrupted:

- Each app gets its own directory under `/opt/`, its own Docker
  Compose project, its own data volume, and its own domain or
  subdomain (DNS A record to the same droplet IP).
- The Caddy container is the single public door (ports 80/443) and
  routes by hostname. It lives in this app's Compose project.
  **Dec 28, 2026: the shared-network move is DONE** — Caddy also
  sits on the external Docker network `usefulthings`, which each
  additional app's Compose project joins; Caddy reaches them by
  container name, one site block per app in the Caddyfile. The
  droplet's current compose/Caddyfile are kept as
  `/root/compose.r65.keep` (md5 `42cab1c6…`) and
  `/root/Caddyfile.r65.keep` (md5 `de7a3b58…`); the pre-change
  pair is `/root/*.pre-licketysplit.keep`.
- **Second tenant (Dec 28, 2026): LicketySplit** — `/opt/licketysplit`,
  its own Compose project and volume, live at
  https://162-243-226-59.sslip.io (an sslip.io name for the droplet
  IP, because it has no domain of its own yet; a real Let's
  Encrypt certificate, so its PWA and Secure cookies work). Its
  repo's `docs/MAINTENANCE.md` is its operating guide.
- Headroom measured Dec 28, 2026: ~147 MB of RAM available (of
  ~458 MB total, plus a 1 GB swapfile) and ~2.0 GB of disk free
  (of 8.7 GB). One more small app fits; check both numbers again
  before adding anything, and watch disk first — it is the
  tighter of the two.

## Local development

```bash
npm install
cp .env.example .env   # placeholders only; empty values are fine locally
npm run dev            # node --watch, local dev server
npm test               # the full suite: node --test test/*.test.js
```

**Mock mode** (`MOCK_MODE=1`) simulates every external service so the
app can be exercised end to end with no real accounts:

- Sign-in codes go to a mock outbox instead of email:
  `GET /mock-outbox` (unauthenticated — **never enable mock mode on
  a reachable server**; anyone who can read the outbox can sign in
  as anyone).
- `POST /api/auth/mock-login` signs in (or creates) an account by
  email with no code at all.
- `POST /api/plaid/mock-connect` creates a fake bank with a checking
  account and sample transactions; Stripe subscribe/portal actions
  are simulated locally.

With `MOCK_MODE` off, all three doors answer 404. Production runs
with mock mode off.

## Tests

`npm test` runs the whole suite (node:test). Every change ships only
with the suite green. Many tests pin exact user-visible wording,
numbers, and behaviors that were decided round by round; when a
change deliberately alters one, update its pin in the same commit
and record the reasoning in the test comment.

## Production deployment

Production is a single small Linux host running Docker Compose: a
Caddy container terminates HTTPS (automatic certificates) in front of
the app container, which publishes no host port of its own. The app
code lives in `/opt/mycash` on the host; the SQLite database lives in
a Docker volume, and the `.env` file lives on the host only.

### The service-worker rule (read first)

The app shell is cached by a service worker under a version string,
`SHELL_VERSION` in `public/sw.js`. **Every change to anything in the
served app shell bumps `SHELL_VERSION` — no exceptions, even for a
one-line patch** — so installed apps pick the change up on their
next open. (Proxy/compression-only changes that don't touch the
shell don't need a bump.) After every deploy, verify the live
`/sw.js` actually serves the new version (see step 6).

### Procedure

1. **Test and commit locally.** Full suite green; commit with a
   message that says what changed and why; push; confirm the remote
   has the commit (a local-only commit is not shipped).
2. **Package the tree:** `git archive --format=tar.gz HEAD` from the
   repo, and copy the archive to the production host over SSH.
3. **Snapshot the host's own config first.** The host's
   `docker-compose.yml` and `Caddyfile` are **host-specific
   variants** (they carry the Caddy service and its settings) and
   differ from the repo's files. Before extracting, save fresh
   copies of the live files as keeps (e.g. `Caddyfile.<round>.keep`,
   `compose.<round>.keep`) in the home directory of the host's admin
   account. **Never deploy the repo's compose or Caddyfile over the
   host's.**
4. **Extract** the archive over `/opt/mycash`. The `.env` file is not
   in the archive and survives untouched. A plain extract does not
   delete files that were removed from the repo — diff the host's
   file list against the repo and delete any vanished files
   explicitly.
5. **Restore the host's config** from the fresh keeps made in step 3
   (compose and Caddyfile), then rebuild and restart:
   `docker compose up -d --build` in `/opt/mycash`.
6. **Verify live, every time:**
   - `https://mycashdot.com/healthz` answers healthy.
   - `https://mycashdot.com/sw.js` serves the new `SHELL_VERSION`.
   - The manifest and icons load, and the changed behavior is
     visible on the live site.
   If any check fails, the deploy is not done — fix forward or roll
   back by re-extracting the previous commit's archive the same way.

## Backups

- **Nightly, on the production host:** a systemd timer
  (`mycash-backup.timer`, ~03:20 UTC) makes a verified copy of the
  database (`VACUUM INTO` + integrity check) into
  `/opt/mycash/backups/`, keeping the newest **14**.
- **Weekly, off-host:** a timer on the maintainer's machine pulls the
  newest host backup down and keeps the newest **4** copies. If that
  machine is ever replaced, its timer needs reinstalling — the
  script and the copies live in the maintainer's workspace and
  survive.
- **Restore (proven in practice):** copy a backup file into a
  scratch data directory as `mycash.db`, boot the app against that
  `DATA_DIR`, and confirm it serves and the row counts look right
  before pointing production at it. For a production restore, stop
  the app container, replace the database file in the volume with
  the backup, and start it again.

## Environment variables (names and purposes only)

| Variable | Purpose |
|---|---|
| `NODE_ENV` | `production` enables Secure cookies and stricter defaults |
| `PORT` | Listen port inside the container |
| `DATA_DIR` | Directory holding the SQLite database file |
| `APP_BASE_URL` | Public base URL, used for billing redirect targets |
| `EDITION` | `free` or `full` (see above); anything but `full` means free |
| `MOCK_MODE` | `1` enables the mock doors — never in production |
| `RESEND_API_KEY` | API key for the email provider that sends sign-in codes |
| `MAIL_FROM` | Verified sender identity for sign-in emails |
| `CODE_HASH_SECRET` | Secret keying the HMAC of stored sign-in codes |
| `TOKEN_ENCRYPTION_KEY` | Key encrypting stored bank tokens at rest; production refuses to boot without it and `CODE_HASH_SECRET` |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Web Push (VAPID) identity for phone alerts |
| `GOATCOUNTER_CODE` | Site code for the privacy-friendly page counter (public value; the app serves it to browsers) |
| `ADMIN_EMAIL` | The account email allowed to read the admin vote tally (see below) |
| `GUEST_RATE_LIMIT_PER_HOUR` | Optional override for the guest-account creation cap |
| `PLAID_CLIENT_ID` / `PLAID_SECRET` / `PLAID_ENV` | Bank-sync provider credentials and environment (full edition) |
| `STRIPE_SECRET_KEY` / `STRIPE_PRICE_ID` / `STRIPE_WEBHOOK_SECRET` | Billing provider key, subscription price, and webhook signature secret (full edition) |

## Email (sign-in codes)

The only email the app sends is the 6-digit sign-in code, via the
**Resend** HTTPS API. The sending domain is verified with the
provider (DKIM/SPF records at the domain registrar), and the legal
pages' contact addresses are registrar forwarders to the owner's
monitored mailbox.

**Plan fact:** the current tier allows 3,000 emails a month with a
**hard cap of 100 emails per day**. Signed-in devices ride 30-day
sessions, so ordinary use is a handful of codes a day; the cap only
matters on a spike of brand-new sign-ins. If the cap is ever hit,
code emails stop for the rest of that day — new sign-ins can't
complete until the next day (existing sessions are unaffected). A
paid tier raises the cap substantially; upgrading is the owner's
call when the cap is actually in sight.

## Push notifications

Phone alerts use standard Web Push with the VAPID keys above; the
public key is served to browsers through `/api/config`, the private
key never leaves the host. Two alerts exist, both server-sent and
each deduped so it can fire at most once per thing it reports:

- **Due-today alert:** on the day a bill the person pays by hand
  lands, one push names it. Paid, skipped, and payday-shifted
  occurrences are honored — it reads the same engine output the app
  shows. No advance warnings, no overdue repeats.
- **Daily low-cash reminder:** once a day, if today's balance is
  under the person's warning amount, one push says so. On by
  default; Settings → Phone alerts turns it off per account, and
  subscriptions are per device.

A send claims its dedupe row *before* sending, so a crash mid-send
can lose an alert but can never double-send one.

## Admin: the vote tally

The free edition shows "I would pay for this" buttons (see the
README's product docs). Their tally is at `GET /api/admin/vote-tally`,
readable only by the signed-in account whose email matches the
`ADMIN_EMAIL` environment variable; everyone else gets a refusal.
No counts are ever shown publicly.

## Troubleshooting

- **"Too many demo tries" / guests can't start:** guest accounts are
  rate-limited per IP (5 per hour by default) to keep the demo from
  being farmed. The sign-in card explains it in plain words; the cap
  resets on its own within the hour.
- **A phone shows yesterday's numbers after a fix shipped:** the app
  reloads its projection when it returns to the foreground and its
  data is more than a minute old, so a stale view heals itself on
  the next open. If numbers still look old, a full close and reopen
  forces a fresh load.
- **The installed app's splash screen or icon looks like an old
  design:** the browser snapshots the icon and colors when the app
  is installed and refreshes that snapshot on its own schedule.
  The served manifest and icons are the current ones; removing and
  re-adding the app to the home screen forces an immediate refresh.
- **Voice entry downloads a model the first time:** the speech model
  is cached by the service worker in its own cache
  (`mycashdot-models-v1`), deliberately separate from the app-shell
  cache, so shell updates never evict it and the download happens
  once. If voice entry misbehaves after an update, check that cache
  still exists before suspecting the model files.
- **Somebody can't sign in:** check the email cap first (above),
  then the host's mail configuration — without a working provider
  key and sender, production delivers no codes at all, and the
  request endpoint still answers generically by design (it never
  reveals whether an email has an account).

## Release checklist

1. Full test suite green locally.
2. `SHELL_VERSION` bumped in `public/sw.js` (any app-shell change).
3. Commit (what + why), push, remote verified.
4. Fresh keeps of the host's compose + Caddyfile saved.
5. Archive extracted; vanished files deleted; host config restored.
6. `docker compose up -d --build`; container healthy.
7. Live checks: `/healthz`, live `/sw.js` version, the changed
   behavior on the real site.
