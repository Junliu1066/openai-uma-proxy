import { poolRoot, privateDirectory, proxyFor, readAccounts, requireAccount } from './account-catalog.mjs';
import { ReauthorizationError, authorizationRecord } from './account-identity.mjs';
import { withCatalogLock } from './account-writer.mjs';
import { ExitError } from './auto-egress.mjs';
import { matches, requireWorkspace } from './workspace-claims.mjs';
import { publishVerifiedLogin } from './workspace-identity.mjs';
import { assertIdentityTransition } from './identity-guard.mjs';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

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
      if (target && target.id !== original.record.account_id) {
        assertIdentityTransition(root, id, original.record, target.id);
      }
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
            assertIdentityTransition(root, id, updated);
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
  const capture = () => {
    const row = requireAccount(readAccounts(root), id);
    if (!preview && row.enabled) throw new ExitError('请先停用账号，再切换工作区。');
    const base = join(root, 'accounts'), dir = join(base, id), lock = join(dir, 'lock');
    if (!privateDirectory(base) || !privateDirectory(dir)) throw new ExitError('账号授权目录不可用。');
    if (!preview && lstatSync(lock, { throwIfNoEntry: false })) throw new ExitError('账号实例仍在运行，请稍后重试。');
    try {
      const { path, version, raw: source } = authorizationRecord(dir);
      return { row, path, dir, lock, version, source };
    } catch { throw new ExitError('无法安全核实原授权文件，请检查账号后重试。'); }
  };
  const before = await withCatalogLock(root, capture);
  // Never hold a pool-wide lock over network I/O. Validate the complete row,
  // auth file and running state once again before the local publication.
  // A verification error can request a new OAuth flow; do not forward that
  // instruction if the original account changed while the request was pending.
  let result, failure;
  try { result = await select(JSON.parse(before.source), before.row.environment); }
  catch (error) { failure = error ?? new ExitError('工作区核对失败，请重试。'); }
  return withCatalogLock(root, () => {
    const { row, path, dir, lock, source, version } = capture();
    if (version !== before.version || path !== before.path || source !== before.source ||
        JSON.stringify(row) !== JSON.stringify(before.row)) {
      throw new ExitError('账号授权或出口已变化，请重新查询。');
    }
    if (failure !== undefined) throw failure;
    if (preview) return result;
    try { mkdirSync(lock, { mode: 0o700 }); }
    catch { throw new ExitError('账号实例仍在运行或目录不可写，请稍后重试。'); }
    const tmp = join(dir, 'auth', '.workspace-' + randomUUID());
    try {
      const updated = { ...JSON.parse(source), ...result };
      requireWorkspace(updated, dir);
      const current = authorizationRecord(dir);
      if (current.path !== path || current.version !== version || current.raw !== source) {
        throw new ExitError('凭据已变化，请重新选择。');
      }
      assertIdentityTransition(root, id, updated);
      writeFileSync(tmp, JSON.stringify(updated) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(tmp, path);
      return { status: 'switched', plan: result.plan_type };
    } finally {
      try { rmSync(tmp, { force: true }); } finally { rmdirSync(lock); }
    }
  });
}
