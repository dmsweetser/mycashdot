'use strict';

/* Round 30: voice entry for one-time entries (Daniel, Dec 17, 2026).
   - A microphone button in the One-time entries view and its Add
     panel; speech-to-text runs 100% in the browser (Moonshine-tiny
     via transformers.js), self-hosted under /models + /vendor —
     no HuggingFace or CDN calls at runtime, downloaded lazily on
     the first tap only.
   - A rule-based parser turns the transcript into a DRAFT the Add
     form opens prefilled with, plus a plain "I heard:" line.
     Nothing saves without the person's own tap on Add entry, and
     the parser never invents an amount.
   - The privacy page says listening happens on your own device.
   - PWA: the service-worker shell bumps v24 -> v25 (Daniel asked
     for the bump explicitly), and the model assets get their own
     cache so a shell update never evicts the ~54 MB download. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-r30-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = crypto.randomBytes(32).toString('base64');
process.env.MOCK_MODE = '1';

const { app } = require('../src/server');
const VoiceParse = require('../public/js/voice-parse.js');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function served(p) { return (await fetch(`${base}${p}`)).text(); }

/* ---------------- the parser ----------------
   Fixed "today": Thursday, December 17, 2026. */
const TODAY = '2026-12-17';
const PARSE_CASES = [
  // [utterance, { description, amount, direction, dateISO }]
  ['Spent 45 dollars on groceries', { description: 'Groceries', amount: 45, direction: 'out', dateISO: '2026-12-17' }],
  ['Spent 45 dollars on groceries yesterday', { description: 'Groceries', amount: 45, direction: 'out', dateISO: '2026-12-16' }],
  ['$45.50 at Wegmans yesterday', { description: 'Wegmans', amount: 45.5, direction: null, dateISO: '2026-12-16' }],
  ['Got paid 200 for the side job', { description: 'Side job', amount: 200, direction: 'in', dateISO: '2026-12-17' }],
  ['Paid the electric bill 132 dollars', { description: 'Electric bill', amount: 132, direction: 'out', dateISO: '2026-12-17' }],
  ['Bought lunch for 12.75', { description: 'Lunch', amount: 12.75, direction: 'out', dateISO: '2026-12-17' }],
  ['Sold the old bike for $120', { description: 'Old bike', amount: 120, direction: 'in', dateISO: '2026-12-17' }],
  ['Spent twenty dollars on gas', { description: 'Gas', amount: 20, direction: 'out', dateISO: '2026-12-17' }],
  ['Spent $1,200 on a car repair', { description: 'Car repair', amount: 1200, direction: 'out', dateISO: '2026-12-17' }],
  ['Paid 60 on Friday', { description: null, amount: 60, direction: 'out', dateISO: '2026-12-11' }],
  ['Paid 60 last Friday', { description: null, amount: 60, direction: 'out', dateISO: '2026-12-11' }],
  ['Get paid 200 next Friday', { description: null, amount: 200, direction: 'in', dateISO: '2026-12-25' }],
  ['Spent 25 at the store on December 20', { description: 'Store', amount: 25, direction: 'out', dateISO: '2026-12-20' }],
  ['Earned 150 mowing lawns tomorrow', { description: 'Mowing lawns', amount: 150, direction: 'in', dateISO: '2026-12-18' }],
  ['December 20 spent 80 on gifts', { description: 'Gifts', amount: 80, direction: 'out', dateISO: '2026-12-20' }],
  ['Spent 45 on 12/20 for gifts', { description: 'Gifts', amount: 45, direction: 'out', dateISO: '2026-12-20' }],
  ['Paid rent 1450', { description: 'Rent', amount: 1450, direction: 'out', dateISO: '2026-12-17' }],
  ['It cost 9.99', { description: null, amount: 9.99, direction: 'out', dateISO: '2026-12-17' }],
  ['Deposited 300 into savings', { description: 'Savings', amount: 300, direction: 'in', dateISO: '2026-12-17' }],
  ['Got 50 bucks from mom', { description: 'Mom', amount: 50, direction: 'in', dateISO: '2026-12-17' }],
  ['Received a refund of 30 dollars from the store', { description: 'Refund the store', amount: 30, direction: 'in', dateISO: '2026-12-17' }],
  ['forty five dollars and fifty cents on pizza', { description: 'Pizza', amount: 45.5, direction: null, dateISO: '2026-12-17' }],
  ['45 dollars and 50 cents for the plumber', { description: 'Plumber', amount: 45.5, direction: null, dateISO: '2026-12-17' }],
  ['Spent a hundred dollars on books', { description: 'Books', amount: 100, direction: 'out', dateISO: '2026-12-17' }],
  ['Spent one hundred twenty five dollars on shoes', { description: 'Shoes', amount: 125, direction: 'out', dateISO: '2026-12-17' }],
  ['two thousand dollars for the car', { description: 'Car', amount: 2000, direction: null, dateISO: '2026-12-17' }],
  ['Paid the babysitter fifteen bucks', { description: 'Babysitter', amount: 15, direction: 'out', dateISO: '2026-12-17' }],
  ['50 cents for a stamp', { description: 'Stamp', amount: 0.5, direction: null, dateISO: '2026-12-17' }],
  ['Spent 80 on the 20th', { description: null, amount: 80, direction: 'out', dateISO: '2026-12-20' }],
  ['Bought 2 pizzas for 20 dollars', { description: '2 pizzas', amount: 20, direction: 'out', dateISO: '2026-12-17' }],
];

