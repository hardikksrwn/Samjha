// Real Gemini Live API integration (bidiGenerateContent over WebSocket) for
// the voice layer. This model isn't listed by ListModels under this key but
// does resolve and accept bidiGenerateContent - verified directly against
// the API before building this. Gemma 4 is untouched by any of this: it
// still does every reasoning/RAG call (extraction, divergence, scoring,
// receipt). This file is voice-only, in two directions:
//   - STT: browser streams mic PCM in, this relays it to Gemini and streams
//     back inputTranscription text as it arrives (genuinely real-time,
//     word-by-word), which is what actually fixes accuracy for languages the
//     browser's own SpeechRecognition can't handle well (Tamil/Telugu/
//     Bengali/Marathi voice/recognition packs are frequently just absent).
//   - TTS: browser sends explanation text, this relays it to Gemini and
//     streams back audio chunks as they're generated, for gapless real-time
//     playback instead of waiting for one fully-rendered clip.
// The wire protocol to Gemini is kept entirely server-side; the browser only
// ever sees the small {type, ...} message shape defined below, so the API
// key never reaches the client and the Gemini protocol can change without
// touching frontend code.
const WebSocketServer = require("ws").Server;

const LIVE_MODEL = process.env.GEMINI_LIVE_MODEL || "gemini-2.5-flash-native-audio-preview-09-2025";

function liveUrl(apiKey) {
  return `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${apiKey}`;
}

function attachLiveVoice(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: "/ws/live" });

  wss.on("connection", (clientWs) => {
    let geminiWs = null;
    let mode = null; // "stt" | "tts"
    let turnTranscript = ""; // accumulates inputTranscription fragments across VAD-segmented turns

    const send = (obj) => {
      if (clientWs.readyState === clientWs.OPEN) clientWs.send(JSON.stringify(obj));
    };

    const closeAll = () => {
      try { if (geminiWs && geminiWs.readyState === geminiWs.OPEN) geminiWs.close(); } catch (_) {}
      try { if (clientWs.readyState === clientWs.OPEN) clientWs.close(); } catch (_) {}
    };

    const openGemini = (generationConfig, extraSetup = {}) => {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        send({ type: "error", message: "GEMINI_API_KEY is not set" });
        closeAll();
        return;
      }
      geminiWs = new WebSocket(liveUrl(apiKey));

      geminiWs.addEventListener("open", () => {
        geminiWs.send(JSON.stringify({
          setup: { model: `models/${LIVE_MODEL}`, generationConfig, ...extraSetup }
        }));
      });

      geminiWs.addEventListener("message", async (ev) => {
        let raw;
        if (typeof ev.data === "string") raw = ev.data;
        else if (ev.data instanceof Blob) raw = await ev.data.text();
        else raw = Buffer.from(ev.data).toString("utf8");

        let msg;
        try { msg = JSON.parse(raw); } catch (_) { return; }

        if (msg.setupComplete) {
          send({ type: "ready" });
          return;
        }

        const sc = msg.serverContent;
        if (!sc) return;

        if (mode === "stt" && sc.inputTranscription && sc.inputTranscription.text) {
          turnTranscript += sc.inputTranscription.text;
          send({ type: "transcript_partial", text: turnTranscript });
        }

        if (mode === "tts" && sc.modelTurn && sc.modelTurn.parts) {
          for (const part of sc.modelTurn.parts) {
            if (part.inlineData && part.inlineData.data) {
              send({ type: "audio_chunk", data: part.inlineData.data, mimeType: part.inlineData.mimeType });
            }
          }
        }

        if (sc.turnComplete) {
          if (mode === "stt") {
            send({ type: "transcript_final", text: turnTranscript });
            // don't reset turnTranscript - a single recording session may span
            // several VAD-segmented turns and the client wants the running total
          } else if (mode === "tts") {
            send({ type: "done" });
          }
        }

        if (sc.interrupted) {
          // benign - the model's own VAD segmented speech into turns; the
          // client keeps streaming, nothing to do here
        }
      });

      geminiWs.addEventListener("error", () => {
        send({ type: "error", message: "Live session unavailable" });
        closeAll();
      });

      geminiWs.addEventListener("close", (ev) => {
        if (ev.code && ev.code !== 1000 && ev.code !== 1005) {
          console.warn(`[live] gemini ws closed code=${ev.code} reason=${ev.reason}`);
        }
        if (clientWs.readyState === clientWs.OPEN) clientWs.close();
      });
    };

    clientWs.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (_) { return; }

      try {
        if (msg.type === "start_stt") {
          mode = "stt";
          turnTranscript = "";
          // This native-audio model only accepts AUDIO as a response
          // modality (TEXT alone is rejected) - it will speak a reply back
          // regardless, but the relay above only forwards audio_chunk when
          // mode is "tts", so that reply audio is simply dropped here.
          openGemini({ responseModalities: ["AUDIO"] }, { inputAudioTranscription: {} });
        } else if (msg.type === "start_tts") {
          mode = "tts";
          openGemini(
            { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } } }
          );
        } else if (msg.type === "audio_chunk" && geminiWs && geminiWs.readyState === geminiWs.OPEN) {
          geminiWs.send(JSON.stringify({
            realtimeInput: { audio: { data: msg.data, mimeType: "audio/pcm;rate=16000" } }
          }));
        } else if (msg.type === "stop_stt" && geminiWs && geminiWs.readyState === geminiWs.OPEN) {
          geminiWs.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
        } else if (msg.type === "speak" && geminiWs && geminiWs.readyState === geminiWs.OPEN) {
          geminiWs.send(JSON.stringify({
            clientContent: { turns: [{ role: "user", parts: [{ text: msg.text }] }], turnComplete: true }
          }));
        } else if (msg.type === "close") {
          closeAll();
        }
      } catch (e) {
        send({ type: "error", message: e.message });
        closeAll();
      }
    });

    clientWs.on("close", closeAll);
    clientWs.on("error", closeAll);
  });

  return wss;
}

module.exports = { attachLiveVoice };
