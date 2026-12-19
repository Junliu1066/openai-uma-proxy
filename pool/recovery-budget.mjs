import { recoveryStore } from './health-store.mjs';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
export const recoveryLimits = Object.freeze({ perHour: 6, perDay: 24, outputTokens: 64 });

// Consent belongs to this private pool, never to the application binary. Retain
// reservations across disable/enable and crashes; a lost reply is still billable.
function readState(rows) {
  if (!rows.length) {
    return { enabled: false, attempts: [] };
  }
  const [state] = rows;
  if (rows.length !== 1 || typeof state?.enabled !== 'boolean' ||
      !Array.isArray(state.attempts) || state.attempts.length > recoveryLimits.perDay ||
      !state.attempts.every((at, i, times) => Number.isSafeInteger(at) && at >= 0 &&
        (i === 0 || at >= times[i - 1]))) {
    throw new Error('自动复测预算记录无效，已停止自动发送。');
  }
  return state;
}

function usage({ enabled, attempts }, time) {
  if (!Number.isSafeInteger(time) || time < 0) {
    throw new Error('无法核实自动复测时间。');
  }
  const lastHour = attempts.filter(at => at > time - hour).length;
  const lastDay = attempts.filter(at => at > time - day).length;
  // A clock rollback must not reopen a window. Also limit bursts after a restart.
  const nextAt = Math.max(
    (attempts.at(-1) ?? -minute) + minute,
    lastHour >= recoveryLimits.perHour ? attempts.at(-recoveryLimits.perHour) + hour : 0,
    lastDay >= recoveryLimits.perDay ? attempts.at(-recoveryLimits.perDay) + day : 0,
  );
  return { enabled, lastHour, lastDay, nextAt, available: enabled && time >= nextAt };
}

export function recoveryBudget(root, now = Date.now) {
  const store = recoveryStore(root);
  return {
    status() {
      return usage(readState(store.read({ create: false })), now());
    },
    setEnabled(enabled) {
      if (typeof enabled !== 'boolean') {
        throw new TypeError('需要明确开启或关闭自动复测。');
      }
      store.change(rows => [{ ...readState(rows), enabled }]);
    },
    reserve() {
      let reserved = false;
      store.change(rows => {
        const state = readState(rows);
        const time = now();
        if (!usage(state, time).available) {
          return rows;
        }
        const attempts = state.attempts.filter(at => at > time - day);
        attempts.push(time);
        reserved = true;
        return [{ enabled: true, attempts }];
      });
      return reserved;
    },
  };
}
