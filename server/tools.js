const { SchemaType } = require("@google/generative-ai");
const { verifyNumericIntegrity } = require("./numeric");

// Function-calling surface described in the architecture doc. Gemini decides
// which of these to invoke while reasoning over the pitch/policy/teach-back
// evidence; each call is executed server-side and logged for the audit trail
// that ships inside the Comprehension Receipt.
function buildToolDeclarations() {
  return [
    {
      name: "fetch_product_facts",
      description: "Fetch the ground-truth structured facts extracted from the customer's actual policy Benefit Illustration.",
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          product_code: { type: SchemaType.STRING, description: "Product code or name to fetch facts for." }
        },
        required: ["product_code"]
      }
    },
    {
      name: "verify_numeric_integrity",
      description: "Exact-match guard comparing a spoken numeric claim (amount, tenure, or percentage) against the true policy value.",
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          spoken: { type: SchemaType.STRING, description: "The numeric claim as spoken/stated by the agent, e.g. '12%' or '5 lakh'." },
          policy: { type: SchemaType.STRING, description: "The corresponding true value from the policy facts." },
          field_type: {
            type: SchemaType.STRING,
            enum: ["currency", "percent", "years", "days"],
            description: "Category of the numeric field being checked."
          }
        },
        required: ["spoken", "policy", "field_type"]
      }
    },
    {
      name: "log_pitch_divergence",
      description: "Record a material divergence between what the agent verbally claimed and what the policy document actually says.",
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          claim: { type: SchemaType.STRING, description: "What the agent said." },
          clause: { type: SchemaType.STRING, description: "The governing policy clause/fact that contradicts or qualifies the claim." },
          severity: { type: SchemaType.STRING, enum: ["LOW", "MEDIUM", "HIGH"] }
        },
        required: ["claim", "clause", "severity"]
      }
    },
    {
      name: "flag_comprehension_gap",
      description: "Record that the customer's free-recall teach-back failed to demonstrate understanding of a mandatory concept.",
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          concept_id: { type: SchemaType.STRING, description: "Concept registry ID, e.g. C3." },
          attempt: { type: SchemaType.NUMBER, description: "Which teach-back attempt this was (1, 2, ...)." },
          transcript: { type: SchemaType.STRING, description: "The customer's relevant recall statement for this concept." }
        },
        required: ["concept_id", "attempt", "transcript"]
      }
    },
    {
      name: "escalate_to_human",
      description: "Escalate the sale to a human reviewer. Trigger this after 2 failed teach-back attempts on the same concept, on any HIGH severity divergence, or on low scoring confidence.",
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          reason: { type: SchemaType.STRING }
        },
        required: ["reason"]
      }
    },
    {
      name: "issue_comprehension_receipt",
      description: "Finalize and issue the Comprehension Receipt once all concepts have been scored (pass, or gap after max retries) and all divergences logged. Call this last, exactly once.",
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          session_id: { type: SchemaType.STRING },
          summary: { type: SchemaType.STRING, description: "One-paragraph plain-English summary of the outcome." }
        },
        required: ["session_id", "summary"]
      }
    }
  ];
}

// Session-scoped handlers: every function call the model makes is executed
// here against real facts/logic, not simulated.
function buildHandlers(session) {
  return {
    fetch_product_facts: async () => session.facts || { error: "no facts extracted yet" },

    verify_numeric_integrity: async ({ spoken, policy, field_type }) => {
      const result = verifyNumericIntegrity(spoken, policy, field_type);
      session.numericChecks.push(result);
      return result;
    },

    log_pitch_divergence: async ({ claim, clause, severity }) => {
      const entry = { claim, clause, severity };
      session.divergenceLog.push(entry);
      return { logged: true, ...entry };
    },

    flag_comprehension_gap: async ({ concept_id, attempt, transcript }) => {
      const entry = { concept_id, attempt, transcript };
      session.gapLog.push(entry);
      return { logged: true, ...entry };
    },

    escalate_to_human: async ({ reason }) => {
      session.escalation = { escalated: true, reason };
      return session.escalation;
    },

    issue_comprehension_receipt: async ({ session_id, summary }) => {
      return { session_id, summary, received: true };
    }
  };
}

module.exports = { buildToolDeclarations, buildHandlers };
