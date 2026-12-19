import { existingWorkspace } from '../pool/account-authorization.mjs';
import { validId } from '../pool/account-catalog.mjs';
import { routingIdentity } from '../pool/account-identity.mjs';
import { usageScope } from './usage-scope.mjs';
import { ExitError } from '../pool/auto-egress.mjs';
import { setTeamFast } from '../pool/team-fast.mjs';
import { workspaceIssue } from '../pool/workspace-identity.mjs';
import { AdminError } from '../runtime/error.mjs';
import { accountsCli, modelPattern } from '../runtime/local-io.mjs';
import { activeLogin } from './authorization.mjs';
import { changeGroups } from './groups.mjs';
import { changeTags } from './tags.mjs';
import { WorkspaceError } from './workspaces.mjs';
import { join } from 'node:path';

export const actions = new Set([
  'tag-create', 'tag-rename', 'tag-delete', 'tag-move', 'codex-desktop', 'codex-cli', 'set-team-fast',
  'group-create', 'group-rename', 'group-delete', 'group-move',
  'add', 'enable', 'disable', 'login', 'authorize', 'reauthorize', 'start', 'stop', 'gateway-start', 'gateway-stop',
  'recover-model', 'quality-test', 'quality-result', 'quality-release', 'models', 'test', 'responses-test', 'onboard', 'set-failover', 'usage', 'remove',
]);

