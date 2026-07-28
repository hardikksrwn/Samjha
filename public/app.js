const STEP_NAMES = ["Policy", "Pitch", "Explain", "Ask Questions", "Teach-back", "Receipt"];

// Every language here works for STT (recognition.lang), TTS (voice pick) and
// explanation generation (passed to /api/explain) with zero extra wiring —
// add a row and the whole app speaks it. Quality still depends on what voice
// packs / recognition models the browser/OS actually ships.
const LANGUAGES = [
  { code: "en", bcp47: "en-IN", label: "English" },
  { code: "hi", bcp47: "hi-IN", label: "Hindi" },
  { code: "ta", bcp47: "ta-IN", label: "Tamil" },
  { code: "te", bcp47: "te-IN", label: "Telugu" },
  { code: "bn", bcp47: "bn-IN", label: "Bengali" },
  { code: "mr", bcp47: "mr-IN", label: "Marathi" }
];
function langInfo(code) {
  return LANGUAGES.find((l) => l.code === code) || LANGUAGES[0];
}

// Recognition sessions currently live register themselves here so a language
// switch can be applied to them immediately instead of on the next click.
const activeRecognitions = new Set();

const state = {
  lang: "en",
  concepts: [],
  facts: null,
  divergences: [],
  explanations: {},
  conceptResults: {}, // concept_id -> {finalPassed, attempts: [...]}
  retryRound: 0,
  pendingRetryIds: [],
  sessionId: "session-" + Date.now(),
  currentStep: 1,
  highestStepReached: 1
};

function $(id) { return document.getElementById(id); }

