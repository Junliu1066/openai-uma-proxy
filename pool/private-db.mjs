import { privateAccess } from './private-access.mjs';
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
const unavailable = '本地数据库路径或权限无效。';
export function privateFile(stat,path) {
  if (!stat.isFile() || stat.nlink !== 1 || !privateAccess(path,stat,0o600,0o7777)) throw new Error(unavailable);
}
export function securePaths(root, file) {
  const legacy = fileURLToPath(new URL('../.state', import.meta.url));
  const canonical = join(realpathSync(dirname(root)), basename(root));
  if (canonical === legacy || canonical.startsWith(legacy + sep)) throw new Error(unavailable);
  try { mkdirSync(root, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const dir = lstatSync(root);
  if (!dir.isDirectory() || !privateAccess(root,dir,0o700,0o7777)) throw new Error(unavailable);
  const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try { privateFile(fstatSync(fd),file); } finally { closeSync(fd); }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat) privateFile(stat,file+suffix);
  }
}
