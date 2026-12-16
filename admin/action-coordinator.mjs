import { validId } from '../pool/account-catalog.mjs';
import { routingIdentity } from '../pool/account-identity.mjs';
import { AdminError } from '../runtime/error.mjs';
import { actions } from './actions.mjs';
import { activeLogin } from './authorization.mjs';
import { prepareKeyAction } from './key-actions.mjs';

const readActions = new Set(['quality-test', 'recover-model', 'usage', 'models', 'test', 'responses-test']);
const gatewayReads = new Set(['quality-test', 'recover-model', 'responses-test']);
const identityWrites = new Set(['onboard', 'authorize', 'login', 'reauthorize', 'workspace-switch', 'remove']);
const logged = new Set(['add', 'enable', 'disable', 'login', 'key-create', 'key-revoke', 'gateway-start', 'gateway-stop']);
const stopping = () => new AdminError(503, 'admin_stopping', '管理服务正在停止。');

// One reservation table for all single and bulk operations. A quota read can
// follow another diagnostic, never run over it or hand out its batch response.
export function createCoordinator({ runtime, logins, authorization, desktop, perform }) {
  const { root, lifecycle, metrics: { event } } = runtime;
  const reads = new Map(), writes = new Set();
  let renewalQueued = false, identityChanges = 0, pending = Promise.resolve();
  const conflict = ids => [...writes].some(other => !other.length || ids.some(id => other.includes(id)));

  async function execute(input, keyOperation) {
    const { action, ids = [] } = input ?? {};
    try {
      const details = keyOperation ? keyOperation() : await perform(input);
      if (logged.has(action)) {
        if (!ids.length) event(action, { outcome: 'ok' });
        for (const id of ids) event(action, { id, outcome: 'ok' });
      }
      return details;
    } catch (error) {
      if (keyOperation || actions.has(action)) event(action, { outcome: 'failed' });
      throw error;
    }
  }
  function reserveRead(ids, read, predecessor) {
    if (predecessor?.usesGateway) {
      const releaseGateway = () => { read.usesGateway = false; };
      predecessor.done.then(releaseGateway, releaseGateway);
    }
    for (const id of ids) reads.set(id, read);
    const release = () => { for (const id of ids) if (reads.get(id) === read) reads.delete(id); };
    read.done.then(release, release);
  }
  function action(input) {
    const name = input?.action;
    if (!lifecycle.closing && name === 'cancel-reauthorize') return authorization.cancelReauthorization(input);
    if (!lifecycle.closing && ['login-default', 'login-private', 'login-incognito', 'login-callback'].includes(name)) {
      return authorization.continueLogin(input);
    }
    if (lifecycle.draining || lifecycle.closing) throw stopping();
    const ids = ['codex-desktop', 'workspace-list', 'workspace-switch'].includes(name)
      ? [input.id] : Array.isArray(input?.ids) && input.ids.length <= 100 ? input.ids.filter(validId) : [];
    const accountRead = (readActions.has(name) && ids.length > 0) ||
      (name === 'workspace-list' && !input.account && validId(input.id));
    const singleUsage = name === 'usage' && ids.length === 1 && input.ids.length === 1 &&
      Object.keys(input).every(key => key === 'action' || key === 'ids');
    const existing = singleUsage && reads.get(ids[0]);
    const owner = singleUsage ? routingIdentity(root, ids[0]) : null;
    if (existing?.singleUsage && owner && existing.owner === owner) return existing.done;
    const queued = existing && !existing.singleUsage && owner;
    if ((!queued && ids.some(id => reads.has(id))) ||
        (['gateway-start', 'gateway-stop'].includes(name) && [...reads.values()].some(r => r.usesGateway))) {
      throw new AdminError(409, 'testing', '相关账号操作尚未完成，请稍后重试。');
    }
    if (name === 'codex-desktop') return desktop.startDesktop(input);
    const changesIdentity = identityWrites.has(name);
    const affectsDesktop = ['workspace-switch', 'remove'].includes(name) ? ids[0] === desktop.preparing?.view.id : changesIdentity;
    if (affectsDesktop && desktop.preparing) return Promise.reject(desktop.desktopBusy());
    const renew = name === 'reauthorize';
    if (renew && (renewalQueued || Array.from(logins.values()).some(activeLogin))) {
      return Promise.reject(new AdminError(409, 'login_in_progress', '已有授权请求，请等待本次授权结束。'));
    }
    const keyOperation = prepareKeyAction(input, runtime);
    // Revocations and tag moves are synchronous under their own store locks.
    // They can pass an unrelated removal; same-account and global writes stay ordered.
    if (((name === 'tag-move' && ids.length) || name === 'key-revoke') && !conflict(ids)) {
      return execute(input, keyOperation);
    }
    if (renew) renewalQueued = true;
    if (changesIdentity) identityChanges++;
    if (!accountRead) writes.add(ids);
    const ready = queued ? Promise.allSettled([pending, existing.done]) : pending;
    const next = ready.then(async () => {
      try {
        if (queued && (lifecycle.closing || lifecycle.draining)) throw stopping();
        if (singleUsage && owner !== routingIdentity(root, ids[0])) {
          throw new AdminError(409, 'identity_changed', '账号身份已变化，请刷新后重试。');
        }
        return await execute(input, keyOperation);
      } finally {
        writes.delete(ids);
        if (renew) renewalQueued = false;
        if (changesIdentity) identityChanges--;
      }
    });
    if (accountRead) reserveRead(ids, { done: next, singleUsage, owner,
      usesGateway: existing?.usesGateway || gatewayReads.has(name) }, existing);
    else pending = next.catch(() => {});
    return next;
  }
  return {
    action, hasIdentityChange: () => identityChanges > 0,
    busy: id => reads.has(id) || conflict([id]),
    async drain() {
      await pending;
      await Promise.allSettled([...reads.values()].map(read => read.done));
    },
  };
}
