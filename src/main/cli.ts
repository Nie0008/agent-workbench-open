// One installed command serves both humans and external controllers. Task tools
// stay in the existing MCP entry; setup never exports credentials to clients.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { workbenchDataDir } from './paths';
import { findExecutable } from './configDiscovery';
import { ensureService, serviceRpc, waitForServiceExit } from './serviceClient';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const command = args.shift() ?? '--help';
function output(value: unknown) { process.stdout.write(JSON.stringify(value, null, 2) + '\n'); }

async function checked(method: string, params: unknown = {}) {
  const value = await serviceRpc(method,params);
  if(value.ok!==true)throw new Error(value.error ?? '调用失败');
  return value;
}


async function callTool(name: string) {
  if(!/^\w+$/.test(name))throw new Error('需要工具名称');
  const index=args.indexOf('--args-file');
  let input='{}';
  if(index>=0){if(!args[index+1])throw new Error('缺少 JSON 参数文件');input=fs.readFileSync(args[index+1],'utf8');}
  else if(!process.stdin.isTTY){input=fs.readFileSync(0,'utf8') || '{}';}
  if(Buffer.byteLength(input)>1024*1024)throw new Error('参数超过 1 MiB');
  const value=JSON.parse(input);
  if(!value || typeof value!=='object' || Array.isArray(value))throw new Error('工具参数必须是 JSON 对象');
  await ensureService();
  await new Promise<void>((resolve,reject)=>{
    const child=spawn(process.execPath,[path.join(here,'mcp/entry.js')],
      {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:['pipe','pipe','inherit']});
    let buffer='',done=false;
    const finish=(error?:Error)=>{if(done)return;done=true;clearTimeout(timer);child.stdin.end();child.kill();error?reject(error):resolve();};
    const timer=setTimeout(()=>finish(new Error('工具调用超时')),['workbench_list_agent_options','workbench_create_task'].includes(name) ? 45000 : 30000);
    child.on('error',finish);child.on('exit',()=>{if(!done)finish(new Error('工具入口提前退出'));});
    child.stdout.on('data',chunk=>{
      buffer+=chunk;if(buffer.length>8*1024*1024){finish(new Error('响应过大'));return;}
      const end=buffer.indexOf('\n');if(end<0)return;
      try {
        const reply=JSON.parse(buffer.slice(0,end));
        if(reply.error)throw new Error(reply.error.message);
        const result=JSON.parse(reply.result.content.find((c:any)=>c.type==='text').text);
        output(result);if(reply.result.isError)process.exitCode=1;finish();
      }catch(e){finish(e as Error);}
    });
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:value}})+'\n');
  });
}

function cliLaunch() {
  const wrapper=findExecutable('workbench',{extraPaths:[path.join(os.homedir(),'.local/bin')]});
  // The bundled runtime can run CLI JS without an additional Node installation.
  return wrapper && process.platform !== 'win32' ? {command:wrapper,args:['mcp'],env:{}}
    : {command:process.execPath,args:[process.env.WORKBENCH_CLI_ENTRY || path.join(here,'cli.js'),'mcp'],env:{ELECTRON_RUN_AS_NODE:'1'}};
}
function backup(file: string) {
  if(!fs.existsSync(file))return null;
  const target=`${file}.workbench-backup-${Date.now()}`;
  fs.copyFileSync(file,target,fs.constants.COPYFILE_EXCL);fs.chmodSync(target,0o600);return target;
}
function connect(client: string) {
  const launch=cliLaunch();
  if(client==='dsh'){
    const patchPath=path.join(workbenchDataDir(),'controllers','dsh.json');
    fs.mkdirSync(path.dirname(patchPath),{recursive:true});const backupPath=backup(patchPath);
    fs.writeFileSync(patchPath,JSON.stringify([{insert:[{id:'mcp-workbench',name:'@deepseek-ai/dsh-mcp-client',
      config:{serverName:'agent-workbench',transport:'stdio',...launch,failOnStartupError:true}}]}],null,2)+'\n',{mode:0o600});
    output({ok:true,patchPath,backupPath,command:['dsh','--profile','headless','--patch',patchPath]});return;
  }
  if(!['codex','claude-code'].includes(client))throw new Error('主控支持 dsh、codex、claude-code；其他客户端使用 workbench mcp 或 call');
  const executable=findExecutable(client==='codex'?'codex':'claude',{extraPaths:[path.join(os.homedir(),'.local/bin')]});
  if(!executable)throw new Error(`${client} 未安装；Workbench 不会代为安装客户端`);
  const config=client==='codex'?path.join(process.env.CODEX_HOME || path.join(os.homedir(),'.codex'),'config.toml')
    :path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(),'.claude.json');
  const backupPath=backup(config);
  const clientArgs=['mcp','add',...(client==='claude-code'?['--transport','stdio','--scope','user']:[])];
  for(const [key,value] of Object.entries(launch.env))clientArgs.push('--env',`${key}=${value}`);
  clientArgs.push('agent-workbench','--',launch.command,...launch.args);
  const registration=client==='claude-code'
    ? ['mcp','add-json','--scope','user','agent-workbench',JSON.stringify({type:'stdio',...launch})] : clientArgs;
  let clientCommand=executable, invocation=registration;
  const env={...process.env};
  if(process.platform==='win32' && /\.(cmd|bat)$/i.test(executable)){
    const pkg=client==='codex'?'@openai/codex':'@anthropic-ai/claude-code';
    const folder=path.join(path.dirname(executable),'node_modules',pkg);
    const meta=JSON.parse(fs.readFileSync(path.join(folder,'package.json'),'utf8'));
    const bin=typeof meta.bin==='string'?meta.bin:Object.values(meta.bin)[0];
    const entry=path.resolve(folder,String(bin));
    if(!entry.startsWith(folder+path.sep) || !fs.statSync(entry).isFile())throw new Error('客户端 npm 入口无效');
    clientCommand=process.execPath;invocation=[entry,...registration];env.ELECTRON_RUN_AS_NODE='1';
  }
  const result=spawnSync(clientCommand,invocation,{env,encoding:'utf8',timeout:15000,windowsHide:true});
  if(result.status!==0)throw new Error(`${client} 接入失败；已有备份 ${backupPath ?? '原配置不存在'}。${result.error?.message ?? result.stderr.trim()}`);
  output({ok:true,client,backupPath,command:launch.command,args:launch.args});
}

