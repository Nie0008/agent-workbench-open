import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as readline from 'node:readline';
import { resolveRuntimeExecutable } from './adapters/types';

export interface CodexThread { id:string; cwd:string; title:string; updatedAt:number; parentId:string|null; status:string; archived?:boolean }

// A separate app-server can read saved history, but cannot establish the live state of other servers.
export async function withCodex<T>(action:(call:(method:string,params:any)=>Promise<any>)=>Promise<T>):Promise<T> {
  const bundled='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
  const executable=resolveRuntimeExecutable('codex','WORKBENCH_CODEX_PATH') ?? (fs.existsSync(bundled)?bundled:null);
  if(!executable)throw new Error('未找到 Codex CLI');
  const child=spawn(executable,['app-server'],{stdio:['pipe','pipe','ignore'],windowsHide:true});
  const lines=readline.createInterface({input:child.stdout});
  const exited=new Promise<void>(resolve=>child.once('close',()=>resolve()));
  let seq=0, closed=false;
  const pending=new Map<number,{resolve:(v:any)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  const fail=()=>{closed=true;for(const item of pending.values()){clearTimeout(item.timer);item.reject(new Error('Codex 服务已断开'));}pending.clear();};
  child.on('error',fail);child.on('close',fail);
  lines.on('line',(line)=>{if(line.length>8_000_000)return;try{const msg=JSON.parse(line);const item=pending.get(msg.id);if(!item)return;pending.delete(msg.id);clearTimeout(item.timer);msg.error?item.reject(new Error('Codex 请求失败')):item.resolve(msg.result);}catch{}});
  const call=(method:string,params:any)=>new Promise<any>((resolve,reject)=>{
    if(closed){reject(new Error('Codex 服务不可用'));return;}
    const id=++seq;const timer=setTimeout(()=>{pending.delete(id);reject(new Error('Codex 请求超时'));},12000);
    pending.set(id,{resolve,reject,timer});child.stdin.write(JSON.stringify({id,method,params})+'\n',err=>{if(err){clearTimeout(timer);pending.delete(id);reject(new Error('Codex 请求发送失败'));}});
  });
  try {
    await call('initialize',{clientInfo:{name:'workbench-project-board',title:'Workbench 项目看板',version:'0.4.0'},capabilities:null});
    child.stdin.write(JSON.stringify({method:'initialized',params:{}})+'\n');
    return await action(call);
  } finally { lines.close();child.stdin.end();if(!closed)child.kill('SIGTERM');await Promise.race([exited,new Promise<void>(resolve=>setTimeout(resolve,2000))]); }
}

export async function listCodexThreads():Promise<{threads:CodexThread[];truncated:boolean}> {
  return withCodex(async call=>{
    const threads:CodexThread[]=[];let truncated=false;
    for(const archived of [false,true]){
      let cursor:string|null=null;let pages=0;
      do {
        const page=await call('thread/list',{cursor,limit:100,sortKey:'updated_at',useStateDbOnly:true,archived,
          sourceKinds:['cli','vscode','exec','appServer','subAgentThreadSpawn']});
        for(const t of page.data ?? [])if(typeof t.id==='string' && typeof t.cwd==='string')threads.push({id:t.id,cwd:t.cwd,title:t.name || '未命名对话',updatedAt:Number(t.updatedAt)||0,parentId:t.parentThreadId ?? null,status:'unknown',archived});
        cursor=page.nextCursor ?? null;pages++;
      }while(cursor && pages<100);
      truncated ||= !!cursor;
    }
    return {threads,truncated};
  });
}

export async function codexRecentReport(threadId:string):Promise<string> {
  return withCodex(async call=>{
    const result=await call('thread/turns/list',{threadId,limit:3,sortDirection:'desc',itemsView:'summary'});
    for(const turn of result.data ?? [])for(const item of [...(turn.items ?? [])].reverse())
      if(item.type==='agentMessage' && typeof item.text==='string' && item.phase==='final_answer')return item.text.slice(0,5000);
    return '';
  });
}
