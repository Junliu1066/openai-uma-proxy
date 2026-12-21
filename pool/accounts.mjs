import { bridgeEnv, catalogRevision, defaultRoot, firstPort, lastPort, poolRoot, privateDirectory, projectDir, proxyFor, readAccounts, readEnvironment, requireAccount, validId } from './account-catalog.mjs';
import { removeRegistration, replaceBackendKey } from './account-removal.mjs';
import { createPrivateDirectory, publishCatalog, withCatalogLock, withWriteLock } from './account-writer.mjs';
import { requireWorkspace } from './workspace-claims.mjs';
import { automatic, reserveExits, repointExit, settings as exitSettings, ExitError } from './auto-egress.mjs';
import { autoBindExits } from './exit-ip.mjs';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { promisify } from 'node:util';
import {
  closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const localScript = join(projectDir, 'local.sh');
// The standalone macOS login distribution does not ship Windows dependencies.
const windows = process.platform === 'win32' ? await import('../windows/bridge.mjs') : null;
const storage = windows && await import('./private-fs.mjs');
const usage = '用法：node pool/accounts.mjs [--root PATH] list | slots | add ID... | enable ID... | disable ID... | remove ID | login ID | serve ID | bind ID PROXY_PORT LOCALE TIMEZONE | sync-egress | check-egress | verify-egress [ID...] | auto-ip [--dry-run] [ID...]';
const exec = promisify(execFile);

// The observer reports the public address the exit actually reaches the internet from.
// It only ever echoes what a request looks like from outside; it never rewrites upstream bytes.
const defaultObserver = 'https://api.ipify.org';
const observedCatalog = 'egress-observed.json';
const verifyModes = ['off', 'warn', 'enforce'];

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
  const curl = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows','System32','curl.exe') : '/usr/bin/curl';
  const { stdout } = await exec(curl, [
    '-q', '--silent', '--show-error', '--fail', '--max-time', '10', '--noproxy', '',
    '--proxy', proxy, observer,
  ], { maxBuffer: 4096, timeout: 11000, windowsHide:true });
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
  if (process.platform === 'win32') {
    if (!windows.windowsAuthorized(root,id)) throw new Error(`账号 ${id} 未通过本地授权记录检查；整批未修改。`);
    return;
  }
  const result = spawnSync('/bin/bash', bridgeArgs(root, id, 'check-authorized'), { stdio: 'inherit', env: bridgeEnv() });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`账号 ${id} 未通过本地授权记录检查；整批未修改。`);
  }
}

async function runBridge(root, id, command) {
  const child = process.platform === 'win32' ? windows.windowsBridge(root,id,command,{inherit:true})
    : spawn('/bin/bash', bridgeArgs(root, id, command), { stdio: 'inherit', env: bridgeEnv() });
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
    const supported = process.platform === 'win32'
      ? Intl.DateTimeFormat.supportedLocalesOf(locale.split('.')[0].replace('_','-')).length === 1
      : (await exec('/usr/bin/locale', ['-a'])).stdout.split(/\r?\n/).includes(locale);
    if (!supported) throw new Error('本机没有安装该语言区域。');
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
        const expected = process.env.UMA_EXPECTED_CATALOG_REVISION;
        if (expected && catalogRevision(root) !== expected) throw new Error('授权期间账号清单已变化，未自动启用。');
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
    if (process.platform === 'win32') return runBridge(root, id, 'login-manual');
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
        if (!stat.isFile() || (windows ? !storage.privateFile(path) : stat.uid !== process.getuid())) return failed('已有凭据文件不安全，无法查重');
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

export { readAccounts, catalogRevision, validId, proxyFor, bridgeEnv } from './account-catalog.mjs';
export { assertRemovable, disableForRemoval, deleteLocalAccount } from './account-removal.mjs';
export { ReauthorizationError, routingIdentity, teamIdentity, desktopIdentity } from './account-identity.mjs';
export { beginReauthorization, existingWorkspace } from './account-authorization.mjs';
