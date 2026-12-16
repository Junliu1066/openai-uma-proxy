import { join } from 'node:path';
import { umaStatus } from '../compat/uma-status.mjs';
import { catalogRevision, validId } from '../pool/account-catalog.mjs';
import { routingIdentity } from '../pool/account-identity.mjs';
import { readCredential } from '../pool/credential-reader.mjs';
import { accountStatus, blocksDomain } from '../pool/fault-policy.mjs';
import { readGroups } from '../pool/groups-catalog.mjs';
import { readTags } from '../pool/tags-catalog.mjs';
import { workspaceIssue } from '../pool/workspace-identity.mjs';
import { AdminError } from '../runtime/error.mjs';
import { defaultRoot } from '../runtime/local-io.mjs';
import { emptyStats } from '../runtime/metrics.mjs';
import { readPoolStatus } from '../runtime/pool-status.mjs';
import { visibleQuality } from '../runtime/quality.mjs';
import { loginView } from './authorization.mjs';
import { usageScope } from './usage-scope.mjs';

function catalogs(root) {
  const errors = {};
  let groups = [], tags = [];
  try { groups = readGroups(root); }
  catch { errors.groups = '分组清单不可读，请检查权限和文件内容。修复前不能修改分组。'; }
  try { tags = readTags(root); }
  catch { errors.tags = '标签规则不可读，号池调度暂停。请检查权限和文件内容。'; }
  return { groups, tags, ...(Object.keys(errors).length && { catalogErrors: errors }) };
}
function recoveryLimits(routing, external) {
  const limits = new Map();
  if (Array.isArray(routing?.recoveryLimits)) {
    for (const { id, message, until } of routing.recoveryLimits) limits.set(id, { message, until });
  } else if (external && routing) {
    for (const f of routing.faults) if (f.model || f.reason === 'auth' || f.reason === 'connection') {
      limits.set(f.id, { message: '请更新常驻网关后重新核实复测条件', until: null });
    }
  }
  return limits;
}
function domainWarning(limits) {
  if (!limits.length) return;
  const ids = [...new Set(limits.map(f => f.id))];
  return { accounts: ids, message: `账号 ${ids.join('、')} 仍有未核实的上游限制，号池受限。请先核实原账号的恢复状态。` };
}

