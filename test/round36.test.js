'use strict';

/* Round 36: the "!" badge means "act today" (Daniel: "make the !
   only show if something is due TODAY, not tomorrow"). Pins:
     - syncWowBadge reads badgeDueNow(), not the 7-day wow window;
     - badgeDueNow scans the road from its first day THROUGH today
       (today + any overdue age), never past today;
     - it still requires pay-it-myself, unskipped, unpaid;
     - the wow FACE kept wowDueFrom's 7-day window in this round —
       round 46 later revoked it (see round46.test.js); the pin
       below now guards the narrowed rule;
     - Needs paying reaches any overdue age, so the badge's tap
       guidance always has a row to land on;
     - the pay prompt kept its own wider window in this round —
       round 40 later aligned it to the badge's rule (see
       round40.test.js); the pin below now guards that alignment;
     - the badge's aria-label no longer says "coming due";
     - the shell is at v31 (bumped per the standing rule). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round36-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round36', 'test', 'hash', 'secret'].join('-');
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

test('round36: the badge answers to badgeDueNow, not the wow window', async () => {
  const js = await served('/js/app.js');
  const sync = fnBody(js, 'syncWowBadge');
  assert.ok(sync.includes('badgeDueNow()'), 'the badge syncs off the today-or-overdue test');
  assert.ok(!sync.includes('wowDueFrom'), 'the badge no longer reads the 7-day window');
});

test('round36: badgeDueNow scans through today and never past it', async () => {
  const js = await served('/js/app.js');
  const body = fnBody(js, 'badgeDueNow');
  assert.ok(body.includes('const t = todayIdx();'), 'it anchors on the real today');
  assert.ok(body.includes('for (let i = 0; i <= t; i++)'), 'from the road\'s first day through today — any overdue age, nothing future');
  assert.ok(
    body.includes("item.paySelf && item.kind === 'bill' && !item.skipped && !item.paid"),
    'still pay-it-myself only, skips honored, marked-paid puts it out',
  );
});

test('round36->46: the wow face judges the standing day only', async () => {
  const js = await served('/js/app.js');
  const expr = fnBody(js, 'updateDotExpr');
  assert.ok(expr.includes('wowDueFrom(dotIdx)'), 'the face still reads the standing-day test');
  const wow = fnBody(js, 'wowDueFrom');
  assert.ok(!wow.includes('idx + 6'), 'round 46 revoked the 7-day window');
  assert.ok(wow.includes('projRows[idx].due'), 'the face reads only the day under the dot');
});

test('round36: Needs paying reaches any overdue age', async () => {
  const js = await served('/js/app.js');
  const needs = fnBody(js, 'buildNeedsPaying');
  assert.ok(needs.includes('for (let i = 0; i <= t'), 'the list walks from the road\'s first day');
  assert.ok(!needs.includes('t - 3'), 'the old three-days-late drop-off is gone');
});

test('round36->40: the pay prompt window was aligned to the badge in round 40', async () => {
  const js = await served('/js/app.js');
  const cands = fnBody(js, 'payCandidates');
  assert.ok(cands.includes('for (let i = 0; i <= t; i++)'), 'the prompt scans the same road stretch as the badge');
  assert.ok(!cands.includes('t + 6') && !cands.includes('t - 3'), 'the round-29 window (3 overdue through 6 ahead) is gone');
});

test('round36: the badge label says needs paying, not coming due', async () => {
  const html = await served('/app');
  assert.ok(html.includes('A bill you pay yourself needs paying — tap to see what to do'), 'the label matches the new rule');
  assert.ok(!html.includes('is coming due — tap to see what to do'), 'the old coming-due wording is gone');
});

test('round36: the shell bumped to v31 (pin moved forward by round 37)', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v30 -> v31 (round 36) -> v32 (round 37) -> v33 (round 38) -> v34 (round 39) -> v35 (round 40) -> v36 (round 41) -> v37 (round 42) -> v38 (round 43) -> v39 (round 44) -> v40 (round 45) -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
