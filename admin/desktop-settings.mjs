import { join } from 'node:path';

const ensure = ok => { if (!ok) throw new Error('桌面凭证或出口不匹配。'); };
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_.|:@-]{1,192}$/.test(value);

// Decode only to detect local identity drift after refresh. The official server
// must independently identify the requested user and selected workspace.
export function subject(raw, target) {
  const auth = JSON.parse(raw);
  const t = auth.tokens;
  ensure((!auth.auth_mode || auth.auth_mode === 'chatgpt') && !auth.OPENAI_API_KEY &&
    t?.account_id === target.workspaceId && typeof t.refresh_token === 'string' && t.refresh_token);
  const parts = t.access_token.split('.');
  ensure(parts.length === 3);
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  ensure(claims['https://api.openai.com/auth']?.chatgpt_user_id === target.userId);
  ensure(identifier(claims.sub) && (!target.subject || claims.sub === target.subject));
  return claims.sub;
}

export function launchSettings(root, port, home = join(root, 'desktop')) {
  ensure(Number.isInteger(port) && port > 0 && port <= 65535);
  const proxy = 'http://127.0.0.1:' + port, bypass = 'localhost,127.0.0.1,::1';
  const electron = join(root, 'electron');
  return {
    cwd: join(root, 'project'),
    env: { PATH: '/usr/bin:/bin', HOME: join(root, 'home'), CODEX_HOME: home,
      CODEX_ELECTRON_USER_DATA_PATH: electron, TMPDIR: root,
      HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: bypass,
      http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, no_proxy: bypass },
    args: ['--user-data-dir=' + electron, '--proxy-server=' + proxy, '--proxy-bypass-list=localhost;127.0.0.1;[::1]'],
  };
}
