import { lstatSync } from 'node:fs';
import { join } from 'node:path';

export const mismatch = '授权身份与目标工作区不匹配或无法核实。请在官方授权页选择目标工作区后重新授权。';
export const samePlan = (a, b) => Boolean(a && b && (a === b || ['team','business'].includes(a) && ['team','business'].includes(b)));
export const valid = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
export function claims(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(part => !part)) return null;
    const data = JSON.parse(Buffer.from(parts[1], 'base64url'));
    const auth = data['https://api.openai.com/auth'];
    return { id: auth.chatgpt_account_id, plan: auth.chatgpt_plan_type, owner: data.sub,
      user: auth.chatgpt_user_id, issuer: data.iss, expires: data.exp };
  } catch { return null; }
}

export function matches(record, id = record.account_id, plan = record.plan_type) {
  const access = claims(record.access_token);
  if (!valid(id) || access?.id !== id || !valid(access.plan) || (plan && !samePlan(access.plan, plan))) return false;
  if (!record.id_token) return true;
  const identity = claims(record.id_token);
  return identity?.id === id && samePlan(identity.plan, access.plan);
}

export function requireWorkspace(record, directory) {
  if (!matches(record) || (directory && lstatSync(join(directory, 'workspace-blocked'), { throwIfNoEntry: false }))) {
    throw Object.assign(new Error(mismatch), { code: 'workspace_mismatch' });
  }
  return { id: record.account_id, plan: claims(record.access_token).plan };
}
