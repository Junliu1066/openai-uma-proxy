import { quotaHeadroom } from '../runtime/quota-headroom.mjs';
import { routingIdentity } from '../pool/account-identity.mjs';
import { inspectResponsesSse, isResponsesSse } from '../pool/observe.mjs';
import { AdminError } from '../runtime/error.mjs';
import { loopbackRequest } from '../runtime/local-io.mjs';
import { activeLogin } from './authorization.mjs';
import { readPoolStatus, requestRecovery } from '../runtime/pool-status.mjs';
import { answer, diagnosticQuestions, hasQualityHold, publishProbe, qualityFile, qualityModel, qualityRateLimit, questions, requiredQualityModel, visibleQuality } from '../runtime/quality.mjs';
import { randomBytes } from 'node:crypto';

export function createDiagnostics({ root, checkAuthorized, gatewayPort, controller, manager, probes,
  now, event, backendKey, logins, health, cancelQuality, accounts, currentUsage, availability }) {
  const { instances, ready, readModels, start, stop, refreshExternals } = manager;
  const { probeGateway, routingStatus } = controller;
  async function models(row, model, inspectDisabled = false) {
    const result = { id: row.id, status: 503, models: [] };
    const temporary = inspectDisabled && !row.enabled;
    if (temporary) await start(row, true);
    try {
      if (temporary || ready(row)) {
        Object.assign(result, await readModels(row.port, backendKey(row.id), temporary));
      }
    } catch { result.status = 502; }
    finally { if (temporary) await stop(row.id); }
    if (model !== undefined) result.modelAvailable = result.models.includes(model);
    event('models', { id: result.id, status: result.status });
    return result;
  }

  async function responsesTest(row, model) {
    if (!controller.proxy?.listening || !ready(row)) {
      throw new AdminError(409, 'route_not_ready', '请先启动网关和选中的账号实例。');
    }
    const id = row.id;
    const path = '/v1/responses';
    const key = `probe.${randomBytes(32).toString('hex')}`;
    const body = JSON.stringify({ model, input: 'Reply with OK.', stream: true, store: false });
    probes.set(key, { id, path });
    let status;
    try {
      const incoming = await loopbackRequest(controller.proxy.address().port, path, { key, body, timeout: 15000 });
      status = incoming.statusCode;
      if (status !== 200 || !isResponsesSse(incoming.headers['content-type'], incoming.headers['content-encoding'])) {
        incoming.resume();
        return { id, status, completed: false };
      }
      const inspector = inspectResponsesSse();
      for await (const chunk of incoming) inspector.push(chunk);
      return { id, status, ...inspector.result() };
    } catch (error) {
      return { id, status: status ?? (error.code === 'ABORT_ERR' ? 504 : 502), completed: false };
    } finally { probes.delete(key); }
  }

  async function diagnose(action, ids, model, byId, input) {
    if (action === 'recover-model') {
      const id = ids[0];
      if (!byId.get(id).enabled || activeLogin(logins.get(id) ?? {}) || !await checkAuthorized(id)) {
        throw new AdminError(409, 'account_unavailable', '请先启用账号并完成授权。');
      }
      let result;
      try {
        result = controller.proxy?.listening ? await controller.proxy.recoverModel(id, model) : await requestRecovery(root, id, model);
      } catch {
        throw new AdminError(503, 'recovery_unavailable', '无法取得复测结果，请刷新状态并确认常驻网关已更新。');
      }
      if (result?.restored !== true) throw new AdminError(409, 'recovery_failed', result?.message || '未能确认恢复。');
      event(action, { id, model, outcome: 'ok' });
      return { id, model, restored: true };
    }
    if (action === 'quality-release') {
      if (!health.releaseQuality(ids[0], model, input.version)) throw new AdminError(409, 'review_stale', '隔离记录已变化或无法提交，请刷新后重新核查。');
      event(action, { id: ids[0], model, outcome: 'ok' });
      return { ids, model };
    }
    if (action === 'quality-result') {
      const id = ids[0];
      const owner = routingIdentity(root, id);
      if (!owner || !await checkAuthorized(id) || owner !== routingIdentity(root, id)) return null;
      return visibleQuality(root, id, owner).qualityResult ?? null;
    }
    if (action === 'quality-test') {
      const cancel = cancelQuality.signal;
      if (cancel.aborted) throw new AdminError(503, 'admin_stopping', '管理服务正在停止。');
      const id = ids[0];
      const row = byId.get(id), diagnostic = !row.enabled;
      const external = !diagnostic && !controller.proxy?.listening;
      if (external && !await probeGateway()) throw new AdminError(409, 'route_not_ready', '请启动网关。');
      const routing = external ? await readPoolStatus(root) : routingStatus();
      if (!routing || routing.storageOK === false) throw new AdminError(503, 'quality_health_unavailable', '无法确认网关健康状态，本次未发题，请稍后重试。');
      const fault = routing.faults.find(f => f.id === id && f.model === requiredQualityModel &&
        f.reason === 'overload' && (f.probing || f.until > now()));
      if (fault) throw new AdminError(409, 'quality_model_cooling',
        `${requiredQualityModel} 上游过载，${fault.probing ? '正在复测，请等待复测结束' : '请在冷却结束后先复测恢复'}。本次未发题、未评分。`);
      const owner = routingIdentity(root,id);
      if (!owner) throw new AdminError(409, 'identity_unavailable', '无法核实当前授权身份，未发送评测。');
      let port, key, cleanup;
      if (diagnostic) {
        await refreshExternals([row]);
        await start(row, true);
        port = row.port;
        cleanup = () => stop(id);
      } else {
        port = controller.proxy?.address()?.port ?? gatewayPort;
        key = 'quality.'+randomBytes(32).toString('hex');
        cleanup = publishProbe(root, key, id, now() + 7 * 60_000, owner);
      }
      try {
        if (diagnostic) key = backendKey(id);
        const { status: catalogStatus, models: available, rateLimit } = await readModels(port, key, diagnostic, cancel, qualityRateLimit);
        if (rateLimit) throw new AdminError(429, 'quality_catalog_unavailable', rateLimit.error, rateLimit.retryAfter);
        if (catalogStatus !== 200) throw new AdminError(502, 'quality_catalog_unavailable',
          `账号模型目录查询失败（HTTP ${catalogStatus}），无法判断模型是否可用。本次未发题、未评分。`);
        const chosen = qualityModel(available);
        if (!chosen) throw new AdminError(409, 'quality_model_unavailable',
          `当前账号的模型目录中没有 ${requiredQualityModel}，未发送题目，未更新评分或静默状态。`);
        const path = '/v1/responses';
        const send = (body, timeout) => loopbackRequest(port, path, { key, body, timeout, cancel });
        const instance = instances.get(id);
        const ask = diagnostic ? diagnosticQuestions({ root, id, owner, model:chosen, health, now, send,
          current:()=>!cancel.aborted && instance?.phase==='running' && instances.get(id)===instance &&
            accounts().some(r=>r.id===id && !r.enabled && r.port===port) && backendKey(id)===key,
          exhausted:()=>availability.snapshot().get(id)?.get(owner) ?? (quotaHeadroom(currentUsage(id,owner),now())===0),
        }) : (question, timeout) => answer(send, chosen, question, timeout, 8192);
        const first = await ask(questions[0], 150_000);
        if (first.error) throw new AdminError(first.status ?? 502, 'quality_request_failed', first.error, first.retryAfter);
        const raw = first.text?.trim();
        const grade = !raw || !/^[+-]?[0-9]+$/.test(raw) ? '未判定' : /^\+?0*21$/.test(raw) ? '通过' : '未通过';
        if (owner !== routingIdentity(root,id)) throw new AdminError(409, 'quality_account_changed', '账号或工作区已变化，请重新评测。');
        const at = now();
        // Manual single-account grading is diagnostic only. Do not create,
        // extend or clear a previously recorded operational restriction.
        const prior = qualityFile(root, id, 'status');
        const retain = hasQualityHold(prior, owner, at);
        const status = { at, model: chosen, grade, owner, ...(retain && { until: prior.until }),
          ...(retain && (!prior.owner || prior.legacyHold) && { legacyHold: true }) };
        qualityFile(root, id, 'status', status);
        const result = { ...status, first, second: { error: '未执行动画评测' } };
        qualityFile(root, id, 'result', result);
        if (!cancel.aborted) {
          result.second = await ask(questions[1], 180_000);
          if (owner !== routingIdentity(root, id)) throw new AdminError(409, 'quality_account_changed', '账号或工作区已变化，请重新评测。');
          if (!cancel.aborted) qualityFile(root, id, 'result', result);
        }
        const { owner: _owner, ...visible } = result;
        return visible;
      } finally { await cleanup(); }
    }
  }
  return { diagnose, models, responsesTest };
}
