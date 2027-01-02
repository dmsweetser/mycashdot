'use strict';

/* Round 51: pre-launch hardening (Daniel, Dec 18, 2026).
   - The /privacy and /terms pages are FINISHED documents, not
     drafts: no draft banner, no placeholder text, and every claim
     matches what the free edition actually does (verified against
     the code in this round: no bank connection, code-only sign-in
     with hashed codes, guest sweep, on-device voice, GoatCounter
     paths only, push through the device push service, deletion
     path, backups).
   - Contact address: privacy@ and security@ at mycashdot.com were
     TESTED on Dec 18, 2026 and BOUNCED — no Namecheap forwarders
     exist for them yet — so the pages cite the address that
     delivers: dmsweetser@gmail.com. When the forwarders exist and
     test clean, the pages get updated.
     ROUND 53 (Dec 18, 2026): the forwarders were added and test
     emails arrived in Daniel's mailbox the same day, so the pages
     now cite privacy@mycashdot.com (privacy + general questions)
     and security@mycashdot.com (security reports, on /terms), and
     dmsweetser@gmail.com no longer appears on the public pages.
     The contact pins below were reversed accordingly.
   - The shell bumps v45 -> v46 (the legal pages are served
     documents; the standing rule treats them as a shell change);
     round 53 bumped it on to v47 for the contact swap. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-r51-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round51', 'test', 'secret'].join('-');
process.env.MOCK_MODE = '0';

const { app } = require('../src/server');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function served(p) { return (await fetch(`${base}${p}`)).text(); }

test('round51: /privacy and /terms serve finished pages, not drafts', async () => {
  for (const p of ['/privacy', '/terms']) {
    const html = await served(p);
    assert.ok(!html.includes('draft-banner'), `${p}: no draft banner`);
    assert.ok(!/DRAFT|placeholder/i.test(html), `${p}: no draft or placeholder wording`);
    assert.ok(html.includes('Last updated December 18, 2026'), `${p}: carries the finish date`);
  }
});

test('round51: the pages cite the proven mycashdot.com contacts (round 53)', async () => {
  const privacy = await served('/privacy');
  assert.ok(privacy.includes('privacy@mycashdot.com'), '/privacy: cites the privacy address');
  assert.ok(!privacy.includes('dmsweetser@gmail.com'), '/privacy: the Gmail address no longer appears');
  const terms = await served('/terms');
  assert.ok(terms.includes('privacy@mycashdot.com'), '/terms: cites the privacy address for questions');
  assert.ok(terms.includes('security@mycashdot.com'), '/terms: cites the security address for security reports');
  assert.ok(!terms.includes('dmsweetser@gmail.com'), '/terms: the Gmail address no longer appears');
});

test('round51: privacy states the free edition has no bank connection', async () => {
  const html = await served('/privacy');
  assert.ok(html.includes('does not connect to your bank'), 'no bank connection, stated plainly');
  // Round 68: voice entry was removed entirely (Daniel: "Not using
  // it"), so the round-30 on-device-listening copy leaves the page
  // with the feature — these pins now assert its absence.
  assert.ok(!html.includes('listens on your own device'), 'voice copy removed with the feature (round 68)');
  assert.ok(!html.includes('Listening on your device'), 'the listening section is gone (round 68)');
  assert.ok(html.includes('GoatCounter'), 'visit counting is disclosed');
  assert.ok(html.includes('only which page was viewed'), 'GoatCounter gets paths only');
  assert.ok(html.includes('Delete my account') || html.includes('delete your account'), 'the deletion path is described');
  assert.ok(html.includes('a week old'), 'guest sweep is described');
  assert.ok(!html.includes('connect a bank'), 'no full-edition bank copy leaks into the free-edition page');
  assert.ok(!html.includes('Stripe'), 'no billing copy the free edition does not have');
});

test('round51: terms promise nothing the free edition lacks', async () => {
  const html = await served('/terms');
  assert.ok(html.includes('never pays a bill'), 'the app moves no money');
  assert.ok(html.includes('Not financial advice'), 'the not-advice line stands');
  assert.ok(!html.includes('subscription'), 'no subscription terms in the free edition');
  assert.ok(!html.includes('trial'), 'no trial terms in the free edition');
  assert.ok(!html.includes('Stripe'), 'no Stripe terms in the free edition');
});

test('round51: the shell bumped to v47', () => {
  const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v45 -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
