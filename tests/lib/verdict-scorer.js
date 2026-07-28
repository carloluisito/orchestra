'use strict';

// Pure verdict-scoring core for the verifier golden-set eval harness (issue #5).
// No dependencies, no network, no model calls, no I/O inside the scoring functions
// themselves — this is the deterministic, CI-safe piece that child-2 (the
// model-driven eval runner) imports. Kept in tests/lib/ (not tests/unit/) so the
// `node --test tests/unit/*.test.js` glob does not try to execute it as a test.
//
// The enums and coercion rules mirror skills/orchestra/verifier.md Step 3/4:
//   verdict    ∈ pass | fail | inconclusive
//   confidence ∈ low | medium | high
// Any malformed / missing / out-of-enum verdict or confidence coerces to the
// same failure sentinel the verifier uses: { verdict: "inconclusive",
// confidence: "low" }.

const VERDICTS = ['pass', 'fail', 'inconclusive'];
const CONFIDENCES = ['low', 'medium', 'high'];

// verifier.md Step 3: malformed output / missing keys / out-of-range values all
// collapse to this sentinel, which routes to the same retry path as a genuine
// `inconclusive`.
function coerced() {
  return { verdict: 'inconclusive', confidence: 'low' };
}

// normalizeVerdict(raw) -> { verdict, confidence }
// Accepts an arbitrary parsed value (object, null, string, number, ...). Returns
// the in-enum { verdict, confidence } pair, or the coercion sentinel if either
// field is missing or out of range. Extra keys (reason, was_not_applicable, ...)
// are ignored.
function normalizeVerdict(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return coerced();
  }
  if (!VERDICTS.includes(raw.verdict) || !CONFIDENCES.includes(raw.confidence)) {
    return coerced();
  }
  return { verdict: raw.verdict, confidence: raw.confidence };
}

// scoreVerdict(produced, expected) -> { verdictMatch, confidenceMatch }
// `produced` is normalized first (it is the model/verifier output and may be
// malformed); `expected` is a trusted fixture and is compared as-is.
function scoreVerdict(produced, expected) {
  const p = normalizeVerdict(produced);
  const e = expected && typeof expected === 'object' ? expected : {};
  return {
    verdictMatch: p.verdict === e.verdict,
    confidenceMatch: p.confidence === e.confidence,
  };
}

// aggregate(results) -> { total, verdictMatches, confidenceMatches,
//                         verdictAccuracy, confidenceAccuracy }
// `results` is an array of scoreVerdict outputs. Accuracy is matches/total, and
// 0 (not NaN) when total is 0.
function aggregate(results) {
  const list = Array.isArray(results) ? results : [];
  const total = list.length;
  const verdictMatches = list.filter((r) => r && r.verdictMatch).length;
  const confidenceMatches = list.filter((r) => r && r.confidenceMatch).length;
  return {
    total,
    verdictMatches,
    confidenceMatches,
    verdictAccuracy: total === 0 ? 0 : verdictMatches / total,
    confidenceAccuracy: total === 0 ? 0 : confidenceMatches / total,
  };
}

module.exports = {
  VERDICTS,
  CONFIDENCES,
  normalizeVerdict,
  scoreVerdict,
  aggregate,
};
