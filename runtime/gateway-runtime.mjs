import { routingIdentity } from '../pool/account-identity.mjs';
import { startBenchmark } from './benchmark-gateway.mjs';
import { gateway } from '../pool/gateway.mjs';
import { workspaceIssue } from '../pool/workspace-identity.mjs';
import { AdminError } from './error.mjs';
import { executorConnection } from './executor-socket.mjs';
import { closeServer, listen, loopbackRequest, modelIds } from './local-io.mjs';
import { servePoolStatus, serveRecovery } from './pool-status.mjs';
import { hasQualityHold, lookupProbe, qualityFile, requiredQualityModel } from './quality.mjs';
import { depletionMs, quotaHeadroom, quotaInterval } from './quota-headroom.mjs';
import { join } from 'node:path';

// Own the listening server, private status channels and background jobs together.
export function createGatewayRuntime({ root, gatewayPort, accounts, backendKey, residentPool, residentFixed,
  now, lifecycle, loginActive, keys, launch, poolKeys, probes, health, generations, getHistory, quotaReader,
  manager, metrics, checkAuthorized, recoverySchedule, busy, benchmarkEnabled, scheduleBenchmark }) {
  const { event, observeResult } = metrics;
  const { instances } = manager;
  const { currentUsage } = quotaReader;
  function qualityRestricted(id, state) {
    const owner = state?.owner && routingIdentity(root,id);
    return hasQualityHold(state, owner, now());
  }
  function qualityStatus(id) {
    try { return { quality: qualityFile(root,id,'status') }; }
    catch { return { qualityError: '无法读取质量状态，暂不可进入账号池。' }; }
  }
  function forecast(row, view) {
    const time = now(), entry = currentUsage(row.id, undefined, view);
    if (!busy(row.id) && !loginActive(row.id)) quotaReader.refresh(row, time, entry);
    const ms = depletionMs(entry, time);
    const left = quotaHeadroom(entry, time);
    const risk = left !== null && left <= 20 && Number.isFinite(ms);
    // Estimate one request from the last duration and the observed quota
    // change per completed request. No token-to-subscription conversion.
    const count = entry?.requests - entry?.previous?.requests;
    const perRequest = count > 0 ? (entry.at - entry.previous.at) / count : 0;
    const horizon = Math.max(quotaInterval, generations.get(row.id)?.duration ?? 0, perRequest);
    return { ms, risk, urgent: risk && ms <= horizon };
  }
  let failover = false;
  let proxy, statusServer, recoveryServer, benchmark;
  function routingStatus() {
    const snapshot = health.readSnapshot({ scopeQuota: true });
    return {
      ...snapshot, failover: residentPool || failover,
      residentRecovery: proxy?.residentRecovery === true,
      recoveryLimits: proxy?.recoveryLimits(snapshot) ?? [],
      benchmarkEnabled: Boolean(benchmark),
      running: [...instances].filter(([, entry]) => entry.phase === 'running').map(([id]) => id),
    };
  }

  async function startGateway() {
    if (proxy?.listening) return;
    const server = gateway({
      root, accounts, observeUsage: true,
      residentRecovery: residentPool ? {
        connectionModel: requiredQualityModel, authorized: checkAuthorized,
        schedule: recoverySchedule, report: outcome => event('auto-recovery', { outcome }),
      } : null,
      isBenchmark: (key, id) => benchmark?.isBenchmark(key, id) ?? false,
      modelRecovery: {
        instance(row) {
          const held = instances.get(row.id);
          return !lifecycle.closing && !lifecycle.draining && held?.phase === 'running' && held.port === row.port &&
            !loginActive(row.id) ? held : null;
        },
        async catalog(row, signal) {
          const res = await loopbackRequest(row.port, '/v1/models', { key: backendKey(row.id), cancel: signal });
          return { status: res.statusCode, models: await modelIds(res), headers: res.headers };
        },
      },
      connectExecutor: (row, cb) => executorConnection(id => instances.get(id), row, cb),
      backendKey(id, port) {
        if (instances.get(id)?.phase !== 'running' || instances.get(id).port !== port) throw new Error('Account instance not managed');
        return backendKey(id);
      },
      authorizeKey(key, path) {
        if (key.startsWith('launch.') || key.startsWith('launchcheck.')) return launch.authorize(key, path, now());
        const probe = probes.get(key);
        if (probe?.path === path) return probe.id;
        return benchmark?.authorize(key, path) ?? lookupProbe(root, key, path, now(),
          (id, guard) => typeof guard === 'string' && guard === routingIdentity(root, id)) ?? keys.authorize(key);
      },
      poolAuthorize(key) {
        return !residentFixed && poolKeys.authorize(key) === 'pool';
      },
      now, health, persistBindings: true, quotaForecast: forecast,
      quotaHint: (row, view) => quotaHeadroom(currentUsage(row.id, undefined, view), now()),
      poolAvailable(row) {
        if (instances.get(row.id)?.phase !== 'running' || workspaceIssue(join(root,'accounts',row.id))) return false;
        const { quality, qualityError } = qualityStatus(row.id);
        return !qualityError && !qualityRestricted(row.id, quality);
      },
      allowFailover: () => residentPool || failover,
      onFailover: info => event('failover', info),
      onResult: observeResult,
      onRequest: row => {
        if (row.success === true && row.account) {
          const count = (generations.get(row.account)?.count ?? 0) + 1;
          generations.set(row.account, { count, duration:row.durationMs });
        }
        return getHistory().record(row);
      },
    });
    server.prependListener('request', (req, res) => {
      if (req.method !== 'GET' || !['/v1/models', '/v1/models/catalog/codex'].includes(req.url) || req.headers.origin !== undefined || !req.headers.authorization?.startsWith('Bearer launchcheck.') ||
          req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== `127.0.0.1:${req.socket.localPort}`) return;
      const id = launch.authorize(req.headers.authorization.slice(7), '/v1/models', now());
      if (!id || id !== req.headers['x-uma-launch-id']) return;
      const proof = launch.proof(id, req.headers['x-uma-challenge']);
      if (proof) res.setHeader('x-uma-proof', proof);
    });
    try { await listen(server, gatewayPort); }
    catch { throw new AdminError(409, 'gateway_unavailable', '网关端口不可用。'); }
    if (residentPool) {
      try {
        statusServer = await servePoolStatus(root, routingStatus);
        recoveryServer = await serveRecovery(root, server.recoverModel);
      }
      catch {
        console.warn('号池正在运行，管理台状态同步不可用。请检查私有目录和路径长度。');
      }
    }
    proxy = server;
    if (benchmarkEnabled === true && !residentFixed && !lifecycle.closing && !lifecycle.draining) {
      benchmark = startBenchmark({ root, accounts, now, manager, health, port: server.address().port,
        busy: id => lifecycle.closing || lifecycle.draining || busy(id) || loginActive(id), schedule: scheduleBenchmark, event });
    }
  }

  async function stopGateway() {
    await benchmark?.close();
    benchmark = undefined;
    if (recoveryServer) {
      await new Promise(resolve => recoveryServer.close(resolve));
      recoveryServer = undefined;
    }
    if (statusServer) {
      await new Promise(resolve => statusServer.close(resolve));
      statusServer = undefined;
    }
    if (proxy) {
      await closeServer(proxy);
      await proxy.probesStopped;
    }
    proxy = undefined;
  }

  // The resident LoginAgent owns the gateway port; only trust a listener that still demands a Key.
  async function probeGateway() {
    try {
      const response = await loopbackRequest(gatewayPort, '/v1/models', { timeout: 500 });
      response.destroy();
      return response.statusCode === 401 || response.statusCode === 403;
    } catch { return false; }
  }
  function setFailover(enabled) {
    if (residentPool || residentFixed || !proxy?.listening) {
      throw new AdminError(409, 'failover_not_controlled', '仅可修改由本管理台启动并运行中的号池网关。');
    }
    failover = enabled;
    event('set-failover', { enabled });
    return { enabled };
  }
  return { startGateway, stopGateway, probeGateway, setFailover, routingStatus, forecast, qualityStatus,
    qualityRestricted, get proxy() { return proxy; } };
}
