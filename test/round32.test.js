'use strict';
/* Round 32 — the button-stacking sweep (Daniel, Dec 17, 2026:
   "some buttons are oddly stacked. Can you scan the app throughout
   and fix that?"). Every view was walked at desktop and phone
   widths (screenshots 220-249 in the E2E folder) and the offenders
   all turned out to be one of a few shapes. These tests pin the
   one button-row system that replaced them:
   - form buttons get their own full-width row (form-actions),
     never a squeezed field column;
   - radio dots sit beside their words, not stretched above them;
   - vote buttons are tidy rounded-corner rows, not dashed ovals;
   - a pay-it-myself panel row puts its tag + button on their own
     line, and the list keeps room above the Add pill;
   - modal pairs share their row evenly or stack matched;
   - occurrence-editor choices are one matched width;
   - paired list actions stack matched full-width on phones.
   Shell bumped v26 -> v27 per the standing every-patch rule. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('round32: form buttons live in a form-actions row', async () => {
  const html = read('public/app.html');
  const css = read('public/css/style.css');
  assert.ok((html.match(/class="form-actions"/g) || []).length >= 3, 'bill, one-time and by-hand forms all carry a form-actions row');
  assert.ok(/form\.grid \.form-actions\s*\{\s*grid-column: 1 \/ -1; display: flex/.test(css), 'the actions row spans the form and lays its buttons side by side');
});

test('round32: radio dots sit beside their words', async () => {
  const css = read('public/css/style.css');
  assert.ok(/\.radio-row \{ display: flex; align-items: center/.test(css), 'radio row is an inline flex row');
  assert.ok(/\.radio-row input \{ width: auto/.test(css), 'the radio input escapes the global width:100% rule');
});

test('round32: vote buttons are rounded-corner rows, not ovals', async () => {
  const css = read('public/css/style.css');
  assert.ok(/\.vote-btn \{ border-radius: 14px; padding: 9px 13px; line-height: 1\.4; \}/.test(css), 'vote buttons use the tidy row shape');
});

test('round32: panel self-paid rows get their own action line', async () => {
  const css = read('public/css/style.css');
  assert.ok(/\.dot-panel-bottom \.n7-tag \{ order: 4; \}/.test(css), 'the tag moves to the action line');
  assert.ok(/\.dot-panel-bottom \.n7-paid-btn \{ order: 5; \}/.test(css), 'the button follows it, right-aligned');
  assert.ok(/\.dot-panel-bottom #dpBills \{ padding-bottom: 4px; \}/.test(css), 'the list keeps room above the Add pill');
});

test('round32: modal pairs and editor choices are matched', async () => {
  const css = read('public/css/style.css');
  assert.ok(/\.modal-actions \.btn \{ flex: 1 1 150px; \}/.test(css), 'modal buttons share their row evenly');
  assert.ok(/\.occ-choice \.btn \{ width: 100%; \}/.test(css), 'occurrence choices are one width');
});

test('round32: paired list actions stack matched on phones', async () => {
  const html = read('public/app.html');
  const css = read('public/css/style.css');
  assert.ok(html.includes('class="action-pair"'), 'the one-time list header carries the pair class');
  assert.ok(/\.action-pair \{ display: flex/.test(css), 'the pair is a row by default');
  assert.ok(/@media \(max-width: 700px\) \{\s*\.action-pair \{ flex-direction: column; align-items: stretch; \}/.test(css), 'on phones the pair stacks at one full width');
});

test('round32: shell bumped past v27', async () => {
  const sw = read('public/sw.js');
  assert.ok(/SHELL_VERSION = 'v(2[7-9]|3[0-9]|4[0-9]|5[0-9]|6[0-9])'/.test(sw), 'shell bumped v26 -> v27 (round 32), and on since');
});
