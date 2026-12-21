import { privateAccess } from './private-access.mjs';
import { linkSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { assertIdentityTransition } from './identity-guard.mjs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { claims, mismatch, requireWorkspace, samePlan, valid } from './workspace-claims.mjs';
import { workspaceChoice } from './workspace-verifier.mjs';
export { claims, matches, mismatch, requireWorkspace, samePlan } from './workspace-claims.mjs';

function readSingle(dir, optional = false) {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || !privateAccess(dir,stat,0,0o077)) throw Error('授权目录权限异常');
  const files = readdirSync(dir).filter(name => name.endsWith('.json'));
  if (optional && !files.length) return null;
  if (files.length !== 1) throw Error('需要唯一授权记录');
  const path = join(dir, files[0]), info = lstatSync(path);
  if (!info.isFile() || !privateAccess(path,info,0,0o077) || info.size > 65536) throw Error('授权文件异常');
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
    if (!before?.owner || before.owner !== after.owner || before.issuer !== after.issuer ||
        (before.user && before.user !== after.user)) throw Error(mismatch);
  }
  if (!(claims(record.access_token).expires * 1000 > Date.now())) throw Error(mismatch);
  const verified = old || target || plan
    ? await verify(record, expected)
    : { account_id: actual.id, plan_type: actual.plan };
  if (verified.account_id !== expected || !samePlan(verified.plan_type, actual.plan)) throw Error(mismatch);
  const current = readSingle(auth, true);
  if (current?.path !== old?.path || JSON.stringify(current?.record) !== JSON.stringify(old?.record)) throw Error(mismatch);
  const data = { ...record, ...verified, uma_workspace_selected: true };
  requireWorkspace(data);
  const account = resolve(directory);
  if (basename(dirname(account)) === 'accounts') {
    assertIdentityTransition(dirname(dirname(account)), basename(account), data);
  }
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
      (record, target) => workspaceChoice(record, { proxyPort }, target));
  } else if (op === 'check') {
    const identity = requireWorkspace(readSingle(join(directory, 'auth')).record, directory);
    console.log(identity.id, identity.plan);
  } else throw Error('unknown operation');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch(() => {
    console.error('UMA_WORKSPACE_MISMATCH');
    console.error(mismatch);
    process.exitCode = 1;
  });
}
