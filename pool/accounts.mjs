import { publishVerifiedLogin, requireWorkspace, matches } from './workspace-identity.mjs';
import { automatic, reserveExits, repointExit, settings as exitSettings, ExitError } from './auto-egress.mjs';
import { autoBindExits } from './exit-ip.mjs';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { promisify } from 'node:util';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const projectDir = fileURLToPath(new URL('../', import.meta.url));
const defaultRoot = join(projectDir, '.pool-state');
const localScript = join(projectDir, 'local.sh');
export const bridgeEnv = () => ({ ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH || '/usr/bin:/bin'}` });
const firstPort = 18400;
const lastPort = 19499;
const catalog = 'accounts.json';
const usage = '用法：node pool/accounts.mjs [--root PATH] list | slots | add ID... | enable ID... | disable ID... | remove ID | login ID | serve ID | bind ID PROXY_PORT LOCALE TIMEZONE | sync-egress | check-egress | verify-egress [ID...] | auto-ip [--dry-run] [ID...]';
const exec = promisify(execFile);
export const proxyFor = (environment) => `http://127.0.0.1:${environment.proxyPort}`;

// The observer reports the public address the exit actually reaches the internet from.
// It only ever echoes what a request looks like from outside; it never rewrites upstream bytes.
const defaultObserver = 'https://api.ipify.org';
const observedCatalog = 'egress-observed.json';
const verifyModes = ['off', 'warn', 'enforce'];

function readEnvironment(value) {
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

// Provisioned exits live beside the catalog so a new account inherits one before it is used.
export function readSlots(root = defaultRoot) {
  let raw;
  try { raw = JSON.parse(readFileSync(join(root, 'egress.json'), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return { allowSharedIp: false, slots: [], verifyEgress: 'warn', observer: defaultObserver };
    throw new Error('出口槽配置不是有效的 JSON。');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(key => !['allowSharedIp', 'slots', 'verifyEgress', 'observer'].includes(key)) ||
      typeof raw.allowSharedIp !== 'boolean' || !Array.isArray(raw.slots)) {
    throw new Error('出口槽配置格式无效：需要 allowSharedIp 和 slots。');
  }
  const verifyEgress = Object.hasOwn(raw, 'verifyEgress') ? raw.verifyEgress : 'warn';
  if (!verifyModes.includes(verifyEgress)) {
    throw new Error('出口槽配置的 verifyEgress 须为 off、warn 或 enforce。');
  }
  const observer = Object.hasOwn(raw, 'observer') ? raw.observer : defaultObserver;
  if (typeof observer !== 'string' || observer.length > 300 || !/^https:\/\/[^\s]+(?![\s\S])/.test(observer)) {
    throw new Error('出口槽配置的 observer 须是 https 地址。');
  }
  const ports = new Set();
  const slots = raw.slots.map((entry) => {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 4 ||
        typeof entry.node !== 'string' || !entry.node.trim() || entry.node.length > 120) {
      throw new Error('出口槽配置含非法记录。');
    }
    const environment = readEnvironment({
      proxyPort: entry.proxyPort, locale: entry.locale, timezone: entry.timezone,
    });
    if (ports.has(environment.proxyPort)) throw new Error('出口槽配置含重复的代理端口。');
    ports.add(environment.proxyPort);
    return { node: entry.node, environment };
  });
  return { allowSharedIp: raw.allowSharedIp, slots, verifyEgress, observer };
}

export const noExitSlotsMessage = '独立出口槽已用完；请先在 egress.json 补充出口。整批未修改。';

// Assign in slot order so an account keeps the exit it was first given.
function assignSlots(rows, slots, ids = null) {
  const used = new Set(rows.filter(row => row.environment).map(row => row.environment.proxyPort));
  const selected = ids === null ? null : new Set(ids);
  for (const row of rows) {
    if (row.environment || (selected && !selected.has(row.id))) continue;
    const slot = slots.find(candidate => !used.has(candidate.environment.proxyPort));
    if (!slot) throw new Error(noExitSlotsMessage);
    used.add(slot.environment.proxyPort);
    row.environment = { ...slot.environment };
  }
  return rows;
}

async function probeIp(proxy, observer = defaultObserver) {
  const { stdout } = await exec('/usr/bin/curl', [
    '-q', '--silent', '--show-error', '--fail', '--max-time', '10', '--noproxy', '',
    '--proxy', proxy, observer,
  ], { maxBuffer: 4096, timeout: 11000 });
  return stdout.trim();
}

// An observer may answer with "1.2.3.4" or a JSON object. Anything it volunteers about the
// request itself is kept as-is; nothing is inferred when it stays silent.
export function parseObservation(text) {
  const body = String(text ?? '').trim();
  if (!body) throw new Error('出口探测返回空响应。');
  const first = body.split(/\s+/)[0];
  if (!body.startsWith('{')) return { ip: first.slice(0, 64) };
  let raw;
  try { raw = JSON.parse(body); }
  catch { throw new Error('出口探测返回的 JSON 无效。'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('出口探测返回格式无效。');
  const observation = { ip: typeof raw.ip === 'string' ? raw.ip.trim().slice(0, 64) : '' };
  if (typeof raw.user_agent === 'string' && raw.user_agent.trim()) {
    observation.userAgent = raw.user_agent.trim().slice(0, 400);
  }
  if (typeof raw.ja4 === 'string' && /^[A-Za-z0-9]{8,64}$/.test(raw.ja4.trim())) {
    observation.ja4 = raw.ja4.trim();
  }
  return observation;
}

// Duplicates are reported per observation. Whether they are tolerated is the caller's call.
export function distinctExits(observed) {
  const seen = new Map();
  const results = observed.map(({ id, ip }) => {
    const sharedWith = seen.get(ip);
    if (!sharedWith) seen.set(ip, id);
    return sharedWith ? { id, ip, sharedWith } : { id, ip };
  });
  return { results, conflicts: results.filter(row => row.sharedWith) };
}

export function requireDistinct(results, { allowSharedIp = false } = {}) {
  const conflicts = results.filter(row => row.sharedWith);
  if (allowSharedIp || conflicts.length === 0) return results;
  const { id, ip, sharedWith } = conflicts[0];
  throw new Error(`账号 ${sharedWith} 与 ${id} 实际共用出口 IP ${ip}。`);
}

// Bounded concurrency keeps a six-account pool from opening six tunnels at once.
// Results are keyed by local proxy port: the port is the exit, whichever account holds it.
async function probeObservation(proxy, observer) {
  return parseObservation(await probeIp(proxy, observer));
}

export async function observeExits(ports, { observer = defaultObserver, probe = probeObservation, limit = 4 } = {}) {
  const unique = [...new Set(ports)];
  const exits = new Map();
  let next = 0;
  const worker = async () => {
    while (next < unique.length) {
      const port = unique[next++];
      try {
        const { ip, userAgent, ja4 } = await probe(`http://127.0.0.1:${port}`, observer);
        exits.set(port, { ip: String(ip ?? '').trim(), userAgent, ja4 });
      } catch { exits.set(port, { ip: '', error: '出口不可达' }); }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, unique.length)) }, worker));
  return exits;
}

export async function observeEgresses(accounts, options = {}) {
  const exits = await observeExits(accounts.map((account) => account.environment.proxyPort), options);
  return accounts.map(({ id, environment }) => ({ id, ...exits.get(environment.proxyPort) }));
}

export async function checkEgress(accounts, probe = probeIp, { allowSharedIp = false } = {}) {
  if (accounts.length === 0) throw new Error('没有可检查的账号。');
  const missing = accounts.find(row => !row.environment);
  if (missing) throw new Error(`账号 ${missing.id} 尚未绑定独立出口。`);
  const seen = new Map();
  const results = [];
  for (const { id, environment } of accounts) {
    let ip;
    try { ip = await probe(proxyFor(environment)); }
    catch { throw new Error(`账号 ${id} 的代理出口不可达。`); }
    if (!isIPv4(ip)) throw new Error(`账号 ${id} 的出口检测未返回有效 IPv4。`);
    if (seen.has(ip) && !allowSharedIp) throw new Error(`账号 ${seen.get(ip)} 与 ${id} 实际共用出口 IP ${ip}。`);
    results.push(seen.has(ip) ? { id, ip, sharedWith: seen.get(ip) } : { id, ip });
    if (!seen.has(ip)) seen.set(ip, id);
  }
  return results;
}
export const validId = (id) => typeof id === 'string' && id.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/.test(id);

// Resolve the containing directory without following a pool-root symlink.
function poolRoot(root) {
  const absolute = resolve(root);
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

function privateDirectory(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) {
    throw new Error(`目录须由当前用户拥有、权限为 700，且不能是符号链接：${path}`);
  }
  return true;
}

function createPrivateDirectory(path) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!privateDirectory(path)) throw new Error(`私有目录不存在：${path}`);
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
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600) {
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

async function withCatalogLock(root, operation) {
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
async function withWriteLock(root, change) {
  return withCatalogLock(root, () => {
    const next = change(readAccounts(root));
    if (next === null) return null;
    publishCatalog(root, next);
    return catalogRevision(root);
  });
}

function publishCatalog(root, rows) {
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

// The observation file sits beside the catalog: the catalog stays a strict
// id/port/enabled/environment record, and observations are additive history.
export function readObservations(root = defaultRoot) {
  const path = join(root, observedCatalog);
  let text;
  try {
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try { text = readFileSync(fd, 'utf8'); } finally { closeSync(fd); }
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('出口观测记录无法读取；请检查该文件。');
  }
  let raw;
  try { raw = JSON.parse(text); }
  catch { throw new Error('出口观测记录不是有效的 JSON。'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('出口观测记录格式无效。');
  return raw;
}

function writeObservations(root, records, keep) {
  const merged = {};
  for (const [id, record] of Object.entries({ ...readObservations(root), ...records })) {
    if (!keep || keep.has(id)) merged[id] = record;
  }
  const temporary = join(root, `.egress-observed-${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(merged, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, join(root, observedCatalog));
  } catch (failure) {
    try { unlinkSync(temporary); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    throw failure;
  }
}

function observationRecords(observed, observer, at) {
  return Object.fromEntries(observed.map((row) => [row.id, {
    ip: row.ip,
    at,
    observer,
    fingerprint: row.ja4 || row.userAgent ? 'observed' : 'not-collected',
    ...(row.userAgent ? { userAgent: row.userAgent } : {}),
    ...(row.ja4 ? { ja4: row.ja4 } : {}),
    ...(row.sharedWith ? { sharedWith: row.sharedWith } : {}),
  }]));
}

function requireAccount(rows, id) {
  if (!validId(id)) throw new Error('ID 须是 1–64 字符的小写 slug：字母和数字之间可用单个连字符。');
  const account = rows.find((row) => row.id === id);
  if (!account) throw new Error(`未登记账号：${id}`);
  return account;
}

function addAccounts(rows, ids) {
  const registered = new Set(rows.map((row) => row.id));
  const ports = new Set(rows.map((row) => row.port));
  let port = firstPort;
  for (const id of ids) {
    if (registered.has(id)) throw new Error(`账号已登记：${id}`);
    while (ports.has(port)) port++;
    if (port > lastPort) throw new Error('账号端口已用完（18400–19499）。');
    rows.push({ id, port, enabled: false });
    port++;
  }
  return rows;
}

// Probe outside the catalog lock and publish only while the observed bindings still match.
async function registerAccounts(root, ids) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const settings = readSlots(root);
    const { slots, verifyEgress, observer } = settings;
    const initial = readAccounts(root);
    const planned = assignSlots(addAccounts([...initial], ids), slots, ids);
    const bound = planned.filter(row => row.environment);
    const exits = verifyEgress === 'off' ? new Map() :
      await observeExits(bound.map(row => row.environment.proxyPort), { observer });
    let report;
    const published = await withWriteLock(root, rows => {
      const current = readSlots(root);
      if (JSON.stringify(current) !== JSON.stringify(settings)) return null;
      if (verifyEgress === 'off') return assignSlots(addAccounts(rows, ids), slots, ids);
      const bindings = accounts => accounts.filter(row => row.environment)
        .map(row => [row.id, row.environment.proxyPort]);
      if (JSON.stringify(bindings(initial)) !== JSON.stringify(bindings(rows))) return null;
      const next = assignSlots(addAccounts(rows, ids), slots, ids);
      report = describeRegistrationExits(bound, ids, exits, settings);
      writeObservations(root, observationRecords(report.merged, observer, new Date().toISOString()),
        new Set(next.map(row => row.id)));
      return next;
    });
    if (published === null) continue;
    if (report) {
      const { warnings, summary, fingerprint } = report;
      for (const warning of warnings) console.error(warning);
      console.log(`已登记 ${ids.length} 个账号；出口观测：${summary}。请求指纹：${fingerprint}。`);
    }
    return 0;
  }
  throw new Error('账号清单正被并发修改；整批未修改，请重试。');
}

function describeRegistrationExits(bound, ids, exits, { allowSharedIp, verifyEgress }) {
  const observed = bound.map(row => {
    const exit = exits.get(row.environment.proxyPort) ?? {};
    return { id: row.id, ip: isIPv4(exit.ip) ? exit.ip : '', userAgent: exit.userAgent, ja4: exit.ja4 };
  });
  const warnings = [];
  const requireExisting = verifyEgress === 'enforce' && !allowSharedIp;
  const unreachable = observed.filter(row => !row.ip && (requireExisting || ids.includes(row.id))).map(row => row.id);
  if (unreachable.length > 0) {
    const message = `账号 ${unreachable.join('、')} 的出口不可达，无法确认独立公网 IP。`;
    if (verifyEgress === 'enforce') throw new Error(`${message}整批未修改。`);
    warnings.push(message);
  }
  const { results, conflicts } = distinctExits(observed.filter(row => row.ip));
  const merged = results.map(row => ({ ...observed.find(other => other.id === row.id), ...row }));
  // Existing accounts precede new ones so legacy pairs do not block a distinct new exit.
  const blocking = conflicts.filter(row => ids.includes(row.id));
  if (blocking.length > 0 && !allowSharedIp) {
    if (verifyEgress === 'enforce') requireDistinct(blocking);
    warnings.push(`共用出口 IP：${blocking.map(row => `${row.sharedWith}/${row.id}=${row.ip}`).join('，')}。`);
  }
  const summary = observed.map(row => {
    const verified = merged.find(item => item.id === row.id);
    return `${row.id}=${verified?.ip || '未确认'}${verified?.sharedWith ? `(与 ${verified.sharedWith} 共用)` : ''}`;
  }).join('，');
  const fingerprint = merged.some(row => row.ja4 || row.userAgent) ? '已记录' : '未采集';
  return { warnings, summary, fingerprint, merged };
}

async function observeRegistrationExits(rows, ids, settings) {
  const bound = rows.filter(row => row.environment);
  const exits = await observeExits(bound.map(row => row.environment.proxyPort), { observer: settings.observer });
  return describeRegistrationExits(bound, ids, exits, settings);
}

function requireUnchangedSlots(root, expected) {
  if (JSON.stringify(readSlots(root)) !== JSON.stringify(expected)) {
    throw new ExitError('出口配置已变化，整批未修改，请重试。');
  }
}

// Both registration paths publish only after every selected exit has been checked.
function registerWithExits(root, rows, ids, publish, options) {
  readSlots(root);
  addAccounts(rows, ids);
  return reserveExits(root, rows, ids, ports => {
    const { slots } = readSlots(root);
    const selected = ports.map(port => slots.find(slot => slot.environment.proxyPort === port));
    if (selected.some(slot => !slot)) throw new ExitError('新出口配置缺失');
    assignSlots(rows, selected, ids);
    return publish();
  }, options);
}

function bridgeArgs(root, id, command) {
  return [localScript, '--pool-account', root, id, command];
}

function checkAuthorized(root, id) {
  const result = spawnSync('/bin/bash', bridgeArgs(root, id, 'check-authorized'), { stdio: 'inherit', env: bridgeEnv() });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`账号 ${id} 未通过本地授权记录检查；整批未修改。`);
  }
}

async function runBridge(root, id, command) {
  const child = spawn('/bin/bash', bridgeArgs(root, id, command), { stdio: 'inherit', env: bridgeEnv() });
  const onInterrupt = () => child.kill('SIGINT');
  const onTerminate = () => child.kill('SIGTERM');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  try {
    return await new Promise((done, fail) => {
      child.once('error', fail);
      child.once('exit', (status, signal) => done(status ?? (signal === 'SIGINT' ? 130 : 143)));
    });
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
  }
}
// Each catalog write replaces the file. Check its identity under the same write lock
// before disabling, and again after waiting for a resident process to exit.
export function catalogRevision(root) {
  const stat = lstatSync(join(root, catalog), { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.ino}-${stat.ctimeNs}` : '';
}

function requireRevision(root, expected) {
  if (catalogRevision(root) !== expected) {
    throw Object.assign(new Error('账号清单已变化，请重新确认。'), { code: 'catalog_changed' });
  }
}

export function disableForRemoval(root, id, expected) {
  root = poolRoot(root);
  return withWriteLock(root, rows => {
    requireRevision(root, expected);
    requireAccount(rows, id).enabled = false;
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
          if (!/^(receipt|[.]receipt-[0-9]+)$/.test(entry) || !info.isFile() || info.uid !== process.getuid()) throw unknown();
          files.push(receipt);
        }
        directories.push(claim);
      }
      directories.push(path);
      continue;
    }
    if (!/\.json(?:\.lock)?$/.test(name) || !stat.isFile() || stat.uid !== process.getuid()) {
      throw unknown();
    }
    files.push(path);
  }
  return { files, directories };
}

function replaceBackendKey(dir) {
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

async function removeRegistration(root, id, { purge = false, detachGroup, expected } = {}) {
  await withWriteLock(root, rows => {
    if (purge) requireRevision(root, expected);
    if (requireAccount(rows, id).enabled) throw new Error('请先停用账号。');
    const parent = join(root, 'accounts');
    const dir = join(parent, id);
    const present = privateDirectory(parent) && privateDirectory(dir);
    const lock = join(dir, 'lock');
    if (present && lstatSync(lock, { throwIfNoEntry: false })) throw new Error('账号实例或授权仍在运行。');
    const keys = join(root, 'admin-keys');
    const hasKeys = privateDirectory(keys);
    // Claim the same lock as local.sh before touching files. Never remove another owner's lock.
    if (purge && present) mkdirSync(lock, { mode: 0o700 });
    try {
      const credentials = purge && present ? credentialFiles(dir) : null;
      if (purge) detachGroup();
      const launchKeys = join(root, 'codex-launch-keys');
      if (privateDirectory(launchKeys)) {
        try { unlinkSync(join(launchKeys, id)); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (hasKeys) {
        try { unlinkSync(join(keys, id)); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (purge && present) {
        for (const file of ['quality-result.json','quality-status.json']) {
          try { unlinkSync(join(dir,file)); } catch (e) { if(e.code !== 'ENOENT') throw e; }
        }
        rmSync(join(dir, 'oauth-chrome'), {recursive:true, force:true});
        replaceBackendKey(dir);
        for (const file of credentials.files) unlinkSync(file);
        for (const directory of credentials.directories) rmdirSync(directory);
      }
    } finally {
      if (purge && present) rmdirSync(lock);
    }
    return rows.filter(row => row.id !== id);
  });
}

// 槽位表的节点标签必须跟随实际监听，否则之后按槽位分配会把账号又撞到同一个出口。
function relabelSlots(root, moved) {
  const path = join(root, 'egress.json');
  const data = JSON.parse(readFileSync(path, 'utf8'));
  let changed = false;
  for (const change of moved) {
    const slot = (data.slots || []).find(entry => entry.proxyPort === change.port);
    if (!slot || !change.node || slot.node === change.node) continue;
    slot.node = change.node;
    changed = true;
  }
  if (!changed) return;
  const temporary = join(root, `.egress-${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, path);
  } catch (failure) {
    try { unlinkSync(temporary); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    throw failure;
  }
}

// 每个账号的出口公网 IP 必须互不重复；重复的账号自动改挂到未被占用、实测可用的节点。
async function bindPublicIps(root, ids, { dryRun }) {
  const { observer, slots } = readSlots(root);
  const catalogue = readAccounts(root);
  // 默认把"已绑定出口的账号"全算进来：停用账号此刻没流量，但它占着同一个公网 IP，
  // 等它重新启用就会和正在服务的账号撞车，所以这种重复现在就该拆开。
  const selected = ids.length > 0
    ? ids.map(id => requireAccount(catalogue, id))
    : catalogue.filter(row => row.environment);
  const bound = selected.filter(row => row.environment);
  if (bound.length === 0) throw new Error('没有已绑定出口的账号。');
  const environment = new Map(bound.map(row => [row.id, row.environment]));
  // 正在服务的账号优先留住现有出口，让停用账号去改挂。
  const priorityOf = id => (catalogue.find(row => row.id === id)?.enabled ? 1 : 0);
  const auto = automatic(root) ? exitSettings(root) : null;
  if (!dryRun && !auto) throw new Error('未配置自动出口，无法自动改挂到其它节点。');
  // 本次未选中的账号占着的公网 IP 同样不能作为改挂目标，否则启用后又撞回同一个 IP。
  const chosen = new Set(bound.map(row => row.id));
  const others = catalogue.filter(row => row.environment && !chosen.has(row.id));
  const [observed, reservedRows] = await Promise.all([
    observeEgresses(bound, { observer }),
    others.length > 0 ? observeEgresses(others, { observer }) : [],
  ]);
  const report = await autoBindExits({
    observations: observed.map(row => ({ id: row.id, port: environment.get(row.id).proxyPort, ip: row.ip })),
    reserve: reservedRows.map(row => row.ip),
    priorityOf,
    regions: auto?.regions ?? [],
    nodes: slots.map(slot => slot.node),
    dryRun,
    environmentOf: id => environment.get(id) ?? null,
    repoint: request => repointExit(root, request),
    observe: async port => parseObservation(await probeIp(proxyFor({ proxyPort: port }), observer)).ip,
  });
  if (!dryRun && report.moved.length > 0) {
    const at = new Date().toISOString();
    const records = report.results.filter(row => row.ip && !row.unverified)
      .map(row => ({ id: row.id, ip: row.ip, sharedWith: row.sharedWith }));
    await withCatalogLock(root, () => {
      relabelSlots(root, report.moved);
      return writeObservations(root, observationRecords(records, observer, at),
        new Set(catalogue.map(row => row.id)));
    });
  }
  // 显式点名的账号如果还没绑定出口，直接说明为什么没处理，不能装作处理过。
  const skipped = selected.filter(row => !row.environment).map(row => row.id);
  console.log(JSON.stringify({ ...report, skipped }, null, 2));
  return report.failed.length > 0 ? 1 : 0;
}

async function main(args) {
  // Internal bridge. Verify the registration again at the script boundary so
  // invoking local.sh directly cannot override the assigned port or scope.
  if (['--scope-port', '--scope-environment', '--scope-runtime'].includes(args[0])) {
    const [mode, root, id, command] = args;
    if (args.length !== 4 || !isAbsolute(root) || poolRoot(root) !== root ||
        !['init', 'login-manual', 'reauthorize', 'serve', 'serve-test', 'check-authorized'].includes(command)) throw new Error('账号运行作用域无效。');
    const readScope = () => {
      const account = requireAccount(readAccounts(root), id);
      if (command === 'reauthorize' && (account.enabled || !account.environment)) throw new Error('重新授权需要停用账号并保留独立出口。');
      if (command === 'serve-test' && account.enabled) throw new Error('临时评测实例仅用于停用账号。');
      if (command === 'serve' && !account.enabled) throw new Error(`账号未启用：${id}`);
      if ((command === 'serve' || command === 'serve-test' || command === 'login-manual') && !account.environment) {
        throw new Error(`账号 ${id} 尚未绑定独立出口，不能启动或授权。`);
      }
      if (!privateDirectory(join(root, 'accounts'))) throw new Error('账号运行目录不存在；请先完成 login。');
      const environment = account.environment;
      return mode !== '--scope-port' && environment
        ? [account.port, proxyFor(environment), environment.locale, environment.timezone].join(' ')
        : account.port;
    };
    console.log(mode === '--scope-runtime' ? await withCatalogLock(root, readScope) : readScope());
    return 0;
  }

  let root = defaultRoot;
  if (args[0] === '--root') {
    if (!args[1] || args[1].startsWith('--')) throw new Error(usage);
    root = args[1];
    args = args.slice(2);
  }
  const [command, ...ids] = args;
  if (command === 'list' && ids.length === 0) {
    console.log(JSON.stringify(readAccounts(root), null, 2));
    return 0;
  }
  root = poolRoot(root);
  if (command === 'check-egress' && ids.length === 0) {
    console.log(JSON.stringify(await checkEgress(readAccounts(root), undefined, readSlots(root)), null, 2));
    return 0;
  }
  // Re-observes the real exit behind every bound slot and rewrites the observation record.
  if (command === 'verify-egress') {
    const { allowSharedIp, observer, verifyEgress } = readSlots(root);
    const catalogue = readAccounts(root);
    const selected = ids.length > 0 ? ids.map((id) => requireAccount(catalogue, id)) : catalogue;
    const bound = selected.filter((row) => row.environment);
    if (bound.length === 0) throw new Error('没有已绑定出口的账号。');
    const observed = await observeEgresses(bound, { observer });
    const verified = observed.filter((row) => isIPv4(row.ip));
    const { results, conflicts } = distinctExits(verified);
    const merged = results.map((row) => ({ ...observed.find((other) => other.id === row.id), ...row }));
    const at = new Date().toISOString();
    await withCatalogLock(root, () => writeObservations(
      root, observationRecords(merged, observer, at), new Set(catalogue.map((row) => row.id)),
    ));
    const report = {
      verifyEgress,
      observer,
      at,
      allowSharedIp,
      accounts: merged.map(({ id, ip, sharedWith }) => (sharedWith ? { id, ip, sharedWith } : { id, ip })),
      unverified: observed.filter((row) => !isIPv4(row.ip)).map((row) => ({ id: row.id, reason: row.error ?? '未返回有效 IPv4' })),
      fingerprint: merged.some((row) => row.ja4 || row.userAgent) ? 'observed' : 'not-collected',
    };
    console.log(JSON.stringify(report, null, 2));
    return conflicts.length > 0 && !allowSharedIp ? 1 : 0;
  }
  if (command === 'bind' && ids.length === 4) {
    const [id, port, locale, timezone] = ids;
    const proxyPort = /^[1-9][0-9]{0,4}(?![\s\S])/.test(port) ? Number(port) : NaN;
    const environment = readEnvironment({ proxyPort, locale, timezone });
    const locales = await exec('/usr/bin/locale', ['-a']);
    if (!locales.stdout.split(/\r?\n/).includes(locale)) throw new Error('本机没有安装该语言区域。');
    await withWriteLock(root, rows => {
      const row = requireAccount(rows, id);
      const dir = join(root, 'accounts');
      if (privateDirectory(dir) && privateDirectory(join(dir, id)) &&
          lstatSync(join(dir, id, 'lock'), { throwIfNoEntry: false })) {
        throw new Error('请先停止账号实例并结束授权，再修改账号环境。');
      }
      if (rows.some(other => other.id !== id && other.environment?.proxyPort === proxyPort)) {
        throw new Error('代理端口已绑定其他账号。');
      }
      row.environment = environment;
      return rows;
    });
    console.log('账号环境已保存，将用于下次启动。');
    return 0;
  }
  if (command === 'remove' && ids.length === 1) {
    await removeRegistration(root, ids[0]);
    console.log('已移除本机登记并撤销固定 Key，保留本地授权。');
    return 0;
  }
  if (command === 'slots' && ids.length === 0) {
    const { allowSharedIp, slots, verifyEgress, observer } = readSlots(root);
    const bound = new Map(readAccounts(root).filter(row => row.environment)
      .map(row => [row.environment.proxyPort, row.id]));
    console.log(JSON.stringify({ allowSharedIp, verifyEgress, observer, slots: slots.map(({ node, environment }) => ({
      ...environment, node, account: bound.get(environment.proxyPort) ?? null,
    })) }, null, 2));
    return 0;
  }
  if (command === 'sync-egress' && ids.length === 0) {
    const { slots } = readSlots(root);
    await withWriteLock(root, (rows) => {
      const dir = join(root, 'accounts');
      const accountsDir = privateDirectory(dir);
      for (const row of rows) {
        if (row.environment) continue;
        // Rebinding a live instance would split its exit from the catalog until restart.
        if (accountsDir && privateDirectory(join(dir, row.id)) &&
            lstatSync(join(dir, row.id, 'lock'), { throwIfNoEntry: false })) {
          throw new Error(`账号 ${row.id} 正在运行或授权；请先停止后再分配出口。整批未修改。`);
        }
      }
      return assignSlots(rows, slots);
    });
    console.log('已为未绑定账号分配独立出口。');
    return 0;
  }
  if (command === 'auto-ip') {
    const flags = ids.filter(id => id.startsWith('--'));
    const wanted = ids.filter(id => !id.startsWith('--'));
    if (flags.some(flag => flag !== '--dry-run')) throw new Error(usage);
    if (!wanted.every(validId)) throw new Error('ID 须是 1–64 字符的小写 slug：字母和数字之间可用单个连字符。');
    return bindPublicIps(root, wanted, { dryRun: flags.includes('--dry-run') });
  }
  if (command === 'add' && ids.length > 0) {
    if (!ids.every(validId)) throw new Error('ID 须是 1–64 字符的小写 slug：字母和数字之间可用单个连字符。');
    if (new Set(ids).size !== ids.length) throw new Error('批量命令含重复 ID；整批未修改。');
    if (automatic(root)) {
      await withCatalogLock(root, async () => {
        const rows = readAccounts(root);
        let observation;
        await registerWithExits(root, rows, ids, async () => {
          const settings = readSlots(root);
          const { observer, verifyEgress } = settings;
          if (verifyEgress !== 'off') {
            observation = { observer, ...await observeRegistrationExits(rows, ids, settings) };
          }
          requireUnchangedSlots(root, settings);
          publishCatalog(root, rows);
          return true;
        });
        if (observation) {
          try {
            writeObservations(root, observationRecords(observation.merged, observation.observer, new Date().toISOString()),
              new Set(rows.map(row => row.id)));
          } catch (cause) {
            throw new ExitError('账号已登记，出口观测记录写入失败。请核对现有登记和观测文件，不要重复添加。', { cause });
          }
          for (const warning of observation.warnings) console.error(warning);
          console.log(`出口观测：${observation.summary}。`);
        }
      });
      return 0;
    }
    return registerAccounts(root, ids);
  }
  if (['enable', 'disable'].includes(command) && ids.length > 0) {
    if (!ids.every(validId)) throw new Error('ID 须是 1–64 字符的小写 slug：字母和数字之间可用单个连字符。');
    if (new Set(ids).size !== ids.length) throw new Error('批量命令含重复 ID；整批未修改。');
    await withWriteLock(root, (rows) => {
      const selected = ids.map((id) => requireAccount(rows, id));
      if (command === 'enable') {
        for (const account of selected) {
          if (lstatSync(join(root, 'accounts', account.id, 'lock', 'reauthorize'), { throwIfNoEntry: false })) {
            throw new Error('账号正在重新授权，请等授权结束后再启用。');
          }
          if (!account.environment) throw new Error(`账号 ${account.id} 尚未绑定独立出口；整批未修改。`);
          checkAuthorized(root, account.id);
        }
      }
      for (const account of selected) account.enabled = command === 'enable';
      return rows;
    });
    if (command === 'enable') console.log('已启用。仅检查本地已有授权记录，不导入凭证，也不验证上游授权是否仍有效。');
    return 0;
  }
  if (['login', 'serve'].includes(command) && ids.length === 1) {
    const [id] = ids;
    const account = requireAccount(readAccounts(root), id);
    if (command === 'serve') {
      if (!account.enabled) throw new Error(`账号未启用：${id}`);
      if (!account.environment) throw new Error(`账号 ${id} 尚未绑定独立出口，无法启动。`);
      return runBridge(root, id, 'serve');
    }
    const accountsDir = join(root, 'accounts');
    createPrivateDirectory(accountsDir);
    if (!privateDirectory(join(accountsDir, id))) {
      const status = await runBridge(root, id, 'init');
      if (status !== 0) return status;
    }
    return runBridge(root, id, 'login-manual');
  }
  throw new Error(usage);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = error instanceof ExitError ? 2 : 1;
  }
}

// Only copy Codex fields. Exported proxy, priority and activation settings are untrusted.
export async function importSub2Account(root, account, select, { preview = false, allowProvision = false } = {}) {
  const failed = message => ({ status: 'failed', message });
  if (preview && typeof select !== 'function') return failed('缺少工作区查询，无法预览。');
  if (account?.platform !== 'openai' || account.type !== 'oauth') return failed('仅支持 OpenAI OAuth 账号');
  const c = account.credentials;
  const token = value => typeof value === 'string' && /^[\x21-\x7e]+$/.test(value);
  if (![c?.access_token, c?.refresh_token, c?.chatgpt_account_id].every(token) ||
      (c.id_token && !token(c.id_token))) return failed('账号 ID 或授权凭据缺失、格式错误');
  const expiry = new Date(c.expires_at * 1000);
  if (!Number.isSafeInteger(c.expires_at) || c.expires_at <= 0 || !Number.isFinite(+expiry)) return failed('到期时间无效');
  const email = account.extra?.email;
  const record = {
    type: 'codex', account_id: c.chatgpt_account_id, access_token: c.access_token,
    refresh_token: c.refresh_token, id_token: c.id_token || '', expired: expiry.toISOString(),
    email: typeof email === 'string' && /^[^\s@]+@[^\s@]+$/.test(email) ? email : '',
  };
  root = poolRoot(root);
  return withCatalogLock(root, async () => {
    const rows = readAccounts(root);
    const base = join(root, 'accounts');
    privateDirectory(base);
    for (const row of rows) {
      const dir = join(base, row.id);
      const auth = join(dir, 'auth');
      if (!privateDirectory(dir) || !privateDirectory(auth)) continue;
      for (const name of readdirSync(auth).filter(n => n.endsWith('.json'))) {
        const path = join(auth, name);
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.uid !== process.getuid()) return failed('已有凭据文件不安全，无法查重');
        let old;
        try { old = JSON.parse(readFileSync(path, 'utf8')); }
        catch { return failed('已有凭据无法读取，无法查重'); }
        const owner = principal(record), previous = principal(old);
        if ((owner && previous ? owner === previous : old?.account_id === record.account_id) || old?.refresh_token === record.refresh_token ||
            (record.email && old?.email?.toLowerCase() === record.email.toLowerCase() && !old.account_id)) {
          return { status: 'skipped', message: row.id + ' 已存在，请在接入配置中切换工作区' };
        }
      }
    }
    let n = 1;
    while (rows.some(r => r.id === 'account-' + n) ||
           lstatSync(join(base, 'account-' + n), { throwIfNoEntry: false })) n++;
    const id = 'account-' + n;
    const save = async () => {
      const settings = readSlots(root);
      if (settings.verifyEgress === 'enforce') {
        try {
          await observeRegistrationExits(rows, [id], settings);
        } catch (error) {
          throw new ExitError(error.message, { cause: error });
        }
      }
      requireUnchangedSlots(root, settings);
      if (select) {
        const verified = await select(record,requireAccount(rows,id).environment);
        if (verified?.status === 'preview') return verified;
        if (preview) throw new ExitError('未取得工作区预览结果。');
        if (verified?.status === 'failed') throw new ExitError(verified.message || '工作区核对失败。');
        Object.assign(record,verified);
      }
      requireUnchangedSlots(root, settings);
      const identity = requireWorkspace(record);
      record.plan_type = identity.plan;
      createPrivateDirectory(base);
      const dir = join(base, id);
      mkdirSync(dir, { mode: 0o700 });
      try {
        mkdirSync(join(dir, 'auth'), { mode: 0o700 });
        mkdirSync(join(dir, 'home'), { mode: 0o700 });
        replaceBackendKey(dir);
        writeFileSync(join(dir, 'auth', 'codex.json'), JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
        publishCatalog(root, rows);
      } catch (error) {
        rmSync(dir, { recursive: true });
        throw error;
      }
      return { status: 'imported', id, message: id + ' 已导入，待启用' };
    };
    let useAutomatic;
    try {
      useAutomatic = automatic(root);
    } catch (error) {
      if (error instanceof ExitError) return failed(error.message);
      throw error;
    }
    if (!useAutomatic) {
      try {
        assignSlots(addAccounts(rows, [id]), readSlots(root).slots, [id]);
      } catch (error) {
        if (select) throw error;
        return failed(error.message === noExitSlotsMessage ? '没有空闲独立出口' : '无法登记账号，请检查出口配置和本地文件权限');
      }
    }
    try {
      return useAutomatic
        ? await registerWithExits(root, rows, [id], save, { existingOnly: preview && !allowProvision })
        : await save();
    } catch (error) {
      if (error instanceof ExitError) {
        if (error.code === 'provision_required') return { status: 'provision-required', message: error.message };
        return failed(error.message);
      }
      if (select || !useAutomatic) throw error;
      return failed('无法登记账号，请检查出口配置和本地文件权限');
    }
  });
}

function principal(record) {
  try {
    const claims = JSON.parse(Buffer.from(record.access_token.split('.')[1], 'base64url'));
    return typeof claims.sub === 'string' ? claims.sub : '';
  } catch { return ''; }
}

export class ReauthorizationError extends Error {}

function authorizationRecord(dir) {
  const auth = join(dir, 'auth');
  if (!privateDirectory(auth)) throw new ReauthorizationError('授权目录不可用。');
  const files = readdirSync(auth).filter(name => name.endsWith('.json'));
  if (files.length !== 1) throw new ReauthorizationError('需要唯一的授权记录。');
  const path = join(auth, files[0]);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o7777n) !== 0o600n ||
        stat.nlink !== 1n || stat.size > 1024n * 1024n) throw new ReauthorizationError('授权文件不安全。');
    const raw = readFileSync(fd, 'utf8');
    const record = JSON.parse(raw);
    let claims;
    try {
      const parts = record.access_token.split('.');
      if (parts.length === 3 && parts.every(part => /^[\w-]+$/.test(part))) {
        claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
      }
    } catch { /* Reject opaque or malformed credentials below. */ }
    if (record.type !== 'codex' || typeof claims?.sub !== 'string' || !/^[!-~]+$/.test(claims.sub) ||
        typeof record.account_id !== 'string' || !/^[\w-]{1,128}$/.test(record.account_id) ||
        typeof record.refresh_token !== 'string' || !/^[!-~]+$/.test(record.refresh_token)) {
      throw new ReauthorizationError('无法可靠核对用户身份或工作区。');
    }
    return { path, raw, record, claims, version: stat.ino + '-' + stat.ctimeNs };
  } finally { closeSync(fd); }
}

// Use the selected workspace and the lifetime of the private authorization
// directory. Token refresh replaces the credential file within that directory.
export function routingIdentity(root, id) {
  return accountIdentity(root, id)?.owner ?? null;
}

export function teamIdentity(root, id) {
  const identity = accountIdentity(root, id);
  return identity?.team ? identity : null;
}

function accountIdentity(root, id) {
  if (!validId(id)) return null;
  try {
    root = poolRoot(root);
    const base = join(root, 'accounts'), dir = join(base, id), authDir = join(dir, 'auth');
    if (![root, base, dir, authDir].every(privateDirectory)) return null;
    const stamp = () => {
      const { dev, ino, birthtimeNs } = lstatSync(authDir, { bigint: true });
      return [dev, ino, birthtimeNs].join(':');
    };
    const generation = stamp();
    const { claims, record } = authorizationRecord(dir);
    const auth = claims['https://api.openai.com/auth'];
    const user = auth?.chatgpt_user_id;
    const { plan } = requireWorkspace(record, dir);
    const workspace = record.account_id;
    if (typeof user !== 'string' || !/^[\w-]{1,128}$/.test(user) ||
        generation !== stamp()) return null;
    const owner = createHash('sha256').update(JSON.stringify([id, generation, claims.sub, user, workspace])).digest('hex');
    const team = ['team', 'business'].includes(plan);
    return { owner, team };
  } catch { return null; }
}

// Only pass the target identity to the independent desktop login. The proxy's
// tokens stay in the pool, including when a different workspace was selected.
export function desktopIdentity(root, id) {
  const row = requireAccount(readAccounts(root), id);
  const base = join(root, 'accounts'), dir = join(base, id);
  if (!row.environment || !privateDirectory(base) || !privateDirectory(dir)) throw new Error('账号绑定不可用。');
  const { record, claims } = authorizationRecord(dir);
  const auth = claims['https://api.openai.com/auth'];
  requireWorkspace(record, dir);
  const userId = auth?.chatgpt_user_id, workspaceId = record.account_id;
  if (typeof userId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(userId) ||
      (record.proxy_url && record.proxy_url !== proxyFor(row.environment))) {
    throw new Error('无法核对目标用户、工作区或出口。');
  }
  return { userId, subject: claims.sub, workspaceId, port: row.environment.proxyPort };
}

// Hold the normal instance lock across OAuth. Only take the catalog lock for
// short local operations so other accounts can be managed during browser login.
export async function beginReauthorization(root, id, target) {
  root = poolRoot(root);
  return withCatalogLock(root, () => {
    const row = requireAccount(readAccounts(root), id);
    if (row.enabled || !row.environment) throw new ReauthorizationError('请先停用账号、停止实例，并保留绑定出口。');
    const base = join(root, 'accounts'), dir = join(base, id);
    if (!privateDirectory(base) || !privateDirectory(dir)) throw new ReauthorizationError('账号目录不可用。');
    const lock = join(dir, 'lock'), stage = join(lock, 'reauthorize');
    try { mkdirSync(lock, { mode: 0o700 }); }
    catch { throw new ReauthorizationError('无法锁定账号。请先在原处停止实例或等待其他授权结束。'); }
    const owner = lstatSync(lock, { bigint: true });
    function checkLock() {
      const current = lstatSync(lock, { bigint: true });
      if (current.dev !== owner.dev || current.ino !== owner.ino || !privateDirectory(lock)) {
        throw new ReauthorizationError('账号锁已变化。');
      }
    }
    function release() {
      checkLock();
      rmSync(stage, { recursive: true, force: true });
      rmdirSync(lock);
    }
    try {
      const original = authorizationRecord(dir);
      for (const path of [stage, join(stage, 'auth'), join(stage, 'home')]) mkdirSync(path, { mode: 0o700 });
      let committed = false;
      return {
        proxyPort: row.environment.proxyPort,
        get committed() { return committed; },
        release,
        async replace(verifyWorkspace, canceled) {
          checkLock();
          if (!privateDirectory(stage)) throw new ReauthorizationError('临时授权目录不可用。');
          const next = authorizationRecord(stage);
          const old = original.record, fresh = next.record;
          const identity = claims => claims['https://api.openai.com/auth'];
          const oldUser = identity(original.claims)?.chatgpt_user_id;
          if (original.claims.sub !== next.claims.sub || original.claims.iss !== next.claims.iss ||
              (oldUser && oldUser !== identity(next.claims)?.chatgpt_user_id)) {
            throw new ReauthorizationError('登录用户与原账号不一致，请使用原账号重新授权。');
          }
          const expected = target?.id ?? old.account_id;
          if (fresh.account_id !== expected || !matches(fresh, expected, target?.plan ?? old.plan_type)) {
            throw new ReauthorizationError('工作区与目标不一致，请选择目标工作区重新授权。');
          }
          if (fresh.access_token === old.access_token || fresh.refresh_token === old.refresh_token ||
              !Number.isFinite(next.claims.exp) || next.claims.exp * 1000 <= Date.now() ||
              (fresh.proxy_url && fresh.proxy_url !== proxyFor(row.environment))) {
            throw new ReauthorizationError('未取得可用的新授权，或出口与原绑定不符。');
          }
          // The fresh token comes from our OAuth child. Confirm its access via
          // the bound exit before trusting its identity claims for replacement.
          const verified = await verifyWorkspace(fresh, row.environment, expected);
          if (verified?.account_id !== expected || !verified.plan_type) {
            throw new ReauthorizationError('官方工作区核对失败。');
          }
          await withCatalogLock(root, () => {
            checkLock();
            const current = requireAccount(readAccounts(root), id);
            const saved = authorizationRecord(dir);
            if (JSON.stringify(current) !== JSON.stringify(row) || saved.path !== original.path ||
                saved.version !== original.version || saved.raw !== original.raw) {
              throw new ReauthorizationError('账号、出口或原授权已变化，请刷新后重试。');
            }
            if (canceled()) throw new ReauthorizationError('已取消重新授权。');
            const replacement = join(stage, 'verified.tmp');
            const updated = { ...fresh, ...verified };
            requireWorkspace(updated);
            if (!target && !old.uma_workspace_selected) delete updated.uma_workspace_selected;
            writeFileSync(replacement, JSON.stringify(updated) + '\n', { mode: 0o600, flag: 'wx' });
            publishVerifiedLogin(dir, replacement, original.path, true);
            committed = true;
          });
        },
      };
    } catch (error) {
      release();
      throw error;
    }
  });
}

export async function existingWorkspace(root, id, select, preview) {
  root = poolRoot(root);
  function locate() {
    const row = requireAccount(readAccounts(root),id);
    if (!preview && row.enabled) throw new ExitError('请先停用账号，再切换工作区。');
    const base = join(root,'accounts'), dir = join(base,id), auth = join(dir,'auth');
    if (!privateDirectory(base) || !privateDirectory(dir) || !privateDirectory(auth)) throw new ExitError('账号授权目录不可用。');
    const names = readdirSync(auth).filter(n=>n.endsWith('.json'));
    if (names.length!==1) throw new ExitError('需要唯一的本地授权记录。');
    const path = join(auth,names[0]), lock = join(dir,'lock');
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.uid!==process.getuid() || (stat.mode & 0o077)) throw new ExitError('授权文件权限异常。');
    return { row, path, lock, dir };
  }
  if (preview) {
    const capture = () => {
      const { row, path } = locate();
      return { path, environment: row.environment, source: readFileSync(path,'utf8') };
    };
    const before = await withCatalogLock(root, capture);
    const result = await select(JSON.parse(before.source), before.environment);
    const after = await withCatalogLock(root, capture);
    if (before.path !== after.path || before.source !== after.source ||
        JSON.stringify(before.environment) !== JSON.stringify(after.environment)) {
      throw new ExitError('账号授权或出口已变化，请重新查询。');
    }
    return result;
  }
  return withCatalogLock(root, async () => {
    const { row, path, lock, dir } = locate();
    try { mkdirSync(lock,{mode:0o700}); }
    catch { throw new ExitError('账号实例仍在运行或目录不可写，请稍后重试。'); }
    try {
      const before = readFileSync(path,'utf8'), record = JSON.parse(before);
      const result = await select(record,row.environment);
      requireWorkspace({ ...record, ...result }, dir);
      if (readFileSync(path,'utf8')!==before) throw new ExitError('凭据已变化，请重新选择。');
      const tmp = join(dir,'auth','.workspace-'+randomUUID());
      try {
        writeFileSync(tmp,JSON.stringify({...record,...result})+'\n',{flag:'wx',mode:0o600});
        renameSync(tmp,path);
      } finally { rmSync(tmp,{force:true}); }
      return {status:'switched',plan:result.plan_type};
    } finally { rmdirSync(lock); }
  });
}
