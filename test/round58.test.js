'use strict';

/* Round 58 (Daniel, Dec 21, 2026): two fixes.
   (1) "All paid carries into future dates when it shouldn't."
   buildNeedsPaying used to scan only through real today,
   wherever the dot stood — so on a future standing day the
   panel still claimed "All paid ✓" while pay-it-myself dues
   landing between tomorrow and the standing day were unpaid,
   and once the dot stood past them they were in no section
   at all. The scan now runs through the LATER of real today
   and the standing day: today/past behaviour is untouched,
   and on a future day "All paid" is claimed only when
   everything through that day really is paid. The badge,
   the pay prompt and the wow face keep their own rules —
   pinned unchanged below. (Paid marks were audited too:
   they are keyed bill + landing date on every read and
   write path — no leak by bill alone; the bug was the
   panel's as-of window, not the marks.)
   (2) "The splash screen has a subtle background that
   should be removed." The dot stage wore a subtle gradient
   (linear-gradient(#fbfdff, #eef4fb)) behind the swirl-in —
   a faint backdrop that didn't match the flat app
   background around it. The stage now takes var(--bg), so
   the splash drop paints directly over the plain app
   background (pixel-verified in the E2E captures:
   backdrop (246,248,251) == body background, phone and
   desktop).
   Behavioural fixtures live in
   ~/workspace/mycash-e2e/round58-e2e.js (future-day panel
   states) and round58-capture.js (splash before/after).
   The shell is at v52 (bumped per the standing rule). */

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

/* ---------------- Fix 1: the panel's as-of window ---------------- */

test('round58: Needs paying scans through the later of today and the standing day', async () => {
  const js = await served('/js/app.js');
  const body = fnBody(js, 'buildNeedsPaying');
  assert.ok(body.includes('const t = Math.max(todayIdx(), dotIdx);'),
    'the scan ends at the standing day when the dot stands in the future');
  assert.ok(!body.includes('const t = todayIdx();'),
    'the today-only anchor that carried "All paid" into the future is gone');
  assert.ok(body.includes('for (let i = 0; i <= t && i < projRows.length; i++)'),
    'the walk still starts at the road\'s first day — overdue dues of any age stay listed');
  assert.ok(body.includes('All paid carries into future dates'),
    'the round-58 reasoning rides with the code');
});

test('round58: the badge, pay prompt and wow face keep their own rules', async () => {
  const js = await served('/js/app.js');
  const badge = fnBody(js, 'badgeDueNow');
  assert.ok(badge.includes('const t = todayIdx();'), 'the badge still answers for real today only');
  const cands = fnBody(js, 'payCandidates');
  assert.ok(cands.includes('const t = todayIdx();'), 'the pay prompt still scans through real today only');
  assert.ok(!cands.includes('Math.max'), 'the pay prompt did not grow the panel\'s future reach');
  const wow = fnBody(js, 'wowDueFrom');
  assert.ok(wow.includes('projRows[idx].due'), 'the wow face still reads only the standing day itself');
  assert.ok(!wow.includes('Math.max'), 'the wow face did not grow a window either');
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
  assert.ok(stage.includes('splash screen has a subtle background') || stage.includes('Round 58'),
    'the round-58 reasoning rides with the CSS');
});

/* ---------------- the shell ---------------- */

test('round58: the shell bumped to v52', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v52';"), 'SHELL_VERSION bumped v51 -> v52 (round 58)');
});
