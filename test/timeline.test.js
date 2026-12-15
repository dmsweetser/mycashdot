'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { orientationForViewport } = require('../public/js/timeline');

// Daniel's spec: laptops/desktops run horizontal (past left, future
// right); mobile runs vertical (past top, future bottom).
test('wide landscape viewports are horizontal (past left, future right)', () => {
  assert.equal(orientationForViewport(1440, 900), 'horizontal');
  assert.equal(orientationForViewport(1280, 800), 'horizontal');
  assert.equal(orientationForViewport(1366, 640), 'horizontal');
  assert.equal(orientationForViewport(1024, 768), 'horizontal'); // landscape tablet
  assert.equal(orientationForViewport(800, 600), 'horizontal'); // small laptop window
});

test('narrow or portrait viewports are vertical (past top, future bottom)', () => {
  assert.equal(orientationForViewport(390, 844), 'vertical'); // phone portrait
  assert.equal(orientationForViewport(375, 667), 'vertical'); // smaller phone
  assert.equal(orientationForViewport(768, 1024), 'vertical'); // tablet portrait at the breakpoint
  assert.equal(orientationForViewport(1024, 1024), 'vertical'); // square counts as portrait
  assert.equal(orientationForViewport(820, 1180), 'vertical'); // larger tablet portrait
});