export function createActions({ runtime, desktop, onboard, removeAccount, diagnostics, changeAccounts, verifyWorkspace,
  desktopLaunches, logins }) {
  const { root, accounts, controller, manager, quotaReader, residentPool } = runtime;
  const { start, stop, instances, refreshExternals } = manager;
  const { startGateway, stopGateway } = controller;
  const { usage } = quotaReader;
  const { event } = runtime.metrics;
  const { models, responsesTest, diagnose } = diagnostics;
  const { launchCli } = desktop;
  async function perform(input) {
    const { action, model, enabled } = input ?? {};
    if (action === 'set-team-fast') {
      if (typeof enabled !== 'boolean' || Object.keys(input).some(field => !['action', 'enabled'].includes(field))) {
        throw new AdminError(400, 'invalid_action', 'Fast 设置无效。');
      }
      return setTeamFast(root, accounts(), enabled);
    }
    if (action === 'import-sub2api' || (action === 'workspace-list' && input.account)) {
      throw new AdminError(410, 'import_disabled', 'Sub2API 导入已关闭。');
    }
    if (['workspace-list','workspace-switch'].includes(action)) {
      const preview = action === 'workspace-list';
      const select = (record, environment) => verifyWorkspace(record,environment,preview ? undefined : (input.workspaceId ?? ''));
      try {
        const id = input.id;
        if (!validId(id) || !accounts().some(row=>row.id===id)) throw new AdminError(404,'account_not_found','账号未登记。');
        if (!preview && (instances.has(id) || activeLogin(logins.get(id) ?? {}))) throw new WorkspaceError('请先停止账号实例和授权。');
        const result = await existingWorkspace(root,id,select,preview);
        if (!preview) {
          desktopLaunches.delete(id);
          quotaReader.invalidate(id);
        }
        return result;
      } catch (error) {
        if (action === 'workspace-switch' && error instanceof WorkspaceError && error.target) {
          return onboard([input.id], new Map(accounts().map(row => [row.id, row])), 'renew', error.target, input.browser);
        }
        if (['unresolved_limit', 'health_unavailable'].includes(error?.code)) {
          throw new AdminError(error.code === 'health_unavailable' ? 503 : 409, error.code, error.message);
        }
        if (error instanceof WorkspaceError || error instanceof ExitError) throw new AdminError(409,'workspace_failed',error.message);
        throw error;
      }
    }
    const allowEmpty = ['tag-create','tag-rename','tag-delete','group-create', 'group-rename', 'group-delete', 'set-failover', 'onboard'].includes(action);
    const ids = input?.ids === undefined && allowEmpty ? [] : input?.ids;
    const gatewayAction = action === 'gateway-start' || action === 'gateway-stop';
    const codex = action === 'codex-cli';
    const single = codex || ['recover-model', 'authorize', 'reauthorize', 'login', 'responses-test', 'quality-test', 'quality-result', 'quality-release', 'remove'].includes(action);
    if (!actions.has(action) || !Array.isArray(ids) || ids.length > 100 || !ids.every(validId) ||
        (codex && Object.keys(input).some(field => field !== 'action' && field !== 'ids')) ||
        (action === 'reauthorize' && (Object.keys(input).some(field => !['action', 'ids', 'browser'].includes(field)) ||
          (Object.hasOwn(input, 'browser') && !['default', 'chrome', 'incognito'].includes(input.browser)))) ||
        new Set(ids).size !== ids.length || ((gatewayAction || action === 'set-failover') && ids.length !== 0) ||
        (!gatewayAction && !allowEmpty && ids.length === 0) || (single && ids.length !== 1) ||
        (action === 'onboard' && ids.length > 1) || (action === 'set-failover' && typeof enabled !== 'boolean') ||
        (model !== undefined && (typeof model !== 'string' || !modelPattern.test(model))) ||
        (action === 'quality-release' && (model === undefined || typeof input.version !== 'string' || !/^[a-f\d-]{36}$/.test(input.version))) ||
        (['responses-test', 'recover-model'].includes(action) && model === undefined)) {
      throw new AdminError(400, 'invalid_action', '操作、账号列表或模型无效。');
    }
    if (gatewayAction) {
      if (action === 'gateway-start') await startGateway();
      else await stopGateway();
      return { running: Boolean(controller.proxy?.listening) };
    }
    if (action === 'set-failover') return controller.setFailover(enabled);
    const byId = new Map(accounts().map(row => [row.id, row]));
    if (action === 'onboard') return onboard(ids, byId, undefined, undefined, input.browser);
    if (action === 'add') {
      if (ids.some(id => byId.has(id))) throw new AdminError(409, 'already_registered', '账号已登记。');
    } else if (ids.some(id => !byId.has(id) && !(residentPool && action === 'stop' && instances.has(id)))) {
      throw new AdminError(404, 'account_not_found', '选中的账号未登记。');
    }
    if (['enable', 'usage'].includes(action) && ids.some(id => {
      const login = logins.get(id);
      return login?.attemptId && activeLogin(login);
    })) throw new AdminError(409, 'login_in_progress', '请等待重新授权结束后再启用或查询额度。');
    if (codex) return launchCli(byId.get(ids[0]));
    if (['recover-model','quality-release','quality-result','quality-test'].includes(action)) {
      return diagnose(action, ids, model, byId, input);
    }
    if (action === 'reauthorize') return onboard(ids, byId, 'renew', undefined, input.browser);
    if (action === 'authorize') return onboard(ids, byId, workspaceIssue(join(root,'accounts',ids[0])) ? 'renew' : 'existing', undefined, input.browser);
    if (action.startsWith('tag-')) return changeTags(root, { ...input, ids }, AdminError);
    if (action.startsWith('group-')) return changeGroups(root, { ...input, ids }, AdminError);
    if (action === 'remove') return removeAccount(byId.get(ids[0]), [...byId.values()], input.confirmation);
    if (['add', 'enable', 'disable'].includes(action)) {
      if (action === 'disable') {
        const pending = ids.map(id => logins.get(id)).filter(login => login && !login.attemptId && activeLogin(login));
        for (const login of pending) login.keepDisabled = true;
        // If automatic enable already entered the writer, commit the user's
        // explicit decision last. Never await an unfinished OAuth session.
        await Promise.allSettled(pending.map(login => login.enabling));
      }
      if (!await changeAccounts(action, ids)) {
        throw new AdminError(409, 'account_change_failed', '账号操作失败。请检查本地授权和账号清单。');
      }
    } else if (action === 'login') {
      if (Array.from(logins.values()).some(activeLogin)) {
        throw new AdminError(409, 'login_in_progress', '已有 OAuth 登录正在使用本机回调端口。');
      }
      if (instances.has(ids[0])) throw new AdminError(409, 'instance_busy', '请先停止账号实例再授权。');
      const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
      return { commands: ids.map(id => ({ id, command: `node ${quote(accountsCli)} --root ${quote(root)} login ${id}` })) };
    } else if (action === 'start' || action === 'stop') {
      for (const id of ids) {
        if (action === 'start') await start(byId.get(id));
        else await stop(id);
        event(action, { id, outcome: 'ok' });
      }
      return { ids };
    } else if (action === 'models' || action === 'test') {
      await refreshExternals(ids.map(id => byId.get(id)));
      const results = [];
      for (const id of ids) results.push(await models(byId.get(id), model, action === 'models'));
      return { results };
    } else if (action === 'responses-test') {
      await refreshExternals([byId.get(ids[0])]);
      return responsesTest(byId.get(ids[0]), model);
    } else if (action === 'usage') {
      const results = [];
      for (const id of ids) {
        const owner = routingIdentity(root, id);
        const sample = await usage(byId.get(id));
        if (owner !== routingIdentity(root, id)) {
          results.push({ id, usage: null, error: '账号身份已变化，请刷新后重试。', issue: 'error' });
        } else results.push(owner ? { ...sample, usageScope: usageScope(owner) } : sample);
      }
      return { results };
    }
    return { ids };
  }
  return perform;
}
