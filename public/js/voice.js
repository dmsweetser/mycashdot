'use strict';

/* voice.js — voice entry for ONE-TIME entries (round 30; round 31
   hardened the start-up).

   Tap the microphone, say the entry ("Spent 45 dollars on groceries
   yesterday"), and the Add form opens already filled in with what
   the app heard — nothing is saved until the person checks it and
   taps the form's own Add button. Bills stay form-based on purpose.

   Listening happens 100% on the device: a small speech model
   (Moonshine-tiny) is served from this same site under /models and
   /vendor, downloaded only on the FIRST microphone tap, and cached
   by the service worker in its own cache so app updates don't evict
   it. The audio never leaves the device and is never stored.

   Round 31 (Daniel's Android field report: the download reached
   100%, then the listener never started, silently, while Edge
   warned about memory): the start-up is now staged and watched —
     1. "Getting the listening tools… NN%"  (the download)
     2. "Starting the listener…"            (model/session start)
     3. "Listening…"
   The start stage runs the leanest session options that still
   transcribe perfectly (measured in the rig: they cut the start's
   peak memory by roughly a third and halve the start time), is
   guarded by a watchdog, and on failure retries ONCE with every
   optional memory consumer switched off before it gives up with a
   plain-words reason. It never sits silent at 100% again. */

