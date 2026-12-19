import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';
import { isBuiltin } from 'node:module';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = globSync(['pool/*.mjs', 'runtime/*.mjs', 'admin/*.mjs', 'admin/web/*.js', 'compat/*.mjs', 'ops/*.mjs'], { cwd: root })
  .filter(path => !path.endsWith('.test.mjs'));
const edges = new Map();
for (const path of files) {
  const source = readFileSync(join(root, path), 'utf8');
  const deps = new Set();
  for (const [, id] of source.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|new URL\(\s*)['"]([^'"\n]+)['"]/g)) {
    if (isBuiltin(id) || !id.startsWith('.') || !/\.(?:m?js|json|sh|py)$/.test(id)) continue;
    deps.add(relative(root, resolve(root, dirname(path), id)));
  }
  edges.set(path, [...deps]);
}

test('production relative imports and worker entry points resolve within the independent distribution', () => {
  for (const [path, deps] of edges) for (const dep of deps) {
    assert.ok(!dep.startsWith('..') && statSync(join(root, dep), { throwIfNoEntry: false })?.isFile(), `${path} → ${dep}`);
  }
});

test('no import cycle or dependency from domain to management, or runtime to management', t => {
  const visited = new Set(), active = new Set();
  function visit(path) {
    if (visited.has(path)) return;
    assert.ok(!active.has(path), [...active, path].join(' → '));
    active.add(path);
    for (const dep of edges.get(path) ?? []) {
      if (path.startsWith('pool/')) assert.doesNotMatch(dep, /^(admin|runtime)\//, `${path} → ${dep}`);
      if (path.startsWith('runtime/')) assert.doesNotMatch(dep, /^admin\//, `${path} → ${dep}`);
      if (edges.has(dep)) visit(dep);
    }
    active.delete(path);
    visited.add(path);
  }
  for (const file of files) visit(file);
  t.diagnostic(`Scanned ${visited.size} modules and ${[...edges.values()].flat().length} relative references`);
});

test('resident never loads management HTTP, login, or desktop jobs', () => {
  const seen = new Set();
  function walk(path) {
    if (seen.has(path)) return;
    seen.add(path);
    for (const dep of edges.get(path) ?? []) {
      assert.doesNotMatch(dep, /^admin\//, `${path} → ${dep}`);
      walk(dep);
    }
  }
  walk('admin/resident.mjs');
  assert.ok(seen.has('runtime/quota-reader.mjs') && seen.has('pool/gateway.mjs'));
});

test('former import paths delegate to the same functions, not parallel implementations', async () => {
  for (const name of ['quota-reader', 'quota-reset', 'quota-headroom', 'keys', 'usage', 'quality', 'codex-launch-keys',
    'executor-socket', 'pool-status', 'team-benchmark', 'team-questions']) {
    const current = await import(pathToFileURL(join(root, 'runtime', `${name}.mjs`)));
    const legacy = await import(pathToFileURL(join(root, 'admin', `${name}.mjs`)));
    assert.deepEqual(Object.keys(current), Object.keys(legacy));
    for (const symbol of Object.keys(current)) assert.equal(current[symbol], legacy[symbol]);
  }
  assert.equal((await import('../admin/groups.mjs')).readGroups, (await import('../pool/groups-catalog.mjs')).readGroups);
  assert.equal((await import('../admin/tags.mjs')).readTags, (await import('../pool/tags-catalog.mjs')).readTags);
  assert.equal((await import('../admin/service.mjs')).AdminError, (await import('../runtime/error.mjs')).AdminError);
  const { assertRemovable } = await import('../pool/identity-guard.mjs');
  assert.equal((await import('../pool/accounts.mjs')).assertRemovable, assertRemovable);
  assert.equal((await import('../pool/account-removal.mjs')).assertRemovable, assertRemovable);
});
