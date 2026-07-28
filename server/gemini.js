const { GoogleGenerativeAI, SchemaType } = require("@google/generative-ai");

// Real Gemma 4, not a stand-in: this API key exposes gemma-4-31b-it directly,
// and it has verified multimodal input + native function calling support.
// Gemma 4 does not honor generationConfig.responseMimeType (it reasons in
// prose before/around the JSON), so extractJSON() below pulls the final JSON
// value out of whatever prose wraps it instead of assuming the whole
// response body is JSON.
//
// Gemma 4 is a preview-capacity model and occasionally returns 503 (high
// demand). GEMINI_MODEL (or GEMINI_MODEL_CHAIN) can override this list;
// otherwise every call tries these in order, only advancing on a retryable
// capacity/rate-limit error, verified to also support multimodal input and
// function calling.
const DEFAULT_MODEL_CHAIN = ["gemma-4-31b-it", "gemma-4-26b-a4b-it", "gemini-flash-latest"];

function buildModelChain() {
  // GEMINI_MODEL_CHAIN is an explicit, exhaustive override (no auto fallback
  // added). GEMINI_MODEL alone just picks which model goes first - it does
  // NOT collapse the chain down to a single model, otherwise setting it (as
  // most people will, to "gemma-4-31b-it") would silently disable fallback.
  if (process.env.GEMINI_MODEL_CHAIN) {
    const list = process.env.GEMINI_MODEL_CHAIN.split(",").map((m) => m.trim()).filter(Boolean);
    if (list.length) return list;
  }
  if (process.env.GEMINI_MODEL) {
    const primary = process.env.GEMINI_MODEL.trim();
    return [primary, ...DEFAULT_MODEL_CHAIN.filter((m) => m !== primary)];
  }
  return DEFAULT_MODEL_CHAIN;
}

const MODEL_CHAIN = buildModelChain();
const MODEL_NAME = MODEL_CHAIN[0];

// 503 (overloaded/high demand), 429 (rate limit/quota) and generic 500s are
// worth retrying on the next model in the chain; anything else (bad request,
// auth failure, invalid schema) will fail identically on every model, so
// don't waste the fallback attempts on it.
function isRetryableError(err) {
  const msg = (err && err.message) || "";
  return /\[(429|500|503)\b/.test(msg) || /RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|high demand|rate limit/i.test(msg);
}

function getApiKey() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error(
      "GEMINI_API_KEY is not set. Add it to .env (see .env.example) and restart the server."
    );
    err.status = 500;
    throw err;
  }
  return apiKey;
}

function getClient() {
  return new GoogleGenerativeAI(getApiKey());
}

// --- Voice, still real Gemini/Gemma - just not the bidirectional Live API --
// This API key's model catalog has no model exposing bidiGenerateContent (the
// Live API's streaming method) - verified via ListModels, not assumed. What
// IS available and real: dedicated Gemini audio-output (TTS) models and
// ordinary multimodal audio-input transcription on the generateContent models
// already used elsewhere in this file. Both are used here instead of the
// browser's own SpeechSynthesis/SpeechRecognition, which is what was actually
// failing for Tamil/Telugu/Bengali/Marathi (those voice/recognition packs are
// frequently missing on the OS/browser, not a Gemini limitation). The SDK
// version pinned here (0.21.0) predates responseModalities/speechConfig, so
// these two call the REST endpoint directly with fetch instead of the SDK.
const TTS_MODEL_CHAIN = (process.env.GEMINI_TTS_MODEL_CHAIN || "gemini-2.5-flash-preview-tts,gemini-2.5-pro-preview-tts")
  .split(",").map((m) => m.trim()).filter(Boolean);
const ASR_MODEL_CHAIN = (process.env.GEMINI_ASR_MODEL_CHAIN || "gemini-2.5-flash,gemini-2.0-flash")
  .split(",").map((m) => m.trim()).filter(Boolean);

