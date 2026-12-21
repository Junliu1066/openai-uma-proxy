import { privateAccess } from './private-access.mjs';
import { spawn } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('./provision-egress.py', import.meta.url));
export class ExitError extends Error {}
export function automatic(root) {
  const info = lstatSync(join(root, 'auto-egress.json'), { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isFile() || !privateAccess(join(root,'auto-egress.json'),info,0,0o077)) {
    throw new ExitError('自动出口配置须为本人私有文件');
  }
  return true;
}

// The caller holds the account lock. EOF before publication releases all new exits.
export async function reserveExits(root, rows, ids, publish, { existingOnly = false } = {}) {
  const python = JSON.parse(readFileSync(join(root, 'auto-egress.json'), 'utf8')).python;
  const child = spawn(python, [helper, root], { stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise(resolve => {
    child.on('error', () => resolve(-1));
    child.on('close', resolve);
  });
  let pipeError;
  child.stdin.on('error', error => { pipeError = error; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ports = rows.filter(r => r.environment).map(r => r.environment.proxyPort);
  child.stdin.write(JSON.stringify({ ports, count: ids.length, ids, existingOnly }) + '\n');
  let committed = false;
  let reserved = false;
  try {
    const line = (await lines.next()).value;
    if (!line) throw new ExitError(child.pid
      ? '出口程序提前退出，无法确认临时出口已撤销，请人工核对出口配置和代理服务。'
      : '出口程序未启动，请检查 Python 和 YAML 依赖');
    let result;
  try {
    result = JSON.parse(line);
  } catch {
    throw new ExitError('出口程序返回了无法识别的结果，请人工核对出口配置和代理服务');
  }
    if (result.error) throw Object.assign(new ExitError(result.error), { code: result.code });
    reserved = true;
    if (!Array.isArray(result.ports) || new Set(result.ports).size !== ids.length ||
        result.ports.length !== ids.length || result.ports.some(p => ports.includes(p))) {
      throw new ExitError('出口分配结果无效');
    }
    const value = await publish(result.ports);
    committed = value === true || value?.status === 'imported';
    return value;
  } finally {
    child.stdin.end(committed ? 'commit\n' : 'cancel\n');
    const status = await closed;
    const extra = (await lines.next()).value;
    if (extra) throw new ExitError(JSON.parse(extra).error);
    if (committed && (status !== 0 || pipeError)) throw new ExitError('账号已登记，请核对出口服务状态');
    if (reserved && !committed && (status !== 0 || pipeError)) {
      throw new ExitError('无法确认临时出口已撤销，请人工核对出口配置和代理服务。');
    }
  }
}

export function settings(root) {
  return JSON.parse(readFileSync(join(root, 'auto-egress.json'), 'utf8'));
}

// 把一个已有端口的出口换到另一个节点。临时探针监听由出口程序自行撤销。
export async function repointExit(root, request) {
  const { python } = settings(root);
  const child = spawn(python, [helper, root], { stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise(resolve => {
    child.on('error', () => resolve(-1));
    child.on('close', resolve);
  });
  let pipeError;
  child.stdin.on('error', error => { pipeError = error; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.end(JSON.stringify({ op: 'repoint', ...request }) + '\n');
  const line = (await lines.next()).value;
  const status = await closed;
  if (!line) {
    throw new ExitError(child.pid
      ? '出口程序提前退出，未能确认改挂结果，请人工核对出口配置和代理服务。'
      : '出口程序未启动，请检查 Python 和 YAML 依赖');
  }
  let result;
  try {
    result = JSON.parse(line);
  } catch {
    throw new ExitError('出口程序返回了无法识别的结果，请人工核对出口配置和代理服务');
  }
  if (result.error) throw Object.assign(new ExitError(result.error), { code: result.code });
  if (status !== 0 || pipeError) throw new ExitError('改挂后出口程序异常退出，请核对代理服务状态');
  return result;
}
