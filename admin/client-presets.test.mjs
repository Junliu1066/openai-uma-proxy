import test from 'node:test';
import assert from 'node:assert/strict';
import { accessSync, constants, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, delimiter, isAbsolute } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { prepare } from '../clients/run.mjs';

const model = 'gpt-fixture', key = `uma.demo-1.${'a'.repeat(64)}`, exec = promisify(execFile);
function temporary(t) {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), 'uma-preset-test-'));
  t.after(() => rmSync(parent, { recursive: true, force: true })); return parent;
}
function preset(t, client) { return prepare(client, { parent: temporary(t), model, key }); }

test('Claude Code 各档、子代理与显式模型共用网关根地址和同一 GPT', t => {
  const { env, args } = preset(t, 'claude');
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:18316'); assert.equal(env.ANTHROPIC_AUTH_TOKEN, key);
  assert.equal(env.ANTHROPIC_API_KEY, undefined); assert.deepEqual(args.slice(0, 2), ['--model', model]);
  for (const field of ['ANTHROPIC_MODEL','ANTHROPIC_SMALL_FAST_MODEL','ANTHROPIC_DEFAULT_HAIKU_MODEL','ANTHROPIC_DEFAULT_SONNET_MODEL','ANTHROPIC_DEFAULT_OPUS_MODEL','CLAUDE_CODE_SUBAGENT_MODEL']) assert.equal(env[field], model);
});
test('Codex 的私有配置使用环境密钥与 Responses，不使用 WebSocket', t => {
  const { env } = preset(t, 'codex'), config = readFileSync(join(env.CODEX_HOME, 'config.toml'), 'utf8');
  for (const line of [`model = "${model}"`, 'env_key = "UMA_CODEX_GATEWAY_KEY"','wire_api = "responses"','base_url = "http://127.0.0.1:18316/v1"','supports_websockets = false']) assert.ok(config.split('\n').includes(line));
  assert.equal(env.UMA_CODEX_GATEWAY_KEY, key); assert.equal(config.includes(key), false);
});
test('OpenCode 仅启用本机兼容提供商，主模型与小模型均已声明', t => {
  const { env } = preset(t, 'opencode'), cfg = JSON.parse(readFileSync(env.OPENCODE_CONFIG));
  assert.deepEqual(cfg.enabled_providers, ['uma']); assert.equal(cfg.model, `uma/${model}`); assert.equal(cfg.small_model, cfg.model);
  assert.deepEqual(Object.keys(cfg.provider.uma.models), [model]); assert.equal(cfg.provider.uma.npm, '@ai-sdk/openai-compatible');
  assert.deepEqual(cfg.provider.uma.options, { baseURL: 'http://127.0.0.1:18316/v1', apiKey: '{env:UMA_CODEX_GATEWAY_KEY}' });
  assert.equal(env.UMA_CODEX_GATEWAY_KEY, key); assert.equal(JSON.stringify(cfg).includes(key), false);
});
test('新会话隔离 HOME 和工作目录，拒绝无效输入且不落盘', t => {
  const opts = { parent: temporary(t), model, key };
  for (const input of [{ key:'' }, { model:'gpt-id\nkey' }, { port: '65536' }, { port: 'example.org' }]) assert.throws(() => prepare('codex', { ...opts, ...input }));
  assert.throws(() => prepare('other', opts)); assert.deepEqual(readdirSync(opts.parent), []);
  const a = prepare('claude', opts), b = prepare('codex', opts);
  assert.notEqual(a.home,b.home); assert.equal(statSync(b.home).mode & 0o077, 0);
  for (const s of [a,b]) { assert.equal(s.env.HOME,s.home); assert.equal(dirname(s.cwd),s.home); assert.deepEqual(readdirSync(s.cwd),[]); }
});