async function restGenerateContent(modelName, body) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${getApiKey()}`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
  );
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`[${res.status}] ${(json.error && json.error.message) || res.statusText}`);
    throw err;
  }
  return json;
}

// Synthesizes speech for already-translated text (the explanation text is
// generated in the target language upstream by Gemma 4, so the TTS model
// just has to speak what it's given - it infers the language from the script).
// Returns a ready-to-play WAV buffer, or throws if every model in the chain
// is unavailable - caller falls back to browser TTS rather than surfacing a
// hard failure to the customer-facing flow.
async function generateSpeech(text) {
  const { parseSampleRate, pcmToWav } = require("./audio");
  let lastErr;
  for (const modelName of TTS_MODEL_CHAIN) {
    try {
      const json = await restGenerateContent(modelName, {
        contents: [{ role: "user", parts: [{ text }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } }
        }
      });
      const part = json.candidates?.[0]?.content?.parts?.[0];
      const inline = part && part.inlineData;
      if (!inline || !inline.data) throw new Error("no audio returned");
      const pcm = Buffer.from(inline.data, "base64");
      const wav = pcmToWav(pcm, parseSampleRate(inline.mimeType));
      return { audioBuffer: wav, mimeType: "audio/wav", modelUsed: modelName };
    } catch (e) {
      if (isRetryableError(e) && modelName !== TTS_MODEL_CHAIN[TTS_MODEL_CHAIN.length - 1]) {
        console.warn(`[gemini-tts] ${modelName} unavailable (${e.message.slice(0, 120)}), falling back...`);
        lastErr = e;
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

// Transcribes a recorded audio clip verbatim in the stated language. This is
// what actually drives ASR accuracy for the app now, instead of the browser's
// SpeechRecognition (whose language/accuracy support for Indian languages
// other than Hindi is inconsistent across OS/browser combinations).
async function transcribeAudio({ buffer, mimeType, languageName }) {
  let lastErr;
  for (const modelName of ASR_MODEL_CHAIN) {
    try {
      const json = await restGenerateContent(modelName, {
        contents: [
          {
            role: "user",
            parts: [
              {
                text: `Transcribe this audio verbatim in ${languageName}. Output ONLY the transcript text, exactly as spoken, with no commentary, no translation, no quotation marks, and no markdown. If the audio contains code-mixed ${languageName} and English, transcribe it exactly as spoken (do not translate the English words).`
              },
              { inlineData: { mimeType, data: buffer.toString("base64") } }
            ]
          }
        ],
        generationConfig: { temperature: 0.1, maxOutputTokens: 2048 }
      });
      const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
      if (!text) throw new Error("empty transcript returned");
      return { transcript: text, modelUsed: modelName };
    } catch (e) {
      if (isRetryableError(e) && modelName !== ASR_MODEL_CHAIN[ASR_MODEL_CHAIN.length - 1]) {
        console.warn(`[gemini-asr] ${modelName} unavailable (${e.message.slice(0, 120)}), falling back...`);
        lastErr = e;
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

// Finds the last balanced top-level {...} or [...] in text by scanning
// backward from the end and matching brace/bracket depth. Gemma 4 tends to
// end its response with the actual JSON after any reasoning/fenced example,
// so the last balanced structure is the answer.
function findLastBalancedJSON(text) {
  for (let end = text.length - 1; end >= 0; end--) {
    const ch = text[end];
    if (ch === "}" || ch === "]") {
      const open = ch === "}" ? "{" : "[";
      let depth = 0;
      for (let start = end; start >= 0; start--) {
        if (text[start] === ch) depth++;
        else if (text[start] === open) depth--;
        if (depth === 0) return text.slice(start, end + 1);
      }
    }
  }
  return null;
}

function extractJSON(text) {
  const trimmed = text.trim();

  try {
    return JSON.parse(trimmed);
  } catch (e) {
    /* fall through */
  }

  const fenceMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  if (fenceMatches.length) {
    try {
      return JSON.parse(fenceMatches[fenceMatches.length - 1][1].trim());
    } catch (e) {
      /* fall through */
    }
  }

  const candidate = findLastBalancedJSON(trimmed);
  if (candidate) return JSON.parse(candidate);

  throw new Error("no JSON found in model output");
}

// Single-turn call that asks for JSON output. `parts` may include inline
// image/pdf data for multimodal fact extraction. Generous maxOutputTokens
// because Gemma 4 spends tokens reasoning before it emits the JSON.
// Tries each model in MODEL_CHAIN in turn, falling back only on capacity/
// rate-limit errors.
// One repair attempt: if the model's own output didn't parse as JSON, show it
// its own broken output and ask for a corrected re-emission. This is cheap
// (one extra call, same model, same context) and recovers the majority of
// cases where Gemma 4 trails a JSON block with extra prose or a trailing
// comma. Only after the repair attempt also fails do we treat it as a hard
// failure for this model (and fall through to the next model in the chain,
// then finally a graceful degrade to the caller).
async function attemptWithRepair(model, parts) {
  const result = await model.generateContent({ contents: [{ role: "user", parts }] });
  const text = result.response.text();

  try {
    return extractJSON(text);
  } catch (parseErr) {
    const repairResult = await model.generateContent({
      contents: [
        { role: "user", parts },
        { role: "model", parts: [{ text }] },
        {
          role: "user",
          parts: [
            {
              text: "That was not valid JSON. Re-emit ONLY the corrected JSON value matching the required schema exactly - no prose, no markdown fences, no explanation, nothing before or after it."
            }
          ]
        }
      ]
    });
    const repairedText = repairResult.response.text();
    return extractJSON(repairedText); // let this throw if still broken - caller handles it
  }
}

async function generateJSON({ systemInstruction, parts }) {
  const genAI = getClient();
  let lastErr;

  for (const modelName of MODEL_CHAIN) {
    const model = genAI.getGenerativeModel({
      model: modelName,
      systemInstruction,
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.2,
        maxOutputTokens: 4096
      }
    });

    try {
      return await attemptWithRepair(model, parts);
    } catch (e) {
      const retryableCapacity = isRetryableError(e) && modelName !== MODEL_CHAIN[MODEL_CHAIN.length - 1];
      if (retryableCapacity) {
        console.warn(`[gemini] ${modelName} unavailable (${e.message.slice(0, 120)}), falling back...`);
        lastErr = e;
        continue;
      }
      if (modelName !== MODEL_CHAIN[MODEL_CHAIN.length - 1]) {
        // Non-capacity failure (e.g. still-malformed JSON after repair) - try
        // the next model in the chain before giving up entirely.
        console.warn(`[gemini] ${modelName} failed to produce valid JSON even after repair, trying next model...`);
        lastErr = e;
        continue;
      }
      const err = new Error("Model did not return valid JSON, even after a repair attempt: " + (e.raw || e.message || "").slice(0, 500));
      err.status = 502;
      throw err;
    }
  }

  throw lastErr;
}

// Multi-turn function-calling loop. `tools` is the Gemini tool schema.
// `createHandlers()` must return a FRESH {handlers, session} pair on every
// call, because a fallback to the next model restarts the conversation from
// scratch - reusing state from a partially-completed attempt on a failed
// model would double-log tool calls.
// Stops when `stopOnFunction` is called, or after maxTurns.
async function runFunctionCallingLoop({
  systemInstruction,
  userText,
  tools,
  createHandlers,
  stopOnFunction,
  maxTurns = 8
}) {
  const genAI = getClient();
  let lastErr;

  for (const modelName of MODEL_CHAIN) {
    const { handlers, session } = createHandlers();
    const model = genAI.getGenerativeModel({
      model: modelName,
      systemInstruction,
      tools: [{ functionDeclarations: tools }]
    });

    try {
      const chat = model.startChat({});
      const callLog = [];
      let response = (await chat.sendMessage(userText)).response;

      for (let turn = 0; turn < maxTurns; turn++) {
        const calls = response.functionCalls();
        if (!calls || calls.length === 0) {
          return { callLog, finalArgs: null, finalText: response.text(), session, modelUsed: modelName };
        }

        const responseParts = [];
        let stopArgs = null;

        for (const call of calls) {
          const handler = handlers[call.name];
          let resultPayload;
          try {
            resultPayload = handler ? await handler(call.args) : { error: `no handler for ${call.name}` };
          } catch (e) {
            resultPayload = { error: e.message };
          }
          callLog.push({ name: call.name, args: call.args, result: resultPayload });
          responseParts.push({
            functionResponse: { name: call.name, response: resultPayload }
          });
          if (call.name === stopOnFunction) {
            stopArgs = call.args;
          }
        }

        if (stopArgs) {
          return { callLog, finalArgs: stopArgs, finalText: null, session, modelUsed: modelName };
        }

        response = (await chat.sendMessage(responseParts)).response;
      }

      return { callLog, finalArgs: null, finalText: "max turns exceeded", session, modelUsed: modelName };
    } catch (e) {
      if (isRetryableError(e) && modelName !== MODEL_CHAIN[MODEL_CHAIN.length - 1]) {
        console.warn(`[gemini] ${modelName} unavailable (${e.message.slice(0, 120)}), falling back...`);
        lastErr = e;
        continue;
      }
      throw e;
    }
  }

  throw lastErr;
}

module.exports = { generateJSON, runFunctionCallingLoop, generateSpeech, transcribeAudio, SchemaType, MODEL_NAME, MODEL_CHAIN };
