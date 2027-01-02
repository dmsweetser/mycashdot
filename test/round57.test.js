'use strict';

/* Round 57 (Daniel, Dec 20, 2026) — two requests.

   Part 1: "Can you let me type to filter bills and stuff by
   any text? Sort of a global search, or maybe with a selector
   dropdown?" Each list view — Bills & income and One-time
   entries — gets its own type-to-filter field at the top of
   the list (the two fields ARE the scope choice; no dropdown
   was needed). Typing narrows the list live. The rule: the
   typed words, lower-cased with $ and commas stripped, must
   appear in the card's own words (a bill's name and category;
   an entry's what-it-was and date) or in its amount, offered
   both ways it is written ("64.7" and "64.70"). While a
   filter is on, a count line says "N of M bills" / "N of M
   entries", an X in the field clears it, and a fruitless
   filter says "Nothing matches '…'.". Pins:
     - both views carry the field, the clear X (44px), and
       the count line; the bills view also carries the
       nothing-matches line;
     - the matching rule strips $/commas, lower-cases, and
       offers the amount in both written forms;
     - bills filtering HIDES cards (never rebuilds), so an
       edit and its save timer survive it — and a bill save
       under a filter re-runs the filter, so a card whose new
       words stop matching steps out of the view;
     - the archived section answers to the same words: its
       heading counts what the filter leaves standing, and
       the section steps aside when nothing in it matches;
     - one-time filtering looks through EVERY entry (the
       at-rest 25-entry window opens all the way), and an
       entry save under a filter removes a card that stops
       matching;
     - the filter texts live in two plain variables — never
       persisted (no localStorage, no URL), each view its own;
     - the CSS keeps the lists capped exactly as rounds
       37/39 left them — the field is view chrome inside the
       same flex cap.

   Part 2: "let me click away from the dot to close out the
   dot menu." Round 48 made the X (and Escape) the only ways
   out; Daniel now adds the tap-away: a TAP on the stage —
   a press that never travelled past the pan slop — released
   while the panel is open closes it, through closeDotPanel
   itself (so the round-56 verse-bar return and canvas refit
   ride along). A DRAG never closes it (round 48's rule
   stands for pans), presses on the panel cards, on controls
   and on the pay prompt never reach the tap-away, a tap on
   the dot itself still only opens (never toggles shut), and
   a cancelled press is not a tap-away. Pins:
     - the stage release carries the gated close, judged off
       the pan flag;
     - the pan branch itself never closes;
     - the pointerdown guards (panel cards, controls, pay
       prompt) stand before any press is tracked;
     - the dot's own gesture block still contains no close;
     - the X and Escape closes are untouched.
   The behavioural fixtures (filter narrowing + counts +
   clear, edit-while-filtered, archived filtering, tap-away
   vs drag vs panel tap, verse return) are pinned in
   ~/workspace/mycash-e2e/round57-e2e.js.
   The shell is at v51 (bumped per the standing rule). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round57-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round57', 'test', 'secret'].join('-');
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

/* ---------------- Part 1: the fields ---------------- */

test('round57: both list views carry a filter field, a clear X, and a count line', async () => {
  const html = await served('/app');
  const bills = block(html, 'id="viewBills"', 'id="viewAddBill"');
  assert.ok(bills.includes('id="billFilter"'), 'the bills view has its filter field');
  assert.ok(bills.includes('placeholder="Type to filter…"'), 'the bills field speaks plainly');
  assert.ok(bills.includes('id="billFilterClear"'), 'the bills field has its clear X');
  assert.ok(bills.includes('id="billFilterCount"'), 'the bills view has its count line');
  assert.ok(bills.includes('id="billFilterEmpty"'), 'the bills view has its nothing-matches line');
  assert.ok(bills.indexOf('id="billFilter"') < bills.indexOf('id="billsList"'),
    'the bills field stands above the list it filters');
  const adhoc = block(html, 'id="viewAdhoc"', 'id="viewAddAdhoc"');
  assert.ok(adhoc.includes('id="adhocFilter"'), 'the entries view has its filter field');
  assert.ok(adhoc.includes('placeholder="Type to filter…"'), 'the entries field speaks plainly');
  assert.ok(adhoc.includes('id="adhocFilterClear"'), 'the entries field has its clear X');
  assert.ok(adhoc.includes('id="adhocFilterCount"'), 'the entries view has its count line');
  assert.ok(adhoc.indexOf('id="adhocFilter"') < adhoc.indexOf('id="adhocList"'),
    'the entries field stands above the list it filters');
});

test('round57: the clear X is a full 44px target riding at the field end', async () => {
  const css = await served('/css/style.css');
  const x = block(css, '.filter-clear {', '}');
  assert.ok(x.includes('width: 44px; height: 44px'), 'the X is a 44px touch target');
  assert.ok(x.includes('position: absolute'), 'the X rides inside the field wrap');
  const wrap = block(css, '.filter-wrap input {', '}');
  assert.ok(wrap.includes('min-height: 44px'), 'the field itself is at least 44px tall');
  assert.ok(wrap.includes('padding-right: 48px'), 'typed words never run under the X');
});

