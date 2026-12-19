import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installFixtureIdentity } from '../pool/workspace-fixture.mjs';
import { routingIdentity } from '../pool/account-identity.mjs';
import { createAdminServer } from './server.mjs';
import { createAdminService } from './service.mjs';
import { servePoolStatus } from './pool-status.mjs';
import { lookupProbe, requiredQualityModel as model } from './quality.mjs';

// Exercise the external resident path used by the console, without any upstream account.
for (const limitedPath of ['/v1/models', '/v1/responses', null]) {
  test(`quality through the resident: ${limitedPath ?? 'completed assessment'}`, async t => {
    const root = await mkdtemp(join(tmpdir(),'q429-'));
    const id = 'example';
    const retryHint = limitedPath === '/v1/models' ? '0' : '37';
    const dir = join(root,'accounts',id);
    await mkdir(dir,{recursive:true, mode:0o700});
    t.after(() => rm(root,{recursive:true,force:true}));
    installFixtureIdentity(root,id);
    const previous = JSON.stringify({at:1,grade:'通过',first:{text:'21'},second:{text:'ok'}});
    for (const kind of ['status','result']) await writeFile(join(dir,`quality-${kind}.json`), previous);
    const status = await servePoolStatus(root, () => ({faults:[],running:[id],storageOK:true}));
    t.after(() => new Promise(resolve => status.close(resolve)));
    const calls = [];
    const resident = createServer((req,res) => {
      const key = req.headers.authorization?.slice(7) ?? '';
      if (lookupProbe(root,key,req.url,Date.now(),(account,owner)=>owner && owner===routingIdentity(root,account)) !== id) return res.writeHead(401).end();
      calls.push(req.url);
      if (req.url === limitedPath) return res.writeHead(429, {'content-type':'application/json','retry-after':retryHint})
        .end(JSON.stringify({error:{code:'upstream_domain_limit',message:'synthetic-private-marker'}}));
      if (req.url === '/v1/models') return res.end(JSON.stringify({data:[{id:model}]}));
      const response = {model,status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'21'}]}]};
      res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify({type:'response.completed',response})+'\n\n');
    });
    resident.listen(0,'127.0.0.1');
    await once(resident,'listening');
    t.after(() => new Promise(resolve => resident.close(resolve)));
    const service = createAdminService({root,accounts:()=>[{id,enabled:true}],gatewayPort:resident.address().port});
    const admin = createAdminServer({root,service});
    admin.server.listen(0,'127.0.0.1');
    await once(admin.server,'listening');
    t.after(()=>admin.close());
    const origin = new URL(admin.entryUrl).origin;
    const post = (path,body,headers={}) => fetch(origin+path,{method:'POST',headers:{origin,'content-type':'application/json',...headers},body:JSON.stringify(body)});
    const login = await post('/api/session',{password:(await readFile(join(root,'admin-password.txt'),'utf8')).trim()});
    assert.equal(login.status,200);
    const result = await post('/api/action',{action:'quality-test',ids:[id]}, {
      cookie:login.headers.get('set-cookie').split(';')[0],'x-csrf-token':(await login.json()).csrf,
    });
    assert.equal(result.status,limitedPath ? 429 : 200);
    if (!limitedPath) {
      assert.equal((await result.json()).details.grade,'通过');
      assert.deepEqual(calls,['/v1/models','/v1/responses','/v1/responses']);
      return;
    }
    assert.equal(result.headers.get('retry-after'),retryHint);
    const {error} = await result.json();
    assert.match(error.message,/网关.*确认/);
    assert.doesNotMatch(error.message,/synthetic-private-marker/);
    assert.deepEqual(calls,limitedPath === '/v1/models' ? [limitedPath] : ['/v1/models',limitedPath]);
    for (const kind of ['status','result']) assert.equal(await readFile(join(dir,`quality-${kind}.json`),'utf8'),previous);
  });
}
