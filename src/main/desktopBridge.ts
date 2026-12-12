// Electron UI invokes the same domain operations through the private desktop
// channel when the task service runs in another process.
import type { TaskService, PermissionResponseOrigin } from './taskService';
import { ProjectBoard } from './projectBoard';
import { tree, readTextFile, writeTextFile, gitDiffPath, isGitRepo } from './files';
import { workbenchDataDir } from './paths';

export interface DesktopInvokeContext {
  permissionOrigin?: PermissionResponseOrigin;
}

const boards = new WeakMap<TaskService, ProjectBoard>();

function boardFor(ts: TaskService) {
  let board = boards.get(ts);
  if (!board) {
    board = new ProjectBoard(ts);
    boards.set(ts, board);
  }
  return board;
}

export function updateEnabledProjectSummaries(ts: TaskService) {
  return boardFor(ts).updateEnabled();
}

export async function invokeDesktopChannel(
  ts: TaskService,
  channel: string,
  p: any = {},
  context: DesktopInvokeContext = {},
): Promise<unknown> {
  const board = boardFor(ts);
  switch (channel) {
    case 'app.info': {
      const options = await ts.dispatchOptions(p?.refreshModels === true);
      return {
        version: ts.store.getKV('appVersion') ?? 'unknown',
        dataDir: workbenchDataDir(),
        providers: options.providers,
        profiles: options.profiles,
        sources: options.sources,
        defaultProviderId: options.defaultProviderId ?? options.providers.find((item) =>
          item.providerId !== 'grok-super-oauth' && !item.providerId.startsWith('grok-config:')
          && !item.providerId.startsWith('codex-config:'))?.providerId ?? '',
        defaultTaskCombo: options.defaultTaskCombo,
        combinations: options.combinations,
        adapters: ts.adapters().filter((adapter) => adapter.id !== 'mock').map((adapter) =>
          ({ id: adapter.id, displayName: adapter.displayName, verified: true })),
        settings: ts.getSettings(),
      };
    }
    case 'notices.list': return ts.store.taskNotices();
    case 'notices.import': ts.store.importTaskNotices(p.notices); return ts.store.taskNotices();
    case 'notices.ack': ts.store.ackTaskNotices(p.taskId); return ts.store.taskNotices();
    case 'app.uiState': {
      const state = JSON.parse(ts.store.getKV('windowState.v1') ?? '{}');
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('窗口内容格式无效');
      return state;
    }
    case 'app.uiState.save': {
      if (typeof p.state !== 'string' || Buffer.byteLength(p.state) > 16 * 1024 * 1024)
        throw new Error('窗口内容格式无效或超过 16 MiB');
      const state = JSON.parse(p.state);
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('窗口内容格式无效');
      ts.store.setKV('windowState.v1', p.state);
      return {};
    }
    case 'permissions.pendingCount': return ts.pendingPermissionCount;
    case 'permissions.pending': {
      const sessions = typeof p.taskId === 'string'
        ? [ts.getSession(p.taskId)].filter((session) => session !== null)
        : ts.activeSessions();
      return sessions.flatMap((session) => {
        const pending = ts.listPendingPermissions(session!.id);
        return (pending.permissions ?? []).map((permission) => ({
          ...permission,
          title: session!.title,
          agentId: session!.agentId,
        }));
      });
    }
    case 'tasks.progress': return ts.progress(p.projectId);
    case 'board.list': return board.list(p.refresh === true);
    case 'board.facts': return board.facts(String(p.id), p.remote === true, p.expanded === true);
    case 'board.link': return board.link(String(p.cwd), p.projectId === null ? null : String(p.projectId));
    case 'board.profiles': return board.profiles();
    case 'board.preview': return board.preview(String(p.id), p.versionId == null ? null : String(p.versionId));
    case 'board.configure': return board.configure(String(p.id), String(p.action), p.input);
    case 'board.enable': return board.enableSummary(String(p.id), String(p.profileId), String(p.token), p.sourceIds);
    case 'board.disable': return board.disableSummary(String(p.id), p.versionId == null ? null : String(p.versionId));
    case 'board.updateEnabled': return board.updateEnabled();
    case 'project.memory.get': return ts.projectMemory(p.projectId);
    case 'project.memory.set': return ts.updateMemory(p.projectId, p.facts, p.expectedVersion, p.source);
    case 'project.memory.entries.list': return ts.listMemoryEntries(p.projectId, p.filters ?? {});
    case 'project.memory.entries.search': return ts.searchMemory(p.projectId, String(p.query ?? ''), p.options ?? {});
    case 'project.memory.entries.get': return ts.getMemoryEntry(p.projectId, p.id);
    case 'project.memory.entries.history': return ts.getMemoryHistory(p.projectId, p.id);
    case 'project.memory.entries.create': return ts.createMemoryEntry(p);
    case 'project.memory.entries.update': return ts.updateMemoryEntry(p.projectId, p.id, p.patch ?? {}, p.expectedVersion);
    case 'project.memory.entries.status': return ts.setMemoryStatus(p.projectId, p.id, p.status, p.expectedVersion);
    case 'project.memory.entries.replace': return ts.replaceMemoryEntry(p.projectId, p.id, p.expectedVersion, p.entry ?? {});
    case 'project.memory.handoff.create': return ts.createHandoffDraft(p.taskId);
    case 'memory.nightly.status': return null;
    case 'task.background': return JSON.parse(ts.store.getKV(`background:${p.taskId}`) ?? 'null');
    case 'task.memory.used': return ts.taskMemoryUsed(p.taskId);
    case 'projects.list': return ts.listProjects();
    case 'projects.create': return ts.createProject(p.rootPath, p.name);
    case 'project.facts.get': return ts.projectFacts(p.projectId);
    case 'project.facts.set': ts.updateProjectFacts(p.projectId, String(p.facts ?? '')); return {};
    case 'sessions.list': return ts.listSessions(p.projectId);
    case 'sessions.subtasks': return ts.listSubtasks(p.parentSessionId);
    case 'session.get': return ts.getSession(p.sessionId);
    case 'sessions.resolveProvider': return ts.resolveSessionProvider(p.sessionId);
    case 'sessions.bindProvider': return ts.bindSessionProvider(p.sessionId, p.providerId, p.model);
    case 'agents.setDefault': return ts.setDefaultTaskCombo(p.agentId, p.providerId, p.model);
    case 'models.save': return ts.saveDispatchedModelProfile(p);
    case 'models.delete': return ts.deleteModelProfile(String(p.id ?? ''));
    case 'models.import': return ts.importModelProfiles();
    case 'credentials.save': return ts.saveCredentialSource(p);
    case 'credentials.importCcSwitch': return ts.importCcSwitchCredential(String(p.providerId ?? ''));
    case 'credentials.delete': return ts.deleteCredentialSource(String(p.providerId ?? ''));
    case 'sessions.create': return ts.createDispatchedSession({
      projectId: p.projectId,
      title: p.title,
      prompt: p.prompt,
      scope: p.scope ?? { fileWrite: p.fileWrite === true },
      scopeSource: 'ui',
      agentId: p.agentId,
      model: p.model,
      providerId: p.providerId,
      reasoningLevel: p.reasoningLevel,
      mockScript: p.mockScript,
    });
    case 'task.send': return ts.send(p.sessionId, String(p.text ?? ''), p.clientMsgId);
    case 'task.cancel': return ts.cancel(p.sessionId, { cascade: true });
    case 'events.list': return ts.listEvents(p.sessionId, p.sinceSeq ?? 0);
    case 'permissions.respond': {
      const origin = context.permissionOrigin;
      if (!origin || origin.transport !== 'electron-ipc' || !origin.window)
        throw new Error('授权响应缺少工作台主窗口来源');
      return ts.respondPermission(p.permissionId, p.decision,
        typeof p.taskId === 'string' ? p.taskId : undefined, 'ui', origin);
    }
    case 'settings.get': return ts.getSettings();
    case 'settings.set': return ts.setSettings(p);
    case 'files.tree': {
      const session = ts.getSession(p.sessionId);
      return tree(session?.cwd ?? p.rootPath, p.depth ?? 4);
    }
    case 'files.read': {
      const session = ts.getSession(p.sessionId);
      return readTextFile(session?.cwd ?? p.rootPath, p.path);
    }
    case 'files.write': {
      const session = ts.getSession(p.sessionId);
      writeTextFile(session?.cwd ?? p.rootPath, p.path, String(p.content ?? ''));
      return {};
    }
    case 'files.diff': {
      const session = ts.getSession(p.sessionId);
      const root = session?.cwd ?? p.rootPath;
      if (isGitRepo(root)) {
        const patch = gitDiffPath(root, p.path, p.baseRef);
        if (patch != null) return { mode: 'git', patch, untracked: false };
      }
      let content = '';
      try { content = readTextFile(root, p.path).content; } catch { content = ''; }
      return { mode: 'plain', content, untracked: true };
    }
    case 'merge.check': return ts.previewMerge(p.taskId);
    case 'merge.apply': return ts.mergeSubtask(p.taskId);
    case 'worktree.cleanup': return ts.cleanupWorktree(p.taskId);
    case 'diag.leakScan': return { count: ts.leakScan(String(p.needle ?? '')) };
    default: throw new Error(`未知工作台界面操作: ${channel}`);
  }
}
