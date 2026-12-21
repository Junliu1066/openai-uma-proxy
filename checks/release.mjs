// Build a runtime inventory from Git, never from account data or build caches.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const directories = new Set(['admin','runtime','pool','ops','compat','clients','catalogs','windows']);
const extensions = /\.(?:m?js|css|html|json|sh|py|patch|go|ps1|cmd)$/;
export const runtimeFile = path => !path.endsWith('.test.mjs') && !path.endsWith('_test.go') &&
  extensions.test(path) && (!path.includes('/') || directories.has(path.split('/')[0]));
const sha = data => createHash('sha256').update(data).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd:root, maxBuffer:16*1024*1024 });

export function inventory(dir) {
  const result = new Map();
  function visit(path) {
    for (const name of readdirSync(join(dir, path))) {
      if (name.startsWith('.') || name === 'node_modules' || name === '__pycache__') continue;
      const relative = path ? `${path}/${name}` : name;
      if (!path && !directories.has(name) && !runtimeFile(name)) continue;
      const absolute = join(dir, relative), stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) throw Error(`拒绝链接：${relative}`);
      if (stat.isDirectory()) visit(relative);
      else if (runtimeFile(relative)) {
        if (!stat.isFile()) throw Error(`异常文件：${relative}`);
        result.set(relative, sha(readFileSync(absolute)));
      }
    }
  }
  visit('');
  return result;
}

export function compare(expected, actual) {
  const delta = { missing:[], changed:[], extra:[] };
  for (const [name, hash] of expected) {
    if (!actual.has(name)) delta.missing.push(name);
    else if (actual.get(name) !== hash) delta.changed.push(name);
  }
  for (const name of actual.keys()) if (!expected.has(name)) delta.extra.push(name);
  return delta;
}
function verify(expected, dir) {
  const delta = compare(expected, inventory(dir));
  if (Object.values(delta).some(paths => paths.length)) throw Error(`运行文件不一致：${JSON.stringify(delta)}`);
}
function main([command, target]) {
  if (!['check','manifest','compare'].includes(command) || (command === 'compare') !== Boolean(target)) {
    throw Error('用法：node checks/release.mjs check | manifest | compare <安装目录>');
  }
  if (git('rev-parse','--show-toplevel').toString().trim() !== root || git('status','--porcelain','--untracked-files=all').length) {
    throw Error('必须使用干净、独立的主版 Git 工作树，先检查未提交或未纳管的文件。');
  }
  const commit = git('rev-parse','HEAD').toString().trim();
  const version = JSON.parse(git('show',`${commit}:package.json`)).version;
  if (!/^\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?$/.test(version)) throw Error('版本号无效');
  const tag = `v${version}`;
  const tags = git('tag','--list',tag).toString().trim();
  if (tags && git('rev-parse',`${tag}^{commit}`).toString().trim() !== commit) throw Error('当前版本号已绑定其他提交，请递增版本');
  if (command !== 'check' && !tags) throw Error('未打对应版本标签，不能导出或核验安装版');
  const names = git('ls-tree','-r','--name-only','-z',commit).toString().split('\0').filter(runtimeFile);
  for (const entry of ['admin/server.mjs','admin/resident.mjs','admin/web/app.js','pool/gateway.mjs','runtime/quota-reader.mjs','pool/quota-availability.mjs']) {
    if (!names.includes(entry)) throw Error(`缺少必要入口：${entry}`);
  }
  const files = new Map(names.map(name => [name, sha(git('show',`${commit}:${name}`))]));
  verify(files, root);
  if (command === 'compare') {
    const dir = realpathSync(target);
    if (dir === root) throw Error('不能用源码目录冒充安装目录');
    verify(files, dir);
  }
  const summary = { version, commit, tagged:Boolean(tags), count:files.size,
    sha256:sha(JSON.stringify([...files])), installedMatch:command === 'compare' ? true : undefined };
  console.log(JSON.stringify(command === 'manifest' ? {...summary, files:Object.fromEntries(files)} : summary, null, 2));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode=1; }
}