async function postJSON(url, body, { isForm = false } = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: isForm ? undefined : { "Content-Type": "application/json" },
    body: isForm ? body : JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request to ${url} failed (${res.status})`);
  return data;
}

function conceptName(id) {
  const c = state.concepts.find((c) => c.id === id);
  return c ? c.name : id;
}

// --- sidebar nav ------------------------------------------------------------
// Any step already reached is clickable, so the user can always get back to
// step 1 to pick a different file — the only previous way back was a full
// page reload, which wiped the whole session.
function renderNav() {
  const nav = $("sidebar-nav");
  nav.innerHTML = "";
  STEP_NAMES.forEach((name, i) => {
    const n = i + 1;
    const item = document.createElement("div");
    item.className = "nav-item" + (n === state.currentStep ? " current" : n < state.currentStep ? " done" : "");
    item.innerHTML = `<span class="n">${n < state.currentStep ? "✓" : n}</span><span>${name}</span>`;
    if (n <= state.highestStepReached && n !== state.currentStep) {
      item.classList.add("clickable");
      item.addEventListener("click", () => showStep(n));
    }
    nav.appendChild(item);
  });
}

function showStep(n) {
  document.querySelectorAll(".step").forEach((el) => el.classList.remove("active"));
  $(`step-${n}`).classList.add("active");
  state.currentStep = n;
  state.highestStepReached = Math.max(state.highestStepReached, n);
  renderNav();
}

function setupBackButtons() {
  [2, 3, 4, 5, 6].forEach((n) => {
    const btn = $(`btn-back-${n}`);
    if (btn) btn.addEventListener("click", () => showStep(n - 1));
  });
}

// --- language toggle --------------------------------------------------------
// Rendered from LANGUAGES so switching is instant and reaches every live
// subsystem: in-progress mic recognition restarts on the new locale right
// away, already-generated explanations regenerate in the new language, and
// the next TTS play picks a matching voice — none of it waits for a reload
// or a new pipeline run.
function setupLangToggle() {
  const el = $("lang-toggle");
  el.innerHTML = "";
  LANGUAGES.forEach((l) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.lang = l.code;
    btn.textContent = l.label;
    btn.className = l.code === state.lang ? "active" : "";
    btn.addEventListener("click", () => setLang(l.code));
    el.appendChild(btn);
  });
}

function setLang(lang) {
  if (lang === state.lang) return;
  state.lang = lang;
  document.querySelectorAll("#lang-toggle button").forEach((b) => {
    b.classList.toggle("active", b.dataset.lang === lang);
  });

  const info = langInfo(lang);
  activeRecognitions.forEach((ctrl) => ctrl.setLanguage(info.bcp47));

  if (state.currentStep === 3 && Object.keys(state.explanations).length) {
    regenerateExplanations();
  }
}

// --- ChatGPT-voice-mode-style overlay ---------------------------------------
// A single full-screen orb overlay used for both directions: "listening"
// while the mic is capturing, "speaking" while audio plays back. Pause/Stop
// operate on `activePlayback`, a small handle whichever active tier
// registers itself under - this keeps the overlay decoupled from which of
// the three playback/capture tiers actually ended up running.
let activePlayback = null; // { pause?, resume?, stop }

const voiceOverlay = {
  show(mode) {
    this.paused = false;
    $("orb-pause-btn").style.display = mode === "speaking" ? "flex" : "none";
    $("orb-pause-btn").textContent = "⏸";
    $("voice-orb").classList.toggle("speaking", mode === "speaking");
    $("voice-orb").classList.remove("paused");
    $("voice-orb").style.setProperty("--orb-scale", "1");
    $("orb-label").textContent = mode === "speaking" ? "Speaking…" : "Listening…";
    $("orb-caption").textContent = "";
    $("voice-overlay").style.display = "flex";
  },
  setLevel(v) {
    $("voice-orb").style.setProperty("--orb-scale", (1 + Math.min(1, Math.max(0, v)) * 0.35).toFixed(3));
  },
  setCaption(text) {
    $("orb-caption").textContent = text || "";
  },
  hide() {
    $("voice-overlay").style.display = "none";
    activePlayback = null;
  }
};

function setupVoiceOverlay() {
  $("orb-pause-btn").addEventListener("click", () => {
    if (!activePlayback || !activePlayback.pause) return;
    voiceOverlay.paused = !voiceOverlay.paused;
    if (voiceOverlay.paused) activePlayback.pause(); else activePlayback.resume();
    $("orb-pause-btn").textContent = voiceOverlay.paused ? "▶" : "⏸";
    $("voice-orb").classList.toggle("paused", voiceOverlay.paused);
  });
  $("orb-stop-btn").addEventListener("click", () => {
    if (activePlayback && activePlayback.stop) activePlayback.stop();
  });
}

// --- speech synthesis (TTS) -------------------------------------------------
let voiceListWarm = false;
function warmVoiceList() {
  if (voiceListWarm || !window.speechSynthesis) return;
  voiceListWarm = true;
  window.speechSynthesis.getVoices();
  window.speechSynthesis.onvoiceschanged = () => {};
}

function pickVoice(bcp47) {
  if (!window.speechSynthesis) return null;
  const voices = window.speechSynthesis.getVoices();
  const prefix = bcp47.split("-")[0].toLowerCase();
  return (
    voices.find((v) => v.lang && v.lang.toLowerCase() === bcp47.toLowerCase()) ||
    voices.find((v) => v.lang && v.lang.toLowerCase().startsWith(prefix)) ||
    null
  );
}

function speakBrowserTTS(text, lang) {
  return new Promise((resolve) => {
    if (!window.speechSynthesis || !text) return resolve();
    const info = langInfo(lang);
    const u = new SpeechSynthesisUtterance(text);
    u.lang = info.bcp47;
    const voice = pickVoice(info.bcp47);
    if (voice) u.voice = voice;
    u.rate = 0.95;
    const finish = () => { activePlayback = null; voiceOverlay.hide(); resolve(); };
    activePlayback = {
      pause: () => window.speechSynthesis.pause(),
      resume: () => window.speechSynthesis.resume(),
      stop: () => { window.speechSynthesis.cancel(); finish(); }
    };
    u.onend = finish;
    u.onerror = finish;
    window.speechSynthesis.speak(u);
  });
}

// --- PCM <-> base64 helpers, shared by Live STT (mic -> 16kHz PCM out) and
// Live TTS (24kHz PCM in -> playable audio) ----------------------------------
function base64ToInt16(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}
function downsampleTo16kBase64(float32, inputSampleRate) {
  const ratio = inputSampleRate / 16000;
  const outLength = Math.floor(float32.length / ratio);
  const pcm16 = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const s = Math.max(-1, Math.min(1, float32[Math.floor(i * ratio)]));
    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(pcm16.buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

// Opens a Live API TTS session over our WS relay (server/live.js) and plays
// each audio chunk as it arrives (gapless scheduled playback), rather than
// waiting for one fully-rendered clip - this is the actually-real-time part
// of "real-time voice." Rejects on any failure so the caller can fall back.
function liveSpeak(text) {
  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocket(`ws://${location.host}/ws/live`);
    } catch (e) {
      return reject(e);
    }
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 24000 });
    let nextStartTime = 0;
    let scheduledAny = false;
    let settled = false;
    const readyTimeout = setTimeout(() => {
      if (!settled) { settled = true; try { ws.close(); } catch (_) {} audioCtx.close().catch(() => {}); reject(new Error("live tts timeout")); }
    }, 4000);

    ws.onopen = () => ws.send(JSON.stringify({ type: "start_tts" }));
    ws.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(readyTimeout);
      audioCtx.close().catch(() => {});
      reject(new Error("live ws error"));
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.type === "ready") {
        clearTimeout(readyTimeout);
        ws.send(JSON.stringify({ type: "speak", text }));
      } else if (msg.type === "audio_chunk") {
        if (!scheduledAny) {
          // register pause/resume/stop only once real playback is happening
          activePlayback = {
            pause: () => audioCtx.suspend(),
            resume: () => audioCtx.resume(),
            stop: () => {
              if (settled) return;
              settled = true;
              try { ws.close(); } catch (_) {}
              audioCtx.close().catch(() => {});
              activePlayback = null;
              voiceOverlay.hide();
              resolve();
            }
          };
        }
        scheduledAny = true;
        const int16 = base64ToInt16(msg.data);
        const float32 = new Float32Array(int16.length);
        for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768;
        const buffer = audioCtx.createBuffer(1, float32.length, 24000);
        buffer.copyToChannel(float32, 0);
        const source = audioCtx.createBufferSource();
        source.buffer = buffer;
        source.connect(audioCtx.destination);
        const startAt = Math.max(audioCtx.currentTime, nextStartTime);
        source.start(startAt);
        nextStartTime = startAt + buffer.duration;
      } else if (msg.type === "done") {
        ws.close();
        const remainingMs = Math.max(0, (nextStartTime - audioCtx.currentTime) * 1000);
        setTimeout(() => {
          if (settled) return;
          settled = true;
          audioCtx.close().catch(() => {});
          activePlayback = null;
          resolve();
        }, remainingMs + 50);
      } else if (msg.type === "error") {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimeout);
        try { ws.close(); } catch (_) {}
        audioCtx.close().catch(() => {});
        reject(new Error(msg.message || "live tts error"));
      }
    };
    ws.onclose = () => {
      if (!settled && !scheduledAny) {
        settled = true;
        audioCtx.close().catch(() => {});
        reject(new Error("live tts closed before audio"));
      }
    };
  });
}

