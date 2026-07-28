const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const express = require("express");
const cors = require("cors");
const multer = require("multer");

const { generateJSON, runFunctionCallingLoop, generateSpeech, transcribeAudio } = require("./gemini");
const { attachLiveVoice } = require("./live");
const { CONCEPTS } = require("./conceptRegistry");
const { buildToolDeclarations, buildHandlers } = require("./tools");
const { extractNumericMentions } = require("./numeric");

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 8 } });

// Display names for languages the UI exposes on the real-time language
// toggle. Only used to phrase the LLM prompt in the right language and to
// pick a matching browser TTS voice - never used to look up policy data, so
// adding a language here never touches anything product/policy-specific.
const LANGUAGE_NAMES = {
  en: "English",
  hi: "Hindi",
  ta: "Tamil",
  te: "Telugu",
  bn: "Bengali",
  mr: "Marathi"
};

app.use(cors());
app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

function conceptSummaryBlock() {
  return CONCEPTS.map(
    (c) => `${c.id} - ${c.name}: ${c.description}\n  Governing clause: ${c.clause}`
  ).join("\n\n");
}

// --- 1. Multimodal fact extraction from the Benefit Illustration --------
// Accepts 1-8 files (front/back pages, multiple photos of the same document,
// a multi-page PDF, etc.) because a real Benefit Illustration is rarely a
// single clean page - product type, tables, and layout vary a lot across
// insurers (endowment vs ULIP vs term vs money-back), so the schema below is
// deliberately generic rather than assuming one fixed layout.
app.post("/api/extract-facts", upload.array("policyFile", 8), async (req, res) => {
  try {
    if (!req.files || !req.files.length) return res.status(400).json({ error: "policyFile is required" });

    const systemInstruction = `You are the fact-extraction stage of Samjha, an insurance comprehension verification system.
You will be shown one or more images/PDF pages that together make up ONE customer's policy document set - this could be a Benefit Illustration, a policy schedule, a first premium receipt, or any combination of pages from ANY Indian insurance product type (endowment, ULIP, term, money-back, whole-life, pension/annuity, health, or anything else). Layouts vary enormously between insurers - do not assume a fixed template. Read every page provided and combine what you find into one fact set.

Extract ONLY what is actually printed or computable from a printed table. Never infer, estimate, or round a number that isn't there. If a field is not present anywhere in the provided pages, or the product type makes it inapplicable (e.g. a term plan has no maturity value), use null - null is a completely normal and expected answer for most fields on most documents, it is not a failure.

Return strict JSON with exactly this shape:
{
  "product_name": string|null,
  "product_code": string|null,
  "product_type": string|null,           // e.g. "endowment", "ulip", "term", "money_back", "whole_life", "pension", "health", or your own short label if none of these fit
  "premium_type": "single"|"regular"|"limited"|null,
  "premium_amount": number|null,
  "premium_frequency": string|null,      // e.g. "annual", "monthly", "half-yearly"
  "premium_paying_term_years": number|null,
  "policy_term_years": number|null,
  "sum_assured": number|null,
  "guaranteed_benefits_note": string|null,
  "guaranteed_maturity_value": number|null,
  "non_guaranteed_illustrated_rates": [{"scenario": string, "maturity_value": number}],
  "fund_value_note": string|null,        // ULIP-specific fund value / NAV note, null for non-linked products
  "surrender_value_note": string|null,
  "surrender_values_by_year": [{"year": number, "value": number}],
  "lock_in_years": number|null,
  "death_benefit_amount": number|null,
  "death_benefit_note": string|null,
  "survival_benefit_note": string|null,  // periodic payouts, relevant for money-back plans
  "free_look_days": number|null,
  "other_notes": string|null,            // anything materially important that doesn't fit the fields above
  "unreadable_or_missing_fields": [string], // names of fields you could not find/read in these pages, for a human to fill in
  "extraction_confidence": number        // 0.0-1.0, your honest confidence that the above is complete and correctly read, considering image quality and how many fields were legible
}

Rules:
- Guaranteed and non-guaranteed figures are DISTINCT columns/values. Never merge them - if illustrated returns are shown at assumed rates (e.g. 4%/8%), those values are non-guaranteed even if the word "guaranteed" appears elsewhere on the page.
- If image quality, skew, glare, or handwriting makes a field illegible, put it in "unreadable_or_missing_fields" rather than guessing.
- Lower extraction_confidence for blurry photos, cropped tables, or documents where most fields came back null.`;

    const parts = [
      { text: `Extract the material facts from this policy document (${req.files.length} page(s)/image(s) provided).` },
      ...req.files.map((f) => ({
        inlineData: { mimeType: f.mimetype, data: f.buffer.toString("base64") }
      }))
    ];

    const facts = await generateJSON({ systemInstruction, parts });
    res.json({ facts });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// --- 2. Divergence detection: pitch transcript vs policy facts (RAG) ----
app.post("/api/analyze-pitch", async (req, res) => {
  try {
    const { facts, pitchTranscript } = req.body;
    if (!facts || !pitchTranscript) {
      return res.status(400).json({ error: "facts and pitchTranscript are required" });
    }

    const numericMentions = extractNumericMentions(pitchTranscript);

    const systemInstruction = `You are the divergence-detection stage of Samjha.
You are given (a) the mandatory concept registry with governing clauses, (b) the true structured facts extracted from the customer's actual policy, and (c) a transcript of what the agent said out loud.
Compare the agent's spoken claims against the true facts and governing clauses. Flag every MATERIAL divergence - especially single-vs-regular premium, guaranteed-vs-non-guaranteed returns, surrender value, and lock-in.
Every flagged divergence must cite the specific clause/fact it contradicts. Do not flag stylistic or harmless simplifications.

CONCEPT REGISTRY:
${conceptSummaryBlock()}

Return strict JSON:
{
  "divergences": [
    {"concept_id": string, "claim": string, "clause": string, "severity": "LOW"|"MEDIUM"|"HIGH", "rationale": string}
  ]
}`;

    const parts = [
      {
        text: `TRUE POLICY FACTS (JSON):\n${JSON.stringify(facts, null, 2)}\n\nAGENT PITCH TRANSCRIPT:\n"""${pitchTranscript}"""\n\nNumeric mentions detected in the transcript (for reference, not authoritative): ${JSON.stringify(numericMentions)}`
      }
    ];

    const result = await generateJSON({ systemInstruction, parts });
    res.json({ divergences: result.divergences || [], numericMentions });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// --- 3. Plain-register explanation generation (for TTS) -----------------
app.post("/api/explain", async (req, res) => {
  try {
    const { facts, conceptIds, language, alreadyCovered } = req.body;
    if (!facts || !conceptIds || !conceptIds.length) {
      return res.status(400).json({ error: "facts and conceptIds are required" });
    }

    const targetConcepts = CONCEPTS.filter((c) => conceptIds.includes(c.id));
    const lang = LANGUAGE_NAMES[language] || "English";

    const systemInstruction = `You are the plain-register explanation stage of Samjha.
Explain the TRUE terms of this policy (from the extracted facts, not the agent's pitch) for the following concepts, in simple ${lang}, at a register a first-time policy buyer with limited financial literacy can follow.
Use short sentences. Use concrete numbers from the facts. Do not use insurance jargon without immediately explaining it in plain words.
${alreadyCovered && alreadyCovered.length ? `The customer already understood these concepts, do not repeat them: ${alreadyCovered.join(", ")}.` : ""}
Return strict JSON:
{ "explanations": [ {"concept_id": string, "text": string} ] }`;

    const parts = [
      {
        text: `TRUE POLICY FACTS:\n${JSON.stringify(facts, null, 2)}\n\nConcepts to explain:\n${targetConcepts
          .map((c) => `${c.id} - ${c.name}: ${c.description}`)
          .join("\n")}`
      }
    ];

    const result = await generateJSON({ systemInstruction, parts });
    res.json({ explanations: result.explanations || [] });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// --- 4. Concept-transfer scoring of free-recall teach-back ---------------
app.post("/api/score-teachback", async (req, res) => {
  try {
    const { facts, customerTranscript, conceptIds } = req.body;
    if (!facts || !customerTranscript || !conceptIds || !conceptIds.length) {
      return res.status(400).json({ error: "facts, customerTranscript and conceptIds are required" });
    }

    const targetConcepts = CONCEPTS.filter((c) => conceptIds.includes(c.id));

    const systemInstruction = `You are the concept-transfer scoring stage of Samjha.
The customer just heard an explanation and was asked to restate it in their own words (free recall, not yes/no). Their speech was transcribed by ASR which may contain errors (Hindi WER ~16-19%, Telugu ~33%), so score the MEANING, not exact wording or string match.
For each concept below, decide whether the customer's transcript demonstrates genuine understanding of that concept's true content (from the facts), even if phrased loosely, informally, or with transcription noise.
Be lenient on phrasing, strict on substance: a customer who says "I pay once and that's it" has understood single-premium; a customer who says nothing relevant, or asserts the wrong substance (e.g. thinks it's a one-time payment when it's actually regular), has not.

Return strict JSON:
{ "results": [ {"concept_id": string, "passed": boolean, "confidence": number, "rationale": string} ] }
confidence is 0-1. rationale is one short sentence.`;

    const parts = [
      {
        text: `TRUE POLICY FACTS:\n${JSON.stringify(facts, null, 2)}\n\nConcepts being scored:\n${targetConcepts
          .map((c) => `${c.id} - ${c.name}: ${c.description}`)
          .join("\n")}\n\nCUSTOMER FREE-RECALL TRANSCRIPT (ASR output, may be noisy):\n"""${customerTranscript}"""`
      }
    ];

    const result = await generateJSON({ systemInstruction, parts });
    res.json({ results: result.results || [] });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// --- 5. Receipt issuance via real Gemini function calling ----------------
app.post("/api/issue-receipt", async (req, res) => {
  try {
    const { facts, divergences = [], conceptResults = [], sessionId } = req.body;
    if (!facts || !conceptResults.length) {
      return res.status(400).json({ error: "facts and conceptResults are required" });
    }

    const tools = buildToolDeclarations();
    const createHandlers = () => {
      const session = { facts, divergenceLog: [], gapLog: [], escalation: null, numericChecks: [] };
      return { handlers: buildHandlers(session), session };
    };

    const failedResults = conceptResults.filter((r) => !r.finalPassed);
    const highDivergences = divergences.filter((d) => d.severity === "HIGH");

    const systemInstruction = `You are the receipt-issuance stage of Samjha, an insurance comprehension verification system.
You have tools to fetch product facts, verify numbers, log divergences, flag comprehension gaps, escalate to a human, and issue the final receipt.
Use fetch_product_facts once to pull the ground truth. Then call log_pitch_divergence for every divergence provided to you. Then call verify_numeric_integrity for the two or three most consequential numeric claims (premium amount, premium type framing, or guaranteed-return percentage) found among the divergences, using the divergence text as "spoken" and the matching fact as "policy".
Then call flag_comprehension_gap for every concept that did NOT pass after retries, citing the attempt number and transcript given to you.
Call escalate_to_human if: any HIGH severity divergence exists, OR any concept failed even after 2 attempts, OR overall confidence looks low.
Finally, call issue_comprehension_receipt exactly once with a short plain-English summary. Do not call it before you have logged all divergences and gaps.`;

    const userText = `SESSION ID: ${sessionId || "demo-session"}

DIVERGENCES FOUND DURING PITCH ANALYSIS (${divergences.length}):
${JSON.stringify(divergences, null, 2)}

CONCEPT TEACH-BACK RESULTS (final, after retries):
${JSON.stringify(conceptResults, null, 2)}

Failed concepts after all attempts: ${failedResults.map((r) => r.concept_id).join(", ") || "none"}
HIGH severity divergences: ${highDivergences.length}

Work through the tools as instructed, then issue the receipt.`;

    const { callLog, finalArgs, session, modelUsed } = await runFunctionCallingLoop({
      systemInstruction,
      userText,
      tools,
      createHandlers,
      stopOnFunction: "issue_comprehension_receipt",
      maxTurns: 10
    });

    const totalConcepts = conceptResults.length;
    const passedConcepts = conceptResults.filter((r) => r.finalPassed).length;
    const ctr = totalConcepts ? +((passedConcepts / totalConcepts) * 100).toFixed(1) : 0;

    const receipt = {
      sessionId: sessionId || "demo-session",
      generatedAt: new Date().toISOString(),
      concept_transfer_rate: ctr,
      concepts_passed: passedConcepts,
      concepts_total: totalConcepts,
      mis_selling_divergences: session.divergenceLog,
      numeric_integrity_checks: session.numericChecks,
      comprehension_gaps: session.gapLog,
      escalation: session.escalation || { escalated: false },
      model_summary: finalArgs ? finalArgs.summary : null,
      model_used: modelUsed
    };

    res.json({ receipt, auditLog: callLog });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// --- Voice: real Gemini audio models, not the browser's Speech APIs --------
// Both endpoints exist because the browser's Web Speech API turned out to be
// the actual source of the "voice doesn't work in other languages" and
// accuracy complaints - its Indian-language voice/recognition packs are
// inconsistent across OS/browser installs. These route through actual
// Gemini multimodal audio models instead. The client still falls back to the
// browser APIs if either of these fails, so a network hiccup degrades
// gracefully rather than breaking the demo.
app.post("/api/tts", async (req, res) => {
  try {
    const { text } = req.body;
    if (!text || !text.trim()) return res.status(400).json({ error: "text is required" });
    const { audioBuffer, mimeType, modelUsed } = await generateSpeech(text);
    res.json({ audioBase64: audioBuffer.toString("base64"), mimeType, modelUsed });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message });
  }
});

app.post("/api/transcribe", upload.single("audio"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "audio file is required" });
    const languageName = LANGUAGE_NAMES[req.body.language] || "English";
    const { transcript, modelUsed } = await transcribeAudio({
      buffer: req.file.buffer,
      mimeType: req.file.mimetype.split(";")[0],
      languageName
    });
    res.json({ transcript, modelUsed });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message });
  }
});

// --- Grounded follow-up Q&A: "do you have any other questions?" ------------
// Every answer is generated strictly from the extracted facts + the clause
// registry passed in as context, never from general knowledge - the context
// is attached to the request every time, so the model is answering THIS
// policy, not giving a generic insurance answer. Off-topic questions get
// redirected rather than answered, and that's flagged back to the UI.
app.post("/api/answer-question", async (req, res) => {
  try {
    const { facts, question, language } = req.body;
    if (!facts || !question || !question.trim()) {
      return res.status(400).json({ error: "facts and question are required" });
    }
    const lang = LANGUAGE_NAMES[language] || "English";

    const systemInstruction = `You are the customer Q&A stage of Samjha, an insurance comprehension verification system.
The customer just asked a question out loud after hearing the true terms of their policy explained. Answer it using ONLY the policy facts and the concept/clause registry provided below - never general insurance knowledge, never a fact not present in what you were given.
If the question is not about this policy (or not answerable from the facts/clauses given), politely say so and redirect the customer back to asking about their policy - do not answer it, and set "off_topic" to true.
Keep the answer short (2-3 sentences), in simple, plain ${lang} a first-time buyer can follow. Never recommend for or against buying the policy - state only what the document says.

POLICY FACTS (JSON):
${JSON.stringify(facts, null, 2)}

CONCEPT / CLAUSE REGISTRY:
${conceptSummaryBlock()}

Return strict JSON: {"answer": string, "off_topic": boolean}`;

    const parts = [{ text: `CUSTOMER QUESTION: "${question.trim()}"` }];

    const result = await generateJSON({ systemInstruction, parts });
    res.json({ answer: result.answer || "", offTopic: !!result.off_topic });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.get("/api/concepts", (req, res) => {
  res.json({ concepts: CONCEPTS });
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`Samjha prototype running at http://localhost:${PORT}`);
});
attachLiveVoice(server);
