import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { planExitBinding, regionPrefixes, autoBindExits } from './exit-ip.mjs';

const modulePath = fileURLToPath(new URL('./accounts.mjs', import.meta.url));

test('先出现的账号保留出口 IP，其余进入待改挂名单', () => {
  const { results, moves } = planExitBinding([
    { id: 'account-4', port: 17903, ip: '103.175.98.41' },
    { id: 'account-1', port: 17901, ip: '103.175.98.41' },
    { id: 'account-5', port: 17925, ip: '216.106.181.128' },
    { id: 'account-6', port: 17906, ip: '103.175.98.41' },
  ]);
  assert.deepEqual(results.map(row => [row.id, row.sharedWith]), [
    ['account-1', undefined], ['account-4', 'account-1'], ['account-6', 'account-1'], ['account-5', undefined],
  ]);
  assert.deepEqual(moves.map(row => row.id), ['account-4', 'account-6']);
});

test('不可达的出口不参与去重，也不会被当成可复用 IP', () => {
  const { results, moves } = planExitBinding([
    { id: 'account-1', port: 17901, ip: '' },
    { id: 'account-4', port: 17903, ip: '' },
  ]);
  assert.equal(moves.length, 0);
  assert.deepEqual(results.map(row => row.unverified), [true, true]);
});

test('按账号自己的语言和时区选择地区前缀', () => {
  const regions = [
    { prefixes: ['台湾', 'TW '], locale: 'zh_TW.UTF-8', timezone: 'Asia/Taipei' },
    { prefixes: ['韩国'], locale: 'ko_KR.UTF-8', timezone: 'Asia/Seoul' },
  ];
  assert.deepEqual(regionPrefixes({ locale: 'zh_TW.UTF-8', timezone: 'Asia/Taipei' }, regions), ['台湾', 'TW ']);
  assert.deepEqual(regionPrefixes({ locale: 'en_US.UTF-8', timezone: 'America/Los_Angeles' }, regions), []);
  assert.deepEqual(regionPrefixes(null, regions), []);
});

test('重复的账号改挂成功后独占新 IP，后续改挂不会选中它', async () => {
  const calls = [];
  const seen = new Map([[17901, '103.175.98.41'], [17903, '103.175.98.41'], [17906, '103.175.98.41']]);
  const { moved, failed, results } = await autoBindExits({
    observations: [
      { id: 'account-1', port: 17901, ip: '103.175.98.41' },
      { id: 'account-4', port: 17903, ip: '103.175.98.41' },
      { id: 'account-6', port: 17906, ip: '103.175.98.41' },
    ],
    regions: [{ prefixes: ['台湾'], locale: 'zh_TW.UTF-8', timezone: 'Asia/Taipei' }],
    nodes: ['日本621 中继'],
    environmentOf: id => (id === 'account-4' ? { locale: 'zh_TW.UTF-8', timezone: 'Asia/Taipei' } : null),
    repoint: async request => {
      calls.push(request);
      const ip = `198.51.100.${calls.length}`;
      seen.set(request.port, ip);
      return { node: `候选 ${calls.length}`, ip };
    },
    observe: async port => seen.get(port),
  });
  assert.deepEqual(moved.map(row => [row.id, row.ip]), [['account-4', '198.51.100.1'], ['account-6', '198.51.100.2']]);
  assert.equal(failed.length, 0);
  assert.equal(calls[0].prefixes[0], '台湾', '按账号语言时区传递地区前缀');
  assert.deepEqual(calls[0].usedIps, ['103.175.98.41'], '目标不能落在仍被占用的 IP 上');
  assert.ok(calls[1].usedIps.includes('198.51.100.1'), '第一个改挂占用的 IP 之后不能再被选中');
  assert.deepEqual(results.map(row => row.sharedWith ?? '-'), ['-', '-', '-']);
});

test('同一 IP 上正在服务的账号留住出口，停用账号被改挂走', async () => {
  const enabled = new Set(['account-2']);
  const { results, pending } = await autoBindExits({
    observations: [
      { id: 'account-3', port: 17902, ip: '202.8.9.242' },
      { id: 'account-2', port: 17904, ip: '202.8.9.242' },
    ],
    priorityOf: id => (enabled.has(id) ? 1 : 0),
    dryRun: true,
  });
  assert.deepEqual(pending.map(row => row.id), ['account-3'], '停用的那个才该改挂');
  assert.equal(results.find(row => row.id === 'account-2').sharedWith, undefined);
  assert.equal(results.find(row => row.id === 'account-3').sharedWith, 'account-2');
});

