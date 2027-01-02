'use strict';

/* Round 45 — two dot-panel defects from Daniel's phone screenshot
   (Dec 18, 2026, 07:25 EST):
     1. A paid row wore TWO paid markers: the small "paid ✓" pill
        AND the full "Paid ✓" button stacked under it (his Revolut
        row). Fix: a paid row shows exactly ONE paid indicator —
        the button (it is the tap-to-undo control); the pill
        survives only where no button can render (a look-only
        buddy's rows carry no buttons). The "! you pay this one"
        tag stays unpaid-only.
     2. Coming up and Needs paying listed the same items: an
        occurrence in Needs paying (pay-it-myself, due today or
        overdue) also appeared in Coming up, which starts from
        today at rest — crowding real upcoming items out of its
        6 slots. Fix: Needs paying records each occurrence it
        lists (bill + landing date) in needsOccKeys; Coming up
        skips any occurrence in that set and backfills with the
        next items. Paid needs items stay out of Coming up too.
   Reproduced and verified in round45-e2e.js (before: pill+button
   both present, 3 occurrences in both lists, backfill starved;
   after: one indicator, zero overlap, 6 distinct rows).
   These pins guard the structure; the shell bumped to v40. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');

function fnBody(name) {
  const start = js.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  return js.slice(start, js.indexOf('\n}\n', start));
}

test('round45: a paid row renders the "paid ✓" pill ONLY when no button can render', () => {
  const body = fnBody('buildN7Row');
  assert.ok(body.includes('const canToggle = !householdReadOnly() && !!item.billId;'),
    'the row decides once whether a paid button can render');
  assert.ok(/if \(item\.paid\) \{\s*if \(!canToggle\) \{/.test(body),
    'the pill is created inside the paid branch, guarded by !canToggle');
  const pillAt = body.indexOf("tag.className = 'n7-tag n7-paid';");
  const guardAt = body.indexOf('if (!canToggle) {');
  assert.ok(guardAt >= 0 && pillAt > guardAt, 'the pill creation sits under the no-button guard');
  assert.ok(body.includes('if (canToggle) {'), 'the button itself renders under canToggle');
});

test('round45: the paid button keeps its "Paid ✓" undo state and unpaid rows keep their tag', () => {
  const body = fnBody('buildN7Row');
  assert.ok(body.includes("paidBtn.textContent = item.paid ? 'Paid ✓' : 'Mark as paid';"),
    'one button, two states — paid is the undo');
  assert.ok(body.includes("tag.textContent = '! you pay this one';"),
    'the "! you pay this one" tag still exists for unpaid rows');
});

test('round45: Needs paying records every occurrence it lists', () => {
  assert.ok(js.includes('let needsOccKeys = new Set();'), 'the shared occurrence set exists');
  const needs = fnBody('buildNeedsPaying');
  assert.ok(needs.includes('needsOccKeys = new Set();'), 'the set is rebuilt with the list');
  assert.ok(needs.includes('needsOccKeys.add(`${item.billId}|${projRows[i].date}`);'),
    'each listed occurrence is recorded by bill + landing date');
});

test('round45: Coming up excludes Needs paying occurrences and backfills', () => {
  const panel = fnBody('buildPanelBills');
  assert.ok(panel.includes('buildNeedsPaying();'), 'Needs paying is built first, so the set is fresh');
  assert.ok(panel.includes('if (item.billId && needsOccKeys.has(`${item.billId}|${projRows[i].date}`)) continue;'),
    'a Needs paying occurrence is skipped, never repeated');
  const skipAt = panel.indexOf('needsOccKeys.has');
  const appendAt = panel.indexOf('wrap.appendChild(buildN7Row(projRows[i], item));');
  assert.ok(skipAt >= 0 && appendAt > skipAt, 'the skip runs before the row is appended (slots backfill)');
});

test('round45: shell bumped to v40', () => {
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v39 -> v40 (round 45) -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
