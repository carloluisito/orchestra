'use strict';

// Unit tests for parseFrontmatter() in the dashboard server. The dashboard reads
// every .orchestra/tasks/<id>.md front-matter block to render wave/status/budget;
// a regression in the parser silently mislabels tasks in the UI. parseFrontmatter
// is exported solely for these tests — requiring the module has no side effects
// (startServer() runs only under the require.main guard).

const { test } = require('node:test');
const assert = require('node:assert');

const { parseFrontmatter } = require('../../skills/orchestra/scripts/dashboard-server.cjs');

test('strips double and single quotes from values', () => {
  const fm = parseFrontmatter(['---', 'title: "Build the DAG"', "owner: 'luthier'", '---'].join('\n'));
  assert.strictEqual(fm.title, 'Build the DAG');
  assert.strictEqual(fm.owner, 'luthier');
});

test('parses [...] into an array of trimmed string elements', () => {
  const fm = parseFrontmatter(['---', 'deps: [a, b, c]', '---'].join('\n'));
  assert.deepStrictEqual(fm.deps, ['a', 'b', 'c']);
});

test('array elements are NOT number-coerced (array branch only)', () => {
  // Coercion runs on the else-if (non-array) branch, so numeric-looking array
  // elements stay strings: [001, 002] -> ['001','002'].
  const fm = parseFrontmatter(['---', 'ids: [001, 002]', '---'].join('\n'));
  assert.deepStrictEqual(fm.ids, ['001', '002']);
});

test('drops empty elements from a [...] list', () => {
  const fm = parseFrontmatter(['---', 'deps: [a, , b]', '---'].join('\n'));
  assert.deepStrictEqual(fm.deps, ['a', 'b']);
});

test('coerces a bare integer value to a Number', () => {
  const fm = parseFrontmatter(['---', 'wave: 3', '---'].join('\n'));
  assert.strictEqual(fm.wave, 3);
  assert.strictEqual(typeof fm.wave, 'number');
});

test('leaves non-integer scalars as strings', () => {
  const fm = parseFrontmatter(['---', 'status: in_progress', '---'].join('\n'));
  assert.strictEqual(fm.status, 'in_progress');
});

test('returns {} when there is no leading --- fence', () => {
  const fm = parseFrontmatter(['title: no fence', 'wave: 1'].join('\n'));
  assert.deepStrictEqual(fm, {});
});

test('returns {} when the closing --- fence is missing', () => {
  const fm = parseFrontmatter(['---', 'title: unterminated', 'wave: 2'].join('\n'));
  assert.deepStrictEqual(fm, {});
});

test('skips lines with no colon', () => {
  const fm = parseFrontmatter(['---', 'valid: yes', 'this-line-has-no-colon', 'wave: 4', '---'].join('\n'));
  assert.deepStrictEqual(fm, { valid: 'yes', wave: 4 });
});
