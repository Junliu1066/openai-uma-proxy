import { fileURLToPath } from 'node:url';
import { recoveryBudget, recoveryLimits } from '../pool/recovery-budget.mjs';
import { readPoolStatus } from '../admin/pool-status.mjs';

const root = fileURLToPath(new URL('../.pool-state', import.meta.url));
const [command, ...rest] = process.argv.slice(2);
if (!['enable', 'disable', 'status'].includes(command) || rest.length) {
  console.error('用法：node ops/auto-recovery.mjs enable | disable | status');
  process.exitCode = 2;
} else {
  try {
    const budget = recoveryBudget(root);
    if (command !== 'status') {
      budget.setEnabled(command === 'enable');
    }
    const { enabled, lastHour, lastDay, nextAt } = budget.status();
    const status = await readPoolStatus(root);
    console.log(`本机限量复测：${enabled ? '已允许' : '已关闭'}。`);
    console.log(`近 1 小时 ${lastHour}/${recoveryLimits.perHour} 次，` +
      `近 24 小时 ${lastDay}/${recoveryLimits.perDay} 次，` +
      `每次最多 ${recoveryLimits.outputTokens} 个输出 token，可能使用上游额度。`);
    if (nextAt > Date.now()) {
      console.log('下次预算可用时间：' + new Date(nextAt).toLocaleString('zh-CN'));
    }
    if (!status?.residentRecovery) {
      console.log('未检测到使用本机限量复测的常驻号池。请核对运行版本及显式复测配置。');
    }
  } catch {
    console.error('无法核实自动复测设置，请检查私有目录和预算记录。');
    process.exitCode = 1;
  }
}
