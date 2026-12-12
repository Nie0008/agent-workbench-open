import type { TaskService } from './taskService';

/** Serializes new task starts against a service stop request. */
export class ServiceLifecycle {
  private accepting = true;
  private pendingOperations = 0;
  private startupRestoring = false;

  constructor(private tasks: TaskService) {}

  setStartupRestoring(value: boolean) {
    this.startupRestoring = value;
  }

  async dispatch<T>(_method: string, _params: any, operation: () => Promise<T>): Promise<T | { ok: false; error: string }> {
    if (!this.accepting) return { ok: false, error: '任务服务正在停止，暂不接受新任务或续接消息' };
    this.pendingOperations++;
    try {
      return await operation();
    } finally {
      this.pendingOperations--;
    }
  }

  beginStop() {
    if (!this.accepting) return { ok: false, error: '任务服务已经在停止' };
    if (this.startupRestoring || this.pendingOperations > 0 || this.tasks.hasPendingRuntimeStarts())
      return { ok: false, error: '任务创建或恢复请求仍在处理，请稍后再停止' };

    const resumingRuntimeIds = new Set(this.tasks.resumingRuntimeIds());
    const active = this.tasks.activeSessions().filter((session) =>
      session.status === 'running' || session.status === 'waiting_permission'
      || (session.status === 'resuming' && resumingRuntimeIds.has(session.id)));
    if (active.length) return { ok: false, error: `仍有 ${active.length} 个任务正在执行或等待授权，停止服务会中断任务` };

    this.accepting = false;
    return { ok: true, stopping: true };
  }

  canDispatch() { return this.accepting; }

  isDispatchMethod(method: string, params: any) {
    return ['task.create', 'task.send', 'agent.delegate', 'agent.subtask.append'].includes(method)
      || (method === 'desktop.invoke' && ['sessions.create', 'task.send'].includes(params?.channel));
  }
}