// Speaks text via real Gemini models, layered: Live API streaming playback
// first (most immersive - audio starts before generation finishes), then a
// one-shot Gemini TTS call, then the browser's own voice as a last resort.
// This three-tier fallback is what keeps playback from ever going silent.
function speakText(text, lang) {
  if (!text) return Promise.resolve();
  voiceOverlay.show("speaking");
  return liveSpeak(text)
    .catch(() =>
      postJSON("/api/tts", { text })
        .then(({ audioBase64, mimeType }) => new Promise((resolve) => {
          const audio = new Audio(`data:${mimeType};base64,${audioBase64}`);
          const finish = () => { activePlayback = null; voiceOverlay.hide(); resolve(); };
          activePlayback = {
            pause: () => audio.pause(),
            resume: () => audio.play(),
            stop: finish
          };
          audio.onended = finish;
          audio.onerror = () => speakBrowserTTS(text, lang).then(resolve);
          audio.play().catch(() => speakBrowserTTS(text, lang).then(resolve));
        }))
        .catch(() => speakBrowserTTS(text, lang))
    )
    .finally(() => voiceOverlay.hide());
}

// Opens a Live API STT session over our WS relay. Streams real-time partial
// transcripts back via onPartial as words arrive; onFinal fires with the
// accumulated transcript once the caller sends stop(). onFailure fires at
// most once and means the caller should fall back to another tier.
function openLiveSTT({ onPartial, onFinal, onFailure }) {
  let ws;
  try {
    ws = new WebSocket(`ws://${location.host}/ws/live`);
  } catch (e) {
    onFailure(e);
    return null;
  }
  let ready = false;
  let failed = false;
  const fail = (e) => { if (!failed) { failed = true; onFailure(e); } };
  const readyTimeout = setTimeout(() => { if (!ready) { fail(new Error("live stt timeout")); try { ws.close(); } catch (_) {} } }, 4000);

  ws.onopen = () => ws.send(JSON.stringify({ type: "start_stt" }));
  ws.onerror = () => fail(new Error("live ws error"));
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (_) { return; }
    if (msg.type === "ready") { ready = true; clearTimeout(readyTimeout); }
    else if (msg.type === "transcript_partial") onPartial(msg.text);
    else if (msg.type === "transcript_final") onFinal(msg.text);
    else if (msg.type === "error") fail(new Error(msg.message || "live stt error"));
  };
  return {
    sendAudioChunk(base64) { if (ready && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "audio_chunk", data: base64 })); },
    stop() { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "stop_stt" })); },
    close() { try { ws.close(); } catch (_) {} }
  };
}

