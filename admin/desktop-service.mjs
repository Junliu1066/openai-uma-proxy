import { catalogRevision, validId } from '../pool/account-catalog.mjs';
import { desktopIdentity } from '../pool/account-identity.mjs';
import { AdminError } from '../runtime/error.mjs';
import { loopbackRequest, modelIds, modelPayload } from '../runtime/local-io.mjs';
import { activeLogin } from './authorization.mjs';
import { LaunchError } from './codex-launch.mjs';
import { DesktopError, createDesktopLauncher } from './desktop-launch.mjs';
import { randomBytes } from 'node:crypto';

export function createDesktopService({ root, accounts, logins, desktopLaunches, checkAuthorized, event,
  desktopLauncher, desktopTimeoutMs, gatewayPort, controller, launch, now, lifecycle, openCodex, hasIdentityChange }) {
  let preparingDesktop;
  function desktopBusy() {
    return new AdminError(409, 'desktop_busy', '正在准备桌面窗口或处理账号授权，请等待当前操作结束后再试。');
  }

  const sameTarget = (a, b) => a?.userId === b.userId && a.subject === b.subject &&
    a.workspaceId === b.workspaceId && a.port === b.port;
  function stillBound(id, target) {
    try { return sameTarget(desktopIdentity(root, id), target); }
    catch { return false; }
  }
  function desktopStatus({ id }) {
    const job = desktopLaunches.get(id);
    if (!job) return [];
    if (job.view.phase !== 'pending' && job.view.code !== 'account_changed' && !stillBound(id, job.target)) {
      job.view = { id, target: 'desktop', attemptId: job.view.attemptId, phase: 'failed',
        code: 'account_changed', message: '账号、工作区或出口已变化，请重新选择。' };
    }
    return [job.view];
  }

  // Browser sign-in can take minutes. Publish only a safe status snapshot and
  // keep this job outside the ordinary management queue.
  async function startDesktop(input) {
    const { ids, forceLogin = false } = input;
    if (!Array.isArray(ids) || ids.length !== 1 || !validId(ids[0]) || typeof forceLogin !== 'boolean' ||
        Object.keys(input).some(key => !['action', 'ids', 'forceLogin'].includes(key))) {
      throw new AdminError(400, 'invalid_action', '请指定一个已登记的桌面账号。');
    }
    if (preparingDesktop || hasIdentityChange() || Array.from(logins.values()).some(activeLogin)) throw desktopBusy();
    const id = ids[0], row = accounts().find(account => account.id === id);
    if (!row) throw new AdminError(404, 'account_not_found', '选中的账号未登记。');
    if (!row.environment?.proxyPort) throw new AdminError(409, 'egress_not_bound', '请先为此账号绑定固定出口。');
    let target;
    try { target = desktopIdentity(root, id); }
    catch { throw new AdminError(409, 'account_not_ready', '无法核对原用户、工作区或出口，请检查该账号的授权和绑定。'); }
    const previous = desktopLaunches.get(id);
    if (forceLogin && (previous?.view.code !== 'desktop_relogin' || !sameTarget(previous.target, target))) {
      throw new AdminError(409, 'stale_login', '请先打开当前账号的独立桌面，确认需要重新登录。');
    }
    const controller = new AbortController();
    const { signal } = controller;
    const initial = {
      id, target: 'desktop', attemptId: randomBytes(16).toString('hex'), phase: 'pending',
      message: '正在准备独立桌面。如出现登录窗口，请使用该账号并选择原工作区。',
    };
    const job = { target, view: initial, controller };
    desktopLaunches.set(id, job);
    preparingDesktop = job;

    function fail(code, message) {
      if (job.view.phase !== 'pending') return;
      job.view = { ...initial, phase: 'failed', code, message };
      event('codex-desktop', { id, outcome: 'failed' });
      controller.abort();
    }
    function checkBinding() {
      if (!signal.aborted && !stillBound(id, target)) {
        fail('account_changed', '账号、工作区或出口已变化，请核对当前窗口后再试。');
      }
    }
    function ensureCurrent() {
      checkBinding();
      signal.throwIfAborted();
    }
    const monitor = setInterval(checkBinding, 1000);
    const timeout = setTimeout(() => fail('desktop_timeout', '等待独立桌面超时，请先查看本机窗口再重试。'), desktopTimeoutMs);
    job.done = (async () => {
      try {
        if (!await checkAuthorized(id, signal)) return fail('account_not_ready', '请先完成该账号的本地授权。');
        ensureCurrent();
        desktopLauncher ??= createDesktopLauncher({ root });
        const result = await desktopLauncher.launch({ id, ...target, forceLogin, signal, ensureCurrent });
        ensureCurrent();
        if (result?.requested !== true) throw Error('Missing launch acknowledgement');
        const alreadyRunning = result.alreadyRunning === true;
        job.view = { ...initial, phase: 'requested', alreadyRunning,
          message: alreadyRunning ? '该账号的独立桌面已在运行，请查看本机窗口。' : '已发送独立桌面启动请求，请查看本机窗口。' };
        event('codex-desktop', { id, outcome: 'requested' });
      } catch (error) {
        if (error instanceof DesktopError) fail(error.code, error.message);
        else fail('launch_failed', '未能确认独立桌面启动，请查看本机窗口和账号绑定。');
      } finally {
        clearInterval(monitor);
        clearTimeout(timeout);
        preparingDesktop = undefined;
      }
    })();
    return initial;
  }

  async function launchCli(row) {
    const target = 'cli';
    const { id } = row, revision = catalogRevision(root);
    if (!row.enabled || !await checkAuthorized(id)) throw new AdminError(409, 'account_not_ready', '请先授权并启用此账号。');
    if (!row.environment?.proxyPort) throw new AdminError(409, 'egress_not_bound', '此账号未绑定固定出口，请检查代理配置。');
    const unavailable = () => new AdminError(409, 'route_not_ready', '未能确认此账号的固定模型路由。请检查网关、账号实例及出口；若网关未升级，请重启网关。');
    const port = controller.proxy?.address()?.port ?? gatewayPort;
    const key = launch.issue(id, now());
    async function checkedList(path) {
      const nonce = randomBytes(16).toString('hex');
      const response = await loopbackRequest(port, path, { key: launch.issue(id, now(), true), extraHeaders: { 'x-uma-launch-id': id, 'x-uma-challenge': nonce } });
      const proof = launch.proof(id, nonce);
      if (!proof || response.headers['x-uma-proof'] !== proof) { response.destroy(); throw unavailable(); }
      return response;
    }
    let models, catalog;
    try {
      models = await modelIds(await checkedList('/v1/models'));
      if (models.length) {
        const native = await modelPayload(await checkedList('/v1/models/catalog/codex'), 8 * 1024 * 1024);
        const allowed = new Set(models);
        catalog = native.models.filter(row => allowed.delete(row?.slug));
        models = catalog.map(row => row.slug);
      }
    } catch { throw unavailable(); }
    if (!models.length || revision !== catalogRevision(root) || lifecycle.closing) throw unavailable();
    try { await openCodex({ root, id, target, key, port, model: models[0], catalog }); }
    catch (error) {
      const reason = error instanceof LaunchError ? error : new LaunchError('launch_failed');
      throw new AdminError(409, reason.code, reason.message);
    }
    event('codex-' + target, { id, outcome: 'requested' });
    return { id, target, requested: true };
  }
  async function close() {
    preparingDesktop?.controller.abort();
    await desktopLauncher?.close();
    await preparingDesktop?.done;
  }
  return { desktopBusy, startDesktop, desktopStatus, launchCli, close,
    get preparing() { return preparingDesktop; } };
}
