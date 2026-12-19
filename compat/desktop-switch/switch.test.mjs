import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createLab, select } from './switch.mjs';
import { officialLogin } from './official.mjs';

const a = { name: 'alpha', userId: 'fixture-user-a', workspaceId: 'fixture-shared-team', port: 19101 };
const b = { name: 'beta', userId: 'fixture-user-b', workspaceId: 'fixture-shared-team', port: 19102 };
const read = path => readFile(path, 'utf8');
const put = (path, data) => writeFile(path, data, { mode: 0o600 });
const token = (target, version) => JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: { account_id: target.workspaceId, refresh_token: 'synthetic-' + version,
    access_token: 'fixture.' + Buffer.from(JSON.stringify({ sub: 'subject-' + target.userId,
      'https://api.openai.com/auth': { chatgpt_user_id: target.userId } })).toString('base64url') + '.fixture' },
});
const pathFor = settings => join(settings.env.CODEX_HOME, 'auth.json');
async function lab(t) {
  const root = await createLab();
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const enroll = (root, target) => select(root, target, { authenticate: async ({ settings }) => {
  await put(pathFor(settings), token(target, 1));
  return target;
} });

test('A → B → A uses newest desktop and official refresh, shared project and isolated exits', async t => {
  const root = await lab(t);
  const first = await enroll(root, a);
  assert.equal(first.first, true);
  const shared = pathFor(first.settings);
  await put(shared, token(a, 2)); // Synthetic desktop refresh while A was active.
  await put(join(first.settings.env.CODEX_HOME, 'synthetic-thread'), 'fixture');
  const other = await enroll(root, b);
  assert.equal(other.settings.cwd, first.settings.cwd);
  assert.equal(other.settings.env.CODEX_ELECTRON_USER_DATA_PATH, first.settings.env.CODEX_ELECTRON_USER_DATA_PATH);
  assert.equal(pathFor(other.settings), shared);
  assert.equal(other.settings.env.HTTPS_PROXY, 'http://127.0.0.1:19102');
  assert.ok(other.settings.args.includes('--proxy-server=http://127.0.0.1:19102'));
  assert.equal(await read(shared), token(b, 1));
  const back = await select(root, a, { authenticate: async ({ first, settings }) => {
    assert.equal(first, false);
    assert.equal(settings.env.HTTP_PROXY, 'http://127.0.0.1:19101');
    assert.equal(settings.env.OPENAI_API_KEY, undefined);
    assert.notEqual(pathFor(settings), shared);
    assert.equal(await read(pathFor(settings)), token(a, 2));
    await put(pathFor(settings), token(a, 3));
    return a;
  } });
  assert.equal(back.first, false);
  assert.equal(await read(shared), token(a, 3));
  assert.equal(await read(join(back.settings.env.CODEX_HOME, 'synthetic-thread')), 'fixture');
  assert.deepEqual(await readdir(join(root, 'inactive')), ['beta.json']);
  assert.equal(await read(join(root, 'inactive', 'beta.json')), token(b, 1));
});

test('wrong official owner, wrong workspace, malformed files, cancellation and errors leave A intact', async t => {
  const root = await lab(t), current = pathFor((await enroll(root, a)).settings);
  const manifest = await read(join(root, 'lab.json'));
  for (const mode of ['owner', 'workspace', 'file', 'file-owner', 'cancel', 'error']) {
    const controller = new AbortController();
    await assert.rejects(select(root, b, { signal: controller.signal, authenticate: async ({ settings }) => {
      await put(pathFor(settings), token(mode === 'file' ? { ...b, workspaceId: 'other' } : mode === 'file-owner' ? a : b, 1));
      if (mode === 'cancel') controller.abort();
      if (mode === 'error') throw new Error('synthetic failure');
      return mode === 'owner' ? a : mode === 'workspace' ? { ...b, workspaceId: 'other' } : b;
    } }));
    assert.equal(await read(current), token(a, 1));
    assert.equal(await read(join(root, 'lab.json')), manifest);
    assert.ok(!(await readdir(root)).some(n => n.startsWith('candidate-') || n === 'switch.lock'));
  }
});

test('changed active subject, remapped bindings, concurrent writers and unsafe paths fail before login', async t => {
  const root = await lab(t), current = pathFor((await enroll(root, a)).settings);
  let calls = 0;
  const options = { authenticate: () => { calls++; throw new Error(); } };
  await assert.rejects(select(root, { ...a, port: b.port }, options));
  await assert.rejects(select(root, { ...b, port: a.port }, options));
  await assert.rejects(select(root, { ...b, name: '../escape' }, options));
  await put(current, token(b, 2));
  await assert.rejects(select(root, b, options));
  await put(current, token(a, 2));
  await mkdir(join(root, 'switch.lock'));
  await assert.rejects(select(root, b, options));
  await rm(join(root, 'switch.lock'), { recursive: true });
  await symlink(current, join(root, 'inactive', 'beta.json'));
  await assert.rejects(select(root, b, options));
  const foreign = await mkdtemp(join(tmpdir(), 'foreign-fixture-'));
  t.after(() => rm(foreign, { recursive: true, force: true }));
  await assert.rejects(select(foreign, a, options));
  assert.equal(calls, 0);
});

test('unconfirmed rotation preserves evidence and blocks stale replay', async t => {
  const root = await lab(t);
  await enroll(root, a);
  const current = pathFor((await enroll(root, b)).settings);
  await assert.rejects(select(root, a, { authenticate: async ({ settings }) => {
    await put(pathFor(settings), token(a, 9));
    throw new Error('synthetic disconnect');
  } }), /锁定/);
  assert.equal(await read(current), token(b, 1));
  const entries = await readdir(root);
  assert.ok(entries.includes('switch.lock'));
  assert.equal(await read(join(root, entries.find(n => n.startsWith('candidate-')), 'auth.json')), token(a, 9));
  await assert.rejects(enroll(root, a), { code: 'EEXIST' });
});

// This adapter test substitutes BOTH child process and browser. No executable,
// network, production directory or real credential is used.
for (const first of [true, false]) test('stdio protocol ' + (first ? 'first login' : 'reuse'), async t => {
  const root = await lab(t);
  const calls = [], opens = [];
  const url = 'https://auth.openai.com/oauth/authorize?state=fixture';
  const authenticate = input => officialLogin({ ...input, binary: join(root, 'never-executed') }, {
    timeout: 2000,
    browser(link, port, signal) {
      opens.push([link, port]);
      return { ready: true, closed: new Promise(resolve => signal.addEventListener('abort', resolve)) };
    },
    run(binary, args, opts) {
      assert.ok(args.includes('cli_auth_credentials_store="file"'));
      assert.equal(opts.env.CODEX_HOME, input.settings.env.CODEX_HOME);
      const child = Object.assign(new EventEmitter(), { pid: 10, stdin: new PassThrough(), stdout: new PassThrough() });
      child.kill = () => queueMicrotask(() => child.emit('close'));
      child.stdin.on('data', chunk => {
        const { id, method } = JSON.parse(chunk);
        calls.push(method);
        if (!id) return;
        const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
        if (method === 'account/login/start') {
          send({ method: 'account/login/completed', params: { loginId: 'other', success: false } });
          send({ id, result: { type: 'chatgpt', loginId: 'current', authUrl: url } });
          send({ method: 'account/login/completed', params: { loginId: 'current', success: true } });
        } else if (method === 'account/read') {
          send({ id, result: { account: { type: 'chatgpt' }, userId: a.userId,
            workspaceRouting: first ? { chatgptAccountId: a.workspaceId } : null } });
        } else if (method === 'accountSession/list') {
          send({ id, result: { activeSessionId: 's', sessions: [{ sessionId: 's', selectedWorkspaceAccountId: a.workspaceId }] } });
        } else send({ id, result: {} });
      });
      return child;
    },
  });
  if (!first) await enroll(root, a);
  await select(root, a, { authenticate: async input => {
    const identity = await authenticate(input);
    await put(pathFor(input.settings), token(a, 1));
    return identity;
  } });
  assert.deepEqual(opens, first ? [[url, a.port]] : []);
  assert.deepEqual(calls, ['initialize', 'initialized', ...(first ? ['account/login/start'] : []),
    'account/read', ...(first ? [] : ['accountSession/list'])]);
});
