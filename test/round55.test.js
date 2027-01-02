'use strict';

/* Round 55 (Daniel, Dec 18, 2026): "Can you make them
   collapsable but default to open? I like it though" —
   about round 54's On this day section — and then: "Do
   the same for coming up." Both sections' headings become
   collapse toggles on the round-49 pattern: real buttons
   (44px row, chevron, aria-expanded kept honest) carrying
   their row counts — "On this day (5)", "On Sun, Dec 27
   (8)", "Coming up (6)", "Coming up after Sun, Dec 27
   (6)" (the capped count for Coming up). The default is
   the OPPOSITE of round 49's all-paid section: OPEN. A
   fresh standing day and a reopened panel always find
   both sections unfolded; a manual fold persists only
   across rebuilds of the same standing day in the same
   panel session, and the state is stored nowhere.
   Round 49's All paid behavior is untouched: still
   collapsible, still defaulting to collapsed.
   Pins:
     - both headings are real buttons with the toggle
       classes and aria-expanded starting true, wired to
       their toggles; Coming up gains a #dpComing wrapper
       so its rows can fold;
     - both states start true; the builds ride them (the
       collapsed class, the counted titles, the aria);
     - the toggles flip class + aria in place, no rebuild;
     - the resets live where the fresh entries happen (the
       round-55 standing-day key in refreshDotPanel,
       closeDotPanel);
     - nothing persists the two states;
     - the CSS carries the look: stripped chrome, 44px
       rows, turning chevrons, folded lists;
     - the shell is at v49 (bumped per the standing rule).
   The behavioural fixtures (expanded defaults on today /
   future / past days, tap to fold and unfold, counts
   matching the rows, reset on day change and on panel
   reopen) are pinned in
   ~/workspace/mycash-e2e/round55-e2e.js. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round55-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round55', 'test', 'secret'].join('-');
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

function block(src, from, to) {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `${from} exists`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `${to} follows ${from}`);
  return src.slice(a, b);
}

/* ---------------- the headings are real toggle buttons ---------------- */

test('round55: both headings are buttons, armed and starting expanded', async () => {
  const html = await served('/app');
  assert.ok(html.includes('<button type="button" class="dp-title dp-day-toggle" id="dpDayTitle" aria-expanded="true">On this day</button>'),
    'the On this day heading is a real button, aria-expanded true from the start — default OPEN');
  assert.ok(html.includes('<button type="button" class="dp-title dp-coming-toggle" id="dpComingTitle" aria-expanded="true">Coming up</button>'),
    'the Coming up heading is a real button, aria-expanded true from the start — default OPEN');
  const day = html.indexOf('id="dpDay"', html.indexOf('id="dotPanelBottom"'));
  const coming = html.indexOf('id="dpComing"', day);
  const bills = html.indexOf('id="dpBills"', coming);
  assert.ok(coming > day && bills > coming, 'Coming up gains its #dpComing wrapper after On this day, holding title and rows');
  const js = await served('/js/app.js');
  assert.ok(js.includes("$('dpDayTitle').addEventListener('click', toggleOnThisDay);"),
    'the On this day heading is wired to its toggle');
  assert.ok(js.includes("$('dpComingTitle').addEventListener('click', toggleComingUp);"),
    'the Coming up heading is wired to its toggle');
});

/* ---------------- On this day: state, build, toggle ---------------- */

test('round55: On this day starts open and its build rides the state', async () => {
  const js = await served('/js/app.js');
  assert.ok(js.includes('let dpDayExpanded = true;'), 'the state starts true — default OPEN');
  const body = block(js, 'function buildOnThisDay(', '/* Round 55: the On this day heading is the section\'s');
  assert.ok(body.includes("block.classList.toggle('collapsed', !dpDayExpanded);"),
    'the collapsed class rides the state on every build');
  assert.ok(body.includes("const base = dotIdx === todayIdx() ? 'On this day' : `On ${shortDay(row.date)}`;"),
    'the round-54 title wording survives as the base');
  assert.ok(body.includes('title.textContent = `${base} (${n})`;'),
    'the heading carries the day\'s count');
  assert.ok(body.includes("title.setAttribute('aria-expanded', String(dpDayExpanded));"),
    'aria-expanded is rewritten on every build, kept honest');
});

test('round55: the On this day toggle flips class + aria in place', async () => {
  const js = await served('/js/app.js');
  const tgl = block(js, 'function toggleOnThisDay(', '/** "Needs paying"');
  assert.ok(tgl.includes('dpDayExpanded = !dpDayExpanded;'), 'the flip is state, not a rebuild');
  assert.ok(tgl.includes("$('dpDay').classList.toggle('collapsed', !dpDayExpanded);"), 'the class follows the flip');
  assert.ok(tgl.includes("$('dpDayTitle').setAttribute('aria-expanded', String(dpDayExpanded));"),
    'aria-expanded follows the flip');
  assert.ok(!tgl.includes('buildOnThisDay('), 'no rebuild — the rows keep their exact selves');
});

/* ---------------- Coming up: state, build, toggle ---------------- */

