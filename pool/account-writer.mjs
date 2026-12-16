import { catalog, catalogRevision, privateDirectory, readAccounts } from './account-catalog.mjs';
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function createPrivateDirectory(path) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!privateDirectory(path)) throw new Error(`私有目录不存在：${path}`);
}

export async function withCatalogLock(root, operation) {
  createPrivateDirectory(root);
  const lock = join(root, '.accounts.lock');
  const deadline = performance.now() + 3000;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // Do not steal a lock from a slow or suspended writer.
      if (performance.now() >= deadline) {
        throw new Error('账号清单正被锁定；请稍后重试。只有确认没有写入进程后才可手动清除残留的 .accounts.lock。');
      }
      await delay(25);
    }
  }
  try {
    return await operation();
  } finally {
    rmdirSync(lock);
  }
}

// A change may return null to abandon the write without publishing, which lets a caller
// re-plan against fresh state instead of overwriting a concurrent registration.
export async function withWriteLock(root, change) {
  return withCatalogLock(root, () => {
    const next = change(readAccounts(root));
    if (next === null) return null;
    publishCatalog(root, next);
    return catalogRevision(root);
  });
}

export function publishCatalog(root, rows) {
  const temporary = join(root, `.accounts-${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(rows, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Same-directory rename keeps each reader on either the old or new inode.
    renameSync(temporary, join(root, catalog));
  } catch (failure) {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    throw failure;
  }
}
