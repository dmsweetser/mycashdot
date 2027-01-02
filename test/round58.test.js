'use strict';

/* Round 58 (Daniel, Dec 21, 2026): two fixes.
   (1) "I saw old bills in today as Needs paying that were
   already paid." Diagnosis (verified against a read-only
   copy of his production data, replayed through the
   engine): every paid mark on the account is stored under
   the exact landing date the engine reads, and a fresh load
   shows the panel right — "All paid ✓ (7)", nothing unpaid.
   The keying is sound on every path (write: the client
   sends the row's landing date; read: the engine checks
   bill + landing date; flavours mode 0/1/2, punted and
   overridden all round-trip in the flavour repro). What
   was stale was the PAGE: the app loaded its projection at
   boot and after its own edits, but never when it was
   brought back to the front, so an app left open on the
   phone kept showing the road from before a mark made
   anywhere else (another device, a buddy's phone) landed.
   The fix is a resume refresher: when the app becomes
   visible again and its projection is over a minute old, it
   reloads the projection — the same reload every edit
   already makes. Needs paying itself keeps its round-49
   today anchor (an earlier standing-day extension, built on
   a misreading of the report, was reverted before it ever
   reached production).
   (2) "The splash screen has a subtle background that
   should be removed." The dot stage wore a subtle
   blue-white gradient behind the swirl-in — a faint
   backdrop that didn't match the flat app background
   around it. The stage now takes var(--bg), so the splash
   drop paints directly over the plain app background
   (pixel-verified in the E2E captures: backdrop
   (246,248,251) == body background, phone and desktop).
   Behavioural fixtures live in
   ~/workspace/mycash-e2e/round58-e2e.js (the two-device
   staleness scenario) and round58-capture.js (splash
   before/after). The shell is at v52 (standing rule). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round58-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round58', 'test', 'hash', 'secret'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100';

const { app } = require('../src/server');

let server;
let base;
before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function served(p) { return (await fetch(`${base}${p}`)).text(); }

function fnBody(js, name) {
  const start = js.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  return js.slice(start, js.indexOf('\n}\n', start));
}

/* ---------------- Fix 1: the resume refresher ---------------- */

test('round58: bringing the app back to the front reloads an aged projection', async () => {
  const js = await served('/js/app.js');
  assert.ok(js.includes("document.addEventListener('visibilitychange', refreshProjectionOnResume);"),
    'visibility return is wired to the refresher');
  assert.ok(js.includes("window.addEventListener('focus', refreshProjectionOnResume);"),
    'window focus is wired to the same refresher');
  const body = fnBody(js, 'refreshProjectionOnResume');
  assert.ok(body.includes('if (document.hidden) return;'), 'it never fires while the page is hidden');
  assert.ok(body.includes("$('appView').classList.contains('hidden')"), 'it stays out of the signed-out / booting states');
  assert.ok(body.includes('PROJ_RESUME_MIN_AGE_MS'), 'it only reloads a projection old enough to be stale');
  assert.ok(body.includes('loadProjection().catch(() => {})'), 'the reload is the ordinary one, and quiet on failure');
  assert.ok(js.includes('const PROJ_RESUME_MIN_AGE_MS = 60 * 1000;'), 'the staleness threshold is a minute');
});

test('round58: every landed projection stamps its load time', async () => {
  const js = await served('/js/app.js');
  const body = fnBody(js, 'loadProjection');
  assert.ok(body.includes('lastProjLoadAt = Date.now();'), 'the stamp the refresher reads is written on the success path');
});

test('round58: Needs paying keeps its today anchor — no standing-day extension', async () => {
  const js = await served('/js/app.js');
  const body = fnBody(js, 'buildNeedsPaying');
  assert.ok(body.includes('const t = todayIdx();'), 'the section answers through real today, as round 49 settled');
  assert.ok(!body.includes('Math.max(todayIdx(), dotIdx)'),
    'the superseded standing-day extension (a misreading of the report) is not in the build');
});

test('round58: the badge, pay prompt and wow face keep their own rules', async () => {
  const js = await served('/js/app.js');
  const badge = fnBody(js, 'badgeDueNow');
  assert.ok(badge.includes('const t = todayIdx();'), 'the badge still answers for real today only');
  const cands = fnBody(js, 'payCandidates');
  assert.ok(cands.includes('const t = todayIdx();'), 'the pay prompt still scans through real today only');
  const wow = fnBody(js, 'wowDueFrom');
  assert.ok(wow.includes('projRows[idx].due'), 'the wow face still reads only the standing day itself');
});

/* ---------------- Fix 2: the splash backdrop ---------------- */

test('round58: the dot stage wears the plain app background — no gradient', async () => {
  const css = await served('/css/style.css');
  const a = css.indexOf('.dot-stage {');
  assert.ok(a >= 0, 'the stage rule exists');
  const stage = css.slice(a, css.indexOf('}', a));
  assert.ok(stage.includes('background: var(--bg);'),
    'the stage takes the plain app background, so the splash drop paints over the same flat colour');
  assert.ok(!css.includes('linear-gradient(#fbfdff, #eef4fb)'),
    'the subtle gradient backdrop is gone from the stylesheet entirely');
  assert.ok(stage.includes('Round 58'), 'the round-58 reasoning rides with the CSS');
});

/* ---------------- the shell ---------------- */

test('round58: the shell bumped to v52', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v51 -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
