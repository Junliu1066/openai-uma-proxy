import { catalogRevision } from '../pool/account-catalog.mjs';
import { assertRemovable } from '../pool/account-removal.mjs';
import { readGroups } from '../pool/groups-catalog.mjs';
import { readTags } from '../pool/tags-catalog.mjs';
import { AdminError } from '../runtime/error.mjs';
import { activeLogin } from './authorization.mjs';
import { changeGroups } from './groups.mjs';
import { changeTags } from './tags.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function createRemoval({ root, accountPortFree, disableAccount, purgeAccount, logins, stopLogin,
  instances, stop, removalTokens, desktopLaunches, statistics, quotaReader, generations, externals }) {
  const removing = new Map();
  // A delayed confirmation must not delete a replacement using the same alias.
  // Old consoles which promised to preserve credentials cannot confirm a purge.
  function removalToken(row, rows, revision) {
    if (!removalTokens.has(row.id)) removalTokens.set(row.id, randomBytes(16).toString('hex'));
    const scope = [removalTokens.get(row.id), revision, row.port, ...rows.filter(r => r.enabled).map(r => r.id)];
    return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  }

  async function waitUntilReleased({ id, port }) {
    // The resident pool reconciles every 10 seconds. Never signal an unknown PID.
    const deadline = performance.now() + 20000;
    for (;;) {
      const locked = lstatSync(join(root, 'accounts', id, 'lock'), { throwIfNoEntry: false });
      const free = await accountPortFree(port);
      if (!locked && free) return;
      if (performance.now() >= deadline) {
        throw new AdminError(409, 'account_busy', locked
          ? '账号已停用，但实例或授权仍未释放。请稍后重试，若由其他程序启动，请先在原处停止。'
          : '账号已停用，但端口仍被占用。请关闭占用该端口的程序后重试。');
      }
      await delay(350);
    }
  }

  async function removeAccount(row, rows, confirmation) {
    const { id } = row;
    let revision = catalogRevision(root);
    if (confirmation !== removalToken(row, rows, revision)) {
      throw new AdminError(409, 'confirm_again', '账号或号池状态已变化，请刷新页面后重新确认删除。');
    }
    try {
      // Verify before disabling: an unresolved domain hold still needs this identity.
      assertRemovable(root, id);
      removing.set(id, '正在移出号池…');
      if (row.enabled) {
        try { revision = await disableAccount(root, id, revision); }
        catch (error) {
          if (['catalog_changed','health_unavailable','unresolved_limit'].includes(error.code)) throw error;
          throw new AdminError(409, 'disable_failed', '未能确认账号已停用，已停止删除。请刷新后重试。');
        }
      }
      const login = logins.get(id);
      if (login && activeLogin(login)) {
        removing.set(id, '正在取消授权…');
        const controller = new AbortController();
        try {
          stopLogin(login);
          const ended = await Promise.race([login.done.then(() => true), delay(6000, false, { signal: controller.signal })]);
          if (!ended) throw new Error('timeout');
        } catch {
          throw new AdminError(409, 'cancel_failed', '未能确认授权进程已结束，账号仍保留。请稍后重试。');
        } finally { controller.abort(); }
      }
      removing.set(id, '正在等待实例停止…');
      if (instances.has(id)) await stop(id);
      await waitUntilReleased(row);
      removing.set(id, '正在删除本地凭证和账号…');
      await purgeAccount(root, id, () => {
        if (readTags(root).some(t => t.members.includes(id))) {
          changeTags(root, { action: 'tag-move', tag: '', ids: [id] }, AdminError);
        }
        if (readGroups(root).some(g => g.members.includes(id))) {
          changeGroups(root, { action: 'group-move', group: '', ids: [id] }, AdminError);
        }
      }, revision);
      removalTokens.delete(id);
      desktopLaunches.delete(id);
      logins.delete(id); statistics.delete(id); quotaReader.invalidate(id); generations.delete(id); externals.delete(id);
      return { ids: [id] };
    } catch (error) {
      if (error instanceof AdminError) throw error;
      if (error.code === 'unresolved_limit') throw new AdminError(409, error.code, '账号仍有限流或额度限制。请先核实恢复，避免删除后影响整个号池。');
      if (error.code === 'health_unavailable') throw new AdminError(503, error.code, '无法检查号池限制，已停止删除，请先检查健康记录。');
      if (error.code === 'catalog_changed') {
        throw new AdminError(409, 'confirm_again', '账号清单已变化，已停止删除。请核对当前状态后重试。');
      }
      if (error.code === 'unknown_auth_file') {
        throw new AdminError(409, 'unknown_auth_file', '账号已停用。授权目录含无法识别的文件，已保留账号和凭证。请核对文件后重试。');
      }
      throw new AdminError(409, 'remove_failed', '删除未完成。请检查账号目录权限、占用和未知文件后重试。分组、独立密钥或凭证可能已清除。');
    } finally { removing.delete(id); }
  }
  return { removalToken, removing, removeAccount };
}
