import { AdminError } from './error.mjs';
import { exited, loopbackRequest, modelIds } from './local-io.mjs';
import { setTimeout as delay } from 'node:timers/promises';

export function createInstanceManager({ accounts, backendKey, checkAuthorized, startChild, onUnexpectedExit,
  residentPool, lifecycle, event, loginActive }) {
  const instances = new Map();
  const externals = new Set();
  async function start(row, diagnostic = false) {
    if (diagnostic && (instances.has(row.id) || externals.has(row.id))) throw new AdminError(409, 'instance_busy', '账号实例仍在运行或停止中，请稍后再试。');
    if (loginActive(row.id)) throw new AdminError(409, 'login_in_progress', '请等待账号 OAuth 登录结束。');
    if (instances.get(row.id)?.phase === 'running') return;
    if (instances.has(row.id)) throw new AdminError(409, 'instance_busy', '实例正在切换状态。');
    if (!residentPool && externals.has(row.id)) return { external: true };
    if (!await checkAuthorized(row.id)) {
      throw new AdminError(409, 'account_not_ready', '未找到可用的本地授权凭据，请先授权。');
    }
    if (!diagnostic && !row.enabled) {
      throw new AdminError(409, 'account_not_ready', '常驻运行前请先启用账号。');
    }
    try {
      const existing = await loopbackRequest(row.port, '/v1/models', { timeout: 300 });
      existing.destroy();
      throw new Error('Port in use');
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') {
        throw new AdminError(409, 'port_in_use', '账号端口不可用。');
      }
    }
    const child = startChild(row.id, diagnostic ? 'serve-test' : 'serve');
    const instance = { child, port: row.port, phase: 'starting', done: exited(child) };
    instances.set(row.id, instance);
    void instance.done.then(ok => {
      if (instance.phase !== 'stopping') event('instance-exit', { id: row.id, outcome: ok ? 'stopped' : 'failed' });
      instances.delete(row.id);
      if (!diagnostic && !lifecycle.closing && instance.phase === 'running') onUnexpectedExit(row.id);
    });
    const deadline = performance.now() + 6000;
    while (!lifecycle.closing && instances.has(row.id) && performance.now() < deadline) {
      try {
        const response = await loopbackRequest(row.port, '/v1/models', { timeout: 400 });
        response.destroy();
        if (response.statusCode === 401 && instances.get(row.id) === instance) {
          instance.phase = 'running';
          return;
        }
      } catch { /* The instance may still be preparing the pinned executable. */ }
      await delay(80);
    }
    await stop(row.id);
    throw new AdminError(503, 'instance_start_failed', '实例未能启动。请确认发布包、端口和授权状态。');
  }

  async function stop(id) {
    if (externals.has(id)) {
      throw new AdminError(409, 'external_instance', '该实例由常驻服务持有，请在终端停止常驻服务后再操作。');
    }
    const instance = instances.get(id);
    if (!instance) return;
    instance.phase = 'stopping';
    instance.child.kill('SIGTERM');
    const controller = new AbortController();
    try {
      const done = await Promise.race([instance.done.then(() => true), delay(4000, false, { signal: controller.signal })]);
      if (!done) throw new AdminError(503, 'instance_stop_failed', '实例尚未停止，请稍后重试。');
    } finally { controller.abort(); }
  }

  function ready(row) {
    return row.enabled && (instances.get(row.id)?.phase === 'running' || externals.has(row.id));
  }

  // Detect instances owned by the resident LoginAgent so their ports stay usable here.
  async function refreshExternals(rows = accounts()) {
    // Keep the probe fan-out bounded so a long account list cannot exhaust sockets.
    for (let offset = 0; offset < rows.length; offset += 8) {
      await Promise.all(rows.slice(offset, offset + 8).map(async row => {
        externals.delete(row.id);
        if (!row.enabled || instances.has(row.id)) return;
        try {
          // A keyless probe must be refused: an open listener on this port is not our gateway.
          const anonymous = await loopbackRequest(row.port, '/v1/models', { timeout: 400 });
          anonymous.destroy();
          if (anonymous.statusCode !== 401) return;
          // Only a listener that accepts this account's own Key and answers with a real
          // model directory counts as serving this account.
          const keyed = await loopbackRequest(row.port, '/v1/models', { key: backendKey(row.id), timeout: 800 });
          // modelIds must consume the body itself; resuming first discards it.
          const models = await modelIds(keyed);
          if (models.length) externals.add(row.id);
        } catch { /* Unknown listener: leave the account stopped rather than trusting it. */ }
      }));
    }
  }


  async function readModels(port, key, waitForRegistration, cancel, diagnoseRateLimit) {
    const deadline = performance.now() + 10_000;
    for (;;) {
      const response = await loopbackRequest(port, '/v1/models', { key, cancel });
      const status = response.statusCode;
      if (status === 429 && diagnoseRateLimit) return { status, models: [], rateLimit: await diagnoseRateLimit(response) };
      const models = await modelIds(response);
      if (models.length || !waitForRegistration || status !== 200 || lifecycle.closing || performance.now() >= deadline) {
        return { status, models };
      }
      await delay(200);
    }
  }
  return { instances, externals, start, stop, ready, refreshExternals, readModels };
}
