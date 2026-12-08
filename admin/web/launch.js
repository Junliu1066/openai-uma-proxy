export const launchClients = new Map([['codex-desktop', 'Codex 桌面版'], ['codex-cli', 'Codex CLI']]);
const launchErrors = new Map([
  ['account_not_ready', '账号尚未就绪，请检查授权与启用状态。'],
  ['route_not_ready', '账号路由未就绪，请检查网关和账号实例。'],
  ['egress_not_bound', '无法确认固定出口，请检查此账号的代理绑定后重试。'],
  ['client_not_found', '未找到客户端，请先在本机安装后重试。'],
  ['isolation_unverified', '无法确认账号隔离，请检查本机客户端的隔离配置。'],
  ['launch_failed', '启动失败，请检查本机客户端与账号配置后重试。']
]);
const unknown = '未确认启动结果，请先查看本机客户端，再决定是否重试。';
const desktopPhases = new Set(['pending', 'requested', 'failed']);
const desktopRecord = record => record?.target === 'desktop' && typeof record.id === 'string' && typeof record.attemptId === 'string'
  && desktopPhases.has(record.phase) && typeof record.message === 'string';

export function createLaunchController(api, render) {
  const pending = new Map();
  const cli = new Map();
  const desktops = new Map();
  const awaitingState = new Map();
  let confirmed = new Map();
  async function launch(id, target, forceLogin = false) {
    const desktop = target === 'codex-desktop';
    const previous = desktops.get(id);
    const previousAttempt = previous?.attemptId;
    if (pending.has(id) || !launchClients.has(target) || (desktop && desktops.get(id)?.phase === 'pending')) return;
    if (forceLogin && (!desktop || previous?.phase !== 'failed' || !previous.attemptId || previous.code !== 'desktop_relogin')) return;
    pending.set(id, target);
    render();
    try {
      const response = await api('/api/action', { action: target, ids: [id], ...(forceLogin && { forceLogin: true }) }, AbortSignal.timeout(30000));
      if (response?.ok !== true) throw new Error();
      if (desktop) {
        const record = response.details, current = desktops.get(id);
        if (!desktopRecord(record) || record.id !== id) throw new Error();
        if (!current || current.attemptId === previousAttempt) {
          desktops.set(id, record);
          if (record.phase === 'pending') awaitingState.set(id, Date.now());
        }
      } else cli.set(id, { message: '已向本机发送 Codex CLI 启动请求。' });
    } catch (error) {
      if (desktop) {
        const liveAttempt = desktops.get(id);
        if (!liveAttempt || liveAttempt.attemptId === previousAttempt) {
          const message = error.code === 'desktop_busy' ? error.message || '桌面授权正在进行，请稍后重试。'
            : error.code === 'isolation_unverified' ? '无法验证此账号的桌面隔离，未打开桌面版。可使用此卡片的 Codex CLI。'
            : (error.code && error.message) || unknown;
          desktops.set(id, { phase: 'failed', message, code: error.code });
        }
      } else cli.set(id, { error: true, message: launchErrors.get(error.code) ?? unknown });
    } finally {
      pending.delete(id);
      render();
    }
  }
  function syncDesktop(records = [], accounts) {
    const visible = new Map();
    for (const record of records) if (desktopRecord(record)) {
      visible.set(record.id, record.attemptId);
      if (awaitingState.has(record.id) && desktops.get(record.id)?.attemptId !== record.attemptId) continue;
      desktops.set(record.id, record);
      awaitingState.delete(record.id);
    }
    for (const [id, since] of awaitingState) {
      if (Date.now() - since < 30000) continue;
      const serverRecord = records.find(record => record.id === id && desktopRecord(record));
      desktops.set(id, serverRecord ?? { phase: 'failed', message: unknown });
      awaitingState.delete(id);
    }
    for (const [id, attemptId] of confirmed) {
      if (!visible.has(id) && desktops.get(id)?.attemptId === attemptId) desktops.delete(id);
    }
    confirmed = visible;
    const ids = new Set(accounts.map(row => row.id));
    for (const id of desktops.keys()) if (!ids.has(id)) {
      desktops.delete(id);
      awaitingState.delete(id);
    }
  }
  return {
    state: id => pending.has(id) ? { pending: pending.get(id) } : cli.get(id),
    desktopState: id => desktops.get(id),
    hasPendingDesktop: () => [...desktops.values()].some(record => record.phase === 'pending'),
    syncDesktop,
    launch,
  };
}
