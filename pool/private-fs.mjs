import { constants, lstatSync, mkdirSync, openSync, closeSync, fstatSync } from 'node:fs';
import { join, resolve, sep, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const rootName = 'UmaCodexGateway';

export function windowsRoot() {
  const base = process.env.LOCALAPPDATA;
  if (typeof base !== 'string' || !isAbsolute(base) || base.startsWith('\\\\')) {
    throw new Error('Windows 本地存储需要 LOCALAPPDATA。');
  }
  return join(resolve(base), rootName);
}

function rejectReserved(path) {
  for (const segment of path.split(sep)) {
    if (RESERVED.test(segment)) throw new Error('路径包含 Windows 保留名称。');
  }
}

function validateDirectory(path) {
  rejectReserved(path);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Windows 私有目录不能是重解析点或符号链接。');
  return true;
}

function applyAcl(path,created) {
  if (process.platform !== 'win32') return;
  const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'windows', 'acl.ps1');
  try {
    const ps = join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    execFileSync(ps, ['-NoProfile', '-NonInteractive', '-File', script, '-Path', path,...(created ? ['-Initialize'] : [])],
      { stdio: 'ignore',windowsHide:true,timeout:60000 });
  } catch { throw new Error('无法设置 Windows 独占 ACL。'); }
}

export function ensureWindowsRoot() {
  const root = windowsRoot();
  rejectReserved(root);
  const created = !validateDirectory(root);
  if (created) mkdirSync(root, { mode:0o700 });
  if (!validateDirectory(root)) throw new Error('Windows 私有根目录无效。');
  applyAcl(root,created);
  return root;
}

export function privateDirectory(path) { return validateDirectory(path); }

export function privateFile(path, { size } = {}) {
  rejectReserved(path);
  const pre = lstatSync(path, { throwIfNoEntry: false });
  if (pre?.isSymbolicLink()) throw new Error('Windows 私有文件不能是重解析点或符号链接。');
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (process.platform === 'win32' && stat.nlink !== 1) || (size != null && stat.size !== size)) throw new Error('Windows 私有文件无效。');
    return true;
  } finally { closeSync(fd); }
}
