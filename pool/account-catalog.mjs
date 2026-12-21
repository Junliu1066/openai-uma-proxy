import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ensureWindowsRoot } from './private-fs.mjs';
import { privateAccess } from './private-access.mjs';
export const projectDir = fileURLToPath(new URL('../', import.meta.url));
export const defaultRoot = process.platform === 'win32' ? ensureWindowsRoot() : join(projectDir, '.pool-state');
export const bridgeEnv = () => ({ ...process.env, PATH: process.platform === 'win32'
  ? `${dirname(process.execPath)};${process.env.PATH || ''}`
  : `${dirname(process.execPath)}:${process.env.PATH || '/usr/bin:/bin'}` });
export const firstPort = 18400;
export const lastPort = 19499;
export const catalog = 'accounts.json';
export const proxyFor = (environment) => `http://127.0.0.1:${environment.proxyPort}`;

export function readEnvironment(value) {
  if (!value || Object.keys(value).length !== 3 ||
      !Number.isInteger(value.proxyPort) || value.proxyPort < 1 || value.proxyPort > 65535 ||
      typeof value.locale !== 'string' || !/^[a-z]{2,3}_[A-Z]{2}\.UTF-8(?![\s\S])/.test(value.locale) ||
      typeof value.timezone !== 'string' || value.timezone.length > 100 ||
      !/^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)+)(?![\s\S])/.test(value.timezone)) {
    throw new Error('环境配置无效：需要本机代理端口、UTF-8 语言区域和 IANA 时区。');
  }
  try { new Intl.DateTimeFormat('en', { timeZone: value.timezone }); }
  catch { throw new Error('环境配置的时区无效。'); }
  return { proxyPort: value.proxyPort, locale: value.locale, timezone: value.timezone };
}

export const validId = (id) => typeof id === 'string' && id.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/.test(id) &&
  !(process.platform === 'win32' && /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id));

// Resolve the containing directory without following a pool-root symlink.
export function poolRoot(root) {
  const absolute = resolve(root);
  if (process.platform === 'win32' && absolute.toLowerCase() !== defaultRoot.toLowerCase()) throw Error('Windows 只支持本用户私有数据目录');
  let parent;
  try {
    parent = realpathSync(dirname(absolute));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    parent = poolRoot(dirname(absolute));
  }
  const canonical = join(parent, basename(absolute));
  const legacy = join(realpathSync(projectDir), '.state');
  if (canonical === legacy || canonical.startsWith(`${legacy}${sep}`)) {
    throw new Error('账号池不能使用单账号状态目录。');
  }
  return canonical;
}

export function privateDirectory(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || !privateAccess(path,stat,0o700)) {
    throw new Error(`目录须由当前用户拥有、权限为 700，且不能是符号链接：${path}`);
  }
  return true;
}

export function readAccounts(root = defaultRoot) {
  const directory = poolRoot(root);
  if (!privateDirectory(directory)) return [];

  let fd;
  try {
    fd = openSync(join(directory, catalog), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  let rows;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !privateAccess(join(directory,catalog),stat,0o600)) {
      throw new Error('账号清单须为当前用户拥有、权限为 600 的普通文件。');
    }
    try {
      rows = JSON.parse(readFileSync(fd, 'utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Do not print parser excerpts: a malformed file may contain secrets.
      throw new Error('账号清单不是有效的 JSON。');
    }
  } finally {
    closeSync(fd);
  }

  const ids = new Set();
  const ports = new Set();
  const proxyPorts = new Set();
  if (!Array.isArray(rows)) throw new Error('账号清单须为数组。');
  return rows.map((row) => {
    const hasEnvironment = row && Object.hasOwn(row, 'environment');
    if (!row || typeof row !== 'object' || Object.keys(row).length !== (hasEnvironment ? 4 : 3) ||
        !validId(row.id) || ids.has(row.id) || !Number.isInteger(row.port) ||
        row.port < firstPort || row.port > lastPort || ports.has(row.port) ||
        typeof row.enabled !== 'boolean') {
      throw new Error('账号清单包含非法记录或重复的 ID/端口。');
    }
    ids.add(row.id);
    ports.add(row.port);
    const account = { id: row.id, port: row.port, enabled: row.enabled };
    if (hasEnvironment) {
      account.environment = readEnvironment(row.environment);
      const { proxyPort } = account.environment;
      if (proxyPorts.has(proxyPort)) throw new Error('账号清单包含重复的代理端口。');
      proxyPorts.add(proxyPort);
    }
    return account;
  });
}

export function requireAccount(rows, id) {
  if (!validId(id)) throw new Error('ID 须是 1–64 字符的小写 slug：字母和数字之间可用单个连字符。');
  const account = rows.find((row) => row.id === id);
  if (!account) throw new Error(`未登记账号：${id}`);
  return account;
}

// Each catalog write replaces the file. Check its identity under the same write lock
// before disabling, and again after waiting for a resident process to exit.
export function catalogRevision(root) {
  const stat = lstatSync(join(root, catalog), { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.ino}-${stat.ctimeNs}` : '';
}
