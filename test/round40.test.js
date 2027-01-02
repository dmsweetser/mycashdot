'use strict';

/* Round 40: the pay prompt answers to the badge's rule (Daniel's
   phone screenshot, Dec 17, 2026: the prompt naming Agape
   Counseling, due TOMORROW — "I still see alerts for tomorrow").
   Round 29 gave the prompt its own window (3 days overdue through
   6 ahead); round 36 narrowed only the badge to due-today-or-
   overdue; round 39 narrowed the pushes. The prompt was the last
   surface still alerting on tomorrow. Pins:
     - payCandidates scans the road from its first day THROUGH
       today — the same stretch badgeDueNow scans — and never
       past today (no t + 6, no t - 3 window arithmetic);
     - both read the same qualifying set: pay-it-myself, bill,
       unskipped, unpaid (the prompt additionally requires the
       billId its Mark as paid button acts on — bill items always
       carry one), so prompt visible <=> badge lit, same count;
     - the prompt's wording is unchanged ("You pay this one
       yourself: ... due today / was due ...", "+ N more to pay");
     - the wow FACE kept its 7-day window in this round — round 46
       later revoked it at Daniel's word (see round46.test.js);
     - the shell is at v40 (bumped per the standing rule). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round40-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round40', 'test', 'hash', 'secret'].join('-');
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

test('round40: the prompt scans the same stretch of road as the badge', async () => {
  const js = await served('/js/app.js');
  const badge = fnBody(js, 'badgeDueNow');
  const cands = fnBody(js, 'payCandidates');
  assert.ok(badge.includes('for (let i = 0; i <= t; i++)'), 'the badge scans first day through today');
  assert.ok(cands.includes('for (let i = 0; i <= t; i++)'), 'the prompt scans first day through today — the same stretch');
  assert.ok(!cands.includes('t + 6'), 'the prompt no longer reaches ahead of today');
  assert.ok(!cands.includes('t - 3'), 'the prompt no longer trims old overdue bills');
  assert.ok(cands.includes('const t = todayIdx();') && cands.includes('if (t < 0) return [];'), 'the prompt anchors on the real today, like the badge');
});

test('round40: prompt and badge qualify the same set', async () => {
  const js = await served('/js/app.js');
  const pred = "item.paySelf && item.kind === 'bill' && !item.skipped && !item.paid";
  assert.ok(fnBody(js, 'badgeDueNow').includes(pred), 'the badge set: pay-it-myself, unskipped, unpaid');
  assert.ok(fnBody(js, 'payCandidates').includes(`${pred} && item.billId`), 'the prompt set: the same, plus the billId its button pays');
});

test('round40: the prompt wording is unchanged', async () => {
  const js = await served('/js/app.js');
  assert.ok(js.includes('You pay this one yourself: '), 'the plain words stay');
  assert.ok(js.includes("date === today ? 'due today'"), 'due-today wording stays');
  assert.ok(js.includes('`was due ${shortDay(date)}`'), 'overdue wording stays');
  assert.ok(js.includes('more to pay'), 'the count of the rest stays');
});

test('round40->46: the wow face judges the standing day only', async () => {
  const js = await served('/js/app.js');
  const wow = fnBody(js, 'wowDueFrom');
  assert.ok(!wow.includes('idx + 6'), 'round 46 revoked the 7-day window');
  assert.ok(wow.includes('projRows[idx].due'), 'the face reads only the day under the dot');
  assert.ok(fnBody(js, 'updateDotExpr').includes('wowDueFrom(dotIdx)'), 'the face still syncs off the standing-day test');
});

test('round40: the shell bumped to v40', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v34 -> v35 (round 40) -> v36 (round 41) -> v37 (round 42) -> v38 (round 43) -> v39 (round 44) -> v40 (round 45) -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
