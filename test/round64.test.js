'use strict';
/* Round 64 (Daniel, Dec 24, 2026): from the round-63 report he
   picked "Squeeze the Bills view further — shorten the intro
   and relocate the vote buttons." Round 63 had measured the
   two blocks and left them as his call: the two intro
   paragraphs (~116px with margins) and the two vote slots
   pinned under the bills list (~126px). Both are squeezed
   now, phones only (<=700px), Bills & income only:
     - the full intro paragraphs step aside on a phone for
       two one-line versions carrying the same guidance; the
       full text is untouched and still shows on wide screens;
     - the list, the Archived section and the two vote slots
       (auto-sort, spending-buckets) sit in a .list-scroll
       wrap — display:contents on wide screens (the desktop
       panel lays out exactly as before), the scroller itself
       on a phone, with the slots at the very bottom of the
       scroll, after the last card and the Archived section.
   Measured at 390x844 (round64-measure.js, the round-63
   fixture): the visible window onto the cards goes
   265.7 -> 451.1px with no archived bill and 217.7 -> 451.1px
   with one; the first card shows 86% of itself (was 51%/42%).
   A whole ~524px card still doesn't fit — the remaining
   chrome (head row, Add, sort, filter) was not in scope.
   These pins read the shipped files. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');

/* The round-64 block sits between the round-63 block and the
   round-41 block (which stays last in the file); the slice
   from its banner is its word. */
const r64at = css.indexOf('Round 64: the Bills view, squeezed further');
const r64 = css.slice(r64at);
assert.ok(r64at >= 0, 'the round-64 block exists');
assert.ok(r64at < css.indexOf('Round 41: the mobile size pass'),
  'the round-64 block sits before the round-41 block');

const billsSeg = html.slice(html.indexOf('id="viewBills"'), html.indexOf('id="viewAddBill"'));

test('round64: the full intro stays in the page, word for word', () => {
  assert.ok(billsSeg.includes('<p class="muted bills-intro-full">Every bill starts on its first date and repeats from there. Nothing ever shows up before that first date.</p>'),
    'the first paragraph is byte-identical, now classed .bills-intro-full');
  assert.ok(billsSeg.includes('<p class="muted edit-hint bills-intro-full">Every card below is the bill itself — change anything right on the card and it saves as you type. There\'s no Edit button to hunt for.</p>'),
    'the second paragraph is byte-identical, now classed .bills-intro-full');
});

test('round64: the short intro carries the same guidance in two lines', () => {
  assert.ok(billsSeg.includes('<p class="muted bills-intro-short">Every bill starts on its first date and repeats from there.</p>'),
    'short line 1: what the list is — starts on the first date and repeats');
  assert.ok(billsSeg.includes('<p class="muted edit-hint bills-intro-short">Change anything on a card and it saves as you type.</p>'),
    'short line 2: changes save on their own — and it keeps .edit-hint, so read-only buddies don\'t see it, exactly as with the full text');
});

test('round64: the intro swap is phone-only and Bills-only', () => {
  assert.ok(r64.includes('.bills-intro-short { display: none; }'),
    'base rule: the short lines never show on a wide screen');
  const mobile = r64.slice(r64.indexOf('@media (max-width: 700px)'));
  assert.ok(mobile.includes('#viewBills .bills-intro-full { display: none; }'),
    'on a phone the full paragraphs step aside in Bills');
  assert.ok(mobile.includes('#viewBills .bills-intro-short { display: block; }'),
    'on a phone the short lines show in Bills');
  const adhocSeg = html.slice(html.indexOf('id="viewAdhoc"'), html.indexOf('id="viewAddAdhoc"'));
  assert.ok(!adhocSeg.includes('bills-intro'), 'the entries view has no intro swap');
});

test('round64: one .list-scroll wrap, in Bills, holding list then Archived then the two slots', () => {
  assert.equal((html.match(/class="list-scroll"/g) || []).length, 1, 'exactly one wrap in the app');
  const wrapAt = billsSeg.indexOf('<div class="list-scroll">');
  const listAt = billsSeg.indexOf('id="billsList"');
  const archAt = billsSeg.indexOf('id="archivedWrap"');
  const autoAt = billsSeg.indexOf('data-vote="auto-sort"');
  const bucketsAt = billsSeg.indexOf('data-vote="spending-buckets"');
  assert.ok(wrapAt >= 0 && listAt > wrapAt && archAt > listAt && autoAt > archAt && bucketsAt > autoAt,
    'order inside the wrap: bills list, Archived section, auto-sort slot, spending-buckets slot');
});

test('round64: the other views\' vote slots stay where they were', () => {
  const accountsSeg = html.slice(html.indexOf('id="accountsPanel"'), html.indexOf('id="viewBills"'));
  assert.ok(accountsSeg.includes('data-vote="bank-sync"'), 'bank-sync still lives in Accounts');
  const buddiesSeg = html.slice(html.indexOf('id="viewBuddies"'));
  assert.ok(buddiesSeg.includes('data-vote="more-roads"'), 'more-roads still lives in Buddies');
  assert.ok(html.includes('data-vote="low-alerts"'), 'low-alerts still lives in Settings');
  assert.ok(html.includes('data-vote="morning-note"') && html.includes('data-vote="debt-planner"'),
    'the drawer votes still live in the drawer');
});

test('round64: the wrap is invisible on wide screens and the scroller on phones', () => {
  assert.ok(r64.includes('.list-scroll { display: contents; }'),
    'base rule: display contents — the desktop panel lays out exactly as before');
  const mobile = r64.slice(r64.indexOf('@media (max-width: 700px)'));
  assert.ok(mobile.includes('#viewBills .list-scroll {'), 'the phone block styles the wrap in Bills');
  assert.ok(mobile.includes('overflow-y: auto; overscroll-behavior: contain;'),
    'on a phone the wrap itself scrolls');
  assert.ok(mobile.includes('#viewBills .card-list { flex: none; overflow-y: visible; }'),
    'inside the wrap the card lists stop scrolling on their own — Bills only, the entries list keeps its scroller');
});

test('round64: the vote buttons keep their exact words', () => {
  assert.ok(billsSeg.includes('<button type="button" class="vote-btn" data-vote="auto-sort">I would pay to have my bank transactions sorted into my budget for me.</button>'),
    'auto-sort copy unchanged');
  assert.ok(billsSeg.includes('<button type="button" class="vote-btn" data-vote="spending-buckets">I would pay for spending buckets that tell me if I\'m ahead or behind for the pay period.</button>'),
    'spending-buckets copy unchanged');
});

test('round64: the shell bumped to v58', () => {
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"),
    'SHELL_VERSION bumped v57 -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73), per the standing every-patch rule');
});
