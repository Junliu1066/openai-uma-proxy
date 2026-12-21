import { bridgeEnv, readAccounts } from '../pool/account-catalog.mjs';
import { deleteLocalAccount, disableForRemoval } from '../pool/account-removal.mjs';
import { noExitSlotsMessage } from '../pool/accounts.mjs';
import { readBackendKey } from '../pool/gateway.mjs';
import { AdminError } from '../runtime/error.mjs';
import { accountsCli, bridge, canonicalRoot, defaultRoot, exited, localScript, portFree } from '../runtime/local-io.mjs';
import { createRuntime } from '../runtime/runtime.mjs';
import { openAccountBrowser } from './account-browser.mjs';
import { createCoordinator } from './action-coordinator.mjs';
import { createActions } from './actions.mjs';
import { activeLogin, createAuthorization } from './authorization.mjs';
import { launchCodex } from './codex-launch.mjs';
import { openDefaultPrivate, openWindowsDefault } from './default-private.mjs';
import { createDesktopService } from './desktop-service.mjs';
import { createDiagnostics } from './diagnostics.mjs';
import { createRemoval } from './removal.mjs';
import { createStateReader } from './state-reader.mjs';
import { fetchQuota } from '../runtime/usage.mjs';
import { workspaceChoice } from './workspaces.mjs';
import { execFile, spawn } from 'node:child_process';

export { AdminError } from '../runtime/error.mjs';

function runAccountChange(root, action, ids, revision) {
  const env = bridgeEnv();
  if (revision) env.UMA_EXPECTED_CATALOG_REVISION = revision;
  else delete env.UMA_EXPECTED_CATALOG_REVISION;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [accountsCli, '--root', root, action, ...ids], { env, maxBuffer: 16 * 1024 }, (error, _stdout, stderr) => {
      if (action === 'add' && error?.code === 2) {
        reject(new AdminError(409, 'account_change_failed', stderr.trim()));
        return;
      }
      if (action === 'add' && error?.code === 1 && stderr.trim() === noExitSlotsMessage) {
        reject(new AdminError(409, 'account_change_failed', '独立出口槽已用完。请补充一个可用的独立出口后再接入账号。'));
        return;
      }
      resolve(!error);
    });
  });
}

export function createAdminService({
  root = defaultRoot, gatewayPort = 18316,
  accounts = () => readAccounts(root),
  backendKey = id => readBackendKey(root, id),
  checkAuthorized = (id, signal) => exited(bridge(root, id, 'check-authorized', signal)),
  startChild = (id, command = 'serve') => bridge(root, id, command),
  startLogin = id => process.platform === 'win32' ? bridge(root,id,'login-manual')
    : spawn(process.execPath, [accountsCli, '--root', root, 'login', id], { stdio: ['pipe', 'pipe', 'pipe'] }),
  startReauthorization = id => process.platform === 'win32' ? bridge(root,id,'reauthorize')
    : spawn('/bin/bash', [localScript, '--pool-account', root, id, 'reauthorize'], {
    stdio: ['pipe', 'pipe', 'pipe'], env: bridgeEnv(),
  }),
  verifyWorkspace = workspaceChoice,
  accountPortFree = portFree,
  openBrowser = openAccountBrowser,
  openIncognito = openDefaultPrivate,
  openDefaultBrowser = url => process.platform === 'win32'
    ? openWindowsDefault(url)
    : exited(spawn('/usr/bin/open', [url], { stdio: 'ignore' })),
  now = Date.now,
  readQuota = fetchQuota,
  openCodex = launchCodex,
  desktopLauncher,
  desktopTimeoutMs = 12 * 60_000,
  residentPool = false,
  residentFixed = false,
  recoverySchedule, scheduleBenchmark, benchmarkEnabled,
  onUnexpectedExit = () => {},
  disableAccount = disableForRemoval,
  purgeAccount = deleteLocalAccount,
  changeAccounts = (action, ids, revision) => runAccountChange(root, action, ids, revision),
} = {}) {
  root = canonicalRoot(root);
  const logins = new Map(), desktopLaunches = new Map(), removalTokens = new Map();
  const cancelQuality = new AbortController();
  const runtime = createRuntime({ root, gatewayPort, accounts, backendKey, checkAuthorized, startChild, readQuota,
    now, residentPool, residentFixed, onUnexpectedExit, recoverySchedule, scheduleBenchmark, benchmarkEnabled,
    busy: id => coordinator.busy(id),
    loginActive: id => activeLogin(logins.get(id) ?? {}) });
  const { manager, controller, quotaReader, lifecycle, health, generations, launch, probes } = runtime;
  const { instances, externals, stop } = manager;
  const { event, statistics } = runtime.metrics;
  const authorization = createAuthorization({ root, accounts, checkAuthorized, instances, logins, event, lifecycle,
    startLogin, startReauthorization, accountPortFree, openIncognito, openBrowser, openDefaultBrowser,
    verifyWorkspace, changeAccounts, quotaReader, removalTokens });
  const removal = createRemoval({ root, accountPortFree, disableAccount, purgeAccount, logins,
    stopLogin: authorization.stopLogin, instances, stop, removalTokens, desktopLaunches, statistics,
    quotaReader, generations, externals });
  const desktop = createDesktopService({ root, accounts, logins, desktopLaunches, checkAuthorized, event,
    desktopLauncher, desktopTimeoutMs, gatewayPort, controller, launch, now, lifecycle, openCodex,
    hasIdentityChange: () => coordinator.hasIdentityChange() });
  const diagnostics = createDiagnostics({ root, checkAuthorized, gatewayPort, controller, manager, probes,
    now, event, backendKey, logins, health, cancelQuality, accounts,
    currentUsage: quotaReader.currentUsage, availability: runtime.availability });
  const perform = createActions({ runtime, desktop, onboard: authorization.onboard, removeAccount: removal.removeAccount,
    diagnostics, changeAccounts, verifyWorkspace, desktopLaunches, logins });
  const coordinator = createCoordinator({ runtime, logins, authorization, desktop, perform });
  const state = createStateReader({ runtime, desktopStatus: desktop.desktopStatus, logins,
    removalToken: removal.removalToken, removing: removal.removing });
  let closed;
  return {
    ...state, action: coordinator.action, refreshResetQuotas: runtime.refreshResetQuotas,
    async finishLogins() {
      runtime.drain();
      cancelQuality.abort();
      await coordinator.drain();
      await authorization.wait();
    },
    close() {
      return closed ??= (async () => {
        runtime.beginClose();
        cancelQuality.abort();
        authorization.cancelAll();
        await desktop.close();
        await coordinator.drain();
        await Promise.all([runtime.close(), authorization.wait()]);
      })();
    },
  };
}
