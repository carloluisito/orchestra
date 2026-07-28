'use strict';

// Subprocess tests for the shipped token-tracking hook (bin/orchestra-track-tokens).
// The script reads a hook payload on stdin and, when it recognizes a completed
// Orchestra Agent dispatch, updates <cwd>/.orchestra/token-usage.json and prints a
// PostToolUse hookSpecificOutput block on stdout.
//
// We exercise it as a real subprocess (spawnSync node <script>) with a temp working
// directory per case. This asserts real behavior WITHOUT modifying the shipped
// script — installs see no change.

const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '..', '..', 'bin', 'orchestra-track-tokens');

// Create an isolated working directory for one case.
function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-track-'));
}

// Seed a .orchestra/ dir with a token-usage.json. The script exits silently unless
// BOTH .orchestra/ and .orchestra/token-usage.json already exist.
function seedOrchestra(dir, tokenData) {
  const orchestraDir = path.join(dir, '.orchestra');
  fs.mkdirSync(orchestraDir, { recursive: true });
  const data = tokenData || { run_total: { input_tokens: 0, output_tokens: 0, total_tokens: 0, total_budget: 0 }, tasks: {} };
  fs.writeFileSync(path.join(orchestraDir, 'token-usage.json'), JSON.stringify(data, null, 2) + '\n');
}