test('round57: the list caps are untouched — the field is chrome inside the same flex cap', async () => {
  const css = await served('/css/style.css');
  assert.ok(css.includes('#viewBills, #viewAdhoc {'), 'both list views still share the bounded rule (round 37)');
  assert.ok(css.includes('max-height: calc(100dvh - 168px);'), 'the desktop cap is unchanged');
  assert.ok(css.includes('#viewBills .card-list, #viewAdhoc .card-list {'), 'the card lists are still the scroll regions');
});

/* ---------------- Part 1: the matching rule ---------------- */

test('round57: the matching rule strips $ and commas, lower-cases, and offers both amount forms', async () => {
  const js = await served('/js/app.js');
  const rule = block(js, 'function filterQuery(', 'function billFilterHay(');
  assert.ok(rule.includes("replace(/[$,]/g, '')"), 'the query loses its $ and commas before comparing');
  assert.ok(rule.includes('.toLowerCase()'), 'case never matters');
  assert.ok(rule.includes('n.toFixed(2)'), 'the amount is offered the way it is written on the card ("64.70")');
  assert.ok(rule.includes('String(n)'), '…and the way people type it ("64.7")');
  assert.ok(js.includes("function billFilterHay(b) { return filterHaystack([b.name, b.category || ''], b.amount); }"),
    'a bill matches on its name and category');
  assert.ok(js.includes("function adhocFilterHay(a) { return filterHaystack([a.description, a.date], a.amount); }"),
    'an entry matches on what it was and its date');
});

test('round57: the filter texts are in-memory only — never stored, never in the URL', async () => {
  const js = await served('/js/app.js');
  assert.ok(js.includes("let billFilterText = '';") && js.includes("let adhocFilterText = '';"),
    'each view keeps its own filter text in a plain variable');
  const apply = block(js, 'function applyBillFilter(', "$('billFilter').addEventListener('input'");
  assert.ok(!apply.includes('localStorage') && !apply.includes('history.') && !apply.includes('location.'),
    'applying a filter persists nothing');
});

/* ---------------- Part 1: bills filtering ---------------- */

test('round57: bills filtering hides cards in place — it never rebuilds the list', async () => {
  const js = await served('/js/app.js');
  const apply = block(js, 'function applyBillFilter(', "$('billFilter').addEventListener('input'");
  assert.ok(apply.includes("querySelectorAll('.edit-card')"), 'the filter walks the standing cards');
  assert.ok(apply.includes("card.classList.toggle('hidden', !hit)"), 'a miss hides the card; a hit shows it');
  assert.ok(!apply.includes('innerHTML'), 'the list is never rebuilt by filtering — edits and save timers survive');
  assert.ok(apply.includes('`${shown} of ${total} bills`'), 'the count line says how many of how many');
  assert.ok(apply.includes("`Nothing matches '${billFilterText.trim()}'.`"), 'a fruitless filter says so in plain words');
  assert.ok(apply.includes("$('billFilterClear').classList.toggle('hidden', !q)"),
    'the clear X shows only while a filter is on');
});

test('round57: typing filters live, and the X empties the field and restores the list', async () => {
  const js = await served('/js/app.js');
  assert.ok(js.includes("$('billFilter').addEventListener('input', () => {"),
    'the bills field filters as you type — no button, no submit');
  const clear = block(js, "$('billFilterClear').addEventListener('click'", 'function renderBills()');
  assert.ok(clear.includes("$('billFilter').value = '';"), 'the X empties the field');
  assert.ok(clear.includes("billFilterText = '';"), '…and the filter state with it');
  assert.ok(clear.includes('applyBillFilter();'), '…and the full list comes back');
  assert.ok(js.includes("$('adhocFilter').addEventListener('input', () => {"),
    'the entries field filters as you type too');
  const aClear = block(js, "$('adhocFilterClear').addEventListener('click'", 'function renderAdhoc()');
  assert.ok(aClear.includes("$('adhocFilter').value = '';") && aClear.includes('renderAdhoc();'),
    'the entries X empties its field and restores its list');
});

test('round57: a bill save under a filter re-runs the filter', async () => {
  const js = await served('/js/app.js');
  const card = block(js, 'function buildBillCard(', '/* Round 44: the form');
  const saved = block(card, 'onSaved: (record) => {', '});');
  assert.ok(saved.includes('billsById.set(b.id, record);'), 'the in-place cache update (rounds 24/50) is intact');
  assert.ok(saved.includes('applyBillFilter();'),
    '…and the filter re-runs off the saved record — a card whose new words stop matching steps out');
});

test('round57: the archived section answers to the same filter', async () => {
  const js = await served('/js/app.js');
  const apply = block(js, 'function applyBillFilter(', "$('billFilter').addEventListener('input'");
  assert.ok(apply.includes("$('archivedList').querySelectorAll('.edit-card')"),
    'archived cards hide and show by the same words');
  assert.ok(apply.includes("archTotal === 0 || (!!q && archShown === 0)"),
    'the whole section steps aside when a filter leaves nothing in it');
  const paint = block(js, 'function paintArchivedToggle()', 'function renderArchived()');
  assert.ok(paint.includes('archived.filter((b) => billFilterHay(b).includes(q)).length'),
    'while a filter is on, the Archived heading counts what the filter leaves standing');
});

