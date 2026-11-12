// Build and replace the one installed macOS app; reuse the checked, rollback-capable installer.
import * as path from 'node:path';
import * as os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try {
  if (process.platform !== 'darwin') throw new Error('此入口用于 macOS；Windows 请使用 install.ps1。');
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('源码更新需要 Node.js 24 或更新版本。');
  // Preview flags must not turn the installed app into another isolated instance.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('WORKBENCH_') || ['WORKBENCH_APPLICATIONS_DIR', 'WORKBENCH_BIN_DIR'].includes(key)));
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  const target = path.join(path.resolve(env.WORKBENCH_APPLICATIONS_DIR || path.join(os.homedir(), 'Applications')), 'Agent Workbench.app');
  const processes = execFileSync('ps', ['-axo', 'comm='], { encoding: 'utf8' });
  if (processes.split('\n').some(line => line.trim().startsWith(target + '/Contents/'))) {
    throw new Error('正式版仍在运行。请先在菜单中退出 Agent Workbench，再双击更新；本次未替换应用或停止任务。');
  }
  console.log('正在构建并核验更新包…');
  execFileSync(process.execPath, [path.join(root, 'scripts/build.mjs')], { cwd: root, env, stdio: 'inherit' });
  const bundle = JSON.parse(execFileSync(process.execPath, [path.join(root, 'scripts/package-platform.mjs')], { cwd: root, env, encoding: 'utf8' }));
  execFileSync('sh', [path.join(root, 'scripts/install.sh'), '--archive', bundle.zip, '--noninteractive'], { cwd: root, env, stdio: 'inherit' });
  execFileSync('open', [target], { env, stdio: 'inherit' });
  console.log('已更新同一位置的 Agent Workbench；自检通过后已清理旧应用和旧命令，任务与配置保留。');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
