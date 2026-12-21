import { privateAccess } from './private-access.mjs';
import { poolRoot, privateDirectory, proxyFor, readAccounts, requireAccount, validId } from './account-catalog.mjs';
import { claims as tokenClaims, requireWorkspace, valid } from './workspace-claims.mjs';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export class ReauthorizationError extends Error {}

export function authorizationRecord(dir) {
  const auth = join(dir, 'auth');
  if (!privateDirectory(auth)) throw new ReauthorizationError('授权目录不可用。');
  const files = readdirSync(auth).filter(name => name.endsWith('.json'));
  if (files.length !== 1) throw new ReauthorizationError('需要唯一的授权记录。');
  const path = join(auth, files[0]);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || !privateAccess(path,stat,0o600,0o7777) ||
        stat.nlink !== 1n || stat.size > 1024n * 1024n) throw new ReauthorizationError('授权文件不安全。');
    const raw = readFileSync(fd, 'utf8');
    const record = JSON.parse(raw);
    let claims;
    try {
      const parts = record.access_token.split('.');
      if (parts.length === 3 && parts.every(part => /^[\w-]+$/.test(part))) {
        claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
      }
    } catch { /* Reject opaque or malformed credentials below. */ }
    if (record.type !== 'codex' || typeof claims?.sub !== 'string' || !/^[!-~]+$/.test(claims.sub) ||
        typeof record.account_id !== 'string' || !/^[\w-]{1,128}$/.test(record.account_id) ||
        typeof record.refresh_token !== 'string' || !/^[!-~]+$/.test(record.refresh_token)) {
      throw new ReauthorizationError('无法可靠核对用户身份或工作区。');
    }
    return { path, raw, record, claims, version: stat.ino + '-' + stat.ctimeNs };
  } finally { closeSync(fd); }
}

// Use the selected workspace and the lifetime of the private authorization
// directory. Token refresh replaces the credential file within that directory.
export function routingIdentity(root, id) {
  return accountIdentity(root, id)?.owner ?? null;
}

export function teamIdentity(root, id) {
  const identity = accountIdentity(root, id);
  return identity?.team ? identity : null;
}

function generationOf(authDir) {
  const { dev, ino, birthtimeNs } = lstatSync(authDir, { bigint: true });
  return [dev, ino, birthtimeNs].join(':');
}
const ownerOf = (id, generation, subject, user, workspace) =>
  createHash('sha256').update(JSON.stringify([id, generation, subject, user, workspace])).digest('hex');

// Used only to check a *prospective* identity against persisted limits. This
// does not grant access, replace a credential or attest a workspace selection.
export function prospectiveOwner(root, id, token, workspace) {
  const claim = tokenClaims(token);
  if (!validId(id) || !claim?.owner || !valid(claim.user) || !valid(workspace)) return null;
  return ownerOf(id, generationOf(join(root, 'accounts', id, 'auth')), claim.owner, claim.user, workspace);
}

function accountIdentity(root, id) {
  if (!validId(id)) return null;
  try {
    root = poolRoot(root);
    const base = join(root, 'accounts'), dir = join(base, id), authDir = join(dir, 'auth');
    if (![root, base, dir, authDir].every(privateDirectory)) return null;
    const generation = generationOf(authDir);
    const { claims, record } = authorizationRecord(dir);
    const auth = claims['https://api.openai.com/auth'];
    const user = auth?.chatgpt_user_id;
    const { plan } = requireWorkspace(record, dir);
    const workspace = record.account_id;
    if (typeof user !== 'string' || !/^[\w-]{1,128}$/.test(user) ||
        generation !== generationOf(authDir)) return null;
    const owner = ownerOf(id, generation, claims.sub, user, workspace);
    const team = ['team', 'business'].includes(plan);
    // Benchmark progress survives reauthorization of the same user/workspace,
    // while the Fast preference is tied to the current authorization generation.
    const subject = team ? createHash('sha256').update(JSON.stringify([id, claims.sub, user, workspace])).digest('hex') : null;
    return { owner, team, subject };
  } catch { return null; }
}

// Only pass the target identity to the independent desktop login. The proxy's
// tokens stay in the pool, including when a different workspace was selected.
export function desktopIdentity(root, id) {
  const row = requireAccount(readAccounts(root), id);
  const base = join(root, 'accounts'), dir = join(base, id);
  if (!row.environment || !privateDirectory(base) || !privateDirectory(dir)) throw new Error('账号绑定不可用。');
  const { record, claims } = authorizationRecord(dir);
  const auth = claims['https://api.openai.com/auth'];
  requireWorkspace(record, dir);
  const userId = auth?.chatgpt_user_id, workspaceId = record.account_id;
  if (typeof userId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(userId) ||
      (record.proxy_url && record.proxy_url !== proxyFor(row.environment))) {
    throw new Error('无法核对目标用户、工作区或出口。');
  }
  return { userId, subject: claims.sub, workspaceId, port: row.environment.proxyPort };
}