/* ---------------- Part 1: entries filtering ---------------- */

test('round57: entries filtering looks through every entry — the 25-entry window opens', async () => {
  const js = await served('/js/app.js');
  const render = block(js, 'function renderAdhoc()', 'function validateAdhocPayload(');
  assert.ok(render.includes('recent = all.filter((a) => adhocFilterHay(a).includes(q));'),
    'a filter keeps every match in the whole list, oldest included');
  const filtered = block(render, 'if (q) {', '} else if (adhocSort.key');
  assert.ok(!filtered.includes('slice(0, 25)'), 'no 25-entry cap applies while filtering');
  assert.ok(render.includes('`Nothing matches \'${adhocFilterText.trim()}\'.`'),
    'a fruitless entries filter says so in plain words');
  assert.ok(render.includes('`${shown} of ${adhocCache.length} entries`') === false,
    'the count is painted by paintAdhocFilter, off the cards standing in the list');
  const paint = block(js, 'function paintAdhocFilter()', "$('adhocFilter').addEventListener('input'");
  assert.ok(paint.includes("querySelectorAll('.edit-card').length"),
    'the entries count is read off the cards actually standing — it cannot disagree with the screen');
  assert.ok(paint.includes('`${shown} of ${adhocCache.length} entries`'), 'the count line says how many of how many');
});

test('round57: an entry save under a filter removes a card that stops matching', async () => {
  const js = await served('/js/app.js');
  const card = block(js, 'function buildAdhocCard(', "$('adhocForm').addEventListener('submit'");
  const saved = block(card, 'onSaved: (record) => {', '});');
  assert.ok(saved.includes('adhocById.set(a.id, record);'), 'the in-place cache update is intact');
  assert.ok(saved.includes('if (q && !adhocFilterHay(record).includes(q))'),
    'the saved record is re-checked against the live filter');
  assert.ok(saved.includes('card.remove();'), 'a card that stops matching steps out of the filtered view');
  assert.ok(saved.includes('paintAdhocFilter();'), '…and the count line follows it');
});

/* ---------------- Part 2: the tap-away ---------------- */

test('round57: the stage release carries the tap-away, gated on the pan flag', async () => {
  const js = await served('/js/app.js');
  const stage = block(js, 'function initDotDrag(', '/* ------------------------------- bills');
  assert.ok(stage.includes('const wasTap = !drag.panning;'),
    'a tap is a press that never became a pan');
  assert.ok(stage.includes('if (!cancelled && wasTap && dotPanelOpen) closeDotPanel();'),
    'a still, uncancelled release closes the open panel — through closeDotPanel, so the verse return rides along');
  assert.ok(stage.includes('dotGo(Math.round(dotPos))'),
    'the round-47 settle is untouched — the tap-away rides after it');
});

test('round57: the pan branch itself never closes the panel', async () => {
  const js = await served('/js/app.js');
  const stage = block(js, 'function initDotDrag(', '/* ------------------------------- bills');
  const move = block(stage, "stage.addEventListener('pointermove'", 'const end =');
  assert.ok(move.includes('drag.panning = true'), 'past the slop the press still becomes a pan');
  assert.ok(!move.includes('closeDotPanel'), 'a drag is never a tap-away');
});

test('round57: presses on the panel, controls, and the pay prompt never reach the tap-away', async () => {
  const js = await served('/js/app.js');
  const stage = block(js, 'function initDotDrag(', '/* ------------------------------- bills');
  const down = block(stage, "stage.addEventListener('pointerdown'", "stage.addEventListener('pointermove'");
  assert.ok(down.includes("e.target.closest('.dot-panel-card')"), 'panel taps stay the panel\'s');
  assert.ok(down.includes("e.target.closest('#payPrompt')"), 'the pay prompt\'s taps are its own');
  assert.ok(down.includes("e.target.closest('button, a, input, select, textarea')"),
    'control presses stay the control\'s business — the tap-away never eats a button');
});

test('round57: the dot itself still only opens — and the X and Escape are untouched', async () => {
  const js = await served('/js/app.js');
  const dot = block(js, 'function initDotGestures(', 'function initDotDrag(');
  assert.ok(!dot.includes('closeDotPanel'), 'a tap on the dot never closes the panel — no toggle was introduced');
  assert.ok(dot.includes('if (!dotPanelOpen) openDotPanel();'), 'a dot tap on an open panel is still a no-op');
  assert.ok(js.includes("$('dotPanelClose').addEventListener('click', closeDotPanel);"), 'the X still closes');
  assert.ok(js.includes("if (e.key === 'Escape') closeDotPanel();"), 'Escape still closes');
});

/* ---------------- the shell ---------------- */

test('round57: the shell bumped to v51', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v50 -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
