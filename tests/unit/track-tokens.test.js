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

// Build a minimal task .md whose front-matter the hook reads for id/title/budget.
function taskMd(id, budget) {
  return [
    '---',
    `id: "${id}"`,
    `title: "Task ${id}"`,
    `token_budget: ${budget}`,
    '---',
    '',
    '## Objective',
    'x'
  ].join('\n') + '\n';
}

// Record a single completed Agent dispatch for `taskId` with `totalTokens`.
function recordTask(dir, taskId, totalTokens) {
  return runHook({
    tool_name: 'Agent',
    tool_input: { description: `Orchestra task ${taskId}: x` },
    tool_response: { totalTokens }
  }, dir);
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

// Case 9: retries counter (hook line 140). First record of a task id sets retries=0;
// re-recording the same id (a retry of the same task) bumps it to 1.
test('retries counter: 0 on first record, 1 after re-recording the same task id', () => {
  const dir = makeTempDir();
  seedOrchestra(dir);
  const first = recordTask(dir, '001', 40000);
  assert.strictEqual(first.status, 0);
  assert.strictEqual(readTokenFile(dir).tasks['001'].retries, 0);
  const second = recordTask(dir, '001', 45000);
  assert.strictEqual(second.status, 0);
  assert.strictEqual(readTokenFile(dir).tasks['001'].retries, 1);
});

// Case 10: rolling calibration ratio is sum(actual)/sum(budget) over the window.
// task 001: 20000/10000 -> 2.0 (sample 1); + task 002: 30000 -> 50000/20000 = 2.5 (sample 2).
test('calibration ratio: rolling sum(actual)/sum(budget) over two tasks is 2.5', () => {
  const dir = makeTempDir();
  seedOrchestra(dir);
  seedTaskFile(dir, '001.md', taskMd('001', 10000));
  seedTaskFile(dir, '002.md', taskMd('002', 10000));
  recordTask(dir, '001', 20000);
  const after1 = readTokenFile(dir);
  assert.strictEqual(after1.calibration.ratio, 2.0);
  assert.strictEqual(after1.calibration.sample_size, 1);
  recordTask(dir, '002', 30000);
  const after2 = readTokenFile(dir);
  assert.strictEqual(after2.calibration.ratio, 2.5);
  assert.strictEqual(after2.calibration.sample_size, 2);
});

// Case 11: recent_tasks window trims to the last 5 (hook line 177). Record 6 distinct
// tasks; the oldest (001) is dropped, leaving 002..006 in order.
test('calibration window: recent_tasks trims to last 5, oldest dropped', () => {
  const dir = makeTempDir();
  seedOrchestra(dir);
  for (const n of ['001','002','003','004','005','006']) {
    const res = recordTask(dir, n, 80000);
    assert.strictEqual(res.status, 0);
  }
  const data = readTokenFile(dir);
  assert.strictEqual(data.calibration.recent_tasks.length, 5);
  assert.deepStrictEqual(
    data.calibration.recent_tasks.map((t) => t.id),
    ['002','003','004','005','006']
  );
});

// Case 12: over-budget additionalContext (hook lines 197-198). 120000/80000 = 1.5x (> 1.0),
// so the emitted context block carries the "Calibration ratio:" line.
test('over-budget message: additionalContext carries the Calibration ratio line', () => {
  const dir = makeTempDir();
  seedOrchestra(dir);
  const res = recordTask(dir, '001', 120000);
  assert.strictEqual(res.status, 0);
  assert.strictEqual(readTokenFile(dir).calibration.ratio, 1.5);
  const ctx = JSON.parse(res.stdout.trim()).hookSpecificOutput.additionalContext;
  assert.match(ctx, /Calibration ratio: .*x/);
});

// Case 13: high-overage warning (hook lines 200-202) fires only under the DOUBLE guard
// ratio>=2.0 AND sample_size>=3. One 2.0x task (sample 1) => no warning; three 2.0x
// tasks (sample 3) => warning present.
test('high-overage warning: present when ratio>=2.0 && sample_size>=3, absent when sample<3', () => {
  const soloDir = makeTempDir();
  seedOrchestra(soloDir);
  const solo = recordTask(soloDir, '001', 160000);
  const soloData = readTokenFile(soloDir);
  assert.strictEqual(soloData.calibration.ratio, 2.0);
  assert.strictEqual(soloData.calibration.sample_size, 1);
  const soloCtx = JSON.parse(solo.stdout.trim()).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(soloCtx, /averaging .*over budget/);

  const dir = makeTempDir();
  seedOrchestra(dir);
  let last;
  for (const n of ['001','002','003']) { last = recordTask(dir, n, 160000); }
  const data = readTokenFile(dir);
  assert.strictEqual(data.calibration.ratio, 2.0);
  assert.strictEqual(data.calibration.sample_size, 3);
  const ctx = JSON.parse(last.stdout.trim()).hookSpecificOutput.additionalContext;
  assert.match(ctx, /averaging .*over budget/);
});
