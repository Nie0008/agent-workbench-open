// Private callback channel for the optional Electron client. The ordinary
// service RPC can proxy a small set of existing window diagnostics through it.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

export interface DesktopActions {
  window(action?: 'show' | 'hide'): Promise<unknown>;
  openTask(taskId: string): void;
  capture(): Promise<string>;
  evaluate(expression: string): Promise<string>;
}

interface DesktopControlInfo {
  port: number;
  token: string;
  pid: number;
}

export class DesktopControlServer {
  private readonly token = crypto.randomBytes(32).toString('hex');
  private server: http.Server;
  private info: DesktopControlInfo | null = null;

  constructor(private readonly descriptorPath: string, private readonly actions: DesktopActions) {
    this.server = http.createServer((request, response) => void this.handle(request, response));
  }

  async start() {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('桌面回调服务未监听 TCP 端口');
    this.info = { port: address.port, token: this.token, pid: process.pid };
    fs.mkdirSync(path.dirname(this.descriptorPath), { recursive: true });
    fs.writeFileSync(this.descriptorPath, JSON.stringify(this.info), { mode: 0o600 });
    try { fs.chmodSync(this.descriptorPath, 0o600); } catch { /* Windows permissions use the user profile boundary. */ }
  }

  async stop() {
    if (this.info) {
      try {
        const current = JSON.parse(fs.readFileSync(this.descriptorPath, 'utf8'));
        if (current.token === this.token && current.pid === process.pid) fs.unlinkSync(this.descriptorPath);
      } catch { /* descriptor already removed or replaced */ }
      this.info = null;
    }
    await new Promise<void>((resolve) => {
      try { this.server.close(() => resolve()); }
      catch { resolve(); }
    });
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse) {
    if (request.method !== 'POST' || request.url !== '/v1/desktop') {
      response.writeHead(404).end();
      return;
    }
    if (request.headers.authorization !== `Bearer ${this.token}`) {
      response.writeHead(401).end('unauthorized');
      return;
    }
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > 16 * 1024 * 1024) request.destroy(new Error('请求体过大'));
    });
    request.on('end', async () => {
      try {
        const { method, params = {} } = JSON.parse(body);
        const result = await this.dispatch(method, params);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(result));
      } catch (error: any) {
        if (response.destroyed) return;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
      }
    });
  }

  private async dispatch(method: string, params: any) {
    switch (method) {
      case 'app.window': {
        if (params.action !== undefined && params.action !== 'show' && params.action !== 'hide')
          return { ok: false, error: '未知窗口操作' };
        return { ok: true, desktop: await this.actions.window(params.action) };
      }
      case 'app.openTask':
        if (typeof params.taskId !== 'string' || !params.taskId) return { ok: false, error: '缺少 taskId' };
        this.actions.openTask(params.taskId);
        return { ok: true };
      case 'app.capture': return { ok: true, pngBase64: await this.actions.capture() };
      case 'app.eval':
        if (!process.env.WORKBENCH_DEBUG) return { ok: false, error: '未开启调试' };
        return { ok: true, value: await this.actions.evaluate(String(params.expr ?? '')) };
      default: return { ok: false, error: `未知桌面操作: ${method}` };
    }
  }
}

export async function proxyToDesktop(method: string, params: unknown = {}, descriptorPath: string) {
  let info: DesktopControlInfo;
  try {
    info = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
  } catch {
    return { ok: false, error: '工作台窗口客户端未运行' };
  }
  if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535 || typeof info.token !== 'string')
    return { ok: false, error: '工作台窗口控制信息无效' };

  const body = JSON.stringify({ method, params });
  return new Promise<any>((resolve) => {
    const request = http.request({
      host: '127.0.0.1',
      port: info.port,
      path: '/v1/desktop',
      method: 'POST',
      agent: false,
      timeout: 20_000,
      headers: {
        authorization: `Bearer ${info.token}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    }, (response) => {
      let data = '';
      response.on('data', (chunk) => { data += chunk; if (data.length > 20 * 1024 * 1024) request.destroy(); });
      response.on('end', () => {
        try {
          if (response.statusCode !== 200) throw new Error(`窗口控制 HTTP ${response.statusCode}`);
          resolve(JSON.parse(data));
        } catch {
          resolve({ ok: false, error: '窗口控制响应无效' });
        }
      });
    });
    request.on('error', () => resolve({ ok: false, error: '工作台窗口客户端不可用' }));
    request.on('timeout', () => request.destroy(new Error('窗口控制超时')));
    request.end(body);
  });
}
