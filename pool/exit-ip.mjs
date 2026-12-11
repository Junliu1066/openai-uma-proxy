// 公网出口绑定：同一个出口 IP 不应被两个账号同时使用。
// 纯规划部分不碰网络，便于离线测试；改挂动作由调用方注入。

// 观测结果按优先级、再按端口稳定分组：排在前面的账号保留该 IP，其余进入待改挂名单。
// 优先级用于让正在服务的账号留住现有出口，而把停用账号改挂走。
export function planExitBinding(observations, { priorityOf = () => 0 } = {}) {
  const owner = new Map();
  const moves = [];
  const results = [];
  const ordered = [...observations].sort((a, b) =>
    priorityOf(b.id) - priorityOf(a.id) || a.port - b.port);
  for (const row of ordered) {
    const ip = String(row.ip ?? '').trim();
    const sharedWith = owner.get(ip);
    if (!ip) {
      results.push({ id: row.id, port: row.port, ip: '', unverified: true });
      continue;
    }
    if (!sharedWith) {
      owner.set(ip, row.id);
      results.push({ id: row.id, port: row.port, ip });
      continue;
    }
    results.push({ id: row.id, port: row.port, ip, sharedWith });
    moves.push({ id: row.id, port: row.port, ip, sharedWith });
  }
  return { results, moves };
}

// 账号自己的语言和时区决定它该落在哪个地区；
// 没有配置区域表时返回空表，由出口程序退回到"任意可用节点"。
export function regionPrefixes(environment, regions = []) {
  if (!environment || !Array.isArray(regions)) return [];
  const match = regions.find(region => region.locale === environment.locale &&
    region.timezone === environment.timezone);
  return match && Array.isArray(match.prefixes) ? [...match.prefixes] : [];
}

const isIPv4 = (ip) => /^(\d{1,3}\.){3}\d{1,3}(?![\s\S])/.test(String(ip ?? '')) &&
  String(ip).split('.').every(part => Number(part) <= 255);

// 逐个把重复 IP 的账号改挂到未被占用的出口。
// repoint 由调用方注入：它要么返回 { node, ip }，要么抛错表示没有可用节点。
export async function autoBindExits({
  observations, observe, repoint, environmentOf = () => null, regions = [], nodes = [],
  reserve = [], priorityOf = () => 0, verify = true, dryRun = false,
}) {
  const plan = planExitBinding(observations, { priorityOf });
  const moving = new Set(plan.moves.map(row => row.id));
  // 在用的 IP 一律不能再被选作目标：包括本次不参与改挂的账号（停用、未选中）占着的 IP。
  const usedIps = new Set([
    ...reserve.filter(isIPv4),
    ...plan.results.filter(row => !moving.has(row.id) && isIPv4(row.ip)).map(row => row.ip),
  ]);
  const results = plan.results.map(row => ({ ...row }));
  const moved = [];
  const failed = [];
  const pending = plan.moves.map(row => ({ id: row.id, port: row.port, from: row.ip, sharedWith: row.sharedWith }));
  if (dryRun) return { results, pending, moved, failed, usedIps: [...usedIps] };
  const usedNodes = new Set(nodes);
  for (const move of plan.moves) {
    const target = results.find(row => row.id === move.id);
    let applied;
    try {
      applied = await repoint({
        id: move.id,
        port: move.port,
        prefixes: regionPrefixes(environmentOf(move.id), regions),
        usedIps: [...usedIps],
        usedNodes: [...usedNodes],
      });
    } catch (error) {
      failed.push({ id: move.id, port: move.port, ip: move.ip, error: error.message });
      continue;
    }
    if (!applied || !isIPv4(applied.ip)) {
      failed.push({ id: move.id, port: move.port, ip: move.ip, error: '改挂结果未返回有效 IPv4。' });
      continue;
    }
    if (usedIps.has(applied.ip)) {
      failed.push({ id: move.id, port: move.port, ip: move.ip, error: `改挂目标仍是已占用 IP ${applied.ip}。` });
      continue;
    }
    usedIps.add(applied.ip);
    if (applied.node) usedNodes.add(applied.node);
    if (verify && observe) {
      let seen;
      try { seen = await observe(move.port); }
      catch (error) {
        failed.push({ id: move.id, port: move.port, ip: move.ip, error: `改挂后出口不可达：${error.message}` });
        continue;
      }
      // 监听已经改完，只是没实测到新地址；这种必须告知“已生效待确认”，不能当成没改。
      if (seen !== applied.ip) {
        failed.push({
          id: move.id, port: move.port, ip: seen || move.ip, applied: applied.ip, landed: true,
          error: `监听已改到 ${applied.node}，但改挂后实测为 ${seen || '不可达'}，与预期 ${applied.ip} 不一致；请人工核对出口服务。`,
        });
        continue;
      }
    }
    delete target.sharedWith;
    target.ip = applied.ip;
    target.node = applied.node;
    moved.push({ id: move.id, port: move.port, from: move.ip, ip: applied.ip, node: applied.node });
  }
  const done = new Set(moved.map(row => row.id));
  return {
    results, pending: pending.filter(row => !done.has(row.id)), moved, failed, usedIps: [...usedIps],
  };
}
