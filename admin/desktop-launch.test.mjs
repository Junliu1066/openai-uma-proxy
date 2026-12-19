import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkDesktopConfig, createDesktopLauncher } from './desktop-launch.mjs';
import { installed, processState } from './desktop-macos.mjs';
import { DesktopLoginExpired } from './desktop-official.mjs';

const a = { id: 'alpha', userId: 'fixture-user-a', workspaceId: 'fixture-team', port: 19101 };
const b = { ...a, userId: 'fixture-user-b', port: 19102 };
const file = settings => join(settings.env.CODEX_HOME, 'auth.json');
const read = path => readFile(path, 'utf8');
const put = (path, text) => writeFile(path, text, { mode: 0o600 });
const credentials = (t, version = 1, exp) => JSON.stringify({ auth_mode: 'chatgpt', tokens: {
  account_id: t.workspaceId, refresh_token: 'fixture-' + version,
  access_token: 'fixture.' + Buffer.from(JSON.stringify({ sub: t.userId, exp,
    'https://api.openai.com/auth': { chatgpt_user_id: t.userId } })).toString('base64url') + '.fixture',
} });

// The local TOML parser reads only synthetic input. No real app, login, proxy,
// account directory, process enumeration or network access is needed.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'desktop-launch-test-'));
  const starts = [], logins = [], live = new Set(), controllers = [];
  const options = {
    root, waitMs: 1,
    find: async () => ({ app: '/fixture/ChatGPT', binary: '/fixture/codex' }),
    checkProxy: async port => { assert.ok([a.port, b.port].includes(port)); },
    authenticate: async input => {
      const target = input.port === a.port ? a : b;
      logins.push(input);
      if (input.first) await put(file(input.settings), credentials(target));
      return target;
    },
    start(app, settings) {
      assert.equal(app, '/fixture/ChatGPT');
      const child = Object.assign(new EventEmitter(), { pid: 500 + starts.length });
      starts.push(settings);
      live.add(child.pid);
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
    state: async pid => live.has(pid) ? 'running' : 'gone',
  };
  const build = overrides => {
    const controller = createDesktopLauncher({ ...options, ...overrides });
    controllers.push(controller);
    return controller;
  };
  t.after(async () => {
    await Promise.all(controllers.map(x => x.close()));
    await rm(root, { recursive: true, force: true });
  });
  return { root, starts, logins, live, build };
}

test('persistent official profiles isolate reused aliases, carry the latest desktop refresh and prevent duplicate starts', async t => {
  const f = await fixture(t), controller = f.build();
  assert.deepEqual(await controller.launch(a), { requested: true, alreadyRunning: false });
  const first = f.starts[0];
  assert.equal(first.env.CODEX_APP_SERVER_FORCE_CLI, '1');
  assert.equal(first.env.CODEX_APP_SERVER_USE_LOCAL_DAEMON, '0');
  assert.equal(first.env.OPENAI_API_KEY, undefined);
  assert.equal(first.env.HTTPS_PROXY, 'http://127.0.0.1:19101');
  assert.ok(first.args.includes('--proxy-server=' + first.env.HTTPS_PROXY));
  assert.ok(first.args.includes('--user-data-dir=' + first.env.CODEX_ELECTRON_USER_DATA_PATH));
  assert.match(await read(join(first.env.CODEX_HOME, 'config.toml')), /forced_chatgpt_workspace_id = "fixture-team"/);
  assert.notEqual(file(f.logins[0].settings), file(first));
  await assert.rejects(read(file(f.logins[0].settings)), { code: 'ENOENT' });
  await controller.close();
  const restarted = f.build();
  assert.equal((await restarted.launch(a)).alreadyRunning, true);
  await assert.rejects(restarted.launch({ ...a, forceLogin: true }), { code: 'desktop_running' });
  assert.equal(f.starts.length, 1);
  await restarted.launch(b);
  assert.notEqual(file(f.starts[1]), file(first));
  assert.notEqual(f.starts[1].env.CODEX_ELECTRON_USER_DATA_PATH, first.env.CODEX_ELECTRON_USER_DATA_PATH);
  assert.equal(f.starts[1].env.HTTPS_PROXY, 'http://127.0.0.1:19102');
  f.live.delete(500);
  await put(file(first), credentials(a, 2));
  await restarted.launch(a);
  assert.equal(file(f.starts[2]), file(first));
  assert.equal(await read(file(first)), credentials(a, 2));
  assert.deepEqual(f.logins.map(x => x.first), [true, true, false]);
});

