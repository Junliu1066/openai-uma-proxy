import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validId } from './account-catalog.mjs';
import { privateFile } from './private-db.mjs';

// The writer publishes by rename. Validate and read the same inode. Only absence
// is an empty catalog: each caller decides whether an error may be degraded.
export function readMembership(root, kind) {
  if (kind !== 'tags' && kind !== 'groups') throw new TypeError('未知账号清单');
  let fd;
  try {
    fd = openSync(join(root, kind + '.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  try {
    const info = fstatSync(fd);
    privateFile(info,join(root,kind + '.json'));
    if (info.size > 2 * 1024 * 1024) throw new Error('账号清单过大');
    const rows = JSON.parse(readFileSync(fd, 'utf8'));
    const ids = new Set(), members = new Set();
    if (!Array.isArray(rows)) throw new Error('账号清单无效');
    for (const row of rows) {
      if (typeof row?.id !== 'string' || !row.id || ids.has(row.id) ||
          typeof row.name !== 'string' || !row.name.trim() || row.name.length > 60 ||
          !Array.isArray(row.members)) throw new Error('账号清单条目无效');
      ids.add(row.id);
      for (const id of row.members) {
        if (!validId(id) || members.has(id)) throw new Error('账号清单成员无效');
        members.add(id);
      }
    }
    return rows;
  } finally { closeSync(fd); }
}
