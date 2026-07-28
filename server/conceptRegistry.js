// Language-independent mandatory concept registry (Stage 1: Hindi <-> English).
// Each concept carries a small clause corpus snippet used for RAG-style citation
// during divergence detection. In production these would be retrieved from a
// real IRDAI clause corpus / the insurer's product filing; here they are
// representative generic clause text used to ground the model's citations.

const CONCEPTS = [
  {
    id: "C1",
    name: "Insurance is not a deposit",
    description:
      "The product is a life insurance contract, not a bank deposit or fixed-return investment. Premiums are not guaranteed to be returned in full on demand.",
    clause:
      "This is a non-linked, participating/non-participating life insurance plan. It is not a bank deposit and is not covered under deposit insurance. Surrender before maturity may result in receiving less than the premiums paid."
  },
  {
    id: "C2",
    name: "Premium amount",
    description: "The exact amount the customer must pay per instalment.",
    clause: "Instalment premium as stated in the Benefit Illustration / Policy Schedule, exclusive of applicable taxes unless stated otherwise."
  },
  {
    id: "C3",
    name: "Single vs regular premium",
    description:
      "Whether the customer pays once (single premium) or repeatedly over a premium paying term (regular/limited premium). This is the single most common mis-selling failure.",
    clause:
      "Premium payment mode is as selected at inception: Single Premium (one-time payment, no further premiums due) OR Regular/Limited Premium (payable every [mode] for the Premium Paying Term shown in the schedule). Non-payment of due regular premiums beyond the grace period may lapse or reduce the policy."
  },
  {
    id: "C4",
    name: "Premium paying term (PPT)",
    description: "The number of years premiums must be paid.",
    clause: "Premium Paying Term (PPT) as stated in the Policy Schedule / Benefit Illustration."
  },
  {
    id: "C5",
    name: "Policy term",
    description: "The total duration of the policy / cover.",
    clause: "Policy Term as stated in the Policy Schedule / Benefit Illustration; cover ceases at the end of this term unless renewed or extended per plan rules."
  },
  {
    id: "C6",
    name: "Guaranteed vs non-guaranteed returns",
    description:
      "Which portion of projected maturity/returns is guaranteed by the insurer versus dependent on future, non-guaranteed assumed investment performance (e.g. 4%/8% illustrative scenarios).",
    clause:
      "Benefit Illustration shows two scenarios of assumed future investment returns (typically 4% p.a. and 8% p.a. for non-linked non-guaranteed benefits, or fund-performance-linked for ULIPs). These illustrated rates are NOT guaranteed. Only benefits explicitly marked 'Guaranteed' in the schedule are assured; all other figures are projections, not promises."
  },
  {
    id: "C7",
    name: "Early surrender value",
    description: "What the customer receives if they exit the policy before maturity, especially in early years.",
    clause:
      "Surrender in early policy years typically returns significantly less than total premiums paid, subject to minimum surrender value conditions (often requiring a minimum number of years' premiums paid before any surrender value accrues)."
  },
  {
    id: "C8",
    name: "Lock-in period",
    description: "The minimum period before which funds cannot be withdrawn / policy cannot be surrendered for value.",
    clause: "Minimum lock-in period as prescribed by IRDAI regulations for the product category (e.g. 5 years for ULIPs) before any partial withdrawal or full surrender value is payable."
  },
  {
    id: "C9",
    name: "Death benefit",
    description: "What the nominee receives on the life assured's death, and any conditions.",
    clause: "Death Benefit as stated in the Policy Schedule, payable to the nominee on death of the life assured during the policy term, subject to policy being in force and any exclusions (e.g. suicide exclusion in first policy year)."
  },
  {
    id: "C10",
    name: "15-day free-look period",
    description: "The window after receiving the policy document during which the customer can cancel for a refund.",
    clause:
      "As per IRDAI regulations, the policyholder has 15 days (30 days for electronic/distance-marketing policies) from the date of receipt of the policy document to review the terms. If not agreeable, the policy can be returned for cancellation, with refund of premium subject to deduction of proportionate risk premium, stamp duty and medical exam costs, if any."
  }
];

function findConcept(id) {
  return CONCEPTS.find((c) => c.id === id);
}

module.exports = { CONCEPTS, findConcept };