async function main() {
  switch(command){
    case '--help':case 'help':
      process.stdout.write('Agent Workbench\n  setup [--noninteractive | --source ID --yes]  扫描并导入选定模型\n  scan [--json]            只读扫描 Agent / 模型配置\n  import-magpie            从 magpie 本地网关导入可用模型\n  connect dsh|codex|claude-code  接入指定主控\n  start | status | stop   启动、查询或停止后台调度服务\n  mcp                     标准 stdio MCP\n  call TOOL [--args-file FILE]  调用同一工具（也接受 stdin JSON）\n');return;
    case 'import-magpie': {
      await ensureService();
      const imported = await checked('models.importMagpie');
      const found = Number(imported.magpieFound ?? 0);
      if (!found) { process.stdout.write('magpie 未运行或无可用模型；未导入。可用 MAGPIE_URL 覆盖网关地址。\n'); return; }
      process.stdout.write(`magpie 发现 ${found} 个模型；本次导入 ${imported.added} 个新模型配置${imported.magpieAdded ? `（magpie 新增 ${imported.magpieAdded} 个）` : ''}。重复导入不会产生重复条目。\n`);
      return;
    }
    case 'status':
      { const state = await serviceRpc('app.info', {}, 1200);
        output({ ...state, running: state.ok === true && state.serviceMode === true, dataDir: workbenchDataDir() }); }
      return;
    case 'connect':connect(args[0]);return;
    case 'call':await callTool(args.shift() ?? '');return;
    case 'start':await ensureService();output({ok:true,running:true});return;
    case 'stop': {
      const stopped = await serviceRpc('service.stop', {}, 25000);
      if (stopped.ok !== true) throw new Error(stopped.error ?? '无法停止调度服务');
      if (!await waitForServiceExit()) throw new Error('停止请求已接受，但后台服务尚未退出');
      output({ok:true,running:false});return;
    }
    case 'mcp':await ensureService();await import('./mcp/entry');return;
    case 'scan':case 'setup':{
      await ensureService();const scan=await checked('config.scan');
      if(command==='scan'){output(scan);return;}
      process.stdout.write('检测结果（不显示密钥）：\n');
      for(const agent of scan.agents)process.stdout.write(`  ${agent.name}：${agent.executable?'CLI 已安装':agent.configPath?'发现配置，CLI 未找到':'未找到 CLI 或配置'}\n`);
      for(const model of scan.models)process.stdout.write(`  ${model.name} (${model.model})：${model.importable?'可导入为执行模型':'主控模型记录；尚无执行绑定'}\n`);
      for(const warning of scan.warnings)process.stdout.write(`  ${warning}\n`);
      const sourceIdx = args.indexOf('--source');
      const sourceId = sourceIdx < 0 ? undefined : args[sourceIdx + 1];
      if (sourceIdx >= 0 && !scan.models.some((m:any) => m.importable && m.id === `provider:${sourceId}:${m.model}`))
        throw new Error('所选来源不在扫描结果内');
      let confirmed = !!sourceId && args.includes('--yes') && !args.includes('--noninteractive');
      if(!confirmed && !args.includes('--noninteractive') && process.stdin.isTTY){
        const rl=createInterface({input:process.stdin,output:process.stdout});
        try{confirmed=/^(y|yes|是)$/i.test((await rl.question('是否导入这些配置？密钥留在原来源，现有默认项保持不变 [y/N] ')).trim());}finally{rl.close();}
      }
      if(confirmed){const imported=await checked('config.import',{confirmed:true,fingerprint:scan.fingerprint,...(sourceId ? {sourceIds:[sourceId]} : {})});process.stdout.write(`已导入 ${imported.added} 个执行模型，并保存检测到的主控配置记录。\n`);}
      else process.stdout.write('未导入。需要时运行 workbench setup，或在模型管理中手动导入。\n');
      process.stdout.write('接入主控：workbench connect dsh | claude-code | codex\n通用接入：workbench mcp；Skill 位于安装包 skills/agent-workbench/SKILL.md\n');return;
    }
    default:throw new Error(`未知命令 ${command}；运行 workbench --help`);
  }
}
main().catch(error=>{process.stderr.write(`Workbench: ${error.message}\n`);process.exitCode=1;});
