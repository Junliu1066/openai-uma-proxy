import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureWindowsRoot, windowsRoot, privateDirectory, privateFile } from '../pool/private-fs.mjs';

test('windowsRoot uses LOCALAPPDATA UmaCodexGateway', () => {
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = join(tmpdir(), 'UmaLocalData');
  try { assert.equal(windowsRoot(), join(process.env.LOCALAPPDATA, 'UmaCodexGateway')); }
  finally { if (previous === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previous; }
});

test('ensureWindowsRoot creates and returns a private root', () => {
  const base = mkdtempSync(join(tmpdir(), 'uma-win-'));
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = base;
  try {
    const root = ensureWindowsRoot();
    assert.equal(root, join(base, 'UmaCodexGateway'));
    assert.equal(ensureWindowsRoot(), root);
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previous;
    rmSync(base, { recursive: true, force: true });
  }
});

test('ensureWindowsRoot rejects a reparse-like symlink root', () => {
  const base = mkdtempSync(join(tmpdir(), 'uma-win-link-'));
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = base;
  const target = join(base, 'target');
  const root = join(base, 'UmaCodexGateway');
  try {
    symlinkSync(target, root, 'junction');
    assert.throws(() => ensureWindowsRoot(), /reparse|symlink|私有/i);
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previous;
    rmSync(base, { recursive: true, force: true });
  }
});

test('private directory and file helpers return booleans and reject links', () => {
  const base = mkdtempSync(join(tmpdir(), 'uma-win-private-'));
  const file = join(base, 'record');
  const link = join(base, 'record-link');
  try {
    assert.equal(privateDirectory(join(base, 'missing')), false);
    assert.equal(privateFile(file), false);
    writeFileSync(file, 'synthetic');
    assert.equal(privateFile(file), true);
    symlinkSync(file, link);
    assert.throws(() => privateFile(link), /重解析|符号链接|私有/i);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
