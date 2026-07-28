# Samjha — functional prototype

Comprehension verification for insurance point-of-sale. Six customer languages (English, Hindi, Tamil, Telugu, Bengali, Marathi) with real-time voice in and out, and a real Gemini reasoning core (fact extraction, divergence detection, concept-transfer scoring, and function-calling receipt issuance).

## What's real

- **Reasoning/RAG:** the actual **Gemma 4** model (`gemma-4-31b-it` via the Google AI Studio API, configurable via `GEMINI_MODEL`) does every reasoning step — not a Gemini stand-in. Gemma 4 is preview capacity and occasionally returns `503 (high demand)`; every call automatically falls back through `gemma-4-31b-it → gemma-4-26b-a4b-it → gemini-flash-latest` (see `GEMINI_MODEL_CHAIN`/`GEMINI_MODEL` in `.env.example`), only advancing on a genuine capacity/rate-limit error, and a malformed-JSON response gets one repair re-ask before falling back. The Comprehension Receipt records which model actually served each session (`model_used`). It does multimodal fact extraction from the uploaded policy document(s) — any product type or layout, any number of pages/photos — RAG-style divergence detection against the clause registry, semantic concept-transfer scoring, gap-targeted re-explanation, and a genuine multi-turn function-calling loop (`fetch_product_facts`, `verify_numeric_integrity`, `log_pitch_divergence`, `flag_comprehension_gap`, `escalate_to_human`, `issue_comprehension_receipt`) that assembles the Comprehension Receipt.
- **Voice:** real-time speech in both directions via the **Gemini Live API** (`gemini-2.5-flash-native-audio-preview-09-2025`, `bidiGenerateContent` over WebSocket, `server/live.js`) — word-by-word streaming transcription while the agent/customer is still talking, and gapless streamed audio playback for explanations, in whichever of the six languages is selected. This is what actually fixes voice accuracy for Tamil/Telugu/Bengali/Marathi: the browser's own SpeechRecognition/SpeechSynthesis voice packs for those languages are frequently just absent on a given OS/browser, which is a browser limitation, not a model one. Two more fallback tiers sit behind Live so voice never goes silent: a one-shot Gemini audio-transcription/TTS REST call (`/api/transcribe`, `/api/tts`), then the browser's own Web Speech API as the last resort.
- **Extracted facts are fully editable** before the pitch is compared against them — no OCR/vision extraction is 100% correct on every real-world document, so the agent corrects or fills in whatever Gemma 4 missed, rather than the app silently working only for one clean layout.

## Setup

1. Get a Google AI Studio API key: https://aistudio.google.com/apikey
2. Copy `.env.example` to `.env` and paste your key in (make sure the key's project has access to `gemma-4-31b-it` and to the Live API model — check with a `GET /v1beta/models` call if unsure):
   ```bash
   cp .env.example .env
   ```
3. Install dependencies:
   ```bash
   npm install
   ```
4. Run:
   ```bash
   npm start
   ```
5. Open `http://localhost:3000`. Voice works in any modern browser (Live API + MediaRecorder don't need SpeechRecognition support); typing the transcript manually always works too.

## Demo flow

1. **Upload** a Benefit Illustration — one or more photos/pages, any product type or layout (a synthetic sample is included at [`sample-benefit-illustration.png`](sample-benefit-illustration.png)). Gemma 4 extracts structured facts into editable fields; review/correct anything it missed, then continue.
2. **Record or type** the agent's spoken pitch, including a deliberate mis-sell (e.g. "this is a one-time payment" for a regular-premium plan, or "guaranteed 12% return"). Analyze it — divergences are flagged with the exact clause they contradict.
3. **Generate explanations** for the 10 mandatory concepts and play them back in the true terms. Switch the customer language at any point (top right) — mid-recording or mid-explanation — and it takes effect immediately, regenerating explanations already on screen.
4. **Record or type** a customer teach-back in free recall (never yes/no). Concepts are scored on meaning. Any gap triggers a targeted re-explanation, up to 2 retries.
5. **Issue the Comprehension Receipt** — CTR score, divergence log, numeric integrity checks, comprehension gaps, and an escalation flag, all produced by a live Gemini function-calling run. Expand "Function-call audit log" to see exactly which tools the model invoked.

The stepper at the top is clickable for any step already reached, and every step has a Back button — you can always return to step 1 to upload a different document without losing the session.

## Try a mis-sell scenario

Pitch transcript to paste in step 2:
> "This is a single payment plan, you just pay once today and you're done. It's guaranteed to give you 12 percent every year, and you can take your money out anytime with no loss."

Then in step 4, have the "customer" restate it incorrectly (e.g. "I pay one time and I get 12% guaranteed") to see a comprehension gap AND a mis-selling divergence both surface, and escalation trigger.
