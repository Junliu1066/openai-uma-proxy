import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter, isAbsolute } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Build only in a newly allocated session. Never read an existing profile or store the bearer in a config.
export function prepare(client, { model, key, port = '18316', parent = tmpdir(), path = process.env.PATH }) {
  if (!['claude', 'codex', 'opencode'].includes(client)) throw Error('客户端须为 claude、codex 或 opencode');
  if (!/^gpt-[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(model ?? '')) throw Error('请指定该账号目录中的 GPT 模型 ID');
  // Local shape check only; the gateway remains responsible for authenticating the digest.
  const parts = typeof key === 'string' ? key.split('.') : [];
  if (parts.length !== 3 || parts[0] !== 'uma' || parts[1].length > 64 ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/.test(parts[1]) || !/^[a-f0-9]{64}(?![\s\S])/.test(parts[2])) {
    throw Error('请使用账号接入配置签发的固定用户 Key（不接受号池或启动 Key）');
  }
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw Error('无效的回环端口');
  const root = `http://127.0.0.1:${port}`, home = mkdtempSync(join(parent, 'uma-client-'));
  const cwd = join(home, 'work'); mkdirSync(cwd, { mode: 0o700 });
  const env = { HOME: home, PATH: path.split(delimiter).filter(isAbsolute).join(delimiter), TERM: process.env.TERM || 'xterm-256color',
    XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state') };
  // Non-gateway HTTP traffic is not part of these presets. This is not an OS network sandbox.
  env.HTTP_PROXY = env.HTTPS_PROXY = env.ALL_PROXY = 'http://127.0.0.1:1'; env.NO_PROXY = '127.0.0.1';
  let args = [];
  if (client === 'claude') {
    Object.assign(env, { CLAUDE_CONFIG_DIR: join(home, 'claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ANTHROPIC_BASE_URL: root, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_MODEL: model, ANTHROPIC_SMALL_FAST_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model, CLAUDE_CODE_SUBAGENT_MODEL: model });
    args = ['--model', model, '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];
  } else if (client === 'codex') {
    env.CODEX_HOME = join(home, 'codex'); mkdirSync(env.CODEX_HOME, { mode: 0o700 }); env.UMA_CODEX_GATEWAY_KEY = key;
    writeFileSync(join(env.CODEX_HOME, 'config.toml'), `model = "${model}"\nmodel_provider = "uma_fixed"\n[model_providers.uma_fixed]\nname = "UMA"\nbase_url = "${root}/v1"\nenv_key = "UMA_CODEX_GATEWAY_KEY"\nwire_api = "responses"\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n[analytics]\nenabled = false\n`, { mode: 0o600, flag: 'wx' });
    args = ['--strict-config'];
  } else {
    env.OPENCODE_CONFIG = join(home, 'opencode.json'); env.UMA_CODEX_GATEWAY_KEY = key;
    env.OPENCODE_DISABLE_MODELS_FETCH = 'true'; env.OPENCODE_DISABLE_AUTOUPDATE = 'true';
    writeFileSync(env.OPENCODE_CONFIG, JSON.stringify({ enabled_providers: ['uma'], share: 'disabled', autoupdate: false,
      provider: { uma: { npm: '@ai-sdk/openai-compatible', name: 'UMA', options: { baseURL: `${root}/v1`, apiKey: '{env:UMA_CODEX_GATEWAY_KEY}' }, models: { [model]: { name: model } } } },
      model: `uma/${model}`, small_model: `uma/${model}` }, null, 2), { mode: 0o600, flag: 'wx' });
  }
  return { home, cwd, env, args };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [client, ...args] = process.argv.slice(2);
    const session = prepare(client, { model: process.env.UMA_GPT_MODEL, key: process.env.UMA_CODEX_GATEWAY_KEY, port: process.env.UMA_GATEWAY_PORT });
    console.error(`独立会话目录（退出后保留，请按需清理）：${session.home}`);
    const result = spawnSync(client, [...session.args, ...args], { cwd: session.cwd, env: session.env, stdio: 'inherit' });
    if (result.error) throw Error(`无法启动 ${client}：${result.error.code}`);
    process.exitCode = result.status ?? 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