test('round55: Coming up starts open and its build rides the state, count capped', async () => {
  const js = await served('/js/app.js');
  assert.ok(js.includes('let dpComingExpanded = true;'), 'the state starts true — default OPEN');
  const body = block(js, 'function buildPanelBills(', '/* Round 55: the Coming up heading is its collapse toggle,');
  assert.ok(body.includes("const base = dotIdx === t ? 'Coming up' : `Coming up after ${shortDay(projRows[dotIdx].date)}`;"),
    'the round-54 title wording survives as the base');
  assert.ok(body.includes('title.textContent = `${base} (${n})`;'),
    'the heading carries the count of rows actually shown');
  assert.ok(body.includes("title.setAttribute('aria-expanded', String(dpComingExpanded));"),
    'aria-expanded is rewritten on every build, kept honest');
  assert.ok(body.includes("comingBlock.classList.toggle('collapsed', !dpComingExpanded);"),
    'the collapsed class rides the state on the #dpComing wrapper');
});

test('round55: the Coming up toggle flips class + aria in place', async () => {
  const js = await served('/js/app.js');
  const tgl = block(js, 'function toggleComingUp(', '/** "On this day"');
  assert.ok(tgl.includes('dpComingExpanded = !dpComingExpanded;'), 'the flip is state, not a rebuild');
  assert.ok(tgl.includes("$('dpComing').classList.toggle('collapsed', !dpComingExpanded);"), 'the class follows the flip');
  assert.ok(tgl.includes("$('dpComingTitle').setAttribute('aria-expanded', String(dpComingExpanded));"),
    'aria-expanded follows the flip');
  assert.ok(!tgl.includes('buildPanelBills('), 'no rebuild — the rows keep their exact selves');
});

/* ---------------- the resets ---------------- */

test('round55: fresh entries reset both sections to OPEN — standing day and panel close', async () => {
  const js = await served('/js/app.js');
  const refresh = block(js, 'function refreshDotPanel(', 'function openDotPanel(');
  assert.ok(refresh.includes('if (dayKey !== dpDayKey) { dpDayKey = dayKey; dpDayExpanded = true; dpComingExpanded = true; }'),
    'a change of standing day returns both sections to open');
  assert.ok(refresh.includes('if (dayKey !== dpNeedsDayKey) { dpNeedsDayKey = dayKey; dpNeedsExpanded = false; }'),
    'the round-49 reset line stands untouched beside it');
  const close = block(js, 'function closeDotPanel(', 'function dotOptAdd(');
  assert.ok(close.includes('dpDayExpanded = true;'), 'closing the panel resets On this day — a reopen finds it open');
  assert.ok(close.includes('dpComingExpanded = true;'), 'closing the panel resets Coming up — a reopen finds it open');
});

/* ---------------- nothing is persisted ---------------- */

test('round55: the fold states live in memory only — nothing stores them', async () => {
  const js = await served('/js/app.js');
  assert.ok(!/localStorage[^;\n]*(dpDayExpanded|dpComingExpanded)/.test(js),
    'no localStorage write carries either state');
  assert.ok(!/sessionStorage[^;\n]*(dpDayExpanded|dpComingExpanded)/.test(js),
    'no sessionStorage write carries either state');
  const saves = js.split('\n').filter((l) => /(dpDayExpanded|dpComingExpanded)/.test(l) && /(fetch\(|method:\s*'PUT'|method:\s*'POST')/.test(l));
  assert.deepEqual(saves, [], 'no save call carries either state — a fold is never sent anywhere');
});

/* ---------------- round 49 stands untouched ---------------- */

test('round55: the All paid section keeps its own default — collapsed', async () => {
  const js = await served('/js/app.js');
  assert.ok(js.includes('let dpNeedsExpanded = false;'), 'the round-49 state still starts false');
  const needs = block(js, 'function buildNeedsPaying(', '/* Round 49: the all-paid heading is the collapse toggle.');
  assert.ok(needs.includes("block.classList.toggle('collapsed', allPaid && !dpNeedsExpanded);"),
    'the all-paid collapse still rides its own state, exactly as round 49 left it');
});

/* ---------------- the CSS ---------------- */

test('round55: the CSS — stripped chrome, 44px rows, turning chevrons, folded lists', async () => {
  const css = await served('/css/style.css');
  const tgl = block(css, '.dp-day-toggle,', '/* "+ Add one-time"');
  assert.ok(tgl.includes('min-height: 44px'), 'the toggle rows are full 44px touch targets');
  assert.ok(tgl.includes('background: none; border: none; padding: 0;'),
    'the UA button chrome is stripped so the headings render as the titles they replace');
  assert.ok(tgl.includes('cursor: pointer'), 'the toggles show they are tappable');
  assert.ok(tgl.includes("content: '▾';"), 'the chevron points down when folded — the round-49 convention');
  assert.ok(tgl.includes('#dpDay:not(.collapsed) .dp-day-toggle::after,'), 'the On this day chevron keys off its open state');
  assert.ok(tgl.includes('#dpComing:not(.collapsed) .dp-coming-toggle::after { transform: rotate(180deg); }'),
    'both chevrons turn over when their section is open');
  assert.ok(tgl.includes('#dpDay.collapsed #dpDayList { display: none; }'),
    'a folded On this day leaves only its heading row');
  assert.ok(tgl.includes('#dpComing.collapsed #dpBills { display: none; }'),
    'a folded Coming up leaves only its heading row');
});

test('round55: the shell bumped to v49', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v48 -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
