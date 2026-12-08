import { spawnSync } from 'node:child_process';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAccounts, validId } from '../pool/accounts.mjs';

const project = dirname(dirname(fileURLToPath(import.meta.url)));
const resident = join(project, 'admin', 'resident.mjs');
const label = 'com.uma.openai-uma-proxy.resident';
const basename = `${label}.plist`;
const gatewayPort = 18316;
const usage = '用法：node admin/launch-agent.mjs install (SLUG | --pool) | status | uninstall';
const validTarget = (target) => target === '--pool' || validId(target);
const describeTarget = (target) => target === '--pool' ? '号池模式，自动切换' : `固定账号 ${target}，不自动切换`;
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const xml = (value) => value.replace(/[&<>"']/g, (character) => entities[character]);
const unxml = (value) => value.replace(/&(amp|lt|gt|quot|apos);/g,
  (entity) => Object.keys(entities).find((key) => entities[key] === entity));

function plistFor(executable, target) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(executable)}</string>
    <string>${xml(resident)}</string>
    <string>${target}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(project)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(dirname(executable))}:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
</dict>
</plist>
`;
}

function launchctl(...args) {
  return spawnSync('/bin/launchctl', args, {
    encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' },
  });
}

function probePort(port) {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once('error', (error) => {
      reject(new Error(error.code === 'EADDRINUSE'
        ? `端口冲突：127.0.0.1:${port} 已被占用；不会停止现有进程。`
        : `无法核对 127.0.0.1:${port}（${error.code ?? '未知错误'}）。`));
    });
    socket.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      socket.close((error) => error ? reject(error) : resolve());
    });
  });
}

function directoryExists(path, uid) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022) !== 0) {
    throw new Error(`拒绝访问 ${path}：须为当前用户所有、不可由其他用户写入的真实目录。`);
  }
  return true;
}

function readPlist(path, uid) {
  const conflict = () => new Error(`plist 冲突：${path} 不是此项目生成的私有配置；不会覆盖或卸载。`);
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') throw conflict();
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600 || stat.size > 64 * 1024) {
      throw conflict();
    }
    const content = readFileSync(fd, 'utf8');
    const args = /<key>ProgramArguments<\/key>\n  <array>\n    <string>([^\n]*)<\/string>\n    <string>[^\n]*<\/string>\n    <string>([^\n]*)<\/string>/.exec(content);
    if (!args) throw conflict();
    const executable = unxml(args[1]);
    const target = args[2];
    if (!isAbsolute(executable) || !validTarget(target) || content !== plistFor(executable, target)) throw conflict();
    return { executable, target, dev: stat.dev, ino: stat.ino };
  } finally {
    closeSync(fd);
  }
}

function sameFile(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino && a.executable === b.executable && a.target === b.target;
}

function probeJob(call, service) {
  const result = call('print', service);
  if (!result.error && result.status === 0) {
    const output = result.stdout;
    const field = (name) => new RegExp(`^\\t${name} = (.+)$`, 'm').exec(output)?.[1];
    return {
      path: field('path'), state: field('state'),
      args: /^\targuments = \{\n([\s\S]*?)^\t\}$/m.exec(output)?.[1]
        .trimEnd().split('\n').map((line) => line.replace(/^\t\t/, '')),
    };
  }
  if (!result.error && result.status === 113 && result.stderr.includes(`Could not find service "${label}"`)) return null;
  throw new Error(`无法核对图形会话中的专用 LaunchAgent（launchctl print：${result.error?.code ?? result.status}）；请在当前用户的 macOS 图形会话重试。`);
}

function matchesJob(job, path, installed) {
  return installed && job?.path === path && job.args?.length === 3 &&
    job.args[0] === installed.executable && job.args[1] === resident && job.args[2] === installed.target;
}

function changeJob(call, ...args) {
  const result = call(...args);
  if (result.error || result.status !== 0) {
    throw new Error(`launchctl ${args[0]} 失败（${result.error?.code ?? result.status}）；未修改其他任务。`);
  }
}

// Dependencies are injectable for offline tests; the CLI exposes no overrides.
export async function runLaunchAgent(args, {
  platform = process.platform, identity = userInfo, call = launchctl, probe = probePort,
  accounts = readAccounts, executable = process.execPath,
} = {}) {
  const [command, target] = args;
  if (!(command === 'install' ? args.length === 2 && validTarget(target)
    : (command === 'status' || command === 'uninstall') && args.length === 1)) {
    throw new Error(usage);
  }
  if (platform !== 'darwin') throw new Error('此命令仅支持 macOS。');
  const { uid, homedir } = identity();
  if (uid <= 0) throw new Error('请使用普通用户运行，不要使用 sudo。');
  const library = join(realpathSync(homedir), 'Library');
  const agents = join(library, 'LaunchAgents');
  const path = join(agents, basename);
  const lock = join(agents, `.${label}.lock`);
  const staged = join(lock, basename);
  const domain = `gui/${uid}`;
  const service = `${domain}/${label}`;
  const job = () => probeJob(call, service);
  const file = () => readPlist(path, uid);
  const labelConflict = () => new Error(`标签冲突：${service} 已加载，但无法确认属于本项目；不会停止该任务。`);
  const hasLibrary = directoryExists(library, uid);
  const hasAgents = hasLibrary && directoryExists(agents, uid);

  if (command === 'status' || (command === 'uninstall' && !hasAgents)) {
    if (hasAgents && lstatSync(lock, { throwIfNoEntry: false })) {
      throw new Error(`另一项安装或卸载尚未结束，或上次操作异常退出；请先核对锁：${lock}`);
    }
    const installed = hasAgents ? file() : null;
    const loaded = job();
    if (loaded && !matchesJob(loaded, path, installed)) throw labelConflict();
    if (!installed) return `${label}：未安装。`;
    const state = !loaded ? '未加载' : loaded.state === 'running' ? '进程正在运行' : '已加载，进程未运行';
    return `${label}：已安装，${state}；${describeTarget(installed.target)}；推理地址 http://127.0.0.1:${gatewayPort}（未探测网关健康）。`;
  }

  let createdAgents = false;
  let complete = false;
  if (!hasAgents) {
    if (!hasLibrary) throw new Error(`当前用户的 Library 目录不存在：${library}`);
    // Reject known conflicts before creating an installation directory.
    if (job()) throw labelConflict();
    try {
      mkdirSync(agents, { mode: 0o700 });
      createdAgents = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    directoryExists(agents, uid);
  }
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`已有安装或卸载操作，未取得锁：${lock}`);
    if (createdAgents) rmdirSync(agents);
    throw error;
  }
  try {
    const installed = file();
    const loaded = job();
    if (loaded && !matchesJob(loaded, path, installed)) throw labelConflict();
    if (command === 'uninstall') {
      if (!installed) return `${label}：未安装。`;
      try {
        if (!sameFile(installed, file())) throw new Error('plist 已变化；未删除。');
        if (loaded) {
          changeJob(call, 'bootout', service);
          if (job()) throw new Error('标签仍已加载；保留 plist 以便核对。');
        }
        if (!sameFile(installed, file())) throw new Error('plist 已变化；未删除。');
        unlinkSync(path);
      } catch (error) {
        if (loaded) {
          try {
            if (!job()) {
              if (!sameFile(installed, file())) throw new Error('plist 已变化，不能重新加载。');
              changeJob(call, 'bootstrap', domain, path);
            }
            if (!matchesJob(job(), path, installed)) throw new Error('未能确认原任务仍在或已恢复。');
          } catch (rollback) {
            throw new Error(`${error.message} 自动回滚未完成：${rollback.message} 请运行 status 核对。`);
          }
          throw new Error(`${error.message} 已确认原任务仍在或已恢复。`);
        }
        throw error;
      }
      return `${label}：已卸载；未改动账号、密钥或其他任务。`;
    }
    if (installed) throw new Error(`已安装（${describeTarget(installed.target)}）；拒绝覆盖或切换模式。如需重新绑定，请先明确卸载。`);
    const rows = accounts();
    const account = target === '--pool' ? null : rows.find((row) => row.id === target);
    if (target !== '--pool' && !account?.enabled) throw new Error(`账号 ${target} 未登记或未启用；不会回退到其他账号。`);
    if (!lstatSync(resident, { throwIfNoEntry: false })?.isFile()) throw new Error('项目内的 resident.mjs 不存在或不是普通文件。');
    if (/[\u0000-\u001f\u007f]/.test(executable + project) || dirname(executable).includes(':')) {
      throw new Error('项目或 Node 路径含无法安全写入 LaunchAgent 的字符。');
    }
    await probe(gatewayPort);
    // Pool membership is dynamic: let the resident skip occupied backends individually.
    if (account) await probe(account.port);
    if (job()) throw labelConflict();

    const fd = openSync(staged, 'wx', 0o600);
    try {
      writeFileSync(fd, plistFor(executable, target));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const stagedFile = readPlist(staged, uid);
    try {
      linkSync(staged, path); // Atomic publication: never replace an existing plist.
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error(`plist 冲突：${path} 已存在；未覆盖。`);
      throw error;
    }
    try {
      changeJob(call, 'bootstrap', domain, path);
      if (!matchesJob(job(), path, stagedFile)) throw new Error('未能确认本项目的 LaunchAgent 已加载。');
    } catch (error) {
      try {
        const after = job();
        if (after && matchesJob(after, path, stagedFile) && sameFile(stagedFile, file())) {
          changeJob(call, 'bootout', service);
          if (job()) throw new Error('对应标签仍已加载。');
        } else if (after && (!after.path || after.path === path)) {
          throw labelConflict();
        }
        if (sameFile(stagedFile, file())) unlinkSync(path);
      } catch (rollback) {
        throw new Error(`${error.message} 自动回滚未完成：${rollback.message} 请运行 status 核对，勿停止不明任务。`);
      }
      throw new Error(`${error.message} 本次安装已回滚。`);
    }
    complete = true;
    return `${label}：已安装，${describeTarget(target)}；推理地址 http://127.0.0.1:${gatewayPort}。请使用 status 核对进程状态。`;
  } finally {
    if (lstatSync(staged, { throwIfNoEntry: false })) unlinkSync(staged);
    rmdirSync(lock);
    if (createdAgents && !complete) {
      try {
        rmdirSync(agents);
      } catch (error) {
        if (error.code !== 'ENOTEMPTY') throw error;
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(await runLaunchAgent(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
