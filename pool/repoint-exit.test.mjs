import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { repointExit, ExitError } from './auto-egress.mjs';

const helper = fileURLToPath(new URL('./provision-egress.py', import.meta.url));

// 改挂的成败决定账号会不会跟别人共用公网 IP，这里把 Node 与 Python 之间的契约钉死。
function fixture(t, { answer, exit }) {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'codex-repoint-')));
  t.after(() => import('node:fs/promises').then(({ rm }) => rm(temporary, { recursive: true })));
  const root = join(temporary, 'pool state');
  mkdirSync(root, { recursive: true });
  const fake = join(temporary, 'fake-python');
  writeFileSync(fake, `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${answer}'\nexit ${exit}\n`);
  chmodSync(fake, 0o755);
  writeFileSync(join(root, 'auto-egress.json'), JSON.stringify({ python: fake, source: '/dev/null' }));
  return root;
}

test('出口助手回报成功时如实返回节点和 IP', async (t) => {
  const root = fixture(t, { answer: '{"node":"新加坡642 中继","ip":"50.7.252.188"}', exit: 0 });
  assert.deepEqual(await repointExit(root, { port: 17921 }), { node: '新加坡642 中继', ip: '50.7.252.188' });
});

test('出口助手报错时抛出可直接展示的原因', async (t) => {
  const root = fixture(t, { answer: '{"error":"没有找到公网 IP 未被占用且实测可用的节点"}', exit: 1 });
  await assert.rejects(repointExit(root, { port: 17921 }), (error) => {
    assert.ok(error instanceof ExitError);
    assert.match(error.message, /未被占用/);
    return true;
  });
});

test('出口助手输出无法识别时不当成功', async (t) => {
  const root = fixture(t, { answer: 'not json at all', exit: 0 });
  await assert.rejects(repointExit(root, { port: 17921 }), /无法识别/);
});

test('出口助手没有任何输出时明确报告未确认', async (t) => {
  const root = fixture(t, { answer: '', exit: 1 });
  await assert.rejects(repointExit(root, { port: 17921 }), /未能确认改挂结果|提前退出/);
});

// Python 侧：观测结果必须统一成文本，否则 JSON 序列化会炸、usedIps 比对会静默失效。
const probe = `
import importlib.util, ipaddress, json, sys
module_path, root = sys.argv[1], sys.argv[2]
spec = importlib.util.spec_from_file_location('provision_egress', module_path)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

m.free_port = lambda used: 19000
m.launch = lambda *args, **kwargs: None
m.stable = lambda port, samples: True
m.swap = lambda binary, path, port, proxy: b''
m.restart = lambda *args: None
m.observe = lambda port: ipaddress.IPv4Address('198.51.100.7')

blocked = None
try:
    m.repoint(__import__('pathlib').Path(root), dict(port=17999, usedIps=['198.51.100.7'], samples=1))
except m.Problem as error:
    blocked = str(error)

free = m.repoint(__import__('pathlib').Path(root), dict(port=17999, usedIps=[], samples=1))
print(json.dumps(dict(blocked=blocked, free=free, encoded=json.dumps(free))))
`;

function pythonWithYaml() {
  for (const candidate of ['/usr/local/bin/python3', 'python3']) {
    if (candidate !== 'python3' && !existsSync(candidate)) continue;
    const check = spawnSync(candidate, ['-c', 'import yaml'], { encoding: 'utf8' });
    if (check.status === 0) return candidate;
  }
  return null;
}

test('出口脚本把观测地址当文本比对，并拒绝已被占用的 IP', async (t) => {
  const python = pythonWithYaml();
  if (!python) {
    t.diagnostic('本机没有带 PyYAML 的 python3，Python 侧用例被跳过：这条覆盖了改挂回报的序列化与 IP 占用闸门');
    t.skip('缺少带 PyYAML 的 python3');
    return;
  }
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'codex-repoint-py-')));
  t.after(() => import('node:fs/promises').then(({ rm }) => rm(temporary, { recursive: true })));
  const root = join(temporary, 'root');
  const portDir = join(root, 'com.uma.codex-account-egress.17999');
  mkdirSync(portDir, { recursive: true });
  writeFileSync(join(portDir, 'config.yaml'), 'listeners:\n- port: 17999\n  proxy: 旧节点\n');
  writeFileSync(join(root, 'auto-egress.json'), JSON.stringify({
    binary: '/bin/echo', source: join(temporary, 'source.yaml'), python,
  }));
  writeFileSync(join(temporary, 'source.yaml'), 'proxies:\n- name: 新节点\n  type: ss\n- name: 坏节点\n  type: ss\n');
  const script = join(temporary, 'probe.py');
  writeFileSync(script, probe);

  const result = spawnSync(python, [script, helper, root], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const output = JSON.parse(result.stdout);
  assert.match(output.blocked ?? '', /未被占用/, '已被占用的 IP 必须被拒绝');
  assert.deepEqual(output.free, { node: '新节点', ip: '198.51.100.7' });
  assert.match(output.encoded, /198\.51\.100\.7/, '回报必须能直接序列化成 JSON');
});
