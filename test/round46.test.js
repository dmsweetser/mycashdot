'use strict';

/* Round 46: the surprise face answers to the standing day
   (Daniel, Dec 18, 2026: "I want the surprise face to go away
   if all the bills are paid that are due today"). Round 22 gave
   wowDueFrom a 7-day window from the standing day, so after
   Daniel paid everything due today the dot still looked
   surprised about a bill due later in the week. The window is
   revoked. Pins:
     - wowDueFrom reads ONLY the standing day's own due list —
       no idx + 6, no scan of neighbouring days;
     - the qualifying set is unchanged: pay-it-myself, bill,
       unskipped, unpaid (a paid-marked occurrence never counts);
     - precedence is unchanged: glide faces take over mid-glide,
       at rest wow still beats worried, worried is the fallback
       under the warning line;
     - the badge/prompt rule is untouched (badgeDueNow still
       scans first-day-through-today, so an overdue bill lights
       the badge without wowing the face — the face is
       per-standing-day, the badge is per-real-today);
     - the shell is at v47 (bumped per the standing rule).
   The five behavioural cases (due-in-3-days silent, due-today
   wows, paying clears it in place, standing on the due day
   wows, overdue does not wow) are pinned in
   ~/workspace/mycash-e2e/round46-e2e.js. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round46-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round46', 'test', 'hash', 'secret'].join('-');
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

test('round46: wowDueFrom reads only the standing day', async () => {
  const js = await served('/js/app.js');
  const wow = fnBody(js, 'wowDueFrom');
  assert.ok(wow.includes('projRows[idx].due'), 'it reads the standing day\'s own due list');
  assert.ok(!wow.includes('idx + 6'), 'the 7-day window is gone');
  assert.ok(!wow.includes('idx +'), 'no neighbouring-day arithmetic survives');
  assert.ok(!/for \(let i = idx/.test(wow), 'no forward scan from the standing day');
});

test('round46: the wow qualifying set is unchanged', async () => {
  const js = await served('/js/app.js');
  const wow = fnBody(js, 'wowDueFrom');
  assert.ok(
    wow.includes("item.paySelf && item.kind === 'bill' && !item.skipped && !item.paid"),
    'still pay-it-myself only, skips honored, marked-paid puts it out',
  );
});

test('round46: precedence unchanged — glide, then wow, then worried', async () => {
  const js = await served('/js/app.js');
  const expr = fnBody(js, 'updateDotExpr');
  const glideAt = expr.indexOf('dotGlide');
  const wowAt = expr.indexOf("expr = 'wow'");
  const worriedAt = expr.indexOf("expr = 'worried'");
  assert.ok(glideAt >= 0 && wowAt > glideAt, 'glide faces still take over first');
  assert.ok(worriedAt > wowAt, 'wow still beats worried at rest');
  assert.ok(expr.includes('wowDueFrom(dotIdx)'), 'the face syncs off the standing day');
});

test('round46: the badge rule is untouched — overdue still lights it', async () => {
  const js = await served('/js/app.js');
  const badge = fnBody(js, 'badgeDueNow');
  assert.ok(badge.includes('for (let i = 0; i <= t; i++)'), 'the badge still scans first day through today (overdue included)');
  assert.ok(fnBody(js, 'syncWowBadge').includes('badgeDueNow()'), 'the badge still syncs off badgeDueNow');
});

test('round46: the shell bumped to v47', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v40 -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
