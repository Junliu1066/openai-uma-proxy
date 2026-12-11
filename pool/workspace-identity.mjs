import { linkSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const mismatch = '授权身份与目标工作区不匹配或无法核实。请在官方授权页选择目标工作区后重新授权。';
export const samePlan = (a, b) => Boolean(a && b && (a === b || ['team','business'].includes(a) && ['team','business'].includes(b)));
const valid = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
export function claims(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(part => !part)) return null;
    const data = JSON.parse(Buffer.from(parts[1], 'base64url'));
    const auth = data['https://api.openai.com/auth'];
    return { id: auth.chatgpt_account_id, plan: auth.chatgpt_plan_type, owner: data.sub, issuer: data.iss, expires: data.exp };
  } catch { return null; }
}

export function matches(record, id = record.account_id, plan = record.plan_type) {
  const access = claims(record.access_token);
  if (!valid(id) || access?.id !== id || !valid(access.plan) || (plan && !samePlan(access.plan, plan))) return false;
  if (!record.id_token) return true;
  const identity = claims(record.id_token);
  return identity?.id === id && samePlan(identity.plan, access.plan);
}

export function requireWorkspace(record, directory) {
  if (!matches(record) || (directory && lstatSync(join(directory, 'workspace-blocked'), { throwIfNoEntry: false }))) {
    throw Object.assign(new Error(mismatch), { code: 'workspace_mismatch' });
  }
  return { id: record.account_id, plan: claims(record.access_token).plan };
}

function readSingle(dir, optional = false) {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('授权目录权限异常');
  const files = readdirSync(dir).filter(name => name.endsWith('.json'));
  if (optional && !files.length) return null;
  if (files.length !== 1) throw Error('需要唯一授权记录');
  const path = join(dir, files[0]), info = lstatSync(path);
  if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 65536) throw Error('授权文件异常');
  return { path, record: JSON.parse(readFileSync(path, 'utf8')) };
}

export function workspaceIssue(directory) {
  try {
    const current = readSingle(join(directory, 'auth'), true);
    if (current) {
      try { requireWorkspace(current.record, directory); }
      catch (error) {
        if (error.code !== 'workspace_mismatch') throw error;
        const { account_id, plan_type } = current.record;
        const target = valid(account_id) ? '目标 ' + (valid(plan_type) ? plan_type + ' ' : '') + '…' + account_id.slice(-6) + '。' : '';
        return target + mismatch;
      }
    }
  } catch (error) { return error.code === 'ENOENT' ? null : '授权记录无法安全读取，请检查账号授权。'; }
  return null;
}

// Both login paths hold the account lock. Keep the marker in place until the
// verified credentials are published, and retain the old inode for rollback.
export function publishVerifiedLogin(directory, staged, destination, hasOriginal) {
  const marker = join(directory, 'workspace-blocked');
  const block = lstatSync(marker, { throwIfNoEntry: false });
  if (block && !block.isFile()) throw Error('工作区阻断标记异常，请检查本机授权目录。');
  const backup = block && hasOriginal ? join(directory, '.login-rollback-' + randomUUID()) : null;
  if (backup) linkSync(destination, backup);
  let preserveBackup = false;
  try {
    renameSync(staged, destination);
    if (block) {
      try { rmSync(marker); }
      catch (error) {
        if (backup) {
          preserveBackup = true;
          renameSync(backup, destination);
        } else rmSync(destination);
        throw error;
      }
    }
  } finally {
    if (backup && !preserveBackup) rmSync(backup, { force: true });
  }
}

// Called with the account lock held. Only publish the staged OAuth result after
// checking both the original owner and the exact selected workspace.
export async function commitLogin(directory, stage, target, plan, verify) {
  const auth = join(directory, 'auth');
  const old = readSingle(auth, true);
  const { record } = readSingle(stage);
  const actual = requireWorkspace(record);
  const expected = target || old?.record.account_id || actual.id;
  const expectedPlan = plan || (!target && old?.record.plan_type);
  if (record.type !== 'codex' || !record.refresh_token || actual.id !== expected ||
      (expectedPlan && !samePlan(actual.plan, expectedPlan))) throw Error(mismatch);
  if (old) {
    const before = claims(old.record.access_token), after = claims(record.access_token);
    if (!before?.owner || before.owner !== after.owner || before.issuer !== after.issuer) throw Error(mismatch);
  }
  if (!(claims(record.access_token).expires * 1000 > Date.now())) throw Error(mismatch);
  const verified = old || target || plan
    ? await verify(record, expected)
    : { account_id: actual.id, plan_type: actual.plan };
  if (verified.account_id !== expected || !samePlan(verified.plan_type, actual.plan)) throw Error(mismatch);
  const current = readSingle(auth, true);
  if (current?.path !== old?.path || JSON.stringify(current?.record) !== JSON.stringify(old?.record)) throw Error(mismatch);
  const data = { ...record, ...verified, uma_workspace_selected: true };
  const tmp = join(auth, '.login-' + randomUUID());
  try {
    writeFileSync(tmp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
    publishVerifiedLogin(directory, tmp, old?.path ?? join(auth, 'codex.json'), Boolean(old));
  } finally { rmSync(tmp, { force: true }); }
}

async function runCli([op, directory, stage, proxy]) {
  if (op === 'commit') {
    const proxyPort = Number(new URL(proxy).port);
    await commitLogin(directory, stage, process.env.UMA_LOGIN_TARGET, process.env.UMA_LOGIN_PLAN,
      async (record, target) => {
        const { workspaceChoice } = await import('../admin/workspaces.mjs');
        return workspaceChoice(record, { proxyPort }, target);
      });
  } else if (op === 'check') {
    const identity = requireWorkspace(readSingle(join(directory, 'auth')).record, directory);
    console.log(identity.id, identity.plan);
  } else throw Error('unknown operation');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The verifier imports this module. Finish module evaluation before waiting for it.
  runCli(process.argv.slice(2)).catch(() => {
    console.error('UMA_WORKSPACE_MISMATCH');
    console.error(mismatch);
    process.exitCode = 1;
  });
}
