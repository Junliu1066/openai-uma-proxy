import { privateAccess } from './private-access.mjs';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { requireWorkspace } from './workspace-claims.mjs';

const limitBytes = 64 * 1024;

export function readCredential(root, id) {
  const directory = join(root, 'accounts', id, 'auth');
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (!info?.isDirectory() || !privateAccess(directory,info,0,0o077)) {
    throw new Error('凭证目录不安全或不存在');
  }
  const names = readdirSync(directory).filter(name => name.endsWith('.json'));
  if (names.length !== 1) throw new Error('凭证数量异常');
  const path = join(directory, names[0]);
  if (names[0].includes('/') || names[0] === '.' || names[0] === '..') throw new Error('凭证文件名不安全');
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ELOOP') throw new Error('凭证文件不安全');
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !privateAccess(path,stat,0,0o077) || stat.size > limitBytes) {
      throw new Error('凭证文件不安全');
    }
    const credential = JSON.parse(readFileSync(fd, 'utf8'));
    if (typeof credential.access_token !== 'string' || !credential.access_token) throw new Error('凭证缺少访问令牌');
    return {
      email: typeof credential.email === 'string' ? credential.email : null,
      plan: requireWorkspace(credential, join(root, 'accounts', id)).plan,
      token: credential.access_token,
      accountId: typeof credential.account_id === 'string' ? credential.account_id : '',
    };
  } finally { closeSync(fd); }
}