test('三端拒绝池、启动、内部或格式错误的凭据，不创建会话', t => {
  const parent = temporary(t), hex = 'a'.repeat(64);
  for (const client of ['claude', 'codex', 'opencode']) {
    for (const invalid of [`uma-pool.${hex}`, `launch.demo.${hex}`, `pool.demo.${hex}`, `uma.-a.${hex}`, `uma.${'a'.repeat(65)}.${hex}`, key + '\n', key.slice(0,-1), undefined]) {
      assert.throws(() => prepare(client, { parent, model, key: invalid }), /固定用户 Key/);
    }
  }
  assert.deepEqual(readdirSync(parent), []);
});

function executable(name) {
  for (const dir of (process.env.PATH || '').split(delimiter).filter(isAbsolute)) {
    const path = join(dir, name); try { accessSync(path, constants.X_OK); return realpathSync(path); } catch { /* not installed here */ }
  }
}
function fixtureEvents(client) {
  if (client === 'codex') return 'data: {"type":"response.completed","response":{"id":"resp_fixture","status":"completed","output":[]}}\n\n';
  if (client === 'opencode') {
    const event = (delta,finish_reason) => `data: ${JSON.stringify({id:'chatcmpl_fixture',object:'chat.completion.chunk',created:1,model,choices:[{index:0,delta,finish_reason}]})}\n\n`;
    return event({role:'assistant',content:'LOCAL_OK'},null) + event({},'stop') + 'data: [DONE]\n\n';
  }
  const events = [
    { type:'message_start', message:{ id:'msg_fixture', type:'message', role:'assistant', model, content:[], stop_reason:null, usage:{ input_tokens:2, output_tokens:0 } } },
    { type:'content_block_start', index:0, content_block:{type:'text',text:''} },
    { type:'content_block_delta', index:0, delta:{type:'text_delta',text:'LOCAL_OK'} }, {type:'content_block_stop',index:0},
    { type:'message_delta', delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:2} }, {type:'message_stop'}];
  return events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}
for (const client of ['claude', 'codex', 'opencode']) test(`真实 ${client} 使用新预设向隔离回环发送指定 GPT`, async t => {
  const bin = executable(client); if (!bin) return t.skip(`PATH 中没有 ${client}`);
  if (process.platform !== 'darwin') return t.skip('此真实 CLI 用例需要 macOS Seatbelt');
  const target = {codex:'/v1/responses', claude:'/v1/messages', opencode:'/v1/chat/completions'}[client], seen = [];
  const server = createServer(async (req,res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (req.method !== 'POST' || new URL(req.url, 'http://localhost').pathname !== target) return res.writeHead(404).end();
    const payload = JSON.parse(Buffer.concat(chunks)); seen.push([req.headers.authorization, payload.model]);
    res.writeHead(200, { 'content-type':'text/event-stream' }).end(fixtureEvents(client));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => server.close());
  const port = server.address().port, s = prepare(client, { parent:temporary(t), model, key, port });
  // Fail closed if nested Seatbelt is refused. The fake service is the only network destination.
  const profile = `(version 1)(allow default)(deny network*)(allow network-outbound (remote ip "localhost:${port}"))(deny process-exec (literal "/usr/bin/security"))(deny mach-lookup (global-name "com.apple.securityd"))`;
  const flags = client === 'codex' ? ['exec','--ephemeral','--skip-git-repo-check','Reply LOCAL_OK'] : client === 'opencode' ? ['run','Reply LOCAL_OK'] : ['-p','--tools','','--no-session-persistence','Reply LOCAL_OK'];
  const run = exec('/usr/bin/sandbox-exec', ['-p',profile,bin,...s.args,...flags], { cwd:s.cwd,env:s.env,timeout:25000,killSignal:'SIGKILL' });
  run.child.stdin.end(); // Codex exec reads additional input until EOF when stdin is a pipe.
  const {stdout} = await run;
  assert.ok(seen.length > 0); for (const request of seen) assert.deepEqual(request,[`Bearer ${key}`,model]);
  if (client !== 'codex') assert.match(stdout,/LOCAL_OK/);
});
