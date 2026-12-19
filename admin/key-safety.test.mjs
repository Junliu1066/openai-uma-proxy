import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { keyStore } from './keys.mjs';

function fixture(t, pool = false) {
  const root = fs.mkdtempSync(join(tmpdir(), 'uma-key-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = pool ? 'pool' : 'alpha';
  const directory = join(root, pool ? 'admin-pool-key' : 'admin-keys');
  return {
    root, id, directory, store: keyStore(root, { pool }), vault: join(root, '.admin-key-vault'),
    main: join(directory, id), side: join(directory, `.${id}.enc`),
  };
}

const digest = key => createHash('sha256').update(key).digest('hex');

for (const pool of [false, true]) {
  const scope = pool ? '号池' : '固定账号';
  test(`${scope}：摘要主记录保持 64 字节，重开后可展示，撤销清理旁档`, t => {
    const { root, store, id, main, side, vault } = fixture(t, pool);
    assert.equal(store.version(id), null);
    const { key, version } = store.create(id, null);
    assert.equal(fs.readFileSync(main, 'utf8'), digest(key));
    for (const path of [main, side, vault]) {
      assert.equal(fs.statSync(path).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(path).includes(key), false);
    }
    assert.equal(store.version(id), version);
    assert.notEqual(version, digest(key));
    assert.notEqual(version, key);
    const next = keyStore(root, { pool });
    assert.equal(next.reveal(id), key);
    assert.equal(next.authorize(key), id);
    assert.deepEqual(Object.keys(next.metadata([id])[0]), ['id', 'createdAt']);
    next.revoke(id, version);
    assert.equal(store.authorize(key), undefined);
    assert.equal(store.reveal(id), null);
    assert.equal(fs.existsSync(side), false);
    assert.equal(fs.existsSync(main), false);
    store.revoke(id, null);
  });

  test(`${scope}：只读兼容旧摘要和开发版 AES-GCM 主记录`, t => {
    const { store, id, directory, main, vault } = fixture(t, pool);
    fs.mkdirSync(directory, { mode: 0o700 });
    const key = (pool ? 'uma-pool.' : `uma.${id}.`) + randomBytes(32).toString('hex');
    fs.writeFileSync(main, digest(key), { mode: 0o600 });
    assert.equal(store.authorize(key), id);
    assert.equal(store.reveal(id), null);
    assert.equal(fs.existsSync(vault), false);
    const wrapping = randomBytes(32), iv = randomBytes(12);
    fs.writeFileSync(vault, wrapping, { mode: 0o600 });
    const cipher = createCipheriv('aes-256-gcm', wrapping, iv);
    cipher.setAAD(Buffer.from(`${pool}:${id}`));
    const encrypted = Buffer.concat([cipher.update(key), cipher.final()]);
    const record = [digest(key), iv.toString('hex'), cipher.getAuthTag().toString('hex'), encrypted.toString('hex')].join(':');
    fs.writeFileSync(main, record);
    assert.equal(store.reveal(id), key);
    assert.equal(store.authorize(key), id);
    assert.equal(fs.readFileSync(main, 'utf8'), record);
    const rotated = store.create(id);
    assert.deepEqual(Object.keys(rotated), ['id', 'key']);
    assert.equal(fs.readFileSync(main, 'utf8'), digest(rotated.key));
    assert.equal(store.authorize(key), undefined);
  });
}

test('过期标签不能覆盖或撤销新钥；旧旁档或篡改过的摘要不能展示', t => {
  const { store, id, side, root } = fixture(t);
  const old = store.create(id, null);
  const stale = fs.readFileSync(side, 'utf8');
  const current = keyStore(root).create(id, old.version);
  for (const expected of [null, '', old.version]) {
    assert.throws(() => store.create(id, expected), { code: 'key_changed' });
    assert.throws(() => store.revoke(id, expected), { code: 'key_changed' });
  }
  assert.equal(store.reveal(id), current.key);
  fs.writeFileSync(side, stale);
  assert.equal(store.reveal(id), null);
  fs.writeFileSync(side, digest(current.key) + stale.slice(64));
  assert.throws(() => store.reveal(id), /Invalid key record/);
  assert.equal(store.authorize(current.key), id);
  assert.equal(store.authorize(old.key), undefined);
});

test('首签持锁时另一进程不能签发或撤销；账号解除登记时不签发', t => {
  const { root, id, main, store } = fixture(t);
  const module = new URL('./keys.mjs', import.meta.url).href;
  const guarded = keyStore(root, { beforeCreate(owner) {
    assert.equal(owner, id);
    const child = `import assert from 'node:assert/strict';
      import { keyStore } from ${JSON.stringify(module)};
      const store = keyStore(process.argv[1]);
      for (const method of ['create', 'revoke']) {
        assert.throws(() => store[method]('alpha', null), { code: 'key_busy' });
      }`;
    execFileSync(process.execPath, ['--input-type=module', '-e', child, root]);
    throw new Error('账号已删除');
  } });
  assert.throws(() => guarded.create(id, null), /账号已删除/);
  assert.equal(fs.existsSync(main), false);
  fs.mkdirSync(join(root, '.accounts.lock'));
  assert.throws(() => store.create(id, null), { code: 'key_busy' });
});

test('摘要最终提交失败会回滚旁档，并保留旧钥的鉴权和展示', t => {
  const { store, id, main, directory } = fixture(t);
  const old = store.create(id, null);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === main) throw new Error('模拟提交失败');
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => store.create(id, old.version), /模拟提交失败/); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(store.reveal(id), old.key);
  assert.equal(store.authorize(old.key), id);
  assert.deepEqual(fs.readdirSync(directory).sort(), ['.alpha.enc', 'alpha']);
  store.revoke(id);
  assert.equal(store.version(id), null);
});

test('回滚也失败时不销毁旧旁档备份，不允许下次操作覆盖现场', t => {
  const { store, id, directory, main, side } = fixture(t);
  const old = store.create(id, null);
  const backup = join(directory, '.alpha.lock', 'previous');
  const sealed = fs.readFileSync(side);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === main || from === backup) throw new Error('模拟磁盘故障');
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => store.create(id, old.version), /模拟磁盘故障/); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(store.authorize(old.key), id);
  assert.equal(store.reveal(id), null);
  assert.deepEqual(fs.readFileSync(backup), sealed);
  assert.throws(() => store.create(id, old.version), { code: 'key_busy' });
});

test('不安全的密钥库或旁档不能用于展示、轮换，也不影响已有鉴权', t => {
  const { store, id, vault, side } = fixture(t);
  const old = store.create(id, null);
  for (const path of [vault, side]) {
    fs.chmodSync(path, 0o644);
    assert.throws(() => store.reveal(id));
    assert.throws(() => store.create(id, old.version));
    assert.equal(store.authorize(old.key), id);
    fs.chmodSync(path, 0o600);
    assert.equal(store.reveal(id), old.key);
  }
});
