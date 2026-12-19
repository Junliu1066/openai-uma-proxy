// Exercise the installed UMA adapter with synthetic messages and loopback-only I/O.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createServer} from 'node:http';
import {once} from 'node:events';
import assert from 'node:assert/strict';

if (!process.versions.electron) {
  const app=process.argv[2] || '/Applications/UMA Studio.app';
  const version=execFileSync('/usr/bin/plutil',['-extract','CFBundleShortVersionString','raw','-o','-',join(app,'Contents/Info.plist')],{encoding:'utf8'}).trim();
  const dir=mkdtempSync(join(tmpdir(),'uma-compat-'));
  console.log('UMA',version);
  try {
    execFileSync('/usr/bin/sandbox-exec',['-p','(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))',
      join(app,'Contents/MacOS/UMA Studio'),fileURLToPath(import.meta.url),join(app,'Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai')],
      {cwd:dir,stdio:'inherit',timeout:30000,env:{HOME:dir,UMA_HOME:dir,DSH_HOME:dir,TMPDIR:dir,PATH:'/usr/bin:/bin',ELECTRON_RUN_AS_NODE:'1'}});
  } finally {rmSync(dir,{recursive:true,force:true});}
} else {
  const moduleURL=name=>pathToFileURL(join(process.argv[2],name,'lib/index.js')).href;
  const {boot}=await import(moduleURL('dsh-app-boot'));
  const calls=[];
  const tool='call_synthetic_782633';
  const reply='Synthetic local reply for an isolated compatibility check.';
  const server=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    calls.push({headers:req.headers,body});
    const delta=calls.length===1 ? {role:'assistant',tool_calls:[{index:0,id:tool,type:'function',function:{name:'check',arguments:'{}'}}]} : {role:'assistant',content:reply};
    res.writeHead(200,{'content-type':'text/event-stream'});
    const data={id:'local-'+calls.length,model:body.model,object:'chat.completion.chunk',created:1,choices:[{index:0,delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]};
    res.end('data: '+JSON.stringify(data)+'\n\ndata: [DONE]\n\n');
  });
  for(let port=19450;port<=19499;port++){
    server.listen(port,'127.0.0.1');
    try {await once(server,'listening');break;}
    catch(error){if(error.code!=='EADDRINUSE'||port===19499)throw error;}
  }
  const {gateway}=await import('../pool/gateway.mjs');
  const records=[];
  const proxy=gateway({root:process.cwd(),persistBindings:true,
    identity:id=>id==='local'?'a'.repeat(64):null,
    accounts:()=>[{id:'local',enabled:true,port:server.address().port}],
    backendKey:()=>'synthetic',poolAuthorize:k=>k==='synthetic',onRequest:r=>records.push(r),
    qualityConfig:null,recoveryConfig:{enabled:false}});
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
  const baseURL='http://127.0.0.1:'+proxy.address().port+'/v1';
  const entries=[{id:'llm-pi-ai',name:moduleURL('dsh-llm-pi-ai'),config:{providers:{local:{api:'openai-completions',baseURL,apiKeyEnv:'SYNTHETIC',models:['a','b'].map(id=>({id,name:id,input:['text']}))}}}}];
  const config=join(process.cwd(),'cordis.yml');
  writeFileSync(config,'[]',{flag:'wx'});
  let ctx,adapter;
  try {
    ctx=await boot('uma',config,[{insert:entries}],c=>{
      c.provide('llm',{registerConfigurableProviders:()=>({}),registerModelDiscovery(){},registerAdapter(_,a){adapter=a;return {}}});
      c.provide('credentials',{resolve:async()=>({value:'synthetic'})});
    });
    const user={role:'user',content:[{type:'text',text:'synthetic request'}]};
    const assistant=content=>({role:'assistant',source:{provider:'local',model:'a'},content});
    const history=[user,assistant([{type:'tool-call',id:tool,name:'check',arguments:'{}'}]),{role:'tool',toolCallId:tool,content:[{type:'text',text:'done'}]}];
    for(const [sessionId,model,messages] of [['A','a',[user]],['A','a',history],['A','b',[...history,assistant([{type:'text',text:reply}]),user]],['B','a',[user]]]){
      for await(const event of adapter.stream({provider:'local',model,sessionId,messages}))assert.notEqual(event.type,'error');
    }
    assert.equal(calls.length,4);
    assert.deepEqual(calls.map(c=>c.body.model),['a','a','b','a']);
    const stable=values=>Boolean(values[0] && values[0]===values[1] && values[1]===values[2] && values[3] && values[3]!==values[0]);
    const headers=Object.keys(calls[0].headers).filter(k=>stable(calls.map(c=>c.headers[k])));
    const fields=Object.keys(calls[0].body).filter(k=>stable(calls.map(c=>c.body[k])));
    const toolReplay=calls.slice(1,3).every(c=>c.body.messages.some(m=>m.role==='tool' && m.tool_call_id===tool));
    const textReplay=calls[2].body.messages.some(m=>m.role==='assistant' && m.content===reply);
    console.log(JSON.stringify({headers,fields,toolReplay,textReplay}));
    assert.ok(toolReplay && textReplay,'工具或回复回传格式变化，需要重新检查适配');
    assert.equal(records.length,4);
    assert.ok(records.every(r=>r.success && r.task));
    assert.ok(stable(records.map(r=>r.task)),'同一聊天未能连续关联或不同聊天被合并');
    assert.ok(records[1].routeReason.startsWith('tool/'));
    assert.ok(records[2].routeReason.startsWith('reply/'));
    assert.ok(calls.every(c=>!Object.hasOwn(c.body,'prompt_cache_key')));
    if(headers.length || fields.length)process.exitCode=2;
  } finally {await ctx?.fiber.dispose();proxy.close();proxy.closeAllConnections();server.close();server.closeAllConnections();}
}
