export function token(id = 'a', plan = 'team', sub = 'fixture-user') {
  const claims = { sub, iss: 'fixture', exp: 4102444800,
    'https://api.openai.com/auth': { chatgpt_account_id: id, chatgpt_plan_type: plan } };
  return 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
}
