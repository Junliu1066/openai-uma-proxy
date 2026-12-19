import { readFileSync } from 'node:fs';
import { validId } from './account-catalog.mjs';
import { blocksDomain, isTransientFault, recoveryPhase } from './fault-policy.mjs';
import { modelId } from './observe.mjs';

const question = 'What is 2 plus 3? Reply with only the digit.';
const residentIntervalMs = 60_000;
let textModels;

// Never turn a client-supplied model name (or an image model) into a background job.
function listedTextModel(model) {
  if (!textModels) {
    const path = new URL('../catalogs/codex_client_models.json', import.meta.url);
    const { models } = JSON.parse(readFileSync(path, 'utf8'));
    textModels = new Set(models.filter(item => item.visibility === 'list' &&
      item.supported_in_api === true && modelId(item.slug)).map(item => item.slug));
  }
  return textModels.has(model);
}

function settings(raw) {
  let cfg;
  try {
    cfg = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  const list = (v, valid) => Array.isArray(v) && v.length > 0 && v.length <= 128 && v.every(valid);
  if (cfg?.enabled !== true || !list(cfg.accounts, validId) || !list(cfg.models, modelId) ||
      !Number.isSafeInteger(cfg.intervalMs) || cfg.intervalMs < 60_000 || cfg.intervalMs > 2147483647) {
    return null;
  }
  return { ids: new Set(cfg.accounts), models: new Set(cfg.models), interval: cfg.intervalMs };
}

function passed(result, model) {
  return result?.success === true && !result.failure && result.status === 200 &&
    result.model === model && result.answer === '5';
}

// The resident's idle checks and real requests share the same transient lease.
// Only an independently re-read quota can request an original-account trial.
async function checkIdle(fault, context, quotaProof) {
  const { resident, health, current, revision, modelRecovery, probe, signal } = context;
  const { id, owner } = fault;
  const model = fault.model ?? resident.connectionModel;
  if (!owner || !listedTextModel(model) || !resident.eligible(id)) {
    return false;
  }
  const row = current(id);
  const instance = row && modelRecovery.instance(row);
  if (!instance) {
    return false;
  }
  const stamp = revision();
  const { port } = row;
  function unchanged() {
    const live = current(id);
    return !signal.aborted && live?.port === port && stamp === revision() &&
      modelRecovery.instance(live) === instance;
  }
  const authSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  if (!await resident.authorized(id, authSignal) || authSignal.aborted || !unchanged() ||
      !resident.eligible(id) || !resident.budget.status().available) {
    return false;
  }
  const finish = fault.reason === 'quota' ? health.beginIdleQuotaTrial(id, model, quotaProof) :
    health.beginTransientTrial(id, model, owner, { scopeQuota: true, background: true });
  if (!finish) {
    return false;
  }
  let result, success = false, restored, sent = false;
  try {
    result = await probe({
      id, model, input: question, signal,
      leaseCurrent: () => unchanged() && finish.current(),
      beforeSend(candidate) {
        if (sent || candidate.id !== id || candidate.port !== port || !unchanged() || !resident.budget.status().enabled) {
          return false;
        }
        sent = finish.beforeSend();
        return sent;
      },
    });
    success = sent && passed(result, model) && unchanged() && resident.budget.status().enabled;
  } finally {
    restored = finish(result?.recordedFailure ? null : result?.failure ?? null, success);
  }
  resident.report?.(restored ? 'restored' : sent ? 'unconfirmed' : 'not-sent');
  return true;
}

// One owner, timer and in-flight round. The transport rechecks policy, budgets,
// concurrency and the live account before any network write.
export function startRecovery({
  health, accounts, available = () => true, probe, config = process.env.UMA_RECOVERY_CONFIG,
  resident, modelRecovery, revision = () => null, now = Date.now,
  schedule = setTimeout, cancel = clearTimeout,
} = {}) {
  const cfg = settings(config);
  const idle = config === undefined && resident;
  const controller = new AbortController();
  const { signal } = controller;
  let timer, running, cursor = 0;
  const current = id => accounts().find(row => row.id === id && row.enabled === true && available(row));

  async function check(id, model, send, manual = false) {
    const row = current(id);
    if (!row || signal.aborted || !validId(id) || !modelId(model)) {
      return null;
    }
    const port = row.port, stamp = revision();
    // Only an explicit action may verify a missing model against its own catalog.
    const evidence = health.snapshot().filter(f => f.id === id);
    const missing = manual && evidence.some(f => f.model === model && f.recoverable);
    const verifyingAuth = evidence.some(f => f.reason === 'auth');
    if (verifyingAuth && !manual) return null;
    const pinInstance = missing || (verifyingAuth && modelRecovery);
    const held = pinInstance && modelRecovery?.instance(row);
    if ((missing && !stamp) || (pinInstance && !held)) {
      return null;
    }
    const unchanged = () => {
      const live = current(id);
      return !signal.aborted && live?.port === port && stamp === revision() &&
        (!pinInstance || modelRecovery.instance(live) === held);
    };
    const finish = health.beginProbe(id, model, { requireModelFault: manual, missing });
    if (!finish) {
      if (missing && health.snapshot().some(f => f.reason === 'rate' || f.reason === 'quota')) {
        return { restored: false, message: '限流或额度限制尚未确认，或无法证明它与本次缺模属于同一次试行。未发题，保留暂停。' };
      }
      return null;
    }
    let result, success = false, cleared, catalogRateHeaders;
    try {
      if (missing) {
        const { status, models, headers } = await modelRecovery.catalog(row, signal);
        if (!unchanged() || !finish.current()) {
          return { restored: false, message: '账号或暂停状态已变化，请刷新后再试。' };
        }
        if (status === 429) {
          catalogRateHeaders = headers ?? {};
        }
        if (status !== 200) {
          return { restored: false, message: `读取模型目录失败（HTTP ${status}），未发送测试。` };
        }
        if (!Array.isArray(models) || !models.includes(model)) {
          return { restored: false, message: '该账号的目录尚未列出此模型，未发送测试。' };
        }
      }
      const beforeSend = candidate => candidate.id === id && candidate.port === port &&
        unchanged() && (!finish.beforeSend || finish.beforeSend());
      result = await send({ id, model, input: question, signal, beforeSend });
      success = unchanged() && passed(result, model);
    } catch (error) {
      if (!missing) {
        throw error;
      }
      return { restored: false, message: '无法核实该账号的模型目录或测试结果，仍保留暂停。' };
    } finally {
      cleared = finish(result?.recordedFailure ? null : result?.failure ?? null, success, catalogRateHeaders);
    }
    if (cleared && health.allowed(id, model)) {
      return { restored: true };
    }
    const fault = health.snapshot().find(f => f.id === id && (f.model === null || f.model === model) &&
      f.reason === result?.failure?.reason);
    const message = fault?.message ?? result?.issue ?? (result?.answer && result.answer !== '5'
      ? '测试回答未通过。' : '未能确认恢复，请刷新查看账号和模型状态。');
    return { restored: false, message };
  }

  async function round() {
    if (signal.aborted || (!cfg && !idle)) return;
    const { faults, storageOK } = health.readSnapshot({ scopeQuota: Boolean(idle) });
    if (!storageOK) return;
    if (idle) {
      const limits = faults.filter(blocksDomain);
      if (limits.length) {
        const [fault] = limits;
        if (limits.length === 1 && fault.reason === 'quota' && !fault.shared && recoveryPhase(fault, now()) === 'due') {
          // Pin both revisions before the asynchronous credential check.
          const proof = health.idleQuotaCandidate(fault.id, idle.connectionModel);
          if (!proof) {
            // The normal reader enforces sampling intervals and Retry-After. A
            // veto on generation must not disable official-only reconciliation.
            idle.requestReading?.(fault.id, fault.owner);
          } else if (proof.owner === fault.owner && idle.budget.status().available) {
            await checkIdle(fault, { resident, health, current, revision, modelRecovery, probe, signal }, proof);
          }
        }
        return;
      }
      if (!idle.budget.status().available) return;
    }
    for (let i = 0; i < faults.length && !signal.aborted; i++) {
      const f = faults[cursor % faults.length];
      cursor = (cursor + 1) % faults.length;
      if (idle) {
        if (isTransientFault(f) && recoveryPhase(f, now()) === 'due' &&
            await checkIdle(f, { resident, health, current, revision, modelRecovery, probe, signal })) {
          return;
        }
        continue;
      }
      if (!cfg.ids.has(f.id)) {
        continue;
      }
      for (const model of (f.model ? [f.model] : cfg.models)) {
        if (cfg.models.has(model) && await check(f.id, model, probe)) {
          return;
        }
      }
    }
  }
  function runOnce() {
    running ??= Promise.resolve().then(round).catch(() => {
      if (!signal.aborted) {
        console.warn('本轮自动复测未能完成，保留故障，下轮重新核验。');
        resident?.report?.('failed');
      }
    }).finally(() => { running = undefined; });
    return running;
  }
  function arm() {
    if ((!cfg && !idle) || signal.aborted) {
      return;
    }
    timer = schedule(() => runOnce().finally(arm), idle ? residentIntervalMs : cfg.interval);
    timer?.unref?.();
  }
  arm();
  const manualChecks = new Set();
  async function manual(id, model, send = probe) {
    const pending = check(id, model, send, true);
    manualChecks.add(pending);
    try {
      return await pending ?? { restored: false, message: '当前无法复测，请检查冷却时间、账号状态或正在进行的测试。' };
    } finally {
      manualChecks.delete(pending);
    }
  }
  async function stop() {
    controller.abort();
    if (timer !== undefined) {
      cancel(timer);
    }
    await Promise.allSettled([running, ...manualChecks]);
  }
  return { runOnce, manual, stop };
}
