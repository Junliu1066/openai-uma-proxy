import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function installFixtureIdentity(root,id) {
  const dir = join(root,'accounts',id,'auth');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const account_id = 'fixture-workspace';
  const claims = {sub:'fixture-sub','https://api.openai.com/auth':{chatgpt_user_id:'fixture-user',chatgpt_account_id:account_id,chatgpt_plan_type:'team'}};
  writeFileSync(join(dir,'fixture.json'),JSON.stringify({type:'codex',account_id,refresh_token:'fixture-refresh',access_token:'a.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.c'}),{mode:0o600});
}

export function token(id = 'a', plan = 'team', sub = 'fixture-user') {
  const claims = { sub, iss: 'fixture', exp: 4102444800,
    'https://api.openai.com/auth': { chatgpt_account_id: id, chatgpt_plan_type: plan } };
  return 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
}
