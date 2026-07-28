# Verifier golden-set eval (`eval:verifier`)

A **model-driven** accuracy harness for the Orchestra verifier
(`skills/orchestra/verifier.md`). It replays the shipped golden fixtures under
`tests/fixtures/evidence/` through a real language model, then scores the model's
verdicts against the expected verdicts.

## This is NOT part of CI

`npm test` (the `node --test tests/unit/*.test.js` suite) is deterministic and
gates every PR. This eval is the opposite: it makes real model calls, so its
output varies run to run and depends on an external binary. It lives in
`tests/eval/` — deliberately **outside** the `tests/unit/*.test.js` glob — so
`npm test` never runs it, and `.github/workflows/ci.yml` never invokes it. Run it
by hand when you change the verifier prompt or the fixtures and want to measure the
effect on verdict accuracy.

## What it measures

For each fixture case it:

1. Assembles the exact verifier prompt from `verifier.md` Step 2 (objective, task,
   agent claim, evidence artifacts, constraints — or the NOT_APPLICABLE variant
   when the agent declined to produce evidence).
2. Sends the prompt to the model and extracts the first balanced `{...}` JSON
   block from the reply.
3. Normalizes that block through the **real** `tests/lib/verdict-scorer.js`
   (`normalizeVerdict`) — the same coercion the production scorer uses, so
   malformed / out-of-enum / missing output collapses to
   `{ verdict: "inconclusive", confidence: "low" }` instead of crashing the run.
4. Compares the produced `{verdict, confidence}` against the case's
   `expected-verdict.json` via `scoreVerdict`, and aggregates with `aggregate`.

The report is a per-case table plus a summary:

- **verdict accuracy** — fraction of cases whose `verdict` matched the fixture.
- **confidence accuracy** — fraction whose `confidence` matched.

These are diagnostic signals, not a pass/fail gate. A model that scores 6/7 on
verdicts is telling you which single fixture the current prompt mishandles.

## How to run

```
# Use whatever model CLI you have. The command receives the prompt on stdin and
# must print the verifier JSON to stdout.
ORCHESTRA_EVAL_CMD="claude -p" npm run eval:verifier
```

- **`ORCHESTRA_EVAL_CMD`** — the shell command to invoke per case. The prompt is
  piped to its stdin; its stdout is parsed for the verdict JSON. If unset, the
  runner falls back to `claude -p` **only if** a `claude` binary is on `PATH`.
- **No model available?** With `ORCHESTRA_EVAL_CMD` unset and no `claude` on
  `PATH`, the runner prints a skip message and exits `0` (never a failure — this
  keeps it safe to invoke from scripts that don't have a model configured).

### Smoke-testing the pipeline without a real model

Any command that reads stdin and prints a verdict works. To exercise the
assemble → parse → score → aggregate path deterministically:

```
ORCHESTRA_EVAL_CMD='printf "{\"verdict\":\"pass\",\"confidence\":\"high\"}"' npm run eval:verifier
```

Every case then "produces" `pass/high`, so the table and accuracies reflect how
many fixtures expect exactly that — useful for confirming the harness itself is
wired correctly.

## Adding a fixture

Drop a new directory under `tests/fixtures/evidence/<case>/` with `task.md`
(`## Objective` + `## Acceptance Criteria`), `agent-summary.txt`, an optional
`evidence/` folder, and `expected-verdict.json`. The eval discovers cases by
directory listing — no code change needed here (and the deterministic
`tests/unit/` fixture-schema guard will start enforcing its enums automatically).