test('停用账号占着的 IP 不会被选作改挂目标', async () => {
  const { moved, failed } = await autoBindExits({
    observations: [
      { id: 'account-1', port: 17901, ip: '103.175.98.41' },
      { id: 'account-4', port: 17903, ip: '103.175.98.41' },
    ],
    reserve: ['50.7.252.187'],
    repoint: async request => {
      assert.ok(request.usedIps.includes('50.7.252.187'), '停用账号的 IP 也必须在禁止名单里');
      return { node: '候选节点', ip: '198.51.100.9' };
    },
    observe: async () => '198.51.100.9',
  });
  assert.deepEqual(moved.map(row => row.id), ['account-4']);
  assert.equal(failed.length, 0);
});

test('改挂后实测与回报不一致时记为失败，不写回新 IP', async () => {
  const { moved, failed, results } = await autoBindExits({
    observations: [
      { id: 'account-1', port: 17901, ip: '103.175.98.41' },
      { id: 'account-4', port: 17903, ip: '103.175.98.41' },
    ],
    repoint: async () => ({ node: '候选节点', ip: '198.51.100.9' }),
    observe: async () => '103.175.98.41',
  });
  assert.equal(moved.length, 0);
  assert.match(failed[0].error, /改挂后实测为/);
  assert.equal(results[1].ip, '103.175.98.41', '未确认前不改写');
});

test('没有可用节点时保留原状并报告原因', async () => {
  const { moved, failed } = await autoBindExits({
    observations: [
      { id: 'account-1', port: 17901, ip: '103.175.98.41' },
      { id: 'account-4', port: 17903, ip: '103.175.98.41' },
    ],
    repoint: async () => { throw new Error('没有找到公网 IP 未被占用且实测可用的节点'); },
  });
  assert.equal(moved.length, 0);
  assert.match(failed[0].error, /未被占用/);
});

test('试运行只报告重复，不调用改挂也不探测', async () => {
  let called = false;
  const { moved, results, pending } = await autoBindExits({
    observations: [
      { id: 'account-1', port: 17901, ip: '103.175.98.41' },
      { id: 'account-4', port: 17903, ip: '103.175.98.41' },
    ],
    dryRun: true,
    repoint: async () => { called = true; return { node: 'x', ip: '198.51.100.1' }; },
    observe: async () => { called = true; return '198.51.100.1'; },
  });
  assert.equal(called, false);
  assert.equal(moved.length, 0);
  assert.equal(results[1].sharedWith, 'account-1');
  assert.deepEqual(pending.map(row => row.id), ['account-4'], '试运行要列出待改挂账号');
});

// 命令行层：出口不可达时必须如实报告"未验证"，不能编造 IP 或谎报已绑定。
function poolFixture(t, ports) {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'codex-exit-ip-')));
  t.after(() => import('node:fs/promises').then(({ rm }) => rm(temporary, { recursive: true })));
  const root = join(temporary, 'pool state');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  writeFileSync(join(root, 'egress.json'), JSON.stringify({
    allowSharedIp: true,
    observer: 'https://127.0.0.1:1/',
    slots: ports.map((port, index) => ({
      proxyPort: port, node: `测试节点 ${index + 1}`,
      locale: 'en_US.UTF-8', timezone: 'UTC',
    })),
  }), { mode: 0o600 });
  writeFileSync(join(root, 'accounts.json'), JSON.stringify(ports.map((port, index) => ({
    id: `account-${index + 1}`, port: 18400 + index, enabled: true,
    environment: { proxyPort: port, locale: 'en_US.UTF-8', timezone: 'UTC' },
  }))), { mode: 0o600 });
  return root;
}

test('出口探测失败时试运行只报告未验证，不产生改挂', async (t) => {
  const root = poolFixture(t, [17001, 17002]);
  const result = spawnSync(process.execPath, [modulePath, '--root', root, 'auto-ip', '--dry-run'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.moved.length, 0);
  assert.equal(report.failed.length, 0);
  assert.ok(report.results.every(row => row.ip === '' && row.unverified), JSON.stringify(report.results));
});
