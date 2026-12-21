import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownsExecutorSocket } from '../runtime/executor-socket.mjs';
import { ensureWindowsRoot } from '../pool/private-fs.mjs';

// Redirect LOCALAPPDATA before loading the catalog so native tests never touch the user pool.
const base = realpathSync(mkdtempSync(join(tmpdir(), 'uma-bridge-')));
const previous = process.env.LOCALAPPDATA;
process.env.LOCALAPPDATA = base;
after(() => {
  if (previous === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = previous;
  rmSync(base,{recursive:true,force:true});
});
const { windowsBridge, windowsAuthorized } = await import('./bridge.mjs');
const { beginReauthorization } = await import('../pool/account-authorization.mjs');
const { loopbackRequest } = await import('../runtime/local-io.mjs');

const token = 'h.' + Buffer.from(JSON.stringify({ sub:'owner', exp:4102444800, 'https://api.openai.com/auth':{
  chatgpt_account_id:'team-a', chatgpt_plan_type:'team', chatgpt_user_id:'test',
} })).toString('base64url') + '.s';
const record = { type:'codex', refresh_token:'synthetic', access_token:token, account_id:'team-a', plan_type:'team' };
const save = (file, data) => writeFileSync(file, data, { mode:0o600 });
const end = child => once(child, 'close').then(([status]) => status);
function setup(t, enabled = true, initialized = true) {
  const root = process.platform === 'win32' ? ensureWindowsRoot() : mkdtempSync(join(base,'pool-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const build = join(root, '.build'), dir = join(root, 'accounts', 'alpha');
  mkdirSync(build);
  save(join(build,'cli-proxy-api.exe'), 'abc');
  save(join(build,'windows.sha256'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\r\n');
  save(join(root,'accounts.json'), JSON.stringify([{ id:'alpha', port:18400, enabled,
    environment:{proxyPort:7897, locale:'en_US.UTF-8', timezone:'UTC'} }]));
  if (initialized) {
    mkdirSync(join(dir, 'auth'), { recursive:true, mode:0o700 });
    save(join(dir,'client.key'), 'a'.repeat(64));
    save(join(dir,'auth','codex.json'), JSON.stringify(record));
  }
  return { root, dir, build, run:(op, launch) => windowsBridge(root, 'alpha', op, { build, launch }) };
}

test('verified direct executor is scoped to the registered workspace, exit and lock lifetime', async t => {
  const {root,dir,run} = setup(t);
  assert.equal(windowsAuthorized(root,'alpha'), true);
  const ready = Promise.withResolvers();
  const child = run('serve', (exe,args,opts) => {
    ready.resolve({exe,args,opts});
    return spawn(process.execPath, ['-e','process.stdin.resume()']);
  });
  const finished = end(child);
  t.after(() => child.kill());
  const {exe,args,opts} = await ready.promise;
  assert.equal(readFileSync(exe,'utf8'),'abc');
  assert.deepEqual(args,['--config',join(opts.cwd,'config.yaml'),'--local-model']);
  const config = JSON.parse(readFileSync(args[1]));
  assert.equal(config.server.host,'127.0.0.1'); assert.equal(config.server.port,18400);
  assert.equal(config.management['allow-remote'],false);
  assert.equal(config.requests['proxy-url'],'http://127.0.0.1:7897');
  assert.equal(config.oauth['auth-dir'], join(dir,'auth'));
  assert.deepEqual(config.access['api-keys'],['a'.repeat(64)]);
  assert.equal(opts.env.UMA_SELECTED_WORKSPACE,'team-a'); assert.equal(opts.env.UMA_SELECTED_PLAN,'team');
  assert.equal(opts.env.USERPROFILE,join(dir,'home')); assert.equal(opts.env.HTTPS_PROXY,undefined);
  assert.equal(opts.env.TZ,'UTC'); assert.equal(opts.env.LANG,'en_US.UTF-8');
  assert.equal(existsSync(join(dir,'lock','pid')),true);
  assert.equal(await end(run('serve')),1);
  assert.equal(existsSync(join(dir,'lock','pid')),true);
  child.kill('SIGTERM'); assert.notEqual(await finished,0);
  assert.equal(existsSync(opts.cwd),false); assert.equal(existsSync(join(dir,'lock')),false);
});

test('wrong hash, malformed digest, unknown entries, proxy conflicts and identity drift all fail closed', async t => {
  const {root,dir,build,run} = setup(t);
  let launches = 0;
  for (const hash of ['0'.repeat(64),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  app.exe']) {
    save(join(build,'windows.sha256'),hash);
    assert.equal(await end(run('serve', () => { launches++; })),1);
    assert.equal(existsSync(join(dir,'lock')),false);
  }
  assert.equal(launches,0);
  for (const change of [{proxy_url:'http://127.0.0.1:9999'}, {account_id:'other'}]) {
    save(join(dir,'auth','codex.json'),JSON.stringify({...record,...change}));
    assert.equal(windowsAuthorized(root,'alpha'),false);
  }
  save(join(dir,'auth','codex.json'), JSON.stringify(record));
  save(join(dir,'auth','extra'),''); assert.equal(windowsAuthorized(root,'alpha'),false);
});

test('login publishes only a validated staged credential, reauthorization leaves publication to console', async t => {
  const {root,dir,run} = setup(t,false,false);
  let staged, flags;
  const launch = (_exe,args) => {
    flags = args.slice(2);
    staged = JSON.parse(readFileSync(args[1])).oauth['auth-dir'];
    save(join(staged,'new.json'),JSON.stringify(record));
    return spawn(process.execPath,['-e','process.exit(0)']);
  };
  assert.equal(await end(run('login-manual', launch)),0);
  assert.deepEqual(flags,['--codex-login','--no-browser']);
  assert.notEqual(staged,join(dir,'auth')); assert.equal(existsSync(staged),false);
  assert.equal(windowsAuthorized(root,'alpha'),true);
  const replacement = await beginReauthorization(root,'alpha');
  try {
    assert.equal(await end(run('reauthorize', launch)),0);
    assert.equal(staged,join(dir,'lock','reauthorize','auth'));
    assert.equal(existsSync(join(staged,'new.json')),true);
    assert.equal(replacement.committed,false); assert.equal(existsSync(join(root,'.oauth-login.lock')),false);
  } finally { replacement.release(); }
});

test('canceling a direct OAuth child drains its pipes, drops staged credentials and releases both locks', async t => {
  const {root,dir,run} = setup(t,false,false);
  let actual;
  const login = run('login-manual', (_exe,args) => {
    const path = JSON.parse(readFileSync(args[1])).oauth['auth-dir'];
    save(join(path,'new.json'),JSON.stringify(record));
    actual = spawn(process.execPath,['-e',"process.stdin.on('data',chunk=>process.stdout.write(chunk))"]);
    return actual;
  });
  t.after(() => login.kill());
  const done = end(login);
  login.stdin.write('synthetic');
  const [data] = await once(login.stdout,'data');
  assert.equal(String(data),'synthetic'); assert.equal(login.pid,actual.pid);
  assert.equal(existsSync(join(root,'.oauth-login.lock','pid')),true);
  login.kill(); assert.equal(await done,1);
  assert.equal(actual.killed,true); assert.equal(windowsAuthorized(root,'alpha'),false);
  assert.equal(existsSync(join(root,'.oauth-login.lock')),false); assert.equal(existsSync(join(dir,'lock')),false);
});

test('Windows socket ownership requires the reverse established loopback tuple and exact direct PID', async () => {
  const socket = { localAddress:'127.0.0.1', remoteAddress:'127.0.0.1', localPort:50111, remotePort:18400 };
  const owns = text => ownsExecutorSocket(123,socket,async file => {
    assert.match(file,/netstat\.exe$/i); return {stdout:text};
  }, 'win32');
  assert.equal(await owns('  TCP    127.0.0.1:18400  127.0.0.1:50111  ESTABLISHED  123\r\n'),true);
  assert.equal(await owns('TCP 127.0.0.1:18400  127.0.0.1:50111 ESTABLISHED 1234'),false);
  assert.equal(await owns('TCP 127.0.0.1:18400  127.0.0.1:50112 ESTABLISHED 123'),false);
  assert.equal(await owns('TCP 127.0.0.1:18400  127.0.0.1:50111 TIME_WAIT 123'),false);
});

test('Windows model probing never presents the account key to a foreign listener', async t => {
  const requests = [];
  const server = createServer((req,res) => { requests.push(req.headers.authorization); res.writeHead(401).end(); });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  const {port} = server.address();
  const anonymous = await loopbackRequest(port,'/v1/models',{},'win32');
  anonymous.resume();
  assert.equal(anonymous.statusCode,401);
  await assert.rejects(loopbackRequest(port,'/v1/models',{key:'a'.repeat(64)},'win32'),/无法验证/);
  assert.deepEqual(requests,[undefined]);
});
