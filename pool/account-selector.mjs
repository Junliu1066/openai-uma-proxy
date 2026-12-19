import { validId } from './account-catalog.mjs';

export const validPort = port => Number.isInteger(port) && port >= 18400 && port <= 19499;

// Every pass takes a fresh snapshot; neither the ranking nor transport hints
// grant permission to send. Reservation remains the last check per candidate.
export function createAccountSelector({ accounts, poolAvailable, policy, tags, availability, headroom,
  quotaForecast, identity, backendKey, waiting, reserve, allowFailover, transport, getActive }) {
  return function nextPoolAccount({ excluded, preferred, model, generate, pinned, hasTask, trial, expected, tryTransient, avoidBroken }) {
    const rules = tags.snapshot();
    const ordered = accounts().filter(row =>
      !excluded?.has(row.id) && (!trial || trial.has(row.id)) && validId(row.id) && row.enabled &&
      validPort(row.port) && policy.permits(row.id, 'pool') && poolAvailable(row) && rules.allows(row.id));
    // One coherent view for ranking the whole pool. Do not parse every
    // account's quota file twice for each candidate in a large directory.
    const view = generate && availability ? availability.view() : undefined;
    const hints = new Map(ordered.map(row => [row.id, headroom(row, view) ?? -1]));
    const forecasts = new Map(ordered.map(row => [row.id, quotaForecast(row, view)]));
    const activeAccount = getActive();
    const current = preferred || activeAccount;
    const urgent = id => forecasts.get(id)?.urgent === true;
    const risk = id => urgent(id) || forecasts.get(id)?.risk === true;
    const newTask = hasTask && !preferred;
    const nearEmpty = generate && preferred && !pinned && hints.get(current) > 0 && hints.get(current) <= 1;
    const move = nearEmpty || (!preferred && (newTask ? risk(current) : urgent(current)));
    const safer = id => hints.get(id) > (nearEmpty ? 1 : 0) && !risk(id);
    // Existing chats outrank soft tag preferences. New chats avoid a window
    // predicted to run out before reset. Unknown readings never force a move.
    const tier = id => {
      if (id === preferred && !nearEmpty) return 4;
      if ((move || (newTask && !current)) && safer(id)) return 3;
      if (move && id === current) return 2;
      return 1;
    };
    const timed = ordered.filter(row => row.id !== current && hints.get(row.id) !== 0)
      .every(row => Number.isFinite(forecasts.get(row.id)?.ms));
    ordered.sort((a,b) => tier(b.id)-tier(a.id) || rules.rank(b.id)-rules.rank(a.id) ||
      Number(b.id===activeAccount)-Number(a.id===activeAccount) ||
      (timed ? (forecasts.get(b.id)?.ms ?? 0)-(forecasts.get(a.id)?.ms ?? 0) : 0) ||
      hints.get(b.id)-hints.get(a.id));
    if (avoidBroken && generate && !pinned && !trial) {
      const affected = new Set(ordered.filter(row => transport.affected(row, model, identity)));
      if (affected.size && allowFailover(502, 'connection')) {
        ordered.sort((a,b) => Number(affected.has(a)) - Number(affected.has(b)));
      }
    }
    function reason(id) {
      if (id === current) return hints.get(id) >= 0 && hints.get(id) <= 20 ? 'warning' : preferred ? 'stay' : 'default';
      if (!current) return 'new';
      if (hints.get(current) === 0) return 'empty';
      if (move && safer(id)) return nearEmpty ? 'low' : 'reserve';
      return preferred ? 'unavailable' : 'new';
    }
    for (const row of ordered) {
      if (generate && waiting(row.id, model)) continue;
      if ((generate && hints.get(row.id) === 0) || (pinned && preferred && row.id !== preferred)) continue;
      let key;
      try { key = backendKey(row.id, row.port); }
      catch { continue; }
      const owner = identity(row.id);
      if (expected && (expected.id !== row.id || expected.owner !== owner)) continue;
      const settle = reserve(row.id, model, generate, trial, expected, tryTransient && owner);
      if (settle) return { row, key, settle, owner, reason: reason(row.id) };
    }
  };
}
