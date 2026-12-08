import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { officialLogin } from './official.mjs';
import { subject, launchSettings } from '../../admin/desktop-settings.mjs';
export { launchSettings };

const prefix = 'uma-desktop-lab-';
const config = 'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n[analytics]\nenabled = false\n';
const privateFile = { flag: 'wx', mode: 0o600 };
const ensure = ok => { if (!ok) throw new Error('隔离目录、账号身份或出口不匹配。'); };
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_.|:@-]{1,192}$/.test(value);
const alias = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(value);
const binding = t => identifier(t.userId) && identifier(t.workspaceId) &&
  Number.isInteger(t.port) && t.port > 0 && t.port <= 65535;
const same = (a, b) => a.userId === b.userId && a.workspaceId === b.workspaceId && a.port === b.port;

async function inspect(path, directory = false) {
  const st = await lstat(path);
  ensure(st.uid === process.getuid() && !(st.mode & 0o077) &&
    (directory ? st.isDirectory() : st.isFile() && st.nlink === 1 && st.size < 1024 * 1024));
}
async function read(path) {
  await inspect(path);
  return readFile(path, 'utf8');
}
async function optional(path) {
  try { return await read(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}
async function replace(path, contents) {
  const temp = path + '.' + randomUUID();
  await writeFile(temp, contents, privateFile);
  await rename(temp, path);
}

export async function createLab() {
  const root = await mkdtemp(join(await realpath(tmpdir()), prefix));
  for (const name of ['home', 'desktop', 'electron', 'project', 'inactive']) {
    await mkdir(join(root, name), { mode: 0o700 });
  }
  await writeFile(join(root, 'desktop', 'config.toml'), config, privateFile);
  await writeFile(join(root, 'lab.json'), JSON.stringify({ version: 1, active: null, accounts: {} }), privateFile);
  return root;
}

async function checkRoot(root) {
  const start = join(await realpath(tmpdir()), prefix);
  ensure(typeof root === 'string' && root.startsWith(start) &&
    /^[A-Za-z0-9]{6}$/.test(root.slice(start.length)) && await realpath(root) === root);
  for (const name of ['', 'home', 'desktop', 'electron', 'project', 'inactive']) await inspect(join(root, name), true);
  ensure(await read(join(root, 'desktop', 'config.toml')) === config);
}


// Preconditions for this isolated prototype: all consumers of the lab are
// stopped. The lock serializes switches only. It cannot stop a desktop writer.
export async function select(root, target, { binary, signal, authenticate = officialLogin } = {}) {
  ensure(alias(target.name) && binding(target));
  await checkRoot(root);
  const lock = join(root, 'switch.lock');
  await mkdir(lock, { mode: 0o700 });
  let stage, keep = false, original = null, committed = false, seeded = false;
  try {
    const manifest = join(root, 'lab.json'), before = await read(manifest), state = JSON.parse(before);
    ensure(state.version === 1 && state.accounts && (state.active === null || Object.hasOwn(state.accounts, state.active)));
    for (const [name, account] of Object.entries(state.accounts)) {
      ensure(alias(name) && binding(account) && identifier(account.subject));
      if (name === target.name) ensure(same(account, target));
      else ensure(account.port !== target.port && account.userId !== target.userId);
    }
    const known = Object.hasOwn(state.accounts, target.name) ? state.accounts[target.name] : null;
    const current = join(root, 'desktop', 'auth.json');
    const parked = name => join(root, 'inactive', name + '.json');
    const previous = await optional(current);
    if (state.active === null) ensure(previous === null);
    else {
      subject(previous, state.accounts[state.active]);
      ensure(await optional(parked(state.active)) === null);
    }
    const source = state.active === target.name ? current : parked(target.name);
    original = await optional(source);
    ensure(Boolean(known) === (original !== null));
    if (known) subject(original, known);
    stage = await mkdtemp(join(root, 'candidate-'));
    await writeFile(join(stage, 'config.toml'), config, privateFile);
    const credentials = join(stage, 'auth.json');
    if (known) {
      await writeFile(credentials, original, privateFile);
      seeded = true;
    }
    signal?.throwIfAborted();
    const identity = await authenticate({ binary, signal, first: !known, port: target.port,
      settings: launchSettings(root, target.port, stage) });
    // The adapter has stopped its writer before returning. Only now read the
    // newest file (the official process may have rotated the refresh token).
    const raw = await read(credentials);
    ensure(identity.userId === target.userId && identity.workspaceId === target.workspaceId);
    const owner = subject(raw, known ?? target);
    ensure(await read(manifest) === before && await optional(current) === previous && await optional(source) === original);
    signal?.throwIfAborted();
    // Leave the lock and evidence on an interrupted multi-file commit. Never
    // automatically replay a stale refresh token after a partial switch.
    keep = true;
    if (state.active && state.active !== target.name) await writeFile(parked(state.active), previous, privateFile);
    await replace(current, raw);
    if (known && source !== current) await unlink(source);
    state.accounts[target.name] = { userId: target.userId, workspaceId: target.workspaceId, port: target.port, subject: owner };
    state.active = target.name;
    await replace(manifest, JSON.stringify(state));
    committed = true;
    keep = false;
    return { first: !known, settings: launchSettings(root, target.port) };
  } finally {
    if (!committed && seeded) {
      // Rotation can invalidate the original even when later checks fail.
      // Preserve both versions privately and require explicit recovery.
      const candidate = await optional(join(stage, 'auth.json'));
      if (candidate !== original) keep = true;
    }
    if (!keep) {
      if (stage) await rm(stage, { recursive: true, force: true });
      await rmdir(lock);
    } else throw new Error('切换未完成。已保留隔离现场并锁定，请勿重试或复用旧凭证。');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, root, name, port, userId, workspaceId, binary, consent, ...extra] = process.argv.slice(2);
  const controller = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => controller.abort());
  try {
    if (action === 'init' && process.argv.length === 3) console.log(await createLab());
    else if (action === 'select' && consent === '--isolated-online' && !extra.length) {
      const result = await select(root, { name, port: Number(port), userId, workspaceId }, { binary, signal: controller.signal });
      console.log(result.first ? '已准备首次登录记录。桌面未启动。' : '已准备复用记录。桌面未启动。');
      console.log(JSON.stringify(result.settings));
    } else throw new Error();
  } catch {
    console.error('未完成。检查参数、身份与出口。若存在 switch.lock，请保留现场并停止重试。');
    process.exitCode = 1;
  }
}
