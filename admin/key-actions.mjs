import { validId } from '../pool/account-catalog.mjs';
import { AdminError } from '../runtime/error.mjs';

const keyActions = new Set(['key-create', 'key-revoke', 'key-view']);
const conflict = () => new AdminError(409, 'key_changed', '此密钥已变化，请刷新后核对。');

// Capture the version before joining the command queue, including for legacy
// clients that never sent a version. The store compares again under its lock.
export function prepareKeyAction(input, runtime) {
  if (!keyActions.has(input?.action)) return;
  const { action, ids = [] } = input;
  if (!Array.isArray(ids) || ids.length > 1 || !ids.every(validId) ||
      Object.keys(input).some(k => !['action', 'ids', 'expectedVersion'].includes(k))) {
    throw new AdminError(400, 'single_key_required', '请只选择一个账号或统一号池密钥。');
  }
  const id = ids[0] ?? 'pool';
  function checkAccount() {
    if (ids.length && !runtime.accounts().some(row => row.id === id)) {
      throw new AdminError(404, 'account_not_found', '选中的账号未登记。');
    }
  }
  checkAccount();
  const store = ids.length ? runtime.keys : runtime.poolKeys;
  const expected = Object.hasOwn(input, 'expectedVersion') ? input.expectedVersion : store.version(id);
  if (expected !== null && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected))) {
    throw new AdminError(400, 'invalid_key_version', '密钥版本无效，请刷新后重试。');
  }
  return () => {
    checkAccount();
    try {
      if (action === 'key-create') return { keys: [store.create(id, expected)] };
      if (action === 'key-revoke') {
        store.revoke(id, expected);
        return { ids };
      }
      if (store.version(id) !== expected) throw conflict();
      const key = store.reveal(id);
      if (store.version(id) !== expected) throw conflict();
      return { key };
    } catch (error) {
      if (error.code === 'key_changed') throw conflict();
      if (error.code === 'key_busy') throw new AdminError(409, 'key_busy', '密钥或账号正在更新，请稍后重新核对。');
      throw error;
    }
  };
}