// --- speech capture mic buttons ----------------------------------------------
// Three redundant tiers so voice never goes silent or wrong-language, worst
// case first: (1) Live API streaming transcription - real-time, and the one
// that actually covers all six languages accurately; (2) a recorded clip sent
// to Gemini's one-shot audio transcription if Live never became ready or came
// back empty; (3) the browser's own SpeechRecognition, which is what was
// silently failing for Tamil/Telugu/Bengali/Marathi before (missing voice
// packs on most systems) - kept only as a last-resort caption layer now, and
// no longer something the mic button's availability depends on.
// Also: a mic-level meter, elapsed timer, and (for the Web Speech layer only)
// a language switch fired mid-recording restarts captions on the new locale.
function setupMicButton(btnId, taId, statusId) {
  const btn = $(btnId), ta = $(taId), status = $(statusId);
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const originalLabel = btn.textContent;

  const row = btn.closest(".row");
  const caption = document.createElement("div");
  caption.className = "live-caption";
  caption.style.display = "none";
  caption.innerHTML = `<span class="mic-level"><span class="bar"></span></span><span class="interim-text"></span><span class="rec-timer"></span>`;
  row.insertAdjacentElement("afterend", caption);
  const levelBar = caption.querySelector(".bar");
  const interimEl = caption.querySelector(".interim-text");
  const timerEl = caption.querySelector(".rec-timer");

  let recognition = null;
  let recording = false;
  let userStopped = true;
  let base = ""; // Web Speech accumulator (fallback-tier text)
  let preExistingText = "";
  let currentBcp47 = langInfo(state.lang).bcp47;
  let audioCtx = null, analyser = null, micStream = null, rafId = null, timerInterval = null, startTime = null;
  let liveSession = null, liveFinalText = "";
  let mediaRecorder = null, recordedChunks = [];

  function startTimer() {
    startTime = Date.now();
    timerInterval = setInterval(() => {
      const s = Math.floor((Date.now() - startTime) / 1000);
      timerEl.textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
    }, 250);
  }
  function stopTimer() {
    clearInterval(timerInterval);
    timerEl.textContent = "";
  }
  function teardownAudioPipeline() {
    if (rafId) cancelAnimationFrame(rafId);
    if (audioCtx) audioCtx.close().catch(() => {});
    if (micStream) micStream.getTracks().forEach((t) => t.stop());
    rafId = null; audioCtx = null; analyser = null; micStream = null; mediaRecorder = null;
    levelBar.style.width = "0%";
  }
  function stopMediaRecorderAndWait() {
    return new Promise((resolve) => {
      if (!mediaRecorder || mediaRecorder.state === "inactive") return resolve();
      mediaRecorder.onstop = () => resolve();
      mediaRecorder.stop();
    });
  }

  function createRecognition() {
    const r = new SR();
    r.continuous = true;
    r.interimResults = true;
    r.lang = currentBcp47;
    r.onresult = (e) => {
      let finalText = "", interimText = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText += t + " ";
        else interimText += t;
      }
      if (finalText) base = (base + finalText).trim() + " ";
      ta.value = (base + interimText).trim();
      if (!interimEl.textContent) { interimEl.textContent = interimText; voiceOverlay.setCaption(interimText); } // Live partials take priority if present
    };
    r.onerror = () => { /* Web Speech is a background fallback layer now — a failure here is not user-facing */ };
    r.onend = () => {
      if (recording && !userStopped) {
        try { recognition = createRecognition(); recognition.start(); } catch (_) {}
      }
      // teardown when the user actually stopped is owned by finishRecording()
    };
    return r;
  }

  async function finishRecording() {
    status.textContent = "Finishing up…";
    await stopMediaRecorderAndWait();
    if (liveSession) { liveSession.stop(); }
    await new Promise((r) => setTimeout(r, 800)); // brief window for the Live session's final transcript
    if (liveSession) { liveSession.close(); liveSession = null; }

    let resolvedText = liveFinalText.trim();

    if (!resolvedText && recordedChunks.length) {
      status.textContent = "Transcribing accurately via Gemini…";
      try {
        const blob = new Blob(recordedChunks, { type: (mediaRecorder && mediaRecorder.mimeType) || "audio/webm" });
        const fd = new FormData();
        fd.append("audio", blob, "clip.webm");
        fd.append("language", state.lang);
        const { transcript } = await postJSON("/api/transcribe", fd, { isForm: true });
        resolvedText = (transcript || "").trim();
      } catch (e) {
        resolvedText = "";
      }
    }

    if (resolvedText) ta.value = (preExistingText + resolvedText).trim();
    // else: leave ta.value exactly as the Web Speech fallback already wrote it

    recording = false;
    activeRecognitions.delete(controller);
    btn.classList.remove("recording");
    btn.textContent = originalLabel;
    status.textContent = "";
    caption.style.display = "none";
    interimEl.textContent = "";
    teardownAudioPipeline();
    stopTimer();
    voiceOverlay.hide();
  }

  const controller = {
    setLanguage(bcp47) {
      currentBcp47 = bcp47;
      if (recording && recognition) {
        recognition.onend = null;
        recognition.stop();
        recognition = createRecognition();
        recognition.start();
      }
    }
  };

  btn.addEventListener("click", async () => {
    if (recording) {
      userStopped = true;
      if (recognition) recognition.stop();
      finishRecording();
      return;
    }

    preExistingText = ta.value ? ta.value.trim() + " " : "";
    base = preExistingText;
    liveFinalText = "";
    recordedChunks = [];
    recording = true;
    userStopped = false;
    activeRecognitions.add(controller);
    btn.classList.add("recording");
    btn.textContent = "⏹ Stop recording";
    status.textContent = `Listening in ${langInfo(state.lang).label}…`;
    caption.style.display = "flex";
    interimEl.textContent = "";
    startTimer();
    voiceOverlay.show("listening");
    activePlayback = { stop: () => btn.click() };

    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      status.textContent = "Microphone permission denied — type the transcript directly.";
      recording = false;
      activeRecognitions.delete(controller);
      btn.classList.remove("recording");
      btn.textContent = originalLabel;
      caption.style.display = "none";
      stopTimer();
      voiceOverlay.hide();
      return;
    }

    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const source = audioCtx.createMediaStreamSource(micStream);

    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    const levelData = new Uint8Array(analyser.frequencyBinCount);
    const tick = () => {
      analyser.getByteFrequencyData(levelData);
      const avg = levelData.reduce((a, b) => a + b, 0) / levelData.length;
      levelBar.style.width = Math.min(100, (avg / 130) * 100) + "%";
      voiceOverlay.setLevel(avg / 130);
      rafId = requestAnimationFrame(tick);
    };
    tick();

    liveSession = openLiveSTT({
      onPartial: (text) => { interimEl.textContent = text; voiceOverlay.setCaption(text); },
      onFinal: (text) => { liveFinalText = text; },
      onFailure: () => { /* recordedChunks / Web Speech tiers cover this in finishRecording() */ }
    });
    const processor = audioCtx.createScriptProcessor(4096, 1, 1);
    const muteGain = audioCtx.createGain();
    muteGain.gain.value = 0; // process the mic signal without looping it back out the speakers
    source.connect(processor);
    processor.connect(muteGain);
    muteGain.connect(audioCtx.destination);
    processor.onaudioprocess = (e) => {
      if (!liveSession) return;
      const input = e.inputBuffer.getChannelData(0);
      liveSession.sendAudioChunk(downsampleTo16kBase64(input, audioCtx.sampleRate));
    };

    if (window.MediaRecorder) {
      const mimeCandidate = ["audio/webm", "audio/ogg"].find((t) => MediaRecorder.isTypeSupported(t)) || "";
      mediaRecorder = new MediaRecorder(micStream, mimeCandidate ? { mimeType: mimeCandidate } : undefined);
      mediaRecorder.ondataavailable = (e) => { if (e.data.size) recordedChunks.push(e.data); };
      mediaRecorder.start();
    }

    if (SR) {
      currentBcp47 = langInfo(state.lang).bcp47;
      recognition = createRecognition();
      recognition.start();
    }
  });
}

