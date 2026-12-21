import { lstatSync, realpathSync } from 'node:fs';
import { relative, resolve, sep, isAbsolute } from 'node:path';
import { windowsRoot } from './private-fs.mjs';

// Bootstrap verifies the ACL. At each open also match the physical path,
// link count and file identity instead of relying on synthetic POSIX bits.
export function privateAccess(path, stat, mode, mask=0o7777, platform=process.platform, root) {
  if (platform !== 'win32') return Number(stat.uid) === process.getuid() && (Number(stat.mode) & mask) === mode;
  const base = root ?? windowsRoot();
  const rel = relative(base, path);
  if (rel === '..' || rel.startsWith('..'+sep) || isAbsolute(rel)) return false;
  const current = lstatSync(path, {bigint:typeof stat.ino === 'bigint'});
  return !current.isSymbolicLink() && current.ino === stat.ino && current.dev === stat.dev &&
    (current.isDirectory() || (current.isFile() && Number(current.nlink) === 1)) &&
    relative(realpathSync(path),resolve(realpathSync(base),rel)) === '';
}
