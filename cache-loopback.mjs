import {createServer} from 'node:http';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {createHmac} from 'node:crypto';
const root=mkdtempSync(join(tmpdir(),'cache-local-')),seen=[];
const upstream=createServer(async(req,res)=>{
 let raw='';for await(const c of req)raw+=c;
 seen.push({body:JSON.parse(raw),local:req.headers['x-local-cache-at']});
 res.writeHead(200,{'content-type':'text/event-stream'});
 res.end('data: '+JSON.stringify({type:'response.completed',response:{id:'resp_local',object:'response',status:'completed',model:'gpt-5.4',output:[],usage:{input_tokens:20,output_tokens:1,total_tokens:21,input_tokens_details:{cached_tokens:10}}}})+'\n\n');
});
const listen=async s=>{s.listen(0,'127.0.0.1');await once(s,'listening');return s.address().port};
const target=await listen(upstream),probe=createServer(),port=await listen(probe);probe.close();
mkdirSync(join(root,'auth'),{mode:0o700});
const secret='local-fixture-only';
writeFileSync(join(root,'config.yaml'),JSON.stringify({'config-version':8,server:{host:'127.0.0.1',port,discovery:{enabled:false},'kv-store':{disabled:true}},access:{'api-keys':[secret]},management:{'disable-control-panel':true},oauth:{'auth-dir':join(root,'auth')},'api-keys':{codex:[{name:'local','base-url':'http://127.0.0.1:'+target,'proxy-url':'direct',models:[{name:'gpt-5.4'}],keys:[{'api-key':'synthetic'}]}]}}));
const child=spawn('/usr/bin/sandbox-exec',['-p','(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))',resolve('.build/cache-proxy'),'--local-model','--config',join(root,'config.yaml')],{cwd:root,env:{HOME:root,PATH:'/usr/bin:/bin',LOCAL_CACHE_TRACE_DIR:root}});
let logs='';for(const s of [child.stdout,child.stderr])s.on('data',c=>logs+=c);
const url='http://127.0.0.1:'+port+'/v1/',headers={authorization:'Bearer '+secret,'content-type':'application/json'};
try{
 for(let i=0;i<80;i++){if((await fetch(url+'models',{headers}).catch(()=>null))?.ok)break;await wait(75)}
 for(const [i,path] of ['chat/completions','chat/completions','responses'].entries()){
  const body={model:'gpt-5.4',stream:i!==1,prompt_cache_key:'private-fixture-key',...(i===2?{input:'private-fixture-text'}:{messages:[{role:'user',content:'private-fixture-text'}]})};
  const r=await fetch(url+path,{method:'POST',headers:{...headers,'x-local-cache-at':String(100+i)},body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
  const result=await r.text();assert.equal(r.status,200,result.slice(0,200));assert.ok(result.includes('10'));
 }
 const file=join(root,'cache-trace.jsonl'),raw=readFileSync(file,'utf8');
 assert.equal(statSync(file).mode&511,384);assert.ok(!raw.includes('private-fixture')&&!raw.includes(secret));
 const rows=raw.trim().split('\n').map(JSON.parse);assert.equal(rows.length,3);assert.equal(seen.length,3);
 for(const [i,{body,local}] of seen.entries()){
  assert.equal(local,undefined);assert.equal(body.prompt_cache_key,'private-fixture-key');assert.equal(rows[i].at,100+i);
  for(const [name,field] of Object.entries({key:'prompt_cache_key',tools:'tools',instructions:'instructions',input4k:'input'})){
   const v=JSON.stringify(body[field]);
   assert.equal(rows[i][name],v===undefined?'-':createHmac('sha256',secret).update('local-cache/v1/'+field+'\0'+v).digest('hex').slice(0,24));
  }
 }
 console.log('Loopback Chat streaming, Chat JSON and Responses passed. Final payload fingerprints match.');
}catch(e){console.error(logs.slice(-1300));throw e}
finally{child.kill();upstream.close();upstream.closeAllConnections();if(child.exitCode===null&&child.signalCode===null)await once(child,'exit');rmSync(root,{recursive:true,force:true})}
