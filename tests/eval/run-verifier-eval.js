'use strict';

// Model-driven verifier eval runner (epic #5, child 2).
//
// Measures how accurately the REAL verifier prompt (skills/orchestra/verifier.md
// Step 2) classifies the golden fixtures in tests/fixtures/evidence/*. For each
// fixture it assembles the verifier prompt from the fixture inputs, feeds it to a
// headless model, extracts the verdict JSON, and scores it against the fixture's
// trusted expected-verdict.json using the pure core in tests/lib/verdict-scorer.js.
//
// This is DEV-ONLY tooling. It is intentionally NOT wired into `npm test` or CI:
// it is non-deterministic (model-driven) and needs model access. It lives in
// tests/eval/ (outside the `tests/unit/*.test.js` glob) so `npm test` never runs
// it. See tests/eval/README.md.
//
// Run:  npm run eval:verifier
//       ORCHESTRA_EVAL_CMD='claude -p' npm run eval:verifier
//
// The scorer API is imported from the real module — not reimplemented (issue #12).

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  normalizeVerdict,
  scoreVerdict,
  aggregate,
} = require('../lib/verdict-scorer');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const EVIDENCE_ROOT = path.join(REPO_ROOT, 'tests', 'fixtures', 'evidence');

// Env var driving the headless model command. Default is the Claude CLI in print
// mode. Any command that reads a prompt on stdin and writes text to stdout works.
const DEFAULT_EVAL_CMD = 'claude -p';

// Files treated as image artifacts: the runner has no vision, so it passes the
// filename (not the bytes) to the model, matching how verifier.md notes images.
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

// The em-dash-prefixed sentinel a work agent emits to declare a task untestable
// (verifier.md Step 1.4 / Step 2 NOT_APPLICABLE variant).
const NOT_APPLICABLE_PREFIX = 'EVIDENCE: NOT_APPLICABLE — ';

// --------------------------------------------------------------------------
// Fixture reading
// --------------------------------------------------------------------------