// --- step 1: fact extraction ------------------------------------------------
// Category drives the fact card's left-border color (see .cat-* in
// styles.css) — purely visual grouping, not used in any request payload.
const FACT_FIELDS = [
  ["product_name", "Product", "text", "meta"],
  ["product_code", "Product code", "text", "meta"],
  ["product_type", "Product type", "text", "meta"],
  ["premium_type", "Premium type (single/regular/limited)", "text", "premium"],
  ["premium_amount", "Premium amount", "number", "premium"],
  ["premium_frequency", "Frequency", "text", "premium"],
  ["premium_paying_term_years", "Premium paying term (yrs)", "number", "premium"],
  ["policy_term_years", "Policy term (yrs)", "number", "premium"],
  ["sum_assured", "Sum assured", "number", "meta"],
  ["guaranteed_maturity_value", "Guaranteed maturity value", "number", "guarantee"],
  ["guaranteed_benefits_note", "Guaranteed benefits note", "text", "guarantee"],
  ["fund_value_note", "Fund value note (ULIP)", "text", "terms"],
  ["surrender_value_note", "Surrender value note", "text", "risk"],
  ["lock_in_years", "Lock-in (yrs)", "number", "risk"],
  ["death_benefit_amount", "Death benefit amount", "number", "guarantee"],
  ["death_benefit_note", "Death benefit notes", "text", "guarantee"],
  ["survival_benefit_note", "Survival benefit note", "text", "guarantee"],
  ["free_look_days", "Free-look period (days)", "number", "terms"],
  ["other_notes", "Other notes", "text", "meta"]
];

// Every field renders as an editable input, not a read-only card: no OCR/VLM
// extraction is going to be 100% correct on every real-world document layout,
// so the agent can correct or fill in whatever Gemma 4 missed or misread
// before the pitch is compared against it. Editing here updates state.facts
// directly — nothing else in the pipeline hardcodes or overrides these values.
function renderFacts(facts) {
  const grid = $("facts-grid");
  grid.innerHTML = "";

  if (typeof facts.extraction_confidence === "number") {
    const pct = Math.round(facts.extraction_confidence * 100);
    const banner = document.createElement("div");
    banner.className = "confidence-banner " + (pct >= 75 ? "ok" : pct >= 45 ? "warn" : "danger");
    banner.textContent = `Extraction confidence: ${pct}%` + (pct < 75 ? " — review and correct the fields below before continuing." : "");
    grid.appendChild(banner);
  }
  if (Array.isArray(facts.unreadable_or_missing_fields) && facts.unreadable_or_missing_fields.length) {
    const banner = document.createElement("div");
    banner.className = "confidence-banner warn";
    banner.textContent = `Not legible in the document — fill in manually if known: ${facts.unreadable_or_missing_fields.join(", ")}`;
    grid.appendChild(banner);
  }

  const fieldsWrap = document.createElement("div");
  fieldsWrap.className = "facts-grid-inner";
  FACT_FIELDS.forEach(([key, label, type, category], i) => {
    const card = document.createElement("div");
    card.className = `fact-card cat-${category}`;
    card.style.animationDelay = `${i * 35}ms`;
    const val = facts[key];
    const input = document.createElement("input");
    input.type = type;
    if (type === "number") input.step = "any";
    input.value = val === null || val === undefined ? "" : val;
    input.placeholder = "not stated in document";
    input.addEventListener("input", () => {
      const raw = input.value;
      state.facts[key] = raw === "" ? null : (type === "number" ? Number(raw) : raw);
    });
    card.innerHTML = `<div class="label">${label}</div>`;
    card.appendChild(input);
    fieldsWrap.appendChild(card);
  });
  grid.appendChild(fieldsWrap);

  [
    ["non_guaranteed_illustrated_rates", "Illustrated (non-guaranteed) rates", (r) => `${r.scenario}: ${r.maturity_value}`],
    ["surrender_values_by_year", "Surrender values by year", (r) => `Yr ${r.year}: ${r.value}`]
  ].forEach(([key, label, fmt]) => {
    const val = facts[key];
    if (Array.isArray(val) && val.length) {
      const card = document.createElement("div");
      card.className = "fact-card fact-card-wide";
      card.innerHTML = `<div class="label">${label}</div><div class="value">${val.map(fmt).join(" · ")}</div>`;
      grid.appendChild(card);
    }
  });
}

function setupStep1() {
  $("policy-file").addEventListener("change", () => {
    const files = $("policy-file").files;
    $("file-list").textContent = files.length
      ? `${files.length} file(s) selected: ${Array.from(files).map((f) => f.name).join(", ")}`
      : "";
  });

  $("btn-extract").addEventListener("click", async () => {
    const fileInput = $("policy-file");
    if (!fileInput.files.length) {
      $("extract-status").textContent = "Choose one or more files first (front/back pages, multiple photos, or a PDF).";
      return;
    }
    const hasDownstreamProgress = state.divergences.length || Object.keys(state.explanations).length || Object.keys(state.conceptResults).length;
    if (hasDownstreamProgress && !confirm("Re-extracting will discard the pitch analysis, explanations and teach-back progress made so far in this session. Continue?")) {
      return;
    }
    $("extract-status").innerHTML = '<span class="spinner"></span> Extracting facts from document…';
    $("btn-extract").disabled = true;
    try {
      const fd = new FormData();
      Array.from(fileInput.files).forEach((f) => fd.append("policyFile", f));
      const { facts } = await postJSON("/api/extract-facts", fd, { isForm: true });
      state.facts = facts;
      state.divergences = [];
      state.explanations = {};
      state.conceptResults = {};
      state.retryRound = 0;
      renderFacts(facts);
      $("extract-status").textContent = "Facts extracted — review and correct any field below before continuing.";
      $("btn-to-pitch").disabled = false;
    } catch (e) {
      $("extract-status").innerHTML = `<span class="error-line">${e.message}</span>`;
    } finally {
      $("btn-extract").disabled = false;
    }
  });

  $("btn-to-pitch").addEventListener("click", () => showStep(2));

  setupMicButton("btn-record-pitch", "pitch-transcript", "pitch-rec-status");
}

