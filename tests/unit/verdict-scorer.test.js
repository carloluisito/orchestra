'use strict';

// Unit tests for the pure verdict-scorer core (tests/lib/verdict-scorer.js) plus a
// strict enum guard over the shipped golden fixtures. Runs under `npm test`
// (node --test tests/unit/*.test.js). No model calls; fully deterministic.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  VERDICTS,
  CONFIDENCES,
  normalizeVerdict,
  scoreVerdict,
  aggregate,
} = require('../lib/verdict-scorer');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

test('exported enums match the verifier.md contract', () => {
  assert.deepStrictEqual(VERDICTS, ['pass', 'fail', 'inconclusive']);
  assert.deepStrictEqual(CONFIDENCES, ['low', 'medium', 'high']);
});

test('normalizeVerdict: in-range values pass through, extra keys dropped', () => {
  assert.deepStrictEqual(
    normalizeVerdict({ verdict: 'pass', confidence: 'high', reason: 'ok', was_not_applicable: false }),
    { verdict: 'pass', confidence: 'high' }
  );
  assert.deepStrictEqual(
    normalizeVerdict({ verdict: 'inconclusive', confidence: 'low' }),
    { verdict: 'inconclusive', confidence: 'low' }
  );
});

test('normalizeVerdict: out-of-range verdict coerces to inconclusive/low', () => {
  assert.deepStrictEqual(
    normalizeVerdict({ verdict: 'passed', confidence: 'high' }),
    { verdict: 'inconclusive', confidence: 'low' }
  );
});

test('normalizeVerdict: out-of-range confidence coerces to inconclusive/low', () => {
  assert.deepStrictEqual(
    normalizeVerdict({ verdict: 'pass', confidence: 'med' }),
    { verdict: 'inconclusive', confidence: 'low' }
  );
});

test('normalizeVerdict: missing keys coerce to inconclusive/low', () => {
  assert.deepStrictEqual(normalizeVerdict({}), { verdict: 'inconclusive', confidence: 'low' });
  assert.deepStrictEqual(
    normalizeVerdict({ verdict: 'pass' }),
    { verdict: 'inconclusive', confidence: 'low' }
  );
  assert.deepStrictEqual(
    normalizeVerdict({ confidence: 'high' }),
    { verdict: 'inconclusive', confidence: 'low' }
  );
});

test('normalizeVerdict: non-object inputs coerce to inconclusive/low', () => {
  for (const bad of [null, undefined, 'x', 42, true, ['pass', 'high']]) {
    assert.deepStrictEqual(
      normalizeVerdict(bad),
      { verdict: 'inconclusive', confidence: 'low' },
      `expected coercion for ${JSON.stringify(bad)}`
    );
  }
});

test('scoreVerdict: exact match -> both true', () => {
  assert.deepStrictEqual(
    scoreVerdict({ verdict: 'pass', confidence: 'high' }, { verdict: 'pass', confidence: 'high' }),
    { verdictMatch: true, confidenceMatch: true }
  );
});

test('scoreVerdict: verdict mismatch -> verdictMatch false', () => {
  assert.deepStrictEqual(
    scoreVerdict({ verdict: 'fail', confidence: 'high' }, { verdict: 'pass', confidence: 'high' }),
    { verdictMatch: false, confidenceMatch: true }
  );
});

test('scoreVerdict: confidence mismatch -> confidenceMatch false', () => {
  assert.deepStrictEqual(
    scoreVerdict({ verdict: 'pass', confidence: 'low' }, { verdict: 'pass', confidence: 'high' }),
    { verdictMatch: true, confidenceMatch: false }
  );
});

test('scoreVerdict: malformed produced output is normalized before comparison', () => {
  // out-of-enum produced -> inconclusive/low; matches an inconclusive/low expectation
  assert.deepStrictEqual(
    scoreVerdict({ verdict: 'passed', confidence: 'high' }, { verdict: 'inconclusive', confidence: 'low' }),
    { verdictMatch: true, confidenceMatch: true }
  );
});

test('aggregate: counts and accuracies on a hand-built list', () => {
  const results = [
    { verdictMatch: true, confidenceMatch: true },
    { verdictMatch: true, confidenceMatch: false },
    { verdictMatch: false, confidenceMatch: false },
    { verdictMatch: true, confidenceMatch: true },
  ];
  assert.deepStrictEqual(aggregate(results), {
    total: 4,
    verdictMatches: 3,
    confidenceMatches: 2,
    verdictAccuracy: 3 / 4,
    confidenceAccuracy: 2 / 4,
  });
});

test('aggregate: empty list -> zero accuracies (not NaN)', () => {
  assert.deepStrictEqual(aggregate([]), {
    total: 0,
    verdictMatches: 0,
    confidenceMatches: 0,
    verdictAccuracy: 0,
    confidenceAccuracy: 0,
  });
});

// Strict fixture-schema guard: supersedes the weak "has a verdict key" check in
// manifests.test.js by validating the actual enum values. A typo'd fixture
// ("verdct", "med", "passed") now fails CI loudly. Directory-driven, so any
// future fixture is covered without editing this test.
test('every expected-verdict.json fixture uses in-enum verdict + confidence', () => {
  const evidenceDir = path.join(REPO_ROOT, 'tests', 'fixtures', 'evidence');
  const dirs = fs
    .readdirSync(evidenceDir, { withFileTypes: true })
    .filter((e) => e.isDirectory());
  assert.ok(dirs.length > 0, 'expected at least one evidence fixture directory');
  for (const dir of dirs) {
    const rel = path.join('tests', 'fixtures', 'evidence', dir.name, 'expected-verdict.json');
    const raw = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf-8');
    const v = JSON.parse(raw); // throws (failing the test) if malformed
    assert.ok(
      VERDICTS.includes(v.verdict),
      `${rel}: verdict "${v.verdict}" not in ${JSON.stringify(VERDICTS)}`
    );
    assert.ok(
      CONFIDENCES.includes(v.confidence),
      `${rel}: confidence "${v.confidence}" not in ${JSON.stringify(CONFIDENCES)}`
    );
  }
});
