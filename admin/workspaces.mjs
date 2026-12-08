import { claims, matches, mismatch, samePlan } from '../pool/workspace-identity.mjs';
import { requestJson } from './usage.mjs';
import { proxyFor } from '../pool/accounts.mjs';

export class WorkspaceError extends Error {}
const teamPlans = new Set(['team','business']);
const valid = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

export async function workspaceChoice(record, environment, target, request = requestJson) {
  if (!environment) throw new WorkspaceError('账号缺少独立出口，无法查询工作区。');
  const options = {token:record.access_token, accountId:claims(record.access_token)?.id, proxy:proxyFor(environment)};
  if (!/^[!-~]+$/.test(options.token) || !valid(options.accountId)) throw new WorkspaceError('账号凭据不完整，请重新授权。');
  let data;
  try { data = await request('/backend-api/accounts/check/v4-2023-04-27', options); }
  catch (e) { throw new WorkspaceError(e.code === 'auth' ? '当前凭据无法查询工作区，请重新授权。' : '官方工作区查询失败，请检查出口后重试。'); }
  const byId = new Map();
  for (const entry of Object.values(data?.accounts ?? {})) {
    const a = entry?.account;
    if (!valid(a?.account_id) || !valid(a.plan_type) || a.is_deactivated || a.is_view_only) continue;
    const plan = a.plan_type.toLowerCase();
    const team = teamPlans.has(plan);
    const name = typeof a.name === 'string' ? a.name.trim().slice(0,120) : '';
    const label = (team ? 'Team' : a.structure === 'personal' ? '个人' : '工作区') +
      (name ? ' · '+name : '') + ' · ' + plan + ' · ' + a.account_id.slice(-6);
    byId.set(a.account_id,{id:a.account_id,plan,team,label,needsLogin:!matches(record,a.account_id,plan)});
  }
  const choices = [...byId.values()].sort((a,b)=>Number(b.team)-Number(a.team));
  if (!choices.length) throw new WorkspaceError('未找到可用工作区，请确认成员资格或重新授权。');
  const teams = choices.filter(x=>x.team);
  const preferred = teams.length===1 ? teams[0].id : choices.length===1 ? choices[0].id : '';
  if (target === undefined) return {status:'preview',choices,preferred,current:record.account_id};
  const selected = byId.get(target);
  if (!selected) throw new WorkspaceError('请选择仍可访问的工作区。');
  if (selected.needsLogin) throw Object.assign(new WorkspaceError(mismatch), { target: selected });
  let usage;
  try { usage = await request('/backend-api/wham/usage',{...options,accountId:target}); }
  catch (e) { throw new WorkspaceError(e.code==='auth' ? '当前凭据无法访问所选工作区，请在目标工作区重新授权。' : '无法核对所选工作区额度，请稍后重试。'); }
  if (usage?.account_id !== target || !samePlan(usage.plan_type,selected.plan)) {
    throw new WorkspaceError('官方返回的工作区或套餐不匹配，未保存。请在目标工作区重新授权。');
  }
  return {account_id:target,plan_type:selected.plan,uma_workspace_selected:true,
    ...(typeof usage.email==='string' && usage.email.includes('@') ? {email:usage.email} : {})};
}
