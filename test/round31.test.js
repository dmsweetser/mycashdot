'use strict';

/* Round 31: voice start-up hardening (Daniel's Android field
   report, Dec 17, 2026 — the download reached 100%, then the
   listener never started, silently, while Edge warned about
   memory).
   - The start is staged in plain words: download % -> "Starting
     the listener…" -> "Listening…". No more silent 100%.
   - A watchdog guards the starting stage; a failed start retries
     ONCE with the lightest measured session config, then gives up
     with a plain-words reason (memory failures get the memory
     wording, and the app stays fully usable for typing).
   - The memory diet is in the session options, measured in the
     rig: q8 weights kept (word-perfect; the q4 weights measured
     heavier AND less accurate, q4f16 crashed the WASM runtime),
     graph optimization off, memory pattern off, one thread, no
     proxy worker. JS-heap peak at start: ~210 MB -> ~130 MB;
     process-tree RSS peak: ~739 MB -> ~525 MB (desktop Chromium).
   - Shell bumped v25 -> v26 per the standing every-patch rule. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-r31-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = crypto.randomBytes(32).toString('base64');
process.env.MOCK_MODE = '1';

const { app } = require('../src/server');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function served(p) { return (await fetch(`${base}${p}`)).text(); }

test('round31: the start is staged in plain words', async () => {
  const voice = await served('/js/voice.js');
  assert.ok(voice.includes('Getting the listening tools…'), 'stage 1: the download');
  assert.ok(voice.includes('Starting the listener…'), 'stage 2: the start itself');
  assert.ok(voice.includes('Listening… say the entry'), 'stage 3: listening');
  assert.ok(voice.includes('trying a lighter way'), 'the retry says what it is doing');
});

test('round31: a watchdog guards the starting stage', async () => {
  const voice = await served('/js/voice.js');
  assert.ok(voice.includes('START_WATCHDOG_MS = 60000'), 'a sane window for the start');
  assert.ok(voice.includes("err.code = 'INIT_TIMEOUT'"), 'a stalled start becomes a failure, not a silence');
  assert.ok(voice.includes('Promise.race'), 'the start races the watchdog');
});

test('round31: the memory diet is the measured one', async () => {
  const voice = await served('/js/voice.js');
  assert.ok(voice.includes("graphOptimizationLevel: 'disabled'"), 'graph optimization off (the big start-up spike)');
  assert.ok(voice.includes('enableMemPattern: false'), 'memory pattern off in both tiers');
  assert.ok(voice.includes('enableCpuMemArena: false'), 'CPU arena off in the retry tier');
  assert.ok(voice.includes('numThreads = 1'), 'one WASM thread');
  assert.ok(voice.includes('proxy = false'), 'no proxy worker');
  assert.ok(!/dtype: 'q4/.test(voice), 'no q4 weights ship — they measured heavier and less accurate');
  assert.ok(!/dtype: 'q4f16'/.test(voice) && !/decoder_model_merged: 'q4/.test(voice), 'no q4f16 config either — it crashed the WASM runtime in measurement');
});

test('round31: failures land in plain words, memory first', async () => {
  const voice = await served('/js/voice.js');
  // (Source-text check: the file escapes the apostrophe, so assert
  // the two apostrophe-free halves; the round-31 E2E compares the
  // rendered wording exactly, apostrophe and all.)
  assert.ok(
    voice.includes('Your phone ran low on memory while starting the listener') &&
    voice.includes('typing the entry still works.'),
    'the memory wording Daniel was promised'
  );
  assert.ok(voice.includes('The listener couldn') && voice.includes('start on this device'), 'a plain fallback for other start failures');
  assert.ok(voice.includes('The listening tools couldn') && voice.includes('load — check your connection'), 'download failures keep their own wording');
  assert.ok(voice.includes('looksLikeMemory'), 'memory-shaped failures are recognised (incl. WASM aborts)');
});

test('round31: only the q8 model files ship', () => {
  const onnx = path.join(__dirname, '..', 'public', 'models', 'moonshine-tiny-ONNX', 'onnx');
  const files = fs.readdirSync(onnx).sort();
  assert.deepEqual(files, ['decoder_model_merged_quantized.onnx', 'encoder_model_quantized.onnx'],
    'the measured-loser variants (q4, q4f16) are not in the tree');
});

test('round31: shell bumped past v26, model cache untouched', async () => {
  const sw = await served('/sw.js');
  assert.ok(/SHELL_VERSION = 'v(2[7-9]|3[0-9]|4[0-9]|5[0-9]|6[0-9])'/.test(sw), 'shell bumped v25 -> v26 (round 31), and on since');
  assert.ok(sw.includes("MODEL_CACHE = 'mycashdot-models-v1'"), 'the model download is not thrown away by the bump');
});
