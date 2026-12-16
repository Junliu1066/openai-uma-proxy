import { createRuntime } from './runtime.mjs';
import { validId } from '../pool/account-catalog.mjs';

// This port deliberately excludes all credential, desktop and account mutations.
export function createResidentService(options) {
  const runtime = createRuntime(options);
  const { manager, controller, accounts, lifecycle } = runtime;
  let pending = Promise.resolve(), closing;
  async function perform({ action, ids }) {
    if (lifecycle.closing) throw new Error('常驻网关正在停止。');
    if (action === 'gateway-start' && ids?.length === 0) return controller.startGateway();
    if (!Array.isArray(ids) || ids.length !== 1 || !validId(ids[0])) throw new Error('无效的常驻操作。');
    const [id] = ids;
    if (action === 'stop') return manager.stop(id);
    if (action !== 'start') throw new Error('不支持该常驻操作。');
    const row = accounts().find(item => item.id === id);
    if (!row) throw new Error('账号未登记。');
    return manager.start(row);
  }
  return {
    address: () => controller.proxy?.address(),
    refreshResetQuotas: runtime.refreshResetQuotas,
    action(input) {
      const next = pending.then(() => perform(input));
      pending = next.catch(() => {});
      return next;
    },
    close() {
      runtime.beginClose();
      return closing ??= pending.then(runtime.close);
    },
  };
}
