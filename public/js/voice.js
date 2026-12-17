'use strict';

/* voice.js — round 30: voice entry for ONE-TIME entries.

   Tap the microphone, say the entry ("Spent 45 dollars on groceries
   yesterday"), and the Add form opens already filled in with what
   the app heard — nothing is saved until the person checks it and
   taps the form's own Add button. Bills stay form-based on purpose.

   Listening happens 100% on the device: a small speech model
   (Moonshine-tiny, ~28 MB of model + the ONNX web runtime) is
   served from this same site under /models and /vendor, downloaded
   only on the FIRST microphone tap, and cached by the service
   worker in its own cache so app updates don't evict it. The audio
   never leaves the device and is never stored. */

(function () {
  const $ = (id) => document.getElementById(id);
  const MODEL_ID = 'moonshine-tiny-ONNX';
  const MAX_RECORD_MS = 30000;

  let transcriberPromise = null;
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

  /* ---------------- the model, loaded lazily ----------------
     Nothing in here runs until the first microphone tap: the
     transformers.js bundle is a dynamic import, and the model
     files are fetched by the pipeline itself from /models. */
  async function loadTranscriber() {
    if (!transcriberPromise) {
      transcriberPromise = (async () => {
        const { pipeline, env } = await import('/vendor/transformers/transformers.min.js');
        env.allowRemoteModels = false; // self-hosted only, ever
        env.allowLocalModels = true;
        env.localModelPath = '/models/';
        env.backends.onnx.wasm.wasmPaths = '/vendor/transformers/';
        env.backends.onnx.wasm.numThreads = 1; // no cross-origin isolation here
        let lastPct = -1;
        const transcriber = await pipeline('automatic-speech-recognition', MODEL_ID, {
          dtype: 'q8',
          progress_callback: (p) => {
            if (p && p.status === 'progress' && typeof p.progress === 'number') {
              const pct = Math.floor(p.progress);
              if (pct !== lastPct) {
                lastPct = pct;
                setStatus(`Getting the listening tools… ${pct}% (a one-time download — after this, listening works right on this device.)`);
              }
            }
          },
        });
        return transcriber;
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
      setStatus('Getting the listening tools…');
      try {
        await loadTranscriber();
      } catch {
        setStatus('The listening tools couldn\'t load — check your connection and tap again, or type the entry below.');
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

  // For the test rig: the same steps the microphone flow drives.
  window.MyCashVoice = { handleTranscript, transcribeAudio, audioBlobTo16k, loadTranscriber };
})();
