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
