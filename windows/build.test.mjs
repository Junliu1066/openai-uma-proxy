import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const script = path.join(root, 'windows', 'build.ps1');

test('Windows build script pins source digest and emits x64 hash artifacts', () => {
  assert.equal(fs.existsSync(script), true, 'windows/build.ps1 must exist');
  const source = fs.readFileSync(script, 'utf8');
  assert.match(source, /GOOS\s*=\s*['"]windows['"]/i);
  assert.match(source, /GOARCH\s*=\s*['"]amd64['"]/i);
  assert.match(source, /c18eb7b10d6237fe264c0e880a91c192eb81c2e540db4ca5a627ab661d350d41/i);
  assert.match(source, /cli-proxy-api\.exe/i);
  assert.match(source, /windows\.sha256/i);
  assert.match(source, /\[switch\]\$Prepare/i);
  assert.match(source, /925a45feffcf925e6dc92bbea1c25421d8a07074/i);
  assert.match(source, /codeload\.github\.com\/router-for-me\/CLIProxyAPI\/tar\.gz\/\$sourceCommit/i);
  assert.match(source, /LOCALAPPDATA/i);
  assert.match(source, /cache-windows\.patch/i);
  assert.match(source, /GOPROXY.*proxy\.golang\.org/i);
});

test('Windows build script rejects a source archive with the wrong fixed digest', () => {
  const source = fs.readFileSync(script, 'utf8');
  assert.match(source, /Get-FileHash[\s\S]*?SHA256/i);
  assert.match(source, /throw[\s\S]*?SHA-256/i);
});
