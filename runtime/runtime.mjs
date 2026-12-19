import { readAccounts, validId } from '../pool/account-catalog.mjs';
import { readBackendKey } from '../pool/gateway.mjs';
import { createHealth } from '../pool/health.mjs';
import { createHistory } from '../pool/history.mjs';
import { quotaAvailability } from '../pool/quota-availability.mjs';
import { launchKeys } from './codex-launch-keys.mjs';
import { AdminError } from './error.mjs';
import { createGatewayRuntime } from './gateway-runtime.mjs';
import { createInstanceManager } from './instance-manager.mjs';
import { keyStore } from './keys.mjs';
import { bridge, canonicalRoot, defaultRoot, exited } from './local-io.mjs';
import { createMetrics } from './metrics.mjs';
import { createQuotaReader } from './quota-reader.mjs';
import { fetchQuota } from './usage.mjs';

// Shared by the resident and the console. No HTTP administration or login jobs.
export function createRuntime({
  root = defaultRoot, gatewayPort = 18316, now = Date.now,
  accounts = () => readAccounts(root), backendKey = id => readBackendKey(root, id),
  checkAuthorized = (id, signal) => exited(bridge(root, id, 'check-authorized', signal)),
  startChild = (id, command = 'serve') => bridge(root, id, command),
  readQuota = fetchQuota, onUnexpectedExit = () => {}, residentPool = false, residentFixed = false,
  loginActive = () => false, busy = () => false, recoverySchedule, scheduleBenchmark,
  benchmarkEnabled = process.env.UMA_TEAM_BENCHMARK === '1',
} = {}) {
  root = canonicalRoot(root);
  readAccounts(root); // Verify root permissions even when a filtered catalog is injected.
  const keys = keyStore(root, { beforeCreate(id) {
    if (!accounts().some(row => row.id === id)) throw new AdminError(409, 'account_changed', '账号已变化，请刷新后重试。');
  } });
  const launch = launchKeys(root, validId);
  const poolKeys = keyStore(root, { pool: true });
  let history;
  const getHistory = () => history ??= createHistory(root);
  const probes = new Map(), generations = new Map();
  const lifecycle = { closing: false, draining: false };
  const metrics = createMetrics(now);
  const { event } = metrics;
  const health = createHealth({ root, now });
  const availability = quotaAvailability(root);
  const quotaReader = createQuotaReader({ root, checkAuthorized, readQuota, now, event, getHistory, generations, availability });
  const manager = createInstanceManager({ accounts, backendKey, checkAuthorized, startChild, onUnexpectedExit,
    residentPool, lifecycle, event, loginActive });
  const controller = createGatewayRuntime({ root, gatewayPort, accounts, backendKey, residentPool, residentFixed,
    now, lifecycle, loginActive, keys, launch, poolKeys, probes, health, generations, getHistory, quotaReader,
    manager, metrics, checkAuthorized, recoverySchedule, busy, benchmarkEnabled, scheduleBenchmark });

  function currentResetTarget(row) {
    if (lifecycle.closing || lifecycle.draining || !controller.proxy?.listening || busy(row.id) || loginActive(row.id)) return false;
    const held = manager.instances.get(row.id);
    const live = accounts().find(candidate => candidate.id === row.id);
    return held?.phase === 'running' && held.port === row.port && live?.enabled && live.port === row.port &&
      live.environment && live.environment.proxyPort === row.environment.proxyPort &&
      live.environment.locale === row.environment.locale && live.environment.timezone === row.environment.timezone;
  }
  function refreshResetQuotas() {
    if (residentPool && !lifecycle.closing && !lifecycle.draining && controller.proxy?.listening) {
      quotaReader.refreshResetQuotas(accounts(), currentResetTarget);
    }
  }
  const drain = () => { lifecycle.draining = true; quotaReader.stop(); };
  const beginClose = () => { lifecycle.closing = true; drain(); };
  let closed;
  function close() {
    beginClose();
    return closed ??= (async () => {
      try {
        await controller.stopGateway();
        await Promise.all([...manager.instances.keys()].map(manager.stop));
      } finally {
        const outcome = await history?.close().catch(() => ({ incomplete: true }));
        if (outcome?.incomplete) event('history-close-failed');
      }
    })();
  }
  return { root, gatewayPort, accounts, backendKey, checkAuthorized, residentPool, residentFixed, now,
    lifecycle, metrics, health, manager, controller, quotaReader, keys, launch, poolKeys, probes,
    getHistory, generations, availability, refreshResetQuotas, drain, beginClose, close };
}
