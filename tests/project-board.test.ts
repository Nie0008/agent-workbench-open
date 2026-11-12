import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {Store} from '../src/main/store';
import {DatabaseSync} from 'node:sqlite';
import {groupBoardProjects,ProjectBoard} from '../src/main/projectBoard';

test('project grouping merges exact paths, leaves ambiguous paths separate, and respects explicit association',()=>{
 const threads=[{id:'t',cwd:'/tmp/board-project',title:'对话',updatedAt:2,parentId:null,status:'unknown'}];
 const one=[{id:'p',name:'项目',rootPath:'/tmp/board-project'}];
 assert.equal(groupBoardProjects(one,[],threads).find(p=>p.workbenchId==='p')!.threads.length,1);
 const two=[...one,{id:'p2',name:'同路径',rootPath:'/tmp/board-project'}];
 assert.equal(groupBoardProjects(two,[],threads).find(p=>p.workbenchId==='p')!.threads.length,0);
 assert.equal(groupBoardProjects(two,[],threads).find(p=>p.workbenchId===null)!.threads.length,1);
 assert.equal(groupBoardProjects(two,[],threads,{'/tmp/board-project':'workbench:p2'}).find(p=>p.workbenchId==='p2')!.threads.length,1);
});

test('activity query retains old pending tasks as well as recent history',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wb-board-query-'));const store=new Store(path.join(dir,'test.db'));
 try{
  store.createProject({id:'p',name:'P',rootPath:dir,isGit:false,createdAt:new Date().toISOString()});
  for(let i=0;i<205;i++)store.createSession({id:'s'+i,projectId:'p',kind:'main',title:'task',agentId:'mock',model:'m',cwd:dir,scope:{}});
  store.updateSession('s0',{status:'waiting_permission'});
  const db=new DatabaseSync(path.join(dir,'test.db'));db.prepare("update sessions set updated_at='2000-01-01T00:00:00.000Z' where id='s0'").run();db.close();
  const rows=store.recentSessions('p');assert.ok(rows.some(x=>x.id==='s0'));assert.equal(rows.length,201);
 }finally{store.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test('summary requires the preview token and sends only selected sources to the chosen existing model',async()=>{
 const state=new Map<string,string>();const requests:any[]=[];const oldFetch=globalThis.fetch;
 const service:any={store:{getKV:(k:string)=>state.get(k)??null,setKV:(k:string,v:string)=>state.set(k,v)},
  modelCatalog:{availableProfiles:()=>[{id:'m',providerId:'p',model:'fixture'}]},
  credentials:{resolve:()=>({base:{ANTHROPIC_BASE_URL:'https://example.invalid/v1'},secret:{ANTHROPIC_API_KEY:'fake'}})}};
 const board=new ProjectBoard(service);(board as any).facts=async()=>({sources:[{id:'a',label:'A',text:'允许的内容'},{id:'b',label:'B',text:'不发送的内容'}]});
 globalThis.fetch=async(_url:any,opts:any)=>{requests.push(JSON.parse(opts.body));return {ok:true,json:async()=>({content:[{type:'text',text:'摘要'}]})} as any;};
 try{
  await assert.rejects(board.enableSummary('project','m','invalid',['a']),/预览已失效/);
  const preview=await board.preview('project');await board.enableSummary('project','m',preview.token,['a']);
  const sent=JSON.stringify(requests[0]);assert.match(sent,/允许的内容/);assert.doesNotMatch(sent,/不发送的内容/);
  assert.match(requests[0].system,/当前阶段/);assert.match(requests[0].system,/当前进展/);assert.match(requests[0].system,/下一步/);assert.match(requests[0].system,/未核实不等于未发生/);
  assert.deepEqual(JSON.parse(state.get('projectBoard.v1')!).summaries.project.sourceIds,['a']);
  await assert.rejects(board.enableSummary('project','m',preview.token,['a']),/预览已失效/);
  board.disableSummary('project');assert.equal(JSON.parse(state.get('projectBoard.v1')!).summaries.project,undefined);
 }finally{globalThis.fetch=oldFetch;}
});

test('Codex discovery uses paginated protocol, never calls a saved thread running',async()=>{
 const {listCodexThreads,codexRecentReport}=await import('../src/main/codexHistory');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wb-codex-fixture-'));const cli=path.join(dir,'codex-fixture');
 fs.writeFileSync(cli,`#!/usr/bin/env node
const readline=require('node:readline');
readline.createInterface({input:process.stdin}).on('line',line=>{
 const x=JSON.parse(line);if(!x.id)return;let result={};
 if(x.method==='thread/list' && x.params.archived)result={data:[],nextCursor:null};
 else if(x.method==='thread/list')result=x.params.cursor?{data:[{id:'2',cwd:'/tmp/p',name:'二',updatedAt:2,status:{type:'active'}}],nextCursor:null}:{data:[{id:'1',cwd:'/tmp/p',name:'一',updatedAt:1,status:{type:'notLoaded'}}],nextCursor:'next'};
 if(x.method==='thread/turns/list')result={data:[{items:[{type:'agentMessage',phase:'final_answer',text:'模拟结果'}]}]};
 process.stdout.write(JSON.stringify({id:x.id,result})+'\\n');
});`);fs.chmodSync(cli,0o755);const prior=process.env.WORKBENCH_CODEX_PATH;process.env.WORKBENCH_CODEX_PATH=cli;
 try{const result=await listCodexThreads();assert.equal(result.threads.length,2);assert.deepEqual(result.threads.map(t=>t.status),['unknown','unknown']);assert.equal(result.truncated,false);assert.equal(await codexRecentReport('1'),'模拟结果');}
 finally{if(prior===undefined)delete process.env.WORKBENCH_CODEX_PATH;else process.env.WORKBENCH_CODEX_PATH=prior;fs.rmSync(dir,{recursive:true,force:true});}
});

test('automatic summary preserves previous result when an approved source disappears',async()=>{
 const state=new Map<string,string>();state.set('projectBoard.v1',JSON.stringify({links:{},summaries:{p:{profileId:'m',sourceIds:['a','b'],hash:'old',text:'已有摘要',updatedAt:'old'}}}));
 const service:any={store:{getKV:(k:string)=>state.get(k)??null,setKV:(k:string,v:string)=>state.set(k,v)}};
 const board=new ProjectBoard(service);(board as any).refreshCodex=async()=>{};(board as any).facts=async()=>({sources:[{id:'a',label:'A',text:'内容'}]});
 await board.updateEnabled();const summary=JSON.parse(state.get('projectBoard.v1')!).summaries.p;assert.equal(summary.text,'已有摘要');assert.match(summary.error,/更新失败/);
});

test('approved recent conversations update automatically, without resending unchanged input',async()=>{
 const state=new Map<string,string>();const requests:any[]=[];const previousFetch=globalThis.fetch;let text='旧对话';
 const service:any={store:{getKV:(k:string)=>state.get(k)??null,setKV:(k:string,v:string)=>state.set(k,v)},modelCatalog:{availableProfiles:()=>[{id:'m',providerId:'p',model:'fixture'}]},credentials:{resolve:()=>({base:{ANTHROPIC_BASE_URL:'https://example.invalid/v1'},secret:{ANTHROPIC_API_KEY:'fake'}})}};
 const board=new ProjectBoard(service);(board as any).refreshCodex=async()=>{};(board as any).facts=async()=>({sources:[{id:'codex:latest',label:'Codex 最近两条主对话',text}]});
 globalThis.fetch=async(_url:any,options:any)=>{requests.push(JSON.parse(options.body));return {ok:true,json:async()=>({content:[{type:'text',text:'摘要'}]})} as any;};
 try{const p=await board.preview('p');await board.enableSummary('p','m',p.token,['codex:latest']);text='新对话';await board.updateEnabled();await board.updateEnabled();assert.equal(requests.length,2);assert.match(JSON.stringify(requests[1]),/新对话/);}
 finally{globalThis.fetch=previousFetch;}
});

test('summary rejects truncated model responses instead of saving partial results',async()=>{
 const state=new Map<string,string>();const oldFetch=globalThis.fetch;let maxTokens=0;let thinking:any;
 const service:any={store:{getKV:(k:string)=>state.get(k)??null,setKV:(k:string,v:string)=>state.set(k,v)},modelCatalog:{availableProfiles:()=>[{id:'m',providerId:'p',model:'glm-5.3-flash'}]},credentials:{resolve:()=>({base:{ANTHROPIC_BASE_URL:'https://open.bigmodel.cn/v1'},secret:{ANTHROPIC_API_KEY:'fake'}})}};
 const board=new ProjectBoard(service);(board as any).facts=async()=>({sources:[{id:'a',label:'A',text:'项目资料'}]});
 globalThis.fetch=async(_url:any,options:any)=>{const body=JSON.parse(options.body);maxTokens=body.max_tokens;thinking=body.thinking;return {ok:true,json:async()=>({stop_reason:'max_tokens',content:[{type:'text',text:'尚未说完'}]})} as any;};
 try{const p=await board.preview('p');await assert.rejects(board.enableSummary('p','m',p.token,['a']),/截断/);assert.equal(maxTokens,2048);assert.deepEqual(thinking,{type:'disabled'});assert.equal(state.has('projectBoard.v1'),false);}
 finally{globalThis.fetch=oldFetch;}
});

test('version settings retain old summaries and keep fixed stages and archived versions separate',async()=>{
 const state=new Map<string,string>();state.set('projectBoard.v1',JSON.stringify({links:{},summaries:{p:{profileId:'old',text:'旧项目摘要',sourceIds:['a'],hash:'h',updatedAt:'old'}}}));
 const service:any={store:{getKV:(k:string)=>state.get(k)??null,setKV:(k:string,v:string)=>state.set(k,v)}};const board=new ProjectBoard(service);(board as any).project=async()=>({id:'p'});
 await board.configure('p','type',{type:'development'});let c=await board.configure('p','addVersion',{name:'V1.0'});const first=c.versions[0].id;
 c=await board.configure('p','addVersion',{name:'V1.1'});const second=c.versions[1].id;assert.equal(c.focusVersionId,first);
 await assert.rejects(board.configure('p','addVersion',{name:'v1.1'}),/重复/);
 await board.configure('p','stage',{versionId:first,stage:'测试联调'});await board.configure('p','stage',{versionId:second,stage:'研发实现'});
 c=await board.configure('p','focus',{versionId:second});assert.equal(c.versions.find(v=>v.id===first)!.stage.fixed,'测试联调');assert.equal(c.versions.find(v=>v.id===second)!.stage.fixed,'研发实现');
 await assert.rejects(board.configure('p','stages',{stages:['需求梳理']}),/固定或并行阶段/);
 c=await board.configure('p','archiveVersion',{versionId:first});assert.equal(c.versions.find(v=>v.id===first)!.archived,true);c=await board.configure('p','restoreVersion',{versionId:first});assert.equal(c.versions.find(v=>v.id===first)!.stage.fixed,'测试联调');
 await assert.rejects(board.configure('p','type',{type:'operations',policy:'map',mapping:{'测试联调':'执行推广'}}),/每个阶段/);
 c=await board.configure('p','type',{type:'operations',policy:'map',mapping:{'测试联调':'执行推广','研发实现':null}});assert.equal(c.versions.find(v=>v.id===first)!.stage.fixed,'执行推广');assert.equal(c.versions.find(v=>v.id===second)!.stage.mode,'auto');assert.equal(c.versions.find(v=>v.id===first)!.stage.history.at(-1)!.stage,'测试联调');
 assert.equal(JSON.parse(state.get('projectBoard.v1')!).summaries.p.text,'旧项目摘要');
});

test('version summaries bind selected sources and never overwrite another version or a fixed stage',async()=>{
 const state=new Map<string,string>();const requests:any[]=[];const previous=globalThis.fetch;
 const service:any={store:{getKV:(k:string)=>state.get(k)??null,setKV:(k:string,v:string)=>state.set(k,v)},modelCatalog:{availableProfiles:()=>[{id:'m',providerId:'p',model:'fixture'}]},credentials:{resolve:()=>({base:{ANTHROPIC_BASE_URL:'https://example.invalid/v1'},secret:{ANTHROPIC_API_KEY:'fake'}})}};
 const board=new ProjectBoard(service);(board as any).project=async()=>({id:'p'});(board as any).facts=async()=>({sources:[{id:'a',label:'V1.0 记录',text:'一版结果'},{id:'b',label:'V1.1 记录',text:'二版结果'}]});
 globalThis.fetch=async(_url:any,opts:any)=>{const request=JSON.parse(opts.body);requests.push(request);const first=request.messages[0].content.includes('一版结果');return {ok:true,json:async()=>({content:[{type:'text',text:JSON.stringify({type:'development',stage:first?'测试联调':'研发实现',text:first?'一版摘要':'二版摘要',evidence:[first?'a':'b']})}]})} as any;};
 try{
  await board.configure('p','type',{type:'development'});let c=await board.configure('p','addVersion',{name:'V1.0'});const v1=c.versions[0].id;c=await board.configure('p','addVersion',{name:'V1.1'});const v2=c.versions[1].id;
  await board.configure('p','stage',{versionId:v1,stage:'研发实现'});
  let p=await board.preview('p',v1);await assert.rejects(board.enableSummary('p','m',p.token,['a']),/版本设置/);
  p=await board.preview('p',v1);await board.enableSummary('p','m',p.token,['context:settings','a']);
  p=await board.preview('p',v2);await board.enableSummary('p','m',p.token,['context:settings','b']);
  const saved=JSON.parse(state.get('projectBoard.v1')!);assert.equal(saved.versionSummaries.p[v1].text,'一版摘要');assert.equal(saved.versionSummaries.p[v2].text,'二版摘要');
  assert.equal(saved.configs.p.versions[0].stage.fixed,'研发实现');assert.equal(saved.versionSummaries.p[v1].stage,'测试联调');
  assert.match(JSON.stringify(requests[0]),/一版结果/);assert.doesNotMatch(JSON.stringify(requests[0]),/二版结果/);assert.deepEqual(saved.versionSummaries.p[v1].evidence,['a']);
 }finally{globalThis.fetch=previous;}
});

test('in-flight model results cannot overwrite later manual stage changes',async()=>{
 const state=new Map<string,string>();const old=globalThis.fetch;let finish!:()=>void;let started!:()=>void;const waiting=new Promise<void>(r=>finish=r),entered=new Promise<void>(r=>started=r);
 const service:any={store:{getKV:(k:string)=>state.get(k)??null,setKV:(k:string,v:string)=>state.set(k,v)},modelCatalog:{availableProfiles:()=>[{id:'m',providerId:'p',model:'fixture'}]},credentials:{resolve:()=>({base:{ANTHROPIC_BASE_URL:'https://example.invalid/v1'},secret:{ANTHROPIC_API_KEY:'fake'}})}};
 const board=new ProjectBoard(service);(board as any).project=async()=>({id:'p'});(board as any).facts=async()=>({sources:[{id:'a',label:'资料',text:'进展'}]});
 globalThis.fetch=async()=>{started();await waiting;return {ok:true,json:async()=>({content:[{type:'text',text:JSON.stringify({type:'development',stage:'测试联调',text:'摘要',evidence:['a']})}]})} as any;};
 try{await board.configure('p','type',{type:'development'});const p=await board.preview('p');const pending=board.enableSummary('p','m',p.token,['context:settings','a']);await entered;await board.configure('p','stage',{stage:'研发实现'});finish();await assert.rejects(pending,/设置已更改/);const saved=JSON.parse(state.get('projectBoard.v1')!);assert.equal(saved.configs.p.stage.fixed,'研发实现');assert.equal(saved.summaries.p,undefined);}
 finally{finish();globalThis.fetch=old;}
});

test('older task with newer activity is selected for summary',async()=>{
 const service:any={store:{getKV:()=>null}};const board=new ProjectBoard(service);
 (board as any).project=async()=>({rootPath:'/nonexistent/fixture',threads:[],tasks:[
  {taskId:'old',title:'较早创建',summary:'最近更新',createdAt:'2020-01-01',updatedAt:'2026-01-05',lastActivityAt:'2026-01-05'},
  ...[1,2,3].map(n=>({taskId:String(n),title:`任务${n}`,summary:'旧结果',createdAt:`2026-01-0${n}`,updatedAt:`2026-01-0${n}`,lastActivityAt:`2026-01-0${n}`}))]});
 const data=await board.facts('p',false,true);assert.ok(data.sources.some(s=>s.id==='workbench:task:old'));assert.equal(data.sources.filter(s=>s.id.startsWith('workbench:task:')).length,3);
});

test('expanded document preview includes later test evidence and reveals exactly what would be sent',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wb-board-excerpt-'));fs.mkdirSync(path.join(dir,'设计文档'));
 try{
  fs.writeFileSync(path.join(dir,'设计文档','开发实施计划.md'),'# 计划\n'+('背景材料。'.repeat(500))+'\n独立环境完成 HTTP 集成回归：82 项断言通过。\n## 下一步\n核对真实来源。');
  const board=new ProjectBoard({store:{getKV:()=>null}} as any);(board as any).project=async()=>({rootPath:dir,threads:[],tasks:[]});
  const p=await board.preview('p');const doc=p.sources.find(s=>s.id==='doc:设计文档/开发实施计划.md')!;assert.match(doc.text,/82 项断言通过/);assert.match(doc.text,/核对真实来源/);assert.ok(doc.text.length<=1800);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('document preview selects the most recent dated progress and its corresponding validation',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wb-board-latest-'));fs.mkdirSync(path.join(dir,'设计文档'));
 try{fs.writeFileSync(path.join(dir,'设计文档','开发实施计划.md'),'# 计划\n'+('背景材料。'.repeat(400))+'\n2026-11-11 本轮开发：旧进展。\n\n2026-11-12 中台范围与专业映射：最新进展。\n\n隔离验证：83 通过，4 跳过。\n\n## 下一步\n准备真实联调。');
  const board=new ProjectBoard({store:{getKV:()=>null}} as any);(board as any).project=async()=>({rootPath:dir,threads:[],tasks:[]});const p=await board.preview('p');const text=p.sources.find(s=>s.id==='doc:设计文档/开发实施计划.md')!.text;
  assert.match(text,/2026-11-12 中台范围与专业映射：最新进展/);assert.match(text,/隔离验证：83 通过，4 跳过/);assert.match(text,/准备真实联调/);assert.doesNotMatch(text,/进展摘录：\n2026-11-11/);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('updated source selection rules pause old approvals before any new transmission',async()=>{
 const state=new Map<string,string>();state.set('projectBoard.v1',JSON.stringify({links:{},summaries:{p:{profileId:'m',sourceIds:['a'],hash:'old',text:'保留的旧摘要',updatedAt:'old',expanded:true}}}));let reads=0;
 const board=new ProjectBoard({store:{getKV:(k:string)=>state.get(k)??null,setKV:(k:string,v:string)=>state.set(k,v)}} as any);(board as any).refreshCodex=async()=>{};(board as any).facts=async()=>{reads++;return {sources:[{id:'a',label:'资料',text:'新内容'}]};};
 await board.updateEnabled();const summary=JSON.parse(state.get('projectBoard.v1')!).summaries.p;assert.equal(reads,0);assert.equal(summary.paused,true);assert.match(summary.error,/摘录规则已变化/);assert.equal(summary.text,'保留的旧摘要');
});

test('changing approved context pauses updates until a new preview, without transmitting changed settings',async()=>{
 const state=new Map<string,string>();let calls=0;const old=globalThis.fetch;const service:any={store:{getKV:(k:string)=>state.get(k)??null,setKV:(k:string,v:string)=>state.set(k,v)},modelCatalog:{availableProfiles:()=>[{id:'m',providerId:'p',model:'fixture'}]},credentials:{resolve:()=>({base:{ANTHROPIC_BASE_URL:'https://example.invalid/v1'},secret:{ANTHROPIC_API_KEY:'fake'}})}};
 const board=new ProjectBoard(service);(board as any).project=async()=>({id:'p'});(board as any).refreshCodex=async()=>{};(board as any).facts=async()=>({sources:[{id:'a',label:'资料',text:'进展'}]});
 globalThis.fetch=async()=>{calls++;return {ok:true,json:async()=>({content:[{type:'text',text:JSON.stringify({type:'development',stage:'测试联调',text:'摘要',evidence:['a']})}]})} as any;};
 try{await board.configure('p','type',{type:'development'});const p=await board.preview('p');await board.enableSummary('p','m',p.token,['context:settings','a']);await board.configure('p','parallel',{stages:['研发实现']});await board.updateEnabled();const s=JSON.parse(state.get('projectBoard.v1')!).summaries.p;assert.equal(calls,1);assert.equal(s.paused,true);assert.match(s.error,/重新预览/);assert.equal(s.text,'摘要');}
 finally{globalThis.fetch=old;}
});

test('model cannot create a stage or type recommendation from invented evidence',async()=>{
 const state=new Map<string,string>();const old=globalThis.fetch;const service:any={store:{getKV:(k:string)=>state.get(k)??null,setKV:(k:string,v:string)=>state.set(k,v)},modelCatalog:{availableProfiles:()=>[{id:'m',providerId:'p',model:'fixture'}]},credentials:{resolve:()=>({base:{ANTHROPIC_BASE_URL:'https://example.invalid/v1'},secret:{ANTHROPIC_API_KEY:'fake'}})}};
 const board=new ProjectBoard(service);(board as any).facts=async()=>({sources:[{id:'a',label:'资料',text:'无明确阶段'}]});
 globalThis.fetch=async()=>({ok:true,json:async()=>({content:[{type:'text',text:JSON.stringify({type:'development',stage:'测试联调',text:'模型摘要',evidence:['invented']})}]})} as any);
 try{const p=await board.preview('p');const result=await board.enableSummary('p','m',p.token,['context:settings','a']);assert.equal(result.stage,null);assert.equal(result.type,null);assert.match(result.error!,/依据/);}
 finally{globalThis.fetch=old;}
});

test('a newer generation wins over an older response for the same project',async()=>{
 const state=new Map<string,string>();let finish!:()=>void;let started!:()=>void;const waiting=new Promise<void>(r=>finish=r),entered=new Promise<void>(r=>started=r);let calls=0;const old=globalThis.fetch;
 const service:any={store:{getKV:(k:string)=>state.get(k)??null,setKV:(k:string,v:string)=>state.set(k,v)},modelCatalog:{availableProfiles:()=>[{id:'m',providerId:'p',model:'fixture'}]},credentials:{resolve:()=>({base:{ANTHROPIC_BASE_URL:'https://example.invalid/v1'},secret:{ANTHROPIC_API_KEY:'fake'}})}};
 const board=new ProjectBoard(service);(board as any).facts=async()=>({sources:[{id:'a',label:'资料',text:'进展'}]});
 globalThis.fetch=async()=>{const n=++calls;if(n===1){started();await waiting;}return {ok:true,json:async()=>({content:[{type:'text',text:`摘要${n}`}]})} as any;};
 try{let p=await board.preview('p');const earlier=board.enableSummary('p','m',p.token,['a']);await entered;p=await board.preview('p');await board.enableSummary('p','m',p.token,['a']);finish();await assert.rejects(earlier,/设置已更改/);assert.equal(JSON.parse(state.get('projectBoard.v1')!).summaries.p.text,'摘要2');}
 finally{finish();globalThis.fetch=old;}
});

test('a bound version source updates its own summary and records the previous AI stage',async()=>{
 const state=new Map<string,string>();let content='开发中',calls=0;const old=globalThis.fetch;
 const service:any={store:{getKV:(k:string)=>state.get(k)??null,setKV:(k:string,v:string)=>state.set(k,v)},modelCatalog:{availableProfiles:()=>[{id:'m',providerId:'p',model:'fixture'}]},credentials:{resolve:()=>({base:{ANTHROPIC_BASE_URL:'https://example.invalid/v1'},secret:{ANTHROPIC_API_KEY:'fake'}})}};
 const board=new ProjectBoard(service);(board as any).project=async()=>({id:'p'});(board as any).refreshCodex=async()=>{};(board as any).facts=async()=>({sources:[{id:'a',label:'版本任务',text:content}]});
 globalThis.fetch=async()=>{calls++;return {ok:true,json:async()=>({content:[{type:'text',text:JSON.stringify({type:'development',stage:content==='开发中'?'研发实现':'测试联调',text:content,evidence:['a']})}]})} as any;};
 try{await board.configure('p','type',{type:'development'});const c=await board.configure('p','addVersion',{name:'V1'});const id=c.versions[0].id;const p=await board.preview('p',id);await board.enableSummary('p','m',p.token,['context:settings','a']);content='测试中';await board.updateEnabled();await board.updateEnabled();const saved=JSON.parse(state.get('projectBoard.v1')!);assert.equal(calls,2);assert.equal(saved.versionSummaries.p[id].stage,'测试联调');assert.equal(saved.configs.p.versions[0].stage.history[0].stage,'研发实现');assert.equal(saved.configs.p.versions[0].stage.history[0].source,'ai');}
 finally{globalThis.fetch=old;}
});
