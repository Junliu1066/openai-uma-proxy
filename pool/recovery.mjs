import { validId } from './accounts.mjs';
import { modelId } from './observe.mjs';

function settings(raw) {
  let cfg;
  try { cfg = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
  const list = (v, valid) => Array.isArray(v) && v.length > 0 && v.length <= 128 && v.every(valid);
  if (cfg?.enabled !== true || !list(cfg.accounts, validId) || !list(cfg.models, modelId) ||
      !Number.isSafeInteger(cfg.intervalMs) || cfg.intervalMs < 60_000 || cfg.intervalMs > 2147483647) return null;
  return { ids: new Set(cfg.accounts), models: new Set(cfg.models), interval: cfg.intervalMs };
}

// Only the listening gateway owns this scheduler. The transport independently checks
// permission, shared RPM/TPM, concurrency and the exact account immediately before send.
export function startRecovery({ health, accounts, available = () => true, probe, config = process.env.UMA_RECOVERY_CONFIG,
  revision = () => null, schedule = setTimeout, cancel = clearTimeout } = {}) {
  const cfg = settings(config), controller = new AbortController(), { signal } = controller;
  let timer, running, cursor = 0;
  const current = id => accounts().find(row => row.id === id && row.enabled === true && available(row));
  async function check(id, model, send, manual = false) {
    const row = current(id);
    if (!row || signal.aborted || !validId(id) || !modelId(model)) return null;
    const port = row.port, stamp = revision();
    const finish = health.beginProbe(id, model, { requireModelFault: manual });
    if (!finish) return null;
    let result, success = false, cleared;
    try {
      result = await send({ id, model, input: 'What is 2 plus 3? Reply with only the digit.', signal });
      success = !signal.aborted && current(id)?.port === port && stamp === revision() &&
        result?.success === true && result.status === 200 && result.model === model && result.answer === '5';
    } finally {
      cleared = finish(result?.recordedFailure ? null : result?.failure ?? null, success);
    }
    if (cleared && health.allowed(id, model)) return { restored: true };
    const fault = health.snapshot().find(f => f.id === id && (f.model === null || f.model === model) && f.reason === result?.failure?.reason);
    const message = fault?.message ?? result?.issue ?? (result?.answer && result.answer !== '5'
      ? '测试回答未通过。' : '未能确认恢复，请刷新查看账号和模型状态。');
    return { restored: false, message };
  }
  async function round() {
    if (!cfg || signal.aborted) return;
    const faults = health.snapshot();
    for (let i = 0; i < faults.length; i++) {
      const f = faults[cursor % faults.length];
      cursor = (cursor + 1) % faults.length;
      if (!cfg.ids.has(f.id)) continue;
      const row = current(f.id);
      if (!row) continue;
      for (const model of (f.model ? [f.model] : cfg.models)) {
        if (!cfg.models.has(model)) continue;
        if (await check(f.id, model, probe)) return;
      }
    }
  }
  function runOnce() {
    return running ??= round().catch(() => {}).finally(() => { running = undefined; });
  }
  function arm() {
    if (!cfg || signal.aborted) return;
    timer = schedule(() => { void runOnce().finally(arm); }, cfg.interval);
    timer?.unref?.();
  }
  arm();
  async function manual(id, model, send = probe) {
    return await check(id, model, send, true) ?? { restored: false, message: '当前无法复测，请检查冷却时间、账号状态或正在进行的测试。' };
  }
  return { runOnce, manual, stop() { controller.abort(); if (timer) cancel(timer); return Promise.resolve(running); } };
}