// --- step 2: pitch analysis -------------------------------------------------
function renderDivergences(divergences) {
  const list = $("divergence-list");
  list.innerHTML = "";
  if (!divergences.length) {
    list.innerHTML = '<p class="hint">No material divergences detected between the spoken pitch and the policy document.</p>';
    return;
  }
  divergences.forEach((d) => {
    const div = document.createElement("div");
    div.className = `divergence ${d.severity}`;
    div.innerHTML = `<span class="sev">${d.severity}</span><strong>${d.concept_id ? d.concept_id + " — " : ""}${conceptName(d.concept_id) || ""}</strong>
      <div>Claim: "${d.claim}"</div>
      <div class="clause">Policy says: ${d.clause}</div>
      ${d.rationale ? `<div class="clause">${d.rationale}</div>` : ""}`;
    list.appendChild(div);
  });
}

function setupStep2() {
  $("btn-analyze").addEventListener("click", async () => {
    const transcript = $("pitch-transcript").value.trim();
    if (!transcript) {
      $("analyze-status").textContent = "Record or type the agent's pitch first.";
      return;
    }
    $("analyze-status").innerHTML = '<span class="spinner"></span> Comparing pitch against policy…';
    $("btn-analyze").disabled = true;
    try {
      const { divergences } = await postJSON("/api/analyze-pitch", { facts: state.facts, pitchTranscript: transcript });
      state.divergences = divergences;
      renderDivergences(divergences);
      $("analyze-status").textContent = `${divergences.length} divergence(s) found.`;
      $("btn-to-explain").disabled = false;
    } catch (e) {
      $("analyze-status").innerHTML = `<span class="error-line">${e.message}</span>`;
    } finally {
      $("btn-analyze").disabled = false;
    }
  });

  $("btn-to-explain").addEventListener("click", () => showStep(3));
}

// --- step 3: explanations (TTS) ---------------------------------------------
function renderConceptList() {
  const list = $("concept-list");
  list.innerHTML = "";
  state.concepts.forEach((c) => {
    const row = document.createElement("div");
    row.className = "concept-row";
    row.id = `concept-row-${c.id}`;
    row.innerHTML = `<span class="cid">${c.id}</span><span class="cname">${c.name}</span><button class="play-btn" data-id="${c.id}">▶ Play</button>`;
    list.appendChild(row);
  });
  list.querySelectorAll(".play-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      await speakText(state.explanations[id], state.lang);
      $(`concept-row-${id}`).classList.add("played");
    });
  });
}

// Called by setLang() when the customer language changes while explanations
// are already on screen — regenerates them in the new language immediately
// rather than waiting for the user to notice and re-click "Generate".
async function regenerateExplanations() {
  $("explain-status").innerHTML = '<span class="spinner"></span> Switching explanation language…';
  try {
    const allIds = state.concepts.map((c) => c.id);
    const { explanations } = await postJSON("/api/explain", { facts: state.facts, conceptIds: allIds, language: state.lang });
    explanations.forEach((e) => { state.explanations[e.concept_id] = e.text; });
    renderConceptList();
    $("explain-status").textContent = `Explanations regenerated in ${langInfo(state.lang).label}.`;
  } catch (e) {
    $("explain-status").innerHTML = `<span class="error-line">${e.message}</span>`;
  }
}

function setupStep3() {
  $("btn-generate-explanations").addEventListener("click", async () => {
    if (!state.facts) return;
    $("explain-status").innerHTML = '<span class="spinner"></span> Generating plain-language explanations…';
    $("btn-generate-explanations").disabled = true;
    try {
      const allIds = state.concepts.map((c) => c.id);
      const { explanations } = await postJSON("/api/explain", { facts: state.facts, conceptIds: allIds, language: state.lang });
      explanations.forEach((e) => { state.explanations[e.concept_id] = e.text; });
      renderConceptList();
      $("explain-status").textContent = "Ready. Play each concept, or play all.";
      $("btn-play-all").disabled = false;
      $("btn-to-qa").disabled = false;
    } catch (e) {
      $("explain-status").innerHTML = `<span class="error-line">${e.message}</span>`;
    } finally {
      $("btn-generate-explanations").disabled = false;
    }
  });

  $("btn-play-all").addEventListener("click", async () => {
    $("btn-play-all").disabled = true;
    for (const c of state.concepts) {
      if (state.explanations[c.id]) {
        await speakText(state.explanations[c.id], state.lang);
        $(`concept-row-${c.id}`).classList.add("played");
      }
    }
    $("btn-play-all").disabled = false;
  });

  $("btn-to-qa").addEventListener("click", () => showStep(4));
}