test('wrong login, mismatched file, changed binding and failed reauthentication preserve the old record', async t => {
  const f = await fixture(t);
  await f.build().launch(a);
  f.live.clear();
  const current = file(f.starts[0]), before = await read(current);
  for (const mode of ['identity', 'file', 'workspace', 'changed', 'failure']) {
    let changed = false;
    const controller = f.build({ authenticate: async ({ settings }) => {
      await put(file(settings), credentials(mode === 'file' ? b : a, 3));
      if (mode === 'failure') throw new Error('sensitive-fixture');
      changed = mode === 'changed';
      return mode === 'identity' ? b : mode === 'workspace' ? { ...a, workspaceId: 'other' } : a;
    } });
    await assert.rejects(controller.launch({ ...a, forceLogin: true, ensureCurrent() {
      if (changed) throw new Error('sensitive-fixture');
    } }), error => !error.message.includes('sensitive-fixture') && error.code ===
      (mode === 'failure' ? 'desktop_login' : mode === 'changed' ? 'desktop_changed' : 'desktop_identity'));
    assert.equal(await read(current), before);
    assert.equal(f.starts.length, 1);
    assert.ok(!(await readdir(f.root)).includes('.oauth-login.lock'));
  }
  await assert.rejects(f.build({ authenticate: async () => { throw new DesktopLoginExpired(); } }).launch(a),
    { code: 'desktop_relogin' });
  await unlink(current);
  await assert.rejects(f.build().launch(a), { code: 'desktop_relogin' });
  await f.build().launch({ ...a, forceLogin: true });
  assert.equal(await read(current), before);
});

test('cancellation stops preparation, releases both locks and allows a fresh attempt', async t => {
  const f = await fixture(t), waiting = Promise.withResolvers(), abort = new AbortController();
  const controller = f.build({ authenticate: ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error()));
    waiting.resolve();
  }) });
  const pending = controller.launch({ ...a, signal: abort.signal });
  await waiting.promise;
  await assert.rejects(controller.launch(a), { code: 'desktop_busy' });
  await assert.rejects(f.build().launch(a), { code: 'desktop_busy' });
  await assert.rejects(f.build().launch(b), { code: 'desktop_busy' });
  abort.abort();
  await assert.rejects(pending, { code: 'desktop_cancelled' });
  assert.equal(f.starts.length, 0);
  await f.build().launch(a);
});

test('blocked proxy, unsafe directory, launch errors and unconfirmed child never report readiness', async t => {
  const f = await fixture(t);
  await assert.rejects(f.build({ checkProxy: async () => { throw new Error(); } }).launch(a), { code: 'desktop_proxy' });
  assert.equal(f.logins.length, 0);
  await assert.rejects(f.build({ start() {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('error', new Error('private')));
    return child;
  } }).launch(a), { code: 'desktop_failed' });
  await assert.rejects(f.build({ state: async () => 'starting' }).launch(a), { code: 'desktop_unknown' });
  await assert.rejects(f.build({ state: async () => 'wrong_proxy' }).launch(a), { code: 'desktop_running' });
  assert.equal(f.starts.length, 1);
  f.live.clear();
  const current = file(f.starts[0]);
  await unlink(current);
  await symlink(join(f.root, 'absent'), current);
  await assert.rejects(f.build().launch(a), { code: 'desktop_storage' });
});

test('installed application requires trusted signing identity, packaged CLI and isolation support', async () => {
  const calls = [];
  const run = async (path, args) => { calls.push([path, args]); return { stdout: 'ChatGPT\n' }; };
  const archive = async () => Buffer.from('CODEX_HOME CODEX_ELECTRON_USER_DATA_PATH --user-data-dir CODEX_APP_SERVER_FORCE_CLI');
  const result = await installed(run, archive, async () => {});
  assert.equal(result.app, '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT');
  assert.match(result.binary, /CodexCLI\.app\/Contents\/MacOS\/codex$/);
  assert.equal(calls[0][0], '/usr/bin/codesign');
  assert.match(calls[0][1].join(' '), /com\.openai\.codex.*2DC432GLL2/);
  await assert.rejects(installed(async () => { throw new Error(); }, archive, async () => {}));
  await assert.rejects(installed(run, async () => Buffer.from('CODEX_HOME'), async () => {}));
});

