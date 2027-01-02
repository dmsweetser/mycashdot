'use strict';

/* Round 54 — "On this day" (Daniel, Dec 18, 2026): one-time
   entries for a day were folded into Coming up, whose 6-item
   cap (and the scroll) cut them off — he asked for the day's
   bills and one-time entries together in their own section.
     - A new #dpDay section sits in the dot panel between Needs
       paying and Coming up, inside the shared .dp-scroll.
     - It lists EVERY item landing on the standing day — bill
       occurrences as the engine lands them and one-time entries
       dated that day — in projection order, with NO cap.
     - Title: "On this day" standing on today; "On <day>" for
       any other day. The section renders ONLY when the day has
       an item after the round-45 dedup (a Needs paying
       occurrence never repeats here).
     - Coming up now starts strictly AFTER the standing day,
       keeps its 6 cap, its Needs-paying skip and backfill, and
       titles itself "Coming up after <day>" off today.
   Behavior verified in the round-54 Playwright pass (standing
   day with bills + one-timers in full, empty day with no
   section, no Needs-paying overlap, Coming up after the day);
   these pins guard the structure. The shell bumped to v48. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');

function fnBody(name) {
  const start = js.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  return js.slice(start, js.indexOf('\n}\n', start));
}

test('round54: the On this day section lives between Needs paying and Coming up, in the scroll region', () => {
  const card = html.indexOf('id="dotPanelBottom"');
  const wrap = html.indexOf('class="dp-scroll"', card);
  const needs = html.indexOf('id="dpNeeds"', card);
  const day = html.indexOf('id="dpDay"', card);
  const coming = html.indexOf('id="dpComingTitle"', card);
  assert.ok(day > needs && day < coming, 'On this day sits between Needs paying and Coming up');
  assert.ok(wrap > card && needs > wrap, 'the section lives inside .dp-scroll with the others');
  assert.ok(html.includes('<div id="dpDay" class="hidden">'), 'the section starts hidden — it renders only when the day has items');
  assert.ok(html.includes('id="dpDayTitle"'), 'the section title is addressable');
  assert.ok(html.includes('id="dpDayList"'), 'the section list is addressable');
});

test('round54: On this day lists the standing day in full — no cap', () => {
  const body = fnBody('buildOnThisDay');
  assert.ok(body.includes('const row = projRows[dotIdx];'), 'it reads the standing day\'s row');
  assert.ok(body.includes('for (const item of row.due || []) {'), 'it walks the day\'s whole due list');
  assert.ok(!body.includes('< 6') && !body.includes('>= 6') && !body.includes('slice('),
    'no cap, no slice — the full day, however many items');
  assert.ok(body.includes('list.appendChild(buildN7Row(row, item));'),
    'rows are the panel\'s ordinary rows — same tags, paid markers and editors');
});

test('round54: On this day never repeats a Needs paying occurrence', () => {
  const body = fnBody('buildOnThisDay');
  assert.ok(body.includes('if (item.billId && needsOccKeys.has(`${item.billId}|${row.date}`)) continue;'),
    'a Needs paying occurrence is skipped, exactly like Coming up');
  const panel = fnBody('buildPanelBills');
  const needsAt = panel.indexOf('buildNeedsPaying();');
  const dayAt = panel.indexOf('buildOnThisDay();');
  assert.ok(needsAt >= 0 && dayAt > needsAt, 'Needs paying builds first, so the shared set is fresh');
});

test('round54: the section shows only when the day has something, and names the day', () => {
  const body = fnBody('buildOnThisDay');
  assert.ok(body.includes("block.classList.toggle('hidden', n === 0);"),
    'no items after dedup, no section — no placeholder');
  assert.ok(body.includes("dotIdx === todayIdx() ? 'On this day' : `On ${shortDay(row.date)}`"),
    '"On this day" on today, "On <day>" anywhere else');
});

test('round54: Coming up starts after the standing day, keeps its cap and backfill', () => {
  const panel = fnBody('buildPanelBills');
  assert.ok(panel.includes('const from = dotIdx + 1;'), 'Coming up begins the day AFTER the standing day');
  assert.ok(panel.includes("dotIdx === t ? 'Coming up' : `Coming up after ${shortDay(projRows[dotIdx].date)}`"),
    '"Coming up" on today, "Coming up after <day>" anywhere else');
  assert.ok(panel.includes('for (let i = from; i < projRows.length && n < 6; i++) {'),
    'the 6-item cap survives');
  assert.ok(panel.includes('if (item.billId && needsOccKeys.has(`${item.billId}|${projRows[i].date}`)) continue;'),
    'the Needs paying skip (and its backfill) survives');
});

test('round54: the section gets the panel\'s section spacing', () => {
  assert.ok(css.includes('#dpDay { margin-bottom: 10px; }'), 'same breathing room as Needs paying');
});

test('round54: shell bumped to v48', () => {
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v47 -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