(function () {
  const $ = (id) => document.getElementById(id);
  const MODEL_ID = 'moonshine-tiny-ONNX';
  const MAX_RECORD_MS = 30000;

  /* Start-up tuning (round 31). Tier 0 is the everyday config;
     tier 1 is the lightest measured config, used for the one
     automatic retry. Both keep the q8 weights that transcribe
     word-perfect — the published q4 weights measured BOTH heavier
     at start-up and less accurate, and q4f16 crashed the WASM
     runtime outright, so neither ships. */
  const TIERS = [
    { dtype: 'q8', session_options: { graphOptimizationLevel: 'disabled', enableMemPattern: false } },
    { dtype: 'q8', session_options: { graphOptimizationLevel: 'disabled', enableMemPattern: false, enableCpuMemArena: false } },
  ];
  const START_WATCHDOG_MS = 60000; // the starting stage's sane window
  const ONNX_QUIET_MS = 300;       // model weights in -> starting
  const START_QUIET_MS = 1500;     // all files in + quiet -> starting
  const START_FALLBACK_MS = 15000; // no events at all -> assume starting

  let transcriberPromise = null;
  let toolsReady = false;
  let recorder = null;
  let stream = null;
  let chunks = [];
  let recording = false;
  let stopTimer = null;
  let busy = false; // loading tools or transcribing

  /* ---------------- plain-words status ---------------- */
  function setStatus(text) {
    const el = $('voiceStatus');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
  }
  const buttonLabels = new Map(); // id -> its resting label
  function setButtons(recordingNow) {
    for (const [id, idle] of buttonLabels) {
      const b = $(id);
      if (b) b.textContent = recordingNow ? '⏹ Stop — I\'m done talking' : idle;
    }
  }

  function voiceSupported() {
    if (typeof WebAssembly === 'undefined') return 'This browser can\'t run the listening tools — you can still type the entry below.';
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return 'This browser can\'t reach a microphone — you can still type the entry below.';
    if (typeof MediaRecorder === 'undefined') return 'This browser can\'t record sound — you can still type the entry below.';
    return null;
  }

  /* ---------------- failure shapes ---------------- */
  function looksLikeMemory(err) {
    if (!err) return false;
    if (err.code === 'INIT_TIMEOUT') return true;
    const msg = String(err.message || err).trim();
    if (/^\d+$/.test(msg)) return true; // a bare WASM abort address
    return /memory|out of bounds|allocation|aborted|abort\(|runtimeerror|wasm/i.test(msg);
  }

  /* ---------------- the model, loaded lazily ----------------
     Nothing in here runs until the first microphone tap: the
     transformers.js bundle is a dynamic import, and the model
     files are fetched by the pipeline itself from /models. */
  let initTimeoutMs = START_WATCHDOG_MS; // the rig can shorten this
  const failQueue = []; // rig only: 'memory' | 'hang', one per attempt

  async function attemptLoad(tier) {
    const { pipeline, env } = await import('/vendor/transformers/transformers.min.js');
    env.allowRemoteModels = false; // self-hosted only, ever
    env.allowLocalModels = true;
    env.localModelPath = '/models/';
    env.backends.onnx.wasm.wasmPaths = '/vendor/transformers/';
    env.backends.onnx.wasm.numThreads = 1; // no cross-origin isolation here
    env.backends.onnx.wasm.proxy = false; // sessions live on this thread

    const files = new Map(); // file -> done?
    let stage = 'download'; // 'download' | 'starting'
    let lastActivityAt = Date.now();
    let lastOnnxActivityAt = Date.now();
    let startingSince = null;
    let lastPct = -1;
    const toStarting = () => {
      if (stage !== 'download') return;
      stage = 'starting';
      startingSince = Date.now();
      setStatus('Starting the listener… (the first start can take a little while on a phone.)');
    };
    const noteProgress = (p) => {
      if (!p || !p.file) return;
      lastActivityAt = Date.now();
      if (p.file.endsWith('.onnx')) lastOnnxActivityAt = Date.now();
      // A model-weight event after we reached "starting" means the
      // download wasn't finished after all — go back to the
      // download stage and stop the start watchdog's clock. (Other
      // files, like the tokenizer, may still be arriving while the
      // sessions start; they don't flip us back.)
      if (stage === 'starting' && p.file.endsWith('.onnx') && (p.status === 'initiate' || p.status === 'download' || p.status === 'progress')) {
        stage = 'download';
        startingSince = null;
      }
      if (p.status === 'progress' && typeof p.progress === 'number' && stage === 'download') {
        const pct = Math.floor(p.progress);
        if (pct !== lastPct) {
          lastPct = pct;
          setStatus(`Getting the listening tools… ${pct}% (a one-time download — after this, listening works right on this device.)`);
        }
      }
      if (p.status === 'initiate' || p.status === 'download' || p.status === 'progress') files.set(p.file, false);
      if (p.status === 'done') files.set(p.file, true);
    };

    let pipelinePromise;
    const failMode = failQueue.length ? failQueue.shift() : null;
    if (failMode) {
      // Rig only: stand in for the ORT call so the staging, watchdog,
      // retry, and wording paths can be exercised end-to-end (the
      // same spirit as the fake microphone in the round-30 rig).
      pipelinePromise = (async () => {
        for (const f of ['onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx']) {
          noteProgress({ file: f, status: 'initiate' });
          await new Promise((r) => setTimeout(r, 150));
          noteProgress({ file: f, status: 'progress', progress: 100 });
          noteProgress({ file: f, status: 'done' });
        }
        if (failMode === 'hang') return new Promise(() => {});
        throw new Error('Aborted(). Build with -sASSERTIONS for more info.');
      })();
    } else {
      pipelinePromise = pipeline('automatic-speech-recognition', MODEL_ID, {
        ...TIERS[tier],
        progress_callback: noteProgress,
      });
    }

    // The watchdog: the download stage may take as long as the
    // network takes, but once the files are in, the start must
    // finish inside a sane window — otherwise we say so.
    const watchdog = new Promise((_, reject) => {
      const iv = setInterval(() => {
        const quietFor = Date.now() - lastActivityAt;
        // The start can begin the moment the model weights are in —
        // session creation is the memory-hungry part, and it doesn't
        // wait for the tokenizer. Flip then; the all-files rule and
        // the silence fallback are backstops.
        const onnx = [...files.keys()].filter((f) => f.endsWith('.onnx'));
        const onnxIn = onnx.length >= 2 && onnx.every((f) => files.get(f));
        const allIn = files.size > 0 && [...files.values()].every(Boolean);
        if (stage === 'download' && onnxIn && Date.now() - lastOnnxActivityAt > ONNX_QUIET_MS) toStarting();
        else if (stage === 'download' && allIn && quietFor > START_QUIET_MS) toStarting();
        else if (stage === 'download' && quietFor > START_FALLBACK_MS) toStarting();
        if (stage === 'starting' && Date.now() - startingSince > initTimeoutMs) {
          clearInterval(iv);
          const err = new Error('The listener did not finish starting in time.');
          err.code = 'INIT_TIMEOUT';
          reject(err);
        }
      }, 400);
      pipelinePromise.then(() => clearInterval(iv), () => clearInterval(iv));
    });

    try {
      return await Promise.race([pipelinePromise, watchdog]);
    } catch (err) {
      // A start that lost the watchdog race but finishes later is
      // disposed of, never adopted behind the user's back.
      pipelinePromise.then((t) => {
        try { if (t && typeof t.dispose === 'function') t.dispose(); } catch { /* best effort */ }
      }, () => {});
      if (!err.kind) err.kind = looksLikeMemory(err) ? 'memory' : (stage === 'starting' ? 'start' : 'download');
      throw err;
    }
  }

  async function loadTranscriber() {
    if (!transcriberPromise) {
      transcriberPromise = (async () => {
        try {
          const t = await attemptLoad(0);
          toolsReady = true;
          return t;
        } catch (firstErr) {
          setStatus('That didn\'t start — trying a lighter way…');
          try {
            const t = await attemptLoad(1);
            toolsReady = true;
            return t;
          } catch (secondErr) {
            const err = new Error('The listener could not start.');
            err.kind = (firstErr && firstErr.kind === 'memory') || (secondErr && secondErr.kind === 'memory')
              ? 'memory'
              : ((firstErr && firstErr.kind === 'download' && secondErr && secondErr.kind === 'download') ? 'download' : 'start');
            throw err;
          }
        }
      })();
      // A failed load shouldn't poison the next tap.
      transcriberPromise.catch(() => { transcriberPromise = null; });
    }
    return transcriberPromise;
  }

  async function transcribeAudio(audio) {
    const transcriber = await loadTranscriber();
    const out = await transcriber(audio);
    return (out && out.text ? String(out.text) : '').trim();
  }

  /* Recorded sound -> the 16 kHz mono samples the model expects. */
  async function audioBlobTo16k(blob) {
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    try {
      const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
      const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * 16000)), 16000);
      const src = offline.createBufferSource();
      src.buffer = decoded;
      src.connect(offline.destination);
      src.start();
      const rendered = await offline.startRendering();
      return rendered.getChannelData(0);
    } finally {
      ctx.close().catch(() => {});
    }
  }

  /* ---------------- after the words: fill the form ----------------
     This is the exact step that runs when transcription finishes.
     It only fills the form in — saving still takes the person's
     own tap on Add entry. */
  function handleTranscript(text) {
    const heard = String(text || '').trim();
    showView('addAdhoc');
    if (!heard) {
      setStatus('I couldn\'t make out any words — try again a little closer to the microphone, or type the entry below.');
      return;
    }
    const today = todayISO();
    const draft = window.VoiceParse.parseVoiceTranscript(heard, today);
    if (draft.dateISO) $('adhocDate').value = draft.dateISO;
    if (draft.description) $('adhocDesc').value = draft.description;
    if (draft.amount != null) $('adhocAmount').value = String(draft.amount);
    if (draft.direction) $('adhocDir').value = draft.direction;
    const box = $('voiceHeard');
    if (box) {
      box.innerHTML = '';
      const line = document.createElement('p');
      line.className = 'voice-heard-line';
      line.textContent = window.VoiceParse.voiceSummary({
        description: $('adhocDesc').value || null,
        amount: $('adhocAmount').value ? Number($('adhocAmount').value) : null,
        direction: $('adhocDir').value,
        dateISO: $('adhocDate').value || today,
      }, today);
      const raw = document.createElement('p');
      raw.className = 'muted voice-heard-raw';
      raw.textContent = `You said: “${heard}”`;
      box.append(line, raw);
      box.classList.remove('hidden');
    }
    setStatus('Check it over — tap Add entry when it looks right. Nothing is saved yet.');
    if (!$('adhocDesc').value) $('adhocDesc').focus();
    else if (!$('adhocAmount').value) $('adhocAmount').focus();
  }

  /* ---------------- recording ---------------- */
  async function startListening() {
    if (recording) { stopListening(); return; }
    if (busy) return;
    const unsupported = voiceSupported();
    if (unsupported) { showView('addAdhoc'); setStatus(unsupported); return; }
    showView('addAdhoc');
    busy = true;
    try {
      // Tools first (the first tap downloads them, with progress);
      // the microphone only opens once we're ready to hear.
      if (!toolsReady) setStatus('Getting the listening tools…');
      try {
        await loadTranscriber();
      } catch (err) {
        if (err && err.kind === 'memory') {
          setStatus('Your phone ran low on memory while starting the listener, so voice can\'t run here — typing the entry still works.');
        } else if (err && err.kind === 'download') {
          setStatus('The listening tools couldn\'t load — check your connection and tap again, or type the entry below.');
        } else {
          setStatus('The listener couldn\'t start on this device — typing the entry still works.');
        }
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
          setStatus('The microphone is off for this site — you can allow it in the browser\'s site settings, or just type the entry below.');
        } else if (err && err.name === 'NotFoundError') {
          setStatus('There\'s no microphone on this device — you can still type the entry below.');
        } else {
          setStatus('The microphone didn\'t start — you can still type the entry below.');
        }
        return;
      }
      chunks = [];
      recorder = new MediaRecorder(stream);
      recorder.addEventListener('dataavailable', (e) => { if (e.data && e.data.size) chunks.push(e.data); });
      recorder.addEventListener('stop', onRecordingStopped, { once: true });
      recorder.start();
      recording = true;
      setButtons(true);
      setStatus('Listening… say the entry (like “Spent 45 dollars on groceries”), then tap Stop.');
      stopTimer = setTimeout(stopListening, MAX_RECORD_MS);
    } finally {
      busy = false;
    }
  }

  function stopListening() {
    if (!recording || !recorder) return;
    recording = false;
    if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
    setButtons(false);
    recorder.stop();
  }

  async function onRecordingStopped() {
    if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
    recorder = null;
    const blob = new Blob(chunks, { type: chunks[0] ? chunks[0].type : 'audio/webm' });
    chunks = [];
    busy = true;
    setStatus('Working out what you said…');
    try {
      const audio = await audioBlobTo16k(blob);
      const text = await transcribeAudio(audio);
      handleTranscript(text);
    } catch {
      setStatus('Something went wrong while listening — you can try again, or type the entry below.');
    } finally {
      busy = false;
    }
  }

  for (const id of ['voiceBtnList', 'voiceBtnForm']) {
    const b = $(id);
    if (b) {
      buttonLabels.set(id, b.textContent);
      b.addEventListener('click', startListening);
    }
  }

  // For the test rig: the same steps the microphone flow drives,
  // plus round-31 hooks to fail/hang a start attempt on demand.
  window.MyCashVoice = {
    handleTranscript, transcribeAudio, audioBlobTo16k, loadTranscriber,
    __failNextInit(mode) { failQueue.push(mode); },
    __setInitTimeoutMs(ms) { initTimeoutMs = ms; },
  };
})();