test('PID inspection requires exact app, isolated profile and proxy plus an app-server child', async () => {
  const args = ['--user-data-dir=/fixture/one', '--proxy-server=http://127.0.0.1:7890'];
  const app = '/fixture/ChatGPT.app/Contents/MacOS/ChatGPT';
  const base = '/fixture/ChatGPT.app/Contents/Resources/codex-cli/';
  const binary = 'CodexCLI.app/Contents/MacOS/codex';
  const inspect = (line, child = base + binary + ' app-server') => processState(501, app, { args }, async (path, options) => {
    assert.ok(options.includes('501'));
    if (path === '/bin/ps') return { stdout: line };
    assert.equal(path, '/usr/bin/pgrep');
    const pattern = new RegExp(options.at(-1).replaceAll('[:space:]', '\\s'));
    if (!pattern.test(child)) throw Object.assign(new Error(), { code: 1 });
  });
  const own = app + ' ' + args.join(' ');
  assert.equal(await inspect(own), 'running');
  assert.equal(await inspect(own, base + 'bin/../' + binary + ' -c features.code_mode_host=true app-server --analytics-default-enabled'), 'running');
  for (const other of ['/tmp/codex app-server', '/tmp/tool ' + base + binary + ' app-server',
    base + binary + ' exec app-server', base + binary + ' app-server-other',
    base.replace('ChatGPT.app', 'ChatGPTXapp') + binary + ' app-server']) {
    assert.equal(await inspect(own, other), 'starting');
  }
  assert.equal(await inspect(own, false), 'starting');
  assert.equal(await inspect(own.replace('one', 'one-other')), 'unknown');
  assert.equal(await inspect(own.replace('7890', '7891')), 'wrong_proxy');
});

test('TOML equivalents preserve projects, but custom routes, identity overrides and invalid TOML block launch', async t => {
  const f = await fixture(t);
  await f.build().launch(a);
  const path = join(f.starts[0].env.CODEX_HOME, 'config.toml');
  const config = (await read(path)).replaceAll('"', "'").replace('forced_login_method', '"forced_login_method"');
  const projects = "\n[projects.'/fixture/project']\ntrust_level = 'trusted'\n";
  const valid = config + '"model_provider" = "openai" # default\n' + projects;
  await put(path, valid);
  f.live.clear();
  await f.build().launch(a);
  assert.equal(await read(path), valid);
  f.live.clear();
  for (const override of [
    '"model_provider" = "alternate"', 'openai_base_url = "https://example.invalid"',
    '"chatgpt_base_url" = "https://example.invalid"', 'model_providers.openai.base_url = "https://example.invalid"',
    'profiles.demo.model_provider = "alternate"', 'profiles.demo.forced_login_method = "api"',
    'profiles.demo.cli_auth_credentials_store = "keyring"', 'profiles.demo.forced_chatgpt_workspace_id = "other"',
    '"openai\\u005fbase_url" = "https://example.invalid"', 'bad = [',
  ]) {
    const edited = config + override + projects;
    await put(path, edited);
    await assert.rejects(f.build().launch(a), { code: 'desktop_config' });
    assert.equal(await read(path), edited);
  }
  assert.equal(f.starts.length, 2);
  assert.equal(f.logins.length, 2);
});

test('missing TOML parser fails closed without passing config on the command line', async () => {
  await assert.rejects(checkDesktopConfig('private-fixture', a.workspaceId, (path, args, opts, done) => {
    assert.ok(!args.join(' ').includes('private-fixture'));
    assert.ok(args.includes('-I'));
    done(new Error('missing'));
    return {};
  }), { code: 'desktop_parser' });
});

test('a configuration change during authorization blocks publication and launch', async t => {
  const f = await fixture(t);
  await f.build().launch(a);
  f.live.clear();
  const home = f.starts[0].env.CODEX_HOME, path = join(home, 'config.toml');
  const before = await read(file(f.starts[0]));
  const controller = f.build({ authenticate: async ({ settings }) => {
    await put(file(settings), credentials(a, 3));
    await put(path, await read(path) + 'openai_base_url = "https://example.invalid"\n');
    return a;
  } });
  await assert.rejects(controller.launch({ ...a, forceLogin: true }), { code: 'desktop_config' });
  assert.equal(await read(file(f.starts[0])), before);
  assert.equal(f.starts.length, 1);
});

test('expired access requests official refresh, blocks stale results and accepts the new file', async t => {
  const f = await fixture(t);
  await f.build().launch(a);
  f.live.clear();
  const path = file(f.starts[0]);
  await put(path, credentials(a, 2, 1));
  const stale = f.build({ authenticate: async input => {
    assert.equal(input.refreshToken, true);
    return a;
  } });
  await assert.rejects(stale.launch(a), { code: 'desktop_relogin' });
  assert.equal(f.starts.length, 1);
  const fresh = f.build({ authenticate: async input => {
    assert.equal(input.refreshToken, true);
    await put(file(input.settings), credentials(a, 3, Math.floor(Date.now() / 1000) + 3600));
    return a;
  } });
  await fresh.launch(a);
  assert.equal(f.starts.length, 2);
});
