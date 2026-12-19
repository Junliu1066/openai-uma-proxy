import { createHealth, validateHealthRows } from './health.mjs';
import { healthStore } from './health-store.mjs';
import { isLimit } from './fault-policy.mjs';
import { prospectiveOwner, ReauthorizationError, routingIdentity } from './account-identity.mjs';

// The presentation view hides some quota rows only while their owner can be
// verified. A destructive operation must check the durable ledger, not that view.
function assertCanDetach(root, id, nextOwner) {
  let limits;
  try {
    const store = healthStore(root);
    // A verified return to the original owner can restore the missing recovery
    // path. It does not retire its restriction or make the account available.
    const readLimits = () => validateHealthRows(store.read({ create: false }))
      .filter(f => f.id === id && isLimit(f) && !(nextOwner && f.owner === nextOwner));
    limits = readLimits();
    if (limits.length && limits.every(f => f.reason === 'quota' && !f.shared && f.owner && !f.pendingPid && !f.trial && f.count === 1)) {
      if (!createHealth({ root }).settleConfirmedQuota(id)) throw Error('quota settlement failed');
      limits = readLimits();
    }
  } catch {
    throw Object.assign(new Error('无法核实路由健康记录，请先检查健康状态。'), { code: 'health_unavailable' });
  }
  if (limits.length) {
    throw Object.assign(new Error('原账号仍有限流或额度限制。请先在原工作区核实恢复，再切换工作区或删除。'), { code: 'unresolved_limit' });
  }
}

export function assertRemovable(root, id) {
  assertCanDetach(root, id, null);
}

export function assertIdentityTransition(root, id, record, target = record.account_id) {
  const nextOwner = prospectiveOwner(root, id, record.access_token, target);
  if (nextOwner && nextOwner === routingIdentity(root, id)) return;
  try { assertCanDetach(root, id, nextOwner); }
  catch (error) { throw Object.assign(new ReauthorizationError(error.message), { code: error.code }); }
}