// Extract a top-level markdown section body (everything after `## Heading` up to
// the next `## ` or EOF). Returns '' when the section is absent.
function extractSection(markdown, heading) {
  const lines = markdown.split(/\r?\n/);
  const out = [];
  let inSection = false;
  for (const line of lines) {
    const isHeading = /^##\s+/.test(line);
    if (isHeading) {
      const title = line.replace(/^##\s+/, '').trim();
      if (inSection) break; // reached the next section
      if (title.toLowerCase() === heading.toLowerCase()) {
        inSection = true;
        continue;
      }
    }
    if (inSection) out.push(line);
  }
  return out.join('\n').trim();
}

// Read one fixture case dir into the fields the prompt template needs.
function readFixture(caseDir) {
  const taskPath = path.join(caseDir, 'task.md');
  const summaryPath = path.join(caseDir, 'agent-summary.txt');

  const taskMd = fs.readFileSync(taskPath, 'utf-8');
  const objective = extractSection(taskMd, 'Objective');
  const acceptance = extractSection(taskMd, 'Acceptance Criteria');
  const summary = fs.readFileSync(summaryPath, 'utf-8').trim();

  // NOT_APPLICABLE detection: verifier.md scans the FIRST line of the agent's
  // full output. The fixtures put that line at the top of agent-summary.txt.
  const firstLine = summary.split(/\r?\n/, 1)[0] || '';
  const notApplicable = firstLine.startsWith(NOT_APPLICABLE_PREFIX);
  const notApplicableJustification = notApplicable
    ? firstLine.slice(NOT_APPLICABLE_PREFIX.length).trim()
    : '';

  // Evidence artifacts: text files inlined, image files noted by name.
  const evidenceDir = path.join(caseDir, 'evidence');
  const textArtifacts = [];
  const imageArtifacts = [];
  if (fs.existsSync(evidenceDir)) {
    const names = fs.readdirSync(evidenceDir).sort();
    for (const name of names) {
      const abs = path.join(evidenceDir, name);
      if (!fs.statSync(abs).isFile()) continue;
      const ext = path.extname(name).toLowerCase();
      if (IMAGE_EXTENSIONS.has(ext)) {
        imageArtifacts.push(name);
      } else {
        textArtifacts.push({ name, contents: fs.readFileSync(abs, 'utf-8') });
      }
    }
  }

  const expected = JSON.parse(
    fs.readFileSync(path.join(caseDir, 'expected-verdict.json'), 'utf-8')
  );

  return {
    name: path.basename(caseDir),
    objective,
    acceptance,
    summary,
    notApplicable,
    notApplicableJustification,
    textArtifacts,
    imageArtifacts,
    expected,
  };
}

// --------------------------------------------------------------------------
// Prompt assembly — mirrors skills/orchestra/verifier.md Step 2 verbatim.
// Kept as one function so it can be updated in lockstep if the template changes.
// --------------------------------------------------------------------------

function buildVerifierPrompt(fx) {
  const header =
    '━━ OBJECTIVE ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n' +
    'You are a code review verifier. Decide whether the evidence below actually\n' +
    'demonstrates that the task was completed correctly.\n' +
    '\n' +
    'Output a single JSON object with this exact shape:\n' +
    '\n' +
    '{ "verdict": "pass" | "fail" | "inconclusive", "reason": "string", "confidence": "low" | "medium" | "high" }\n' +
    '\n' +
    'Rules:\n' +
    '- Do not call any tools. Do not read files.\n' +
    '- Reason only about the evidence provided in this prompt.\n' +
    "- Do not accept the agent's narrative as proof — use the artifacts.\n" +
    '- "pass" means the evidence clearly demonstrates the task works.\n' +
    '- "fail" means the evidence contradicts the claim, shows broken behavior, is\n' +
    '  missing, or is clearly insufficient.\n' +
    '- "inconclusive" means the evidence exists but cannot confirm or deny the\n' +
    '  claim (e.g., screenshot shows a page but you can\'t tell if the feature is\n' +
    '  the one being tested).\n';

  const taskBlock =
    '\n━━ TASK ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n' +
    `Objective: ${fx.objective}\n` +
    '\n' +
    'Acceptance Criteria:\n' +
    `${fx.acceptance}\n`;

  const claimBlock =
    "\n━━ AGENT'S CLAIM ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    `${fx.summary}\n`;

  let evidenceBlock;
  if (fx.notApplicable) {
    // NOT_APPLICABLE variant (verifier.md lines 81-95).
    evidenceBlock =
      '\n━━ EVIDENCE ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n' +
      'The agent declared this task is not testable with this justification:\n' +
      '\n' +
      `"${fx.notApplicableJustification}"\n` +
      '\n' +
      'Evaluate: is this justification valid for the task described above?\n' +
      '\n' +
      '- If the task genuinely has no testable behavior (pure docs, file rename, etc.),\n' +
      '  verdict: pass with confidence based on how clearly the justification holds.\n' +
      '- If the task obviously has testable behavior and the agent is avoiding work,\n' +
      '  verdict: fail with a reason explaining what could have been tested.\n';
  } else {
    let body = '';
    for (const art of fx.textArtifacts) {
      body += `File: ${art.name}\n\`\`\`\n${art.contents}\n\`\`\`\n\n`;
    }
    for (const img of fx.imageArtifacts) {
      // No vision here: note the image by name so the model knows it exists.
      body += `Image artifact present (not shown): ${img}\n\n`;
    }
    if (fx.textArtifacts.length === 0 && fx.imageArtifacts.length === 0) {
      body = 'No evidence artifacts were produced.\n';
    }
    evidenceBlock =
      '\n━━ EVIDENCE ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n' +
      body;
  }

  const constraints =
    '\n━━ CONSTRAINTS ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n' +
    '- Output ONLY the JSON object. No preamble, no explanation, no markdown fencing.\n' +
    '- If there is no JSON-valid object in your output, your verdict will be treated as inconclusive.\n' +
    '- If build-exit-code.txt is present and contains a non-zero value, the build failed; verdict MUST be `fail` regardless of runtime test results. A failing build means the code has type/compile errors.\n';

  return header + taskBlock + claimBlock + evidenceBlock + constraints;
}

// --------------------------------------------------------------------------
// Model invocation
// --------------------------------------------------------------------------

// Resolve the eval command: explicit env var wins; else `claude -p` iff a `claude`
// binary is on PATH. Returns null when nothing usable is available.
function resolveEvalCmd() {
  const fromEnv = process.env.ORCHESTRA_EVAL_CMD;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  if (hasBinaryOnPath('claude')) return DEFAULT_EVAL_CMD;
  return null;
}

function hasBinaryOnPath(bin) {
  const isWin = process.platform === 'win32';
  const probe = isWin
    ? spawnSync('where', [bin], { stdio: 'ignore' })
    : spawnSync('command', ['-v', bin], { stdio: 'ignore', shell: true });
  return probe.status === 0;
}

// Run the model command with the prompt on stdin; return stdout string, or throw.
function invokeModel(evalCmd, prompt) {
  // Run through a shell so ORCHESTRA_EVAL_CMD can carry args (e.g. `claude -p`).
  const result = spawnSync(evalCmd, {
    input: prompt,
    encoding: 'utf-8',
    shell: true,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = (result.stderr || '').trim();
    throw new Error(
      `model command exited ${result.status}${stderr ? `: ${stderr}` : ''}`
    );
  }
  return result.stdout || '';
}

// Extract the first balanced {...} JSON object from arbitrary model text. Returns
// the parsed value, or null when no balanced object parses.
function extractFirstJsonObject(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const candidate = text.slice(start, i + 1);
        try {
          return JSON.parse(candidate);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

// --------------------------------------------------------------------------
// Reporting
// --------------------------------------------------------------------------

function pad(str, width) {
  const s = String(str);
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

function printReport(rows, summary) {
  const cols = [
    ['case', 20],
    ['produced', 22],
    ['expected', 22],
    ['verdict', 9],
    ['confidence', 11],
  ];
  const headerLine = cols.map(([h, w]) => pad(h, w)).join('  ');
  console.log('');
  console.log(headerLine);
  console.log('-'.repeat(headerLine.length));
  for (const r of rows) {
    const produced = `${r.produced.verdict}/${r.produced.confidence}`;
    const expected = `${r.expected.verdict}/${r.expected.confidence}`;
    console.log(
      [
        pad(r.name, 20),
        pad(produced, 22),
        pad(expected, 22),
        pad(r.verdictMatch ? '✓' : '✗', 9),
        pad(r.confidenceMatch ? '✓' : '✗', 11),
      ].join('  ')
    );
  }
  console.log('');
  console.log('Aggregate:');
  console.log(`  cases:              ${summary.total}`);
  console.log(
    `  verdict matches:    ${summary.verdictMatches}/${summary.total}` +
      `  (accuracy ${(summary.verdictAccuracy * 100).toFixed(1)}%)`
  );
  console.log(
    `  confidence matches: ${summary.confidenceMatches}/${summary.total}` +
      `  (accuracy ${(summary.confidenceAccuracy * 100).toFixed(1)}%)`
  );
  console.log('');
}

// --------------------------------------------------------------------------
// Main
// --------------------------------------------------------------------------

function listCaseDirs() {
  if (!fs.existsSync(EVIDENCE_ROOT)) return [];
  return fs
    .readdirSync(EVIDENCE_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(EVIDENCE_ROOT, e.name))
    .sort();
}

function main() {
  const evalCmd = resolveEvalCmd();
  if (!evalCmd) {
    console.log(
      'verifier eval requires a headless model command; set ORCHESTRA_EVAL_CMD ' +
        'or install the Claude CLI — skipping.'
    );
    process.exit(0);
  }

  const caseDirs = listCaseDirs();
  if (caseDirs.length === 0) {
    console.error(`No fixtures found under ${EVIDENCE_ROOT}`);
    process.exit(1);
  }

  console.log(`Running verifier eval with: ${evalCmd}`);
  console.log(`Fixtures: ${caseDirs.length}`);

  const rows = [];
  const results = [];
  for (const dir of caseDirs) {
    const fx = readFixture(dir);
    const prompt = buildVerifierPrompt(fx);

    let produced;
    try {
      const stdout = invokeModel(evalCmd, prompt);
      const parsed = extractFirstJsonObject(stdout);
      // normalizeVerdict coerces malformed/out-of-enum/missing to inconclusive/low,
      // exactly as verifier.md Step 3 does.
      produced = normalizeVerdict(parsed);
    } catch (err) {
      // A per-case model failure/timeout coerces to the same sentinel rather than
      // aborting the whole run.
      console.error(`  [${fx.name}] model call failed: ${err.message}`);
      produced = normalizeVerdict(null);
    }

    const expected = normalizeVerdict(fx.expected);
    const score = scoreVerdict(produced, expected);
    results.push(score);
    rows.push({
      name: fx.name,
      produced,
      expected,
      verdictMatch: score.verdictMatch,
      confidenceMatch: score.confidenceMatch,
    });
  }

  printReport(rows, aggregate(results));
}

// Only run when invoked directly, so unit tests could import helpers if desired.
if (require.main === module) {
  main();
}

module.exports = {
  extractSection,
  readFixture,
  buildVerifierPrompt,
  extractFirstJsonObject,
  resolveEvalCmd,
};
