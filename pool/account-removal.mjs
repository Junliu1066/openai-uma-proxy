import { privateAccess } from './private-access.mjs';
import { catalogRevision, poolRoot, privateDirectory, requireAccount } from './account-catalog.mjs';
import { withWriteLock } from './account-writer.mjs';
import { assertRemovable } from './identity-guard.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export { assertRemovable };

function requireRevision(root, expected) {
  if (catalogRevision(root) !== expected) {
    throw Object.assign(new Error('账号清单已变化，请重新确认。'), { code: 'catalog_changed' });
  }
}

export function disableForRemoval(root, id, expected) {
  root = poolRoot(root);
  return withWriteLock(root, rows => {
    requireRevision(root, expected);
    const account = requireAccount(rows, id);
    assertRemovable(root, id);
    account.enabled = false;
    return rows;
  });
}

// Only touch the credential files recognized by local.sh. Keep logs and private HOME.
// Replace the backend secret too, so a reused alias cannot revive a derived legacy key.
function credentialFiles(dir) {
  const auth = join(dir, 'auth');
  if (!privateDirectory(auth)) throw new Error('账号授权目录缺失。');
  const files = [], directories = [];
  const unknown = () => Object.assign(new Error('授权目录含未知文件，已停止删除。'), { code: 'unknown_auth_file' });
  for (const name of readdirSync(auth)) {
    const path = join(auth, name);
    const stat = lstatSync(path);
    if (name === 'logs' && stat.isDirectory()) continue;
    // FileRefreshJournal stores one private directory per grant, sometimes with a receipt.
    if (name === '.codex-refresh' && privateDirectory(path)) {
      for (const key of readdirSync(path)) {
        const claim = join(path, key);
        if (!/^[a-f0-9]{64}$/.test(key) || !privateDirectory(claim)) throw unknown();
        for (const entry of readdirSync(claim)) {
          const receipt = join(claim, entry);
          const info = lstatSync(receipt);
          if (!/^(receipt|[.]receipt-[0-9]+)$/.test(entry) || !info.isFile() || !privateAccess(receipt,info,0,0)) throw unknown();
          files.push(receipt);
        }
        directories.push(claim);
      }
      directories.push(path);
      continue;
    }
    if (!/\.json(?:\.lock)?$/.test(name) || !stat.isFile() || !privateAccess(path,stat,0,0)) throw unknown();
    files.push(path);
  }
  return { files, directories };
}

export function replaceBackendKey(dir) {
  const temp = join(dir, '.key-' + randomUUID());
  writeFileSync(temp, randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
  try { renameSync(temp, join(dir, 'client.key')); }
  catch (error) { unlinkSync(temp); throw error; }
}

// The legacy CLI only unregisters. Permanent deletion requires explicit console confirmation.
export function deleteLocalAccount(root, id, detachGroup, expected = catalogRevision(root)) {
  if (typeof detachGroup !== 'function') throw new Error('缺少分组清理操作。');
  return removeRegistration(poolRoot(root), id, { purge: true, detachGroup, expected });
}

function unlinkIfPresent(path) {
  try { unlinkSync(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function withKeyLock(keys, id, action) {
  if (!privateDirectory(keys)) return action(false);
  const lock = join(keys, `.${id}.lock`);
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw Object.assign(new Error('固定 Key 正在更新，请稍后重试。'), { code: 'key_busy' });
  }
  try { return action(true); } finally { rmdirSync(lock); }
}

export async function removeRegistration(root, id, { purge = false, detachGroup, expected } = {}) {
  await withWriteLock(root, rows => {
    if (purge) requireRevision(root, expected);
    if (requireAccount(rows, id).enabled) throw new Error('请先停用账号。');
    const parent = join(root, 'accounts');
    const dir = join(parent, id);
    const present = privateDirectory(parent) && privateDirectory(dir);
    const lock = join(dir, 'lock');
    if (present && lstatSync(lock, { throwIfNoEntry: false })) throw new Error('账号实例或授权仍在运行。');
    const keys = join(root, 'admin-keys');
    // Claim the same lock as local.sh before touching files. Never remove another owner's lock.
    if (purge && present) mkdirSync(lock, { mode: 0o700 });
    try {
      const credentials = purge && present ? credentialFiles(dir) : null;
      withKeyLock(keys, id, hasKeys => {
        assertRemovable(root, id);
        if (purge) detachGroup();
        const launchKeys = join(root, 'codex-launch-keys');
        if (privateDirectory(launchKeys)) unlinkIfPresent(join(launchKeys, id));
        if (hasKeys) {
          unlinkIfPresent(join(keys, id));
          unlinkIfPresent(join(keys, `.${id}.enc`));
        }
        if (credentials) {
          for (const file of ['quality-result.json', 'quality-status.json']) unlinkIfPresent(join(dir, file));
          rmSync(join(dir, 'oauth-chrome'), { recursive: true, force: true });
          replaceBackendKey(dir);
          for (const file of credentials.files) unlinkSync(file);
          for (const directory of credentials.directories) rmdirSync(directory);
        }
      });
    } finally {
      if (purge && present) rmdirSync(lock);
    }
    return rows.filter(row => row.id !== id);
  });
}