function seedTaskFile(dir, filename, contents) {
  const tasksDir = path.join(dir, '.orchestra', 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.writeFileSync(path.join(tasksDir, filename), contents);
}

// Run the hook with `payload` piped to stdin from working directory `cwd`.
function runHook(payload, cwd) {
  const res = spawnSync(process.execPath, [SCRIPT], {
    cwd,
    input: JSON.stringify(payload),
    encoding: 'utf-8'
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function readTokenFile(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, '.orchestra', 'token-usage.json'), 'utf-8'));
}

// Case 1: no .orchestra/ dir at all -> exits 0, writes nothing.
test('no .orchestra dir: exits 0 and writes nothing', () => {
  const dir = makeTempDir();
  const res = runHook({ tool_name: 'Agent', tool_input: { description: 'Orchestra task 001: x' }, tool_response: { totalTokens: 40000 } }, dir);
  assert.strictEqual(res.status, 0);
  assert.strictEqual(res.stdout.trim(), '');
  assert.strictEqual(fs.existsSync(path.join(dir, '.orchestra')), false);
});

// Case 2: tool_name is not Agent -> exits 0, token-usage.json untouched.
test('non-Agent tool: exits 0 and leaves token-usage.json unchanged', () => {
  const dir = makeTempDir();
  seedOrchestra(dir);
  const before = fs.readFileSync(path.join(dir, '.orchestra', 'token-usage.json'), 'utf-8');
  const res = runHook({ tool_name: 'Bash', tool_input: { description: 'Orchestra task 001: x' }, tool_response: { totalTokens: 40000 } }, dir);
  assert.strictEqual(res.status, 0);
  const after = fs.readFileSync(path.join(dir, '.orchestra', 'token-usage.json'), 'utf-8');
  assert.strictEqual(after, before);
});

// Case 3: async_launched agent -> exits 0, no change (no completion data yet).
test('async_launched agent: exits 0 and leaves token-usage.json unchanged', () => {
  const dir = makeTempDir();
  seedOrchestra(dir);
  const before = fs.readFileSync(path.join(dir, '.orchestra', 'token-usage.json'), 'utf-8');
  const res = runHook({
    tool_name: 'Agent',
    tool_input: { description: 'Orchestra task 001: build the thing' },
    tool_response: { status: 'async_launched' }
  }, dir);
  assert.strictEqual(res.status, 0);
  const after = fs.readFileSync(path.join(dir, '.orchestra', 'token-usage.json'), 'utf-8');
  assert.strictEqual(after, before);
});

// Case 4: completed Agent payload -> writes tasks["001"] with correct totals and
// emits hookSpecificOutput.additionalContext on stdout.
test('completed Agent payload: writes task entry, run_total, and additionalContext', () => {
  const dir = makeTempDir();
  seedOrchestra(dir);
  const res = runHook({
    tool_name: 'Agent',
    tool_input: { description: 'Orchestra task 001: build the thing' },
    tool_response: { totalTokens: 40000, totalToolUseCount: 7, totalDurationMs: 1234 }
  }, dir);
  assert.strictEqual(res.status, 0);

  const data = readTokenFile(dir);
  assert.ok(data.tasks['001'], 'expected a tasks["001"] entry');
  assert.strictEqual(data.tasks['001'].total_tokens, 40000);
  assert.strictEqual(data.tasks['001'].budget, 80000); // default budget
  assert.strictEqual(data.tasks['001'].budget_used_pct, 50); // 40000/80000
  assert.strictEqual(data.run_total.total_tokens, 40000);
  assert.strictEqual(data.run_total.total_budget, 80000);

  // stdout carries the PostToolUse context block.
  const out = JSON.parse(res.stdout.trim());
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(out.hookSpecificOutput.additionalContext, /Token usage recorded for task T001/);
});

// Case 5: title and budget are read from a seeded .orchestra/tasks/*.md front-matter.
test('task front-matter: title and token_budget picked up from tasks/*.md', () => {
  const dir = makeTempDir();
  seedOrchestra(dir);
  seedTaskFile(dir, '001.md', [
    '---',
    'id: "001"',
    'title: "Wire up the DAG loader"',
    'token_budget: 50000',
    '---',
    '',
    '## Objective',
    'Load the DAG.'
  ].join('\n') + '\n');

  const res = runHook({
    tool_name: 'Agent',
    tool_input: { description: 'Orchestra task 001: dag loader' },
    tool_response: { totalTokens: 25000 }
  }, dir);
  assert.strictEqual(res.status, 0);

  const data = readTokenFile(dir);
  assert.strictEqual(data.tasks['001'].title, 'Wire up the DAG loader');
  assert.strictEqual(data.tasks['001'].budget, 50000);
  assert.strictEqual(data.tasks['001'].budget_used_pct, 50); // 25000/50000
});

// Case 6: usage breakdown -> input_tokens sums input + cache_read + cache_creation.
test('usage breakdown: input_tokens includes cache read and cache creation tokens', () => {
  const dir = makeTempDir();
  seedOrchestra(dir);
  const res = runHook({
    tool_name: 'Agent',
    tool_input: { description: 'Orchestra task 001: x' },
    tool_response: {
      totalTokens: 30000,
      usage: {
        input_tokens: 1000,
        cache_read_input_tokens: 5000,
        cache_creation_input_tokens: 4000,
        output_tokens: 2000
      }
    }
  }, dir);
  assert.strictEqual(res.status, 0);

  const data = readTokenFile(dir);
  assert.strictEqual(data.tasks['001'].input_tokens, 1000 + 5000 + 4000);
  assert.strictEqual(data.tasks['001'].output_tokens, 2000);
});

// Case 7: a task well under budget must not push calibration.ratio below 1.0.
test('calibration ratio is floored at 1.0', () => {
  const dir = makeTempDir();
  seedOrchestra(dir);
  const res = runHook({
    tool_name: 'Agent',
    tool_input: { description: 'Orchestra task 001: tiny' },
    tool_response: { totalTokens: 8000 } // 8000/80000 = 0.1 raw ratio
  }, dir);
  assert.strictEqual(res.status, 0);

  const data = readTokenFile(dir);
  assert.strictEqual(data.calibration.ratio, 1.0);
});

// Case 8: recognized task but no token data (no totalTokens) -> exits 0, no change.
test('no token data: exits 0 and leaves token-usage.json unchanged', () => {
  const dir = makeTempDir();
  seedOrchestra(dir);
  const before = fs.readFileSync(path.join(dir, '.orchestra', 'token-usage.json'), 'utf-8');
  const res = runHook({
    tool_name: 'Agent',
    tool_input: { description: 'Orchestra task 001: no usage attached' },
    tool_response: {}
  }, dir);
  assert.strictEqual(res.status, 0);
  const after = fs.readFileSync(path.join(dir, '.orchestra', 'token-usage.json'), 'utf-8');
  assert.strictEqual(after, before);
});