// --- step 4: grounded follow-up Q&A ------------------------------------------
// "Do you have any other questions?" — free-form voice questions answered
// strictly from the extracted facts + clause registry (never a generic
// answer, and never anything outside this policy). This loops as many times
// as the customer wants; there's no automatic exit, just the explicit
// "no more questions" button, since detecting "no" reliably from speech
// across six languages is fragile and this is a safer, always-correct exit.
function renderQAEntry(question, answer, offTopic) {
  const log = $("qa-log");
  const item = document.createElement("div");
  item.className = "qa-item";
  item.innerHTML = `<div class="q">Q: ${question}</div><div class="a">${answer}</div>${offTopic ? '<div class="off-topic">Redirected back to the policy — the question wasn\'t about it.</div>' : ""}`;
  log.appendChild(item);
}

function setupStepQA() {
  setupMicButton("btn-record-question", "question-transcript", "qa-status");

  $("btn-ask-prompt").addEventListener("click", async () => {
    const info = langInfo(state.lang);
    const prompts = {
      en: "Do you have any other questions about the policy?",
      hi: "Kya aapke policy ke baare mein aur koi sawaal hai?",
      ta: "Policy patri vera edhavadhu kelvi irukka?",
      te: "Policy gurinchi inkā ēmaina prashnalu unnāyā?",
      bn: "Apnar ki policy sombondhe aro kono proshno ache?",
      mr: "Tumhala policy baddal ajun kahi prashna aahet ka?"
    };
    await speakText(prompts[info.code] || prompts.en, state.lang);
  });

  $("btn-ask").addEventListener("click", async () => {
    const question = $("question-transcript").value.trim();
    if (!question) {
      $("qa-status").textContent = "Record or type a question first.";
      return;
    }
    $("qa-status").innerHTML = '<span class="spinner"></span> Finding the answer in the policy…';
    $("btn-ask").disabled = true;
    try {
      const { answer, offTopic } = await postJSON("/api/answer-question", {
        facts: state.facts,
        question,
        language: state.lang
      });
      renderQAEntry(question, answer, offTopic);
      $("question-transcript").value = "";
      $("qa-status").textContent = "";
      await speakText(answer, state.lang);
    } catch (e) {
      $("qa-status").innerHTML = `<span class="error-line">${e.message}</span>`;
    } finally {
      $("btn-ask").disabled = false;
    }
  });

  $("btn-to-teachback").addEventListener("click", () => showStep(5));
}

// --- step 5: teach-back scoring + retry loop ---------------------------------
function renderScoreResults() {
  const container = $("score-results");
  container.innerHTML = "";
  state.concepts.forEach((c) => {
    const r = state.conceptResults[c.id];
    if (!r) return;
    const lastAttempt = r.attempts[r.attempts.length - 1];
    const row = document.createElement("div");
    row.className = `score-row ${r.finalPassed ? "pass" : "fail"}`;
    row.innerHTML = `<span class="badge">${r.finalPassed ? "UNDERSTOOD" : "GAP"}</span>
      <strong>${c.id} — ${c.name}</strong>
      <span class="rationale">${lastAttempt ? lastAttempt.rationale : ""} (attempt ${r.attempts.length}, confidence ${lastAttempt ? lastAttempt.confidence : "?"})</span>`;
    container.appendChild(row);
  });
}

async function scoreConcepts(conceptIds, transcript, attemptNumberOverride) {
  const { results } = await postJSON("/api/score-teachback", {
    facts: state.facts,
    customerTranscript: transcript,
    conceptIds
  });
  results.forEach((r) => {
    if (!state.conceptResults[r.concept_id]) {
      state.conceptResults[r.concept_id] = { attempts: [] };
    }
    const entry = state.conceptResults[r.concept_id];
    entry.finalPassed = r.passed;
    entry.attempts.push({
      attempt: attemptNumberOverride || entry.attempts.length + 1,
      passed: r.passed,
      confidence: r.confidence,
      rationale: r.rationale,
      transcript
    });
  });
  return results;
}

async function startRetryRound(failedIds) {
  state.pendingRetryIds = failedIds;
  $("retry-panel").style.display = "block";
  $("retry-attempt-num").textContent = state.retryRound;
  $("retry-transcript").value = "";

  const passedIds = state.concepts.map((c) => c.id).filter((id) => state.conceptResults[id] && state.conceptResults[id].finalPassed);
  const passedNames = passedIds.map(conceptName);
  const { explanations } = await postJSON("/api/explain", {
    facts: state.facts,
    conceptIds: failedIds,
    language: state.lang,
    alreadyCovered: passedNames
  });
  state.retryExplanationText = explanations.map((e) => e.text).join(" ");
}