export function createStateReader({ runtime, desktopStatus, logins, removalToken, removing }) {
  const { root, accounts, manager, controller, gatewayPort, checkAuthorized, now, keys, poolKeys,
    getHistory, residentPool, residentFixed, availability, quotaReader } = runtime;
  const { instances, externals, refreshExternals } = manager;
  const { statistics, events } = runtime.metrics;
  const { probeGateway, routingStatus, qualityStatus, qualityRestricted, forecast } = controller;

  async function authorize(row) {
    const workspaceError = workspaceIssue(join(root, 'accounts', row.id));
    const owner = routingIdentity(root, row.id);
    try { return { workspaceError, owner, authorized: !workspaceError && await checkAuthorized(row.id) }; }
    catch { return { workspaceError, owner, authorized: false }; }
  }
  async function state() {
    const revision = catalogRevision(root);
    const rows = accounts();
    const verified = [];
    // Finish bounded asynchronous work first, then assemble the entire page
    // synchronously from one quota snapshot. Never mix an earlier principal.
    for (let i = 0; i < rows.length; i += 8) verified.push(...await Promise.all(rows.slice(i, i + 8).map(authorize)));
    const externalGateway = !controller.proxy?.listening && await probeGateway();
    const routing = externalGateway ? await readPoolStatus(root) : routingStatus();
    if (externalGateway && routing) {
      externals.clear();
      for (const id of routing.running) externals.add(id);
    } else await refreshExternals(rows);
    if (revision !== catalogRevision(root)) throw new AdminError(409, 'catalog_changed', '账号已变化，请刷新重试。');
    const metadata = catalogs(root), time = now();
    const recovery = recoveryLimits(routing, externalGateway);
    const domain = routing?.faults.filter(blocksDomain) ?? [];
    let view;
    try { view = availability.view(); } catch { view = null; }
    const result = rows.map((row, i) => {
      const { id, enabled, port } = row;
      const check = verified[i];
      const authorized = check.authorized && check.owner === routingIdentity(root, id);
      const owner = authorized ? check.owner : null;
      const external = externals.has(id);
      const instance = instances.get(id)?.phase ?? (external ? 'running' : 'stopped');
      const entry = owner && view ? quotaReader.currentUsage(id, owner, view) : null;
      if (externalGateway && external && owner && enabled && view) forecast(row, view);
      const faults = (routing?.faults ?? []).filter(f => f.id === id).map(({ owner, ...fault }) => fault);
      const recoveryLimit = recovery.get(id);
      const { quality: status, qualityError } = qualityStatus(id);
      const visible = owner && (status?.owner || status?.until > time) ? visibleQuality(root, id, owner, status) : {};
      const { state, cooldownUntil } = accountStatus({
        authorized, running: enabled && instance === 'running',
        readable: routing?.storageOK === true && Boolean(view) && !metadata.catalogErrors?.tags,
        exhausted: view?.blocked.get(id)?.get(owner),
        restricted: qualityRestricted(id, status) || domain.some(f => f.id !== id),
        qualityError, faults, now: time,
      });
      let email;
      if (authorized) try { email = readCredential(root, id).email; } catch { /* Optional local field. */ }
      return { id, port, removalToken: removalToken(row, rows, revision), removing: removing.get(id),
        enabled, authorized, instance, external, state, faults, ...visible,
        ...(check.workspaceError && { workspaceError: check.workspaceError }), ...(email && { email }),
        ...(recoveryLimit && { recoveryLimit }), ...(qualityError && { qualityError }),
        stats: { ...(statistics.get(id) ?? emptyStats()), cooldownUntil },
        usage: entry ? { ...entry.value, email: entry.value.email ?? email ?? null } : null,
        ...(owner && { usageScope: usageScope(owner) }), ...(entry && { usageAt: entry.at, usageVersion: entry.version }) };
    });
    const poolVersion = poolKeys.version('pool');
    return {
      ...metadata, accounts: result, ...(domain.length && { domainLimit: domainWarning(domain) }),
      desktopLaunches: rows.flatMap(desktopStatus),
      gateway: { running: Boolean(controller.proxy?.listening) || externalGateway,
        port: controller.proxy?.address()?.port ?? gatewayPort, external: externalGateway },
      events: [...events, ...(root === defaultRoot ? umaStatus() : [])], keys: keys.metadata(rows.map(row => row.id)),
      logins: Array.from(logins.values(), loginView), poolKey: { exists: poolVersion !== null },
      keyVersions: { accounts: Object.fromEntries(rows.map(({ id }) => [id, keys.version(id)])), pool: poolVersion },
      benchmarkEnabled: routing?.benchmarkEnabled === true,
      failover: typeof routing?.failover === 'boolean' ? routing.failover : null,
      failoverWritable: Boolean(controller.proxy?.listening && !residentPool && !residentFixed),
    };
  }
  return {
    state, removalProgress: () => Object.fromEntries(removing),
    async quotaCycles(id) {
      if (!validId(id)) throw new AdminError(400, 'invalid_account', '账号格式无效。');
      if (!accounts().some(row => row.id === id)) throw new AdminError(404, 'account_not_found', '账号未登记。');
      const owner = routingIdentity(root, id);
      if (!owner) return { cycles: [] };
      try {
        const result = await getHistory().quotaCycles(id, owner);
        return owner === routingIdentity(root, id) ? result : { cycles: [] };
      } catch { throw new AdminError(503, 'history_unavailable', '无法读取本地额度周期。'); }
    },
    async dashboard(filters) {
      try { return await getHistory().query(filters); }
      catch { throw new AdminError(503, 'history_unavailable', '无法读取本地调用历史。请检查 Node.js 的 SQLite 支持和状态目录权限，再刷新。'); }
    },
  };
}
