import { lstatSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { privateFile } from '../pool/private-db.mjs';

const unavailable = () => new Error('无法预检：请提供已停止写入、无旁文件的私有 SQLite 一致副本，检查路径、权限及表结构。');
const stat = path => lstatSync(path, { throwIfNoEntry: false });
function privateDirectory(root) {
  if (typeof root !== 'string' || !isAbsolute(root) || root !== resolve(root)) throw unavailable();
  let current = sep;
  for (const part of root.split(sep).filter(Boolean)) {
    current = join(current, part);
    const dir = stat(current); // lstat：逐级拒绝链接及他人可替换的目录。
    if (!dir?.isDirectory() || ![0, process.getuid()].includes(dir.uid)) throw unavailable();
    if ((dir.mode & 0o022) && !(dir.mode & 0o1000)) throw unavailable();
  }
  const dir = stat(root);
  if (dir.uid !== process.getuid() || (dir.mode & 0o7777) !== 0o700) throw unavailable();
}

const hash = value => typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/.test(value);
const alias = value => typeof value === 'string' && value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/.test(value);
function category({ kind, key, task, account, owner }, hasOwner) {
  if (!hash(key)) return 'invalid';
  if ((kind === 'link' || (kind === 'response' && hasOwner)) && task === '' && account === '' && owner === null) return 'ambiguous';
  if (kind === 'task' ? task !== key : !(hash(task) || (kind === 'response' && task === ''))) return 'invalid';
  const missing = owner === null || owner === '';
  if (!alias(account) && !(missing && kind === 'link' && account === '')) return 'invalid';
  return missing ? 'missingOwner' : hash(owner) ? 'ownerPresent' : 'invalid';
}
const empty = () => ({ ownerPresent: 0, missingOwner: 0, ambiguous: 0, invalid: 0 });

// Offline only. immutable avoids SQLite creating WAL/SHM or recovering a journal.
// Refuse ALL companions rather than silently ignoring pending transactions.
export function bindingPreflight(root) {
  privateDirectory(root);
  const file = join(root, 'task-bindings.sqlite');
  if (['-wal', '-shm', '-journal'].some(suffix => stat(file + suffix))) throw unavailable();
  const entry = stat(file);
  if (!entry) return { status: 'no_database' };
  privateFile(entry);
  if (!entry.size) throw unavailable();
  const url = pathToFileURL(file);
  url.search = 'mode=ro&immutable=1';
  const db = new DatabaseSync(url.href, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const table = db.prepare("SELECT type FROM pragma_table_list WHERE schema='main' AND name='bindings' COLLATE NOCASE").get();
    if (!table) return { status: 'no_table' };
    if (table.type !== 'table') throw unavailable();
    const columns = db.prepare("PRAGMA main.table_xinfo('bindings')").all();
    if (columns.some(c => c.hidden) || !['kind','key','task','account'].every(name => columns.some(c => c.name === name))) throw unavailable();
    const hasOwner = columns.some(c => c.name === 'owner');
    const byKind = { task: empty(), response: empty(), link: empty() };
    let unknownKind = 0;
    const rows = db.prepare(`SELECT kind, key, task, account, ${hasOwner ? 'owner' : 'NULL AS owner'} FROM main.bindings`);
    for (const row of rows.iterate()) {
      if (typeof row.kind !== 'string' || !Object.hasOwn(byKind, row.kind)) unknownKind++;
      else byKind[row.kind][category(row,hasOwner)]++;
    }
    return { status: 'inspected', hasOwnerColumn: hasOwner, byKind, unknownKind };
  } finally { db.close(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3) {
    console.error('用法：node admin/binding-preflight.mjs <离线状态副本目录的绝对路径>');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(bindingPreflight(process.argv[2]), null, 2)); }
    catch { console.error(unavailable().message); process.exitCode = 1; }
  }
}
