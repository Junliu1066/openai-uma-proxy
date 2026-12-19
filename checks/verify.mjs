// Run from any directory. Only discover tests in this independent source tree.
import { spawnSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const mode = process.argv[2];
if (!['all', 'offline', 'digest'].includes(mode)) throw new Error('Usage: node checks/verify.mjs offline|all|digest');
const sourceFiles = () => globSync(['**/*.mjs', '**/*.js', '**/*.css', '**/*.html', '**/*.sh', '**/*.json', '**/*.py', '**/*.patch', '**/*.go'],
  { cwd: root, exclude: ['**/node_modules/**', '**/.*/**'] }).sort();
const files = sourceFiles();
function fingerprint(paths = sourceFiles()) {
  const sha = createHash('sha256');
  for (const file of paths) sha.update(file).update('\0').update(readFileSync(join(root, file))).update('\0');
  return sha.digest('hex');
}
const before = fingerprint(files);
console.log(`${files.length} source files | SHA-256 ${before}`);
if (mode !== 'digest') {
  const tests = files.filter(path => path.endsWith('.test.mjs'));
  const machineOnly = ['真实 (?:claude|codex|opencode) 使用新预设', '本机真实 Codex CLI', '固定版 HTTP 两跳：',
    '账号切换器在不同桌面窗口宽度', '账号历史在桌面和窄屏'];
  const args = ['--test', '--test-concurrency=1', '--test-reporter=spec'];
  if (mode === 'offline') {
    // Keep all mock cases in the same suites. Only these named host integration
    // cases require Chrome, a particular client binary, or macOS Seatbelt.
    args.push('--test-skip-pattern=^(?:' + machineOnly.join('|') + ')');
    console.log('Host-only cases excluded:', machineOnly.join(' / '));
  }
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', EGRESS_TEST_PYTHON: process.env.EGRESS_TEST_PYTHON || 'python3' };
  for (const name of Object.keys(env)) if (name.startsWith('UMA_')) delete env[name];
  const run = spawnSync(process.execPath, [...args, ...tests], {
    cwd: root, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 300_000,
  });
  if (run.error) throw run.error;
  const output = run.stdout + run.stderr;
  for (const line of output.split('\n')) if (line && !line.startsWith('✔ ')) console.log(line);
  const skipped = Number(output.match(/ℹ skipped (\d+)/)?.[1]);
  const failed = Number(output.match(/ℹ fail (\d+)/)?.[1]);
  if (run.status !== 0 || failed !== 0 || skipped !== 0 || !output.includes('ℹ tests ')) {
    console.error('Not all selected cases passed. Review failures, host prerequisites and skips above.');
    process.exitCode = 1;
  }
  if (before !== fingerprint()) {
    console.error('Source changed during tests. Re-run against a stable tree.');
    process.exitCode = 1;
  }
}
