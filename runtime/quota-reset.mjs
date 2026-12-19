import { routingIdentity } from '../pool/account-identity.mjs';

const maxReads = 2;

// Reconciliation never waits for the network. Retry reservations survive a
// restart and put the least recently attempted accounts first on the next pass.
export function createResetRefresh({ root, availability, now, busy, start, event }) {
  let active = 0;
  return function refreshResetQuotas(rows, isCurrent) {
    if (active >= maxReads || !rows.length) {
      return;
    }
    const time = now();
    try {
      const due = availability.dueResets(time);
      const accounts = new Map(rows.map(row => [row.id, row]));
      due.sort((a, b) => (a.resetRetryAt ?? a.at) - (b.resetRetryAt ?? b.at));
      for (const { account, owner } of due) {
        if (active >= maxReads) {
          break;
        }
        const source = accounts.get(account);
        if (!source?.enabled || !source.environment || busy(account)) {
          continue;
        }
        const row = { ...source, environment: { ...source.environment } };
        if (!isCurrent(row) || routingIdentity(root, account) !== owner) {
          continue;
        }
        const retryAt = availability.reserveReset(account, owner, time);
        if (retryAt === undefined) {
          continue;
        }
        active++;
        start(row, time, { owner, retryAt, isCurrent }).finally(() => { active--; });
      }
    } catch {
      event('quota-reset-scheduling-failed');
    }
  };
}