test('round30 parser: the utterance table', () => {
  for (const [utterance, want] of PARSE_CASES) {
    const got = VoiceParse.parseVoiceTranscript(utterance, TODAY);
    assert.deepEqual(
      { description: got.description, amount: got.amount, direction: got.direction, dateISO: got.dateISO },
      want,
      utterance
    );
    assert.equal(got.transcript, utterance, 'the raw words ride along untouched');
  }
});

test('round30 parser: graceful failures never invent an amount', () => {
  for (const utterance of ['Groceries', 'Spent some money on stuff', 'Hello there', '']) {
    const got = VoiceParse.parseVoiceTranscript(utterance, TODAY);
    assert.equal(got.amount, null, `no amount invented for ${JSON.stringify(utterance)}`);
    assert.equal(got.dateISO, TODAY, 'date falls back to today');
  }
  const spent = VoiceParse.parseVoiceTranscript('Spent some money on stuff', TODAY);
  assert.equal(spent.direction, 'out', 'the cue word still lands');
  const bare = VoiceParse.parseVoiceTranscript('Groceries', TODAY);
  assert.equal(bare.description, 'Groceries');
  assert.equal(bare.direction, null, 'no cue, no direction — the form default rules');
});

test('round30 parser: the "I heard" line says what will be added', () => {
  const draft = VoiceParse.parseVoiceTranscript('Spent 45 dollars on groceries yesterday', TODAY);
  assert.equal(VoiceParse.voiceSummary(draft, TODAY), 'I heard: Spent $45 — Groceries — yesterday.');
  const noAmount = VoiceParse.voiceSummary(VoiceParse.parseVoiceTranscript('Groceries', TODAY), TODAY);
  assert.match(noAmount, /couldn't pick out an amount/);
  const income = VoiceParse.voiceSummary(
    VoiceParse.parseVoiceTranscript('Got paid 200 for the side job', TODAY), TODAY);
  assert.equal(income, 'I heard: Received $200 — Side job — today.');
});

/* ---------------- the shell & wiring ---------------- */

test('round30: the microphone lives in the list view and the Add panel', async () => {
  const html = await served('/app');
  assert.ok(html.includes('id="voiceBtnList"'), 'mic button in the One-time entries view');
  assert.ok(html.includes('id="voiceBtnForm"'), 'mic button in the Add panel');
  assert.ok(html.includes('id="voiceStatus"') && html.includes('id="voiceHeard"'), 'status + heard slots exist');
  assert.ok(html.includes('/js/voice-parse.js') && html.includes('/js/voice.js'), 'the voice scripts are in the shell');
});

test('round30: listening is self-hosted and lazy', async () => {
  const voice = await served('/js/voice.js');
  assert.ok(voice.includes("import('/vendor/transformers/transformers.min.js')"), 'the runtime loads by dynamic import, on tap only');
  assert.ok(voice.includes('allowRemoteModels = false'), 'remote models are switched off');
  assert.ok(voice.includes("localModelPath = '/models/'"), 'models come from this site');
  assert.ok(voice.includes('moonshine-tiny-ONNX'), 'the micro model is Moonshine-tiny');
  assert.ok(!/huggingface\.co|cdn\.jsdelivr|unpkg\.com/.test(voice), 'no CDN or HuggingFace calls at runtime');
  const appJs = await served('/js/app.js');
  assert.ok(!appJs.includes('transformers'), 'app.js never touches the runtime — zero model bytes before the first tap');
  const sw = await served('/sw.js');
  assert.ok(sw.includes("'/js/voice.js'") && sw.includes("'/js/voice-parse.js'"), 'the voice scripts ride the shell cache');
});

test('round30: PWA shell is v25 and the model cache survives it', async () => {
  const sw = await served('/sw.js');
  // The pin follows the standing every-patch-bump rule:
  // v25 (round 30) -> v26 (round 31) -> v27 (round 32) -> v28 (round 33)
  // -> v29 (round 34) -> v30 (round 35) -> v31 (round 36) -> v32 (round 37)
  // -> v33 (round 38) -> v34 (round 39) -> v35 (round 40) -> v36 (round 41) -> v37 (round 42) -> v38 (round 43) -> v39 (round 44).
  assert.ok(sw.includes("SHELL_VERSION = 'v53'"), 'shell version follows the every-patch bump rule');
  assert.ok(sw.includes("MODEL_CACHE = 'mycashdot-models-v1'"), 'the model cache has its own name');
  assert.ok(sw.includes('k !== SHELL_CACHE && k !== MODEL_CACHE'), 'activation never evicts the model cache');
  assert.ok(sw.includes("'/models/'") && sw.includes("'/vendor/transformers/'"), 'model paths are cache-first');
});

test('round30: CSP lets the device compile WebAssembly, nothing more', async () => {
  const res = await fetch(`${base}/app`);
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /script-src[^;]*'wasm-unsafe-eval'/, 'WASM compilation is allowed');
  assert.ok(!/script-src[^;]*'unsafe-eval'/.test(csp.replace(/'wasm-unsafe-eval'/g, '')), "string eval stays banned");
});