function setupStepTeachback() {
  setupMicButton("btn-record-teachback", "teachback-transcript", "teachback-rec-status");
  setupMicButton("btn-record-retry", "retry-transcript", "teachback-rec-status");

  $("btn-score").addEventListener("click", async () => {
    const transcript = $("teachback-transcript").value.trim();
    if (!transcript) {
      $("score-status").textContent = "Record or type the customer's response first.";
      return;
    }
    $("score-status").innerHTML = '<span class="spinner"></span> Scoring understanding…';
    $("btn-score").disabled = true;
    try {
      const allIds = state.concepts.map((c) => c.id);
      await scoreConcepts(allIds, transcript, 1);
      renderScoreResults();
      const failed = allIds.filter((id) => !state.conceptResults[id].finalPassed);
      if (failed.length && state.retryRound < 2) {
        state.retryRound += 1;
        $("score-status").textContent = `${failed.length} concept(s) not yet understood. Preparing a targeted re-explanation…`;
        await startRetryRound(failed);
      } else {
        $("score-status").textContent = failed.length ? "Retries exhausted." : "All mandatory concepts understood.";
        $("retry-panel").style.display = "none";
        $("btn-to-receipt").disabled = false;
      }
    } catch (e) {
      $("score-status").innerHTML = `<span class="error-line">${e.message}</span>`;
    } finally {
      $("btn-score").disabled = false;
    }
  });

  $("btn-play-retry").addEventListener("click", async () => {
    await speakText(state.retryExplanationText, state.lang);
  });

  $("btn-score-retry").addEventListener("click", async () => {
    const transcript = $("retry-transcript").value.trim();
    if (!transcript) return;
    try {
      const ids = state.pendingRetryIds;
      await scoreConcepts(ids, transcript);
      renderScoreResults();
      const stillFailed = ids.filter((id) => !state.conceptResults[id].finalPassed);
      if (stillFailed.length && state.retryRound < 2) {
        state.retryRound += 1;
        await startRetryRound(stillFailed);
      } else {
        $("retry-panel").style.display = "none";
        $("btn-to-receipt").disabled = false;
      }
    } catch (e) {
      alert(e.message);
    }
  });

  $("btn-to-receipt").addEventListener("click", async () => {
    showStep(6);
    await issueReceipt();
  });
}

// --- step 6: receipt ---------------------------------------------------------
function renderReceipt(receipt, auditLog) {
  const body = $("receipt-body");
  const ctrClass = receipt.concept_transfer_rate >= 85 ? "ok" : receipt.concept_transfer_rate >= 60 ? "warn" : "danger";

  let html = `<div class="ctr-gauge"><span class="num ${ctrClass}">${receipt.concept_transfer_rate}%</span><span>Concept Transfer Rate (${receipt.concepts_passed}/${receipt.concepts_total} mandatory concepts)</span></div>`;

  if (receipt.escalation && receipt.escalation.escalated) {
    html += `<div class="escalation-banner">⚠ Escalated to human review — ${receipt.escalation.reason}</div>`;
  } else {
    html += `<div class="no-escalation-banner">No escalation triggered.</div>`;
  }

  if (receipt.model_summary) {
    html += `<p>${receipt.model_summary}</p>`;
  }

  html += `<h3 style="margin-bottom:4px;">Mis-selling divergences (${receipt.mis_selling_divergences.length})</h3>`;
  if (!receipt.mis_selling_divergences.length) {
    html += `<p class="hint">None logged.</p>`;
  } else {
    receipt.mis_selling_divergences.forEach((d) => {
      html += `<div class="divergence ${d.severity}"><span class="sev">${d.severity}</span>${d.claim} <div class="clause">Clause: ${d.clause}</div></div>`;
    });
  }

  html += `<h3 style="margin-bottom:4px;">Numeric integrity checks (${receipt.numeric_integrity_checks.length})</h3>`;
  if (!receipt.numeric_integrity_checks.length) {
    html += `<p class="hint">None run.</p>`;
  } else {
    receipt.numeric_integrity_checks.forEach((n) => {
      html += `<div class="score-row ${n.verdict === "MATCH" ? "pass" : "fail"}"><span class="badge">${n.verdict}</span> spoken: "${n.spoken}" vs policy: "${n.policyValue}" (${n.fieldType})</div>`;
    });
  }

  html += `<h3 style="margin-bottom:4px;">Comprehension gaps (${receipt.comprehension_gaps.length})</h3>`;
  if (!receipt.comprehension_gaps.length) {
    html += `<p class="hint">None — all mandatory concepts understood.</p>`;
  } else {
    receipt.comprehension_gaps.forEach((g) => {
      html += `<div class="score-row fail"><span class="badge">GAP</span> ${g.concept_id} — ${conceptName(g.concept_id)} (attempt ${g.attempt}): "${g.transcript}"</div>`;
    });
  }

  body.innerHTML = html;
  $("audit-log").textContent = JSON.stringify(auditLog, null, 2);
  $("receipt-status").textContent = `Session ${receipt.sessionId} — generated ${new Date(receipt.generatedAt).toLocaleString()}${receipt.model_used ? ` — served by ${receipt.model_used}` : ""}`;
}

async function issueReceipt() {
  $("receipt-status").innerHTML = '<span class="spinner"></span> Assembling receipt via Gemini function calling…';
  try {
    const conceptResults = state.concepts
      .map((c) => {
        const r = state.conceptResults[c.id];
        if (!r) return null;
        return { concept_id: c.id, finalPassed: r.finalPassed, attempts: r.attempts };
      })
      .filter(Boolean);

    const { receipt, auditLog } = await postJSON("/api/issue-receipt", {
      facts: state.facts,
      divergences: state.divergences,
      conceptResults,
      sessionId: state.sessionId
    });
    renderReceipt(receipt, auditLog);
  } catch (e) {
    $("receipt-status").innerHTML = `<span class="error-line">${e.message}</span>`;
  }
}

function setupStepReceipt() {
  $("btn-restart").addEventListener("click", () => location.reload());
}

// --- init ---------------------------------------------------------------
async function init() {
  warmVoiceList();
  setupVoiceOverlay();
  setupLangToggle();
  setupBackButtons();
  renderNav();
  const { concepts } = await fetch("/api/concepts").then((r) => r.json()).catch(() => ({ concepts: [] }));
  state.concepts = concepts;
  setupStep1();
  setupStep2();
  setupStep3();
  setupStepQA();
  setupStepTeachback();
  setupStepReceipt();
  showStep(1);
}

init();
