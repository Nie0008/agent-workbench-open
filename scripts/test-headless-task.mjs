// Run explicitly against a built macOS app with its normal Codex account.
// The CLI and desktop share a fresh temporary database and an empty project.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

if (process.platform !== 'darwin' || process.argv[2] !== '--real') {
  throw new Error('Usage: node scripts/test-headless-task.mjs --real [app bundle] [installed workbench command]');
}
const app = path.resolve(process.argv[3] || path.join(os.homedir(), 'Applications', 'Agent Workbench.app'));
const executablePath = fs.realpathSync(path.join(app, 'Contents/MacOS/Electron'));
const command = process.argv[4] || path.join(os.homedir(), '.local/bin/workbench');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'awb-lifecycle-')));
const dataDir = path.join(temp, 'data');
const projectDir = path.join(temp, 'project');
fs.mkdirSync(projectDir);
const env = { ...process.env, WORKBENCH_DATA_DIR: dataDir, WORKBENCH_DEBUG: '1' };
for (const key of ['ELECTRON_RUN_AS_NODE', 'WORKBENCH_START_HIDDEN', 'WORKBENCH_SKIP_WINDOW', 'WORKBENCH_SKIP_LOCK']) delete env[key];
const marker = 'WB-' + randomUUID();
const receipt = path.join(projectDir, 'receipt.txt');
const title = '后台派发验收 ' + marker;