test('round30: the model and runtime files are really on disk', () => {
  const root = path.join(__dirname, '..', 'public');
  const sizes = {
    'models/moonshine-tiny-ONNX/onnx/encoder_model_quantized.onnx': 7_000_000,
    'models/moonshine-tiny-ONNX/onnx/decoder_model_merged_quantized.onnx': 19_000_000,
    'models/moonshine-tiny-ONNX/tokenizer.json': 3_000_000,
    'vendor/transformers/ort-wasm-simd-threaded.jsep.wasm': 20_000_000,
    'vendor/transformers/transformers.min.js': 400_000,
  };
  for (const [rel, min] of Object.entries(sizes)) {
    const st = fs.statSync(path.join(root, rel));
    assert.ok(st.size > min, `${rel} is ${st.size} bytes`);
  }
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'models/moonshine-tiny-ONNX/config.json'), 'utf8'));
  assert.equal(cfg.model_type, 'moonshine');
});

test('round30: the model is served from this origin', async () => {
  const res = await fetch(`${base}/models/moonshine-tiny-ONNX/config.json`);
  assert.equal(res.status, 200);
  const cfg = await res.json();
  assert.equal(cfg.model_type, 'moonshine');
});

test('round30: the privacy page says listening stays on the device', async () => {
  const privacy = await served('/privacy');
  assert.ok(privacy.includes('listens on your own device'), 'the on-device line is published');
  assert.ok(privacy.includes('never sent to us'), 'and that nothing is sent');
});
