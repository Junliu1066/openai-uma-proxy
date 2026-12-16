import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validId, readAccounts } from '../pool/account-catalog.mjs';
import { createResidentService } from '../runtime/resident.mjs';

const usage = '用法：node admin/resident.mjs <已入池账号别名> | --pool';

async function startPoolResident(createService, accounts, reconcileIntervalMs) {
  const owned = new Map();
  const service = createService({ residentPool: true, accounts, onUnexpectedExit: id => owned.delete(id) });
  let timer, pending, closing;
  let closed = false;

  async function reconcile() {
    let wanted;
    try {
      wanted = new Map(accounts().filter(row => row.enabled).map(row => [row.id, row.port]));
    } catch {
      // A temporarily unavailable catalog is not an empty catalog.
      return;
    }
    for (const [id, port] of owned) {
      if (closed) return;
      if (wanted.has(id) && wanted.get(id) === port) continue;
      try {
        await service.action({ action: 'stop', ids: [id] });
        owned.delete(id);
      } catch { /* Retry next pass; don't start a second instance for this ID. */ }
    }
    for (const [id, port] of wanted) {
      if (closed) return;
      if (owned.has(id)) continue;
      owned.set(id, port);
      try {
        await service.action({ action: 'start', ids: [id] });
      } catch {
        owned.delete(id);
        // Unauthorized accounts, port conflicts and failed children don't stop the gateway.
      }
    }
    if (!closed) {
      try {
        await service.refreshResetQuotas?.();
      } catch {
        // A catalog race must not stop inventory reconciliation or the next pass.
        console.warn('本轮未能核对额度重置，下一轮将重新检查。');
      }
    }
  }

  function pass() {
    pending = reconcile().finally(() => {
      if (!closed) timer = setTimeout(pass, reconcileIntervalMs).unref();
    });
  }

  try {
    await service.action({ action: 'gateway-start', ids: [] });
  } catch (error) {
    await service.close();
    throw error;
  }
  pass();
  return {
    ...service,
    close() {
      closed = true;
      clearTimeout(timer);
      closing ??= Promise.all([service.close(), pending]).then(() => {});
      return closing;
    },
  };
}

export async function startResident(id, {
  createService = createResidentService, accounts = readAccounts, onFailure = () => {}, reconcileIntervalMs = 10_000,
} = {}) {
  if (id === '--pool') return startPoolResident(createService, accounts, reconcileIntervalMs);
  if (!validId(id)) throw new Error(usage);
  const service = createService({
    residentFixed: true, accounts: () => accounts().filter(row => row.id === id), onUnexpectedExit: onFailure,
  });
  try {
    // Never listen until the selected account is ready. No management surface or pool key.
    await service.action({ action: 'start', ids: [id] });
    await service.action({ action: 'gateway-start', ids: [] });
    return service;
  } catch (error) {
    await service.close();
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let service, pending, stopping;
  function stop(code) {
    process.exitCode = Math.max(process.exitCode ?? 0, code);
    stopping ??= (async () => { await pending?.catch(() => {}); await service?.close(); })().catch(() => { process.exitCode = 1; });
    return stopping;
  }
  process.once('SIGINT', () => void stop(0));
  process.once('SIGTERM', () => void stop(0));
  try {
    if (process.argv.length !== 3) throw new Error(usage);
    pending = startResident(process.argv[2], { onFailure: () => void stop(1) });
    service = await pending;
    if (!stopping) console.log('常驻网关已监听 http://127.0.0.1:18316/v1');
  } catch (error) {
    console.error(`常驻网关未启动：${error.code ?? 'account_unavailable'}`);
    await stop(1);
  }
}
