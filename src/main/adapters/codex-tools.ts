// Thread-local tools. The native thread has no host environment; every file or
// command operation therefore reaches the task's existing Workbench policy.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonicalPath } from '../files';
import type { AgentSessionOpts } from './types';

function tool(name: string, description: string, fields: string[]) {
  return { type: 'function', name, description, inputSchema: { type: 'object',
    properties: Object.fromEntries(fields.map(key => [key, { type: 'string' }])),
    required: fields, additionalProperties: false } };
}
export const codexTaskTools = [
  tool('Read', 'Read a text file using the task’s authorized directories.', ['file_path']),
  tool('Write', 'Create or replace one UTF-8 text file with the exact content after Workbench authorization.', ['file_path', 'content']),
  tool('Bash', 'Run a command in the project using Workbench authorization and the Codex sandbox.', ['command']),
];

export async function runCodexTool(opts: AgentSessionOpts, params: any, active: () => boolean,
  runCommand: (command: string) => Promise<string>): Promise<string> {
  const {tool: name, arguments: args, callId} = params;
  const spec = codexTaskTools.find(t => t.name === name);
  if (!spec || !callId || !args || typeof args !== 'object'
    || !spec.inputSchema.required.every(k => typeof args[k] === 'string')
    || Object.keys(args).some(k => !spec.inputSchema.required.includes(k))) throw new Error('无效的工作台工具参数');
  let file = '';
  if (name !== 'Bash') {
    if (!args.file_path.trim() || /[\0\r\n]/.test(args.file_path)) throw new Error('无效文件路径');
    file = canonicalPath(path.resolve(opts.cwd, args.file_path));
  }
  const input = name === 'Bash' ? {command:args.command, cwd:opts.cwd} : {file_path:file, ...(name === 'Write' ? {content:args.content} : {})};
  if (!active()) throw new Error('回合已结束');
  opts.onEvent({kind:'tool_use', name, toolUseId:callId, input});
  const decision = await opts.canUseTool?.(name, input, {toolUseId:callId});
  if (!active() || decision?.behavior !== 'allow') throw new Error('Workbench 未授权该操作');
  if (name === 'Bash') return runCommand(String(decision.updatedInput?.command ?? args.command));
  if (canonicalPath(file) !== file) throw new Error('审批期间文件路径已改变，请重试');
  if (name === 'Read') {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 512 * 1024) throw new Error('请选择 512 KiB 以内的普通文本文件');
      const buf = Buffer.alloc(stat.size);
      const size = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.toString('utf8', 0, size);
    } finally { fs.closeSync(fd); }
  }
  // Rename a new regular file: dangling symlinks and hard links cannot redirect a write.
  const existing = fs.lstatSync(file, {throwIfNoEntry:false});
  if (existing && !existing.isFile()) throw new Error('写入目标必须是普通文件');
  const tmp = path.join(path.dirname(file), '.workbench-' + randomUUID());
  try {
    fs.writeFileSync(tmp, args.content, {flag:'wx', mode:existing ? existing.mode & 0o777 : 0o600});
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, {force:true}); }
  return '写入完成';
}
