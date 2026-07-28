// Deterministic numeric parsing/comparison. Numbers are the most consequential
// and most fragile tokens in the pipeline, so they get a code-path guard
// instead of relying on the LLM to eyeball a match.

const MULTIPLIERS = { lakh: 1e5, lakhs: 1e5, lac: 1e5, crore: 1e7, crores: 1e7 };

function parseNumber(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === "number") return input;

  let s = String(input).toLowerCase().trim();
  s = s.replace(/[₹,]/g, "").replace(/rs\.?/g, "").trim();

  let multiplier = 1;
  for (const [word, mult] of Object.entries(MULTIPLIERS)) {
    if (s.includes(word)) {
      multiplier = mult;
      s = s.replace(word, "").trim();
      break;
    }
  }

  const match = s.match(/-?\d+(\.\d+)?/);
  if (!match) return null;
  return parseFloat(match[0]) * multiplier;
}

// Extracts a flat list of {raw, value} numeric mentions from free text,
// tagged with a best-guess field type based on nearby units.
function extractNumericMentions(text) {
  const mentions = [];
  const patterns = [
    { type: "currency", re: /₹\s?[\d,]+(\.\d+)?(\s?(lakh|lakhs|lac|crore|crores))?/gi },
    { type: "percent", re: /\d+(\.\d+)?\s?%/g },
    { type: "years", re: /\d+(\.\d+)?\s?(years?|yrs?)\b/gi },
    { type: "lakh_crore", re: /\d+(\.\d+)?\s?(lakh|lakhs|lac|crore|crores)\b/gi },
    { type: "days", re: /\d+(\.\d+)?\s?days?\b/gi }
  ];
  for (const { type, re } of patterns) {
    const matches = text.match(re) || [];
    for (const raw of matches) {
      const value = parseNumber(raw);
      if (value !== null) mentions.push({ type, raw, value });
    }
  }
  return mentions;
}

// Exact-match guard: compares a spoken numeric claim to the policy's true
// value for a given field. Returns a verdict object rather than a boolean so
// the caller can log magnitude of the discrepancy.
function verifyNumericIntegrity(spoken, policyValue, fieldType) {
  const spokenNum = parseNumber(spoken);
  const policyNum = parseNumber(policyValue);

  if (spokenNum === null || policyNum === null) {
    return { verdict: "UNVERIFIABLE", spoken, policyValue, fieldType };
  }

  const tolerance = fieldType === "percent" ? 0.05 : 0;
  const match = Math.abs(spokenNum - policyNum) <= tolerance;

  return {
    verdict: match ? "MATCH" : "MISMATCH",
    spoken,
    spokenParsed: spokenNum,
    policyValue,
    policyParsed: policyNum,
    fieldType,
    delta: +(spokenNum - policyNum).toFixed(2)
  };
}

module.exports = { parseNumber, extractNumericMentions, verifyNumericIntegrity };
