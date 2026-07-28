'use strict';

// Manifest sanity checks. A malformed plugin.json / marketplace.json / hooks.json
// breaks `/plugin install` for every user, and no check catches it today. These
// tests parse each shipped JSON and assert the keys the plugin system relies on.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function readJson(relPath) {
  const abs = path.join(REPO_ROOT, relPath);
  const raw = fs.readFileSync(abs, 'utf-8');
  return JSON.parse(raw); // throws (failing the test) if the JSON is malformed
}

test('.claude-plugin/plugin.json parses and has name + version', () => {
  const manifest = readJson('.claude-plugin/plugin.json');
  assert.strictEqual(typeof manifest.name, 'string');
  assert.ok(manifest.name.length > 0, 'name must be non-empty');
  assert.strictEqual(typeof manifest.version, 'string');
  assert.ok(manifest.version.length > 0, 'version must be non-empty');
});

test('.claude-plugin/marketplace.json parses and has a plugins array', () => {
  const manifest = readJson('.claude-plugin/marketplace.json');
  assert.ok(Array.isArray(manifest.plugins), 'plugins must be an array');
  assert.ok(manifest.plugins.length > 0, 'plugins array must not be empty');
});

test('marketplace.json orchestra entry version matches plugin.json version', () => {
  // Guards the exact drift issue #4 fixed by hand: marketplace was 1.0.0 while
  // plugin.json was 1.1.1. This is the version users see for the plugin they
  // install, so the two must stay in lockstep. Resolve by name (not array index)
  // so the check stays correct if more plugins are ever added.
  const plugin = readJson('.claude-plugin/plugin.json');
  const marketplace = readJson('.claude-plugin/marketplace.json');
  const entry = marketplace.plugins.find((p) => p.name === 'orchestra');
  assert.ok(entry, "marketplace.json must contain a plugin entry named 'orchestra'");
  assert.strictEqual(
    entry.version,
    plugin.version,
    `marketplace.json orchestra version "${entry.version}" must match plugin.json version "${plugin.version}"`
  );
});

test('hooks/hooks.json parses and defines a PostToolUse command', () => {
  const manifest = readJson('hooks/hooks.json');
  assert.ok(manifest.hooks, 'hooks key must exist');
  assert.ok(Array.isArray(manifest.hooks.PostToolUse), 'hooks.PostToolUse must be an array');
  const command = manifest.hooks.PostToolUse[0].hooks[0].command;
  assert.strictEqual(typeof command, 'string');
  assert.ok(command.length > 0, 'PostToolUse command must be non-empty');
});

test('every tests/fixtures/evidence/*/expected-verdict.json parses', () => {
  const evidenceDir = path.join(REPO_ROOT, 'tests', 'fixtures', 'evidence');
  const entries = fs.readdirSync(evidenceDir, { withFileTypes: true }).filter(e => e.isDirectory());
  assert.ok(entries.length > 0, 'expected at least one evidence fixture directory');
  for (const entry of entries) {
    const verdictPath = path.join('tests', 'fixtures', 'evidence', entry.name, 'expected-verdict.json');
    const verdict = readJson(verdictPath);
    assert.ok('verdict' in verdict, `${entry.name}/expected-verdict.json must contain a "verdict" key`);
  }
});