function cli(args, input) {
  const run = spawnSync(command, args, { env, cwd: temp, input: JSON.stringify(input ?? {}), encoding: 'utf8', timeout: 65_000 });
  if (run.status !== 0) {
    let detail;
    try { detail = JSON.parse(run.stdout).error; } catch { /* CLI rejects invalid arguments on stderr */ }
    throw new Error(args.slice(0, 2).join(' ') + ' failed: ' + (detail || run.error?.message || run.stderr.slice(-500)));
  }
  return run.stdout;
}
const call = (name, params) => JSON.parse(cli(['call', name], params));
const descriptor = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'control.json'), 'utf8'));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const desktopFile = path.join(dataDir, 'desktop-control.json');
let desktopPid, taskId, servicePid;
function quitDesktop() {
  if (!desktopPid || !alive(desktopPid)) return;
  const info = JSON.parse(fs.readFileSync(desktopFile, 'utf8'));
  assert.equal(info.pid, desktopPid);
  const code = 'import AppKit; guard let a = NSRunningApplication(processIdentifier: Int32(CommandLine.arguments[1])!), a.executableURL?.resolvingSymlinksInPath().path == CommandLine.arguments[2], a.terminate() else { exit(1) }';
  const run = spawnSync('/usr/bin/swift', ['-e', code, String(desktopPid), executablePath], {encoding:'utf8', timeout:15000});
  assert.equal(run.status,0,'the isolated desktop must accept a normal quit request');
}
async function evaluate(expr) {
  const {port,token} = descriptor();
  const response = await fetch('http://127.0.0.1:' + port + '/v1/rpc', {
    method:'POST', headers:{authorization:'Bearer ' + token,'content-type':'application/json'},
    body:JSON.stringify({method:'app.eval',params:{expr}}), signal:AbortSignal.timeout(10000),
  });
  const reply = await response.json();
  if (!reply.ok && /窗口未就绪|客户端未运行/.test(reply.error)) return '';
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}
let verified = false;
async function waitFor(check, name, limit = 120_000) {
  const deadline = Date.now() + limit;
  do {
    const result = await check();
    if (result) return result;
    await delay(400);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + name);
}
try {
  assert.equal(JSON.parse(cli(['status'])).running, false);
  const project = call('workbench_create_project', { rootPath: projectDir }).project;
  servicePid = descriptor().pid;
  console.log(JSON.stringify({ servicePid, dataDir, startedAt: new Date().toISOString(), command, projectDir }));
  const candidates = JSON.parse(cli(['scan'])).models.filter(row => row.importable && row.id.startsWith('provider:codex-config:'));
  const source = candidates.find(row => row.model === process.env.WORKBENCH_TEST_MODEL) || candidates[0];
  assert.ok(source, 'A configured Codex model is required for the real integration check');
  const providerId = source.id.slice('provider:'.length, -(source.model.length + 1));
  cli(['setup', '--source', providerId, '--yes']);
  const options = call('workbench_list_agent_options', {}).combinations;
  const combo = options.find(row => row.agentId === 'codex' && row.providerId === providerId && row.model === source.model);
  assert.ok(combo, 'The selected Codex model must be available to dispatch');
  const task = call('workbench_create_task', {
    projectId: project.id, title, agentId: combo.agentId, model: combo.model, providerId,
    prompt: 'First verify the working directory by calling the Workbench Bash tool with the exact command pwd. '
      + 'The controller will approve that single command. After it returns, use Write to create receipt.txt '
      + 'in that directory with exactly ' + marker + ' and no trailing newline. Reply with the same marker when done.',
    scope: { fileWrite: true, bash: 'none' }, clientRequestId: marker,
  }).task;
  taskId = task.id;
  const permissions = await waitFor(() => {
    const rows = call('workbench_list_permissions', { taskId }).permissions;
    if (rows?.length) return rows;
    const state = call('workbench_get_task', { taskId }).task.status;
    if (state === 'idle') {
      // Creation publishes the task row before the first executor turn starts.
      const events = call('workbench_get_task_events', {taskId}).events;
      const result = events.find(event => event.type === 'result');
      if (!result) return false;
      throw new Error('Executor returned without requesting pwd: ' + String(result.payload.text).slice(0, 350));
    }
    assert.ok(['running','resuming','waiting_permission'].includes(state), 'Task ended before requesting its write: ' + state);
  }, 'the executor to request its directory check');
  assert.equal(permissions.length, 1);
  const [request] = permissions;
  assert.equal(request.toolName, 'Bash');
  assert.ok(['pwd','/bin/pwd'].includes(request.input.command), 'only the read-only pwd command may be approved');
  assert.equal(fs.realpathSync(request.input.cwd), projectDir);
  assert.equal(fs.existsSync(receipt), false);
  const refused = spawnSync(command, ['stop'], {env, cwd:temp, encoding:'utf8', timeout:10_000});
  assert.notEqual(refused.status, 0, 'stop must refuse while approval is pending');
  assert.equal(descriptor().pid, servicePid);
  assert.equal(call('workbench_get_task', {taskId}).task.status, 'waiting_permission');

  assert.equal(fs.existsSync(desktopFile), false, 'dispatch must not start a desktop');
  const opened = spawnSync('/usr/bin/open', ['--env','WORKBENCH_DATA_DIR=' + dataDir,
    '--env','WORKBENCH_DEBUG=1',app], {encoding:'utf8', timeout:10000});
  assert.equal(opened.status,0,opened.stderr);
  await waitFor(() => fs.existsSync(desktopFile), 'native desktop launch', 30_000);
  desktopPid = JSON.parse(fs.readFileSync(desktopFile,'utf8')).pid;
  assert.notEqual(desktopPid,servicePid);
  await waitFor(async () => {
    const result = await evaluate(`(() => {
      const button = Array.from(document.querySelectorAll('button')).find(b => b.textContent === '任务视图');
      if (button) button.click();
      const row = Array.from(document.querySelectorAll('.task-open')).find(b => b.textContent.includes(${JSON.stringify(title)}));
      return row?.closest('[data-project-id]')?.getAttribute('data-project-id') || '';
    })()`);
    return result === project.id;
  }, 'the same task on the visible board', 30_000);
  assert.equal(call('workbench_get_task', {taskId}).task.status, 'waiting_permission');
  quitDesktop();
  await waitFor(() => !alive(desktopPid), 'desktop exit', 10_000);
  assert.equal(descriptor().pid, servicePid);
  assert.equal(alive(servicePid), true);
  const approved = call('workbench_respond_permission', {taskId, permissionId:request.permissionId, decision:'allow'});
  assert.equal(approved.ok, true);
  let cursor = 0;
  await waitFor(() => {
    const update = call('workbench_wait_task_events', {targets:[{taskId,sinceSeq:cursor}], timeoutMs:5000});
    cursor = update.cursors[0].sinceSeq;
    if (!update.events.some(event => event.type === 'result')) return false;
    const events = call('workbench_get_task_events', {taskId}).events;
    const result = events.find(event => event.type === 'result');
    assert.ok(result && !result.payload.isError && result.payload.text.includes(marker), 'Expected result from the original task');
    return true;
  }, 'result from the original executor');
  assert.equal(fs.readFileSync(receipt,'utf8'), marker);
  assert.equal(descriptor().pid, servicePid);
  verified = true;
  console.log(JSON.stringify({ taskId, clientPid:desktopPid, servicePid, model:combo.model, boardTitle:title,
    approvedAfterDesktopExit:true, fileAndControllerResultMatched:true }));
} finally {
  if (desktopPid && alive(desktopPid)) {
    quitDesktop();
    await waitFor(() => !alive(desktopPid), 'desktop cleanup', 10_000);
  }
  if (taskId && !verified) call('workbench_cancel_task', {taskId});
  if (fs.existsSync(path.join(dataDir,'control.json'))) cli(['stop']);
  if (servicePid) await waitFor(() => !alive(servicePid), 'isolated service exit', 12_000);
  fs.rmSync(temp,{recursive:true,force:true});
}
