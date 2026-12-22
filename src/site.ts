/**
 * 她的时间线：一个本地页面。
 *
 * 只绑 127.0.0.1，不对外。删除想法和手动测接口需要页面令牌。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const PAGE_FILE = fileURLToPath(new URL('../webui/index.html', import.meta.url));
const HOST = '127.0.0.1';
/** 端口被占就往后找几个，别让插件因为端口冲突起不来。 */
const PORT_TRIES = 12;

export interface ProbeResult {
  ok: boolean;
  ms: number;
  model?: string;
  error?: string;
}

export interface SiteHooks {
  data(): unknown;
  /** 导出想法、整理和成长档案。只读。 */
  backup?(): unknown;
  /** 删一条想法。返回是否真的删掉了。 */
  deleteThought?(id: string): boolean;
  editGrowth?(id: string, version: string, text: string | null): number;
  /** 手点「测接口」时调。不写文件、不占额度。 */
  probe?(): Promise<ProbeResult>;
}

/** 手点测接口的最小间隔：防止狂点把额度烧了。 */
const PROBE_GAP_MS = 10_000;

export class ThoughtSite {
  private server: Server | null = null;
  private listening = 0;
  private lastProbe = 0;
  private readonly hooks: SiteHooks;
  /** 操作口令：随页面下发，只防跨站脚本顺手调本地接口，不当成鉴权。 */
  private readonly token = randomUUID().replace(/-/g, '').slice(0, 20);

  constructor(hooks: SiteHooks) {
    this.hooks = hooks;
  }

  get port(): number {
    return this.listening;
  }

  get origin(): string | null {
    return this.listening ? `http://${HOST}:${this.listening}` : null;
  }

  async start(preferred: number): Promise<string | null> {
    if (this.server) return this.origin;
    const base = Math.max(1024, Math.min(65_535, Number(preferred) || 7802));
    for (let i = 0; i < PORT_TRIES; i += 1) {
      const port = base + i;
      const ok = await this.tryListen(port);
      if (ok) {
        this.listening = port;
        return this.origin;
      }
    }
    return null;
  }

  private tryListen(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const server = createServer((req, rsp) => {
        void this.handle(req, rsp).catch(() => {
          if (rsp.headersSent) rsp.destroy();
          else rsp.writeHead(500).end('internal server error');
        });
      });
      const onError = () => {
        server.removeListener('listening', onListening);
        server.close();
        resolve(false);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        this.server = server;
        resolve(true);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      try {
        server.listen(port, HOST);
      } catch {
        resolve(false);
      }
    });
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.listening = 0;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, rsp: ServerResponse): Promise<void> {
    // 只许本机访问：Host 头不是 127.0.0.1/localhost 的一律拒掉（防 DNS rebinding）
    const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
    if (host !== HOST && host !== 'localhost') {
      rsp.writeHead(403).end('forbidden');
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${HOST}`);
    } catch {
      rsp.writeHead(400).end('bad request');
      return;
    }
    if (url.pathname === '/api/probe') {
      if (req.method !== 'POST') {
        rsp.writeHead(405, { allow: 'POST' }).end('只接受 POST');
        return;
      }
      if (req.headers['x-sa-token'] !== this.token) {
        rsp.writeHead(403).end('forbidden');
        return;
      }
      const now = Date.now();
      if (now - this.lastProbe < PROBE_GAP_MS) {
        rsp.writeHead(429, { 'content-type': 'application/json; charset=utf-8' });
        // 带 throttled 标记：限流不是「接口不通」，前端别把它画成红色失败
        rsp.end(JSON.stringify({ ok: false, throttled: true, ms: 0, error: '刚测过，等几秒再来' }));
        return;
      }
      this.lastProbe = now;
      const probe = this.hooks.probe;
      if (!probe) {
        rsp.writeHead(501, { 'content-type': 'application/json; charset=utf-8' });
        rsp.end(JSON.stringify({ ok: false, ms: 0, error: '这个版本不支持自检' }));
        return;
      }
      void probe()
        .then((result) => {
          rsp.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          rsp.end(JSON.stringify(result));
        })
        .catch((error: unknown) => {
          rsp.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          rsp.end(JSON.stringify({ ok: false, ms: 0, error: error instanceof Error ? error.message : String(error) }));
        });
      return;
    }
    if (url.pathname === '/api/growth') {
      if (req.method !== 'PUT' && req.method !== 'DELETE') {
        rsp.writeHead(405, { allow: 'PUT, DELETE' }).end();
        return;
      }
      if (req.headers['x-sa-token'] !== this.token) {
        rsp.writeHead(403).end();
        return;
      }
      const id = url.searchParams.get('id') ?? '';
      const version = url.searchParams.get('version') ?? '';
      if (!/^[a-f0-9]{64}$/.test(id) || !/^[a-f0-9]{64}$/.test(version)) {
        rsp.writeHead(400).end();
        return;
      }
      let text: string | null = null;
      if (req.method === 'PUT') {
        let bytes = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          bytes += chunk.length;
          if (bytes > 4096) {
            rsp.writeHead(413).end();
            req.resume();
            return;
          }
          chunks.push(chunk);
        }
        text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text || text.length > 300) {
          rsp.writeHead(400).end();
          return;
        }
      }
      rsp.writeHead(this.hooks.editGrowth?.(id, version, text) ?? 501, { 'cache-control': 'no-store' }).end();
      return;
    }
    if (url.pathname === '/api/thought' && req.method === 'DELETE') {
      if (String(req.headers['x-sa-token'] ?? '') !== this.token) {
        rsp.writeHead(403).end('forbidden');
        return;
      }
      const id = url.searchParams.get('id') ?? '';
      const del = this.hooks.deleteThought;
      if (!del) {
        rsp.writeHead(501, { 'content-type': 'application/json; charset=utf-8' });
        rsp.end(JSON.stringify({ removed: false, error: '这个版本不支持删除' }));
        return;
      }
      const removed = del(id);
      rsp.writeHead(removed ? 200 : 404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      rsp.end(JSON.stringify({ removed }));
      return;
    }
    if (url.pathname === '/api/data') {
      let body = '';
      try {
        body = JSON.stringify({ ...(this.hooks.data() as Record<string, unknown>), writeToken: this.token });
      } catch (error) {
        body = JSON.stringify({ error: error instanceof Error ? error.message : String(error) });
      }
      rsp.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      rsp.end(body);
      return;
    }
    if (url.pathname === '/api/backup') {
      if (req.method !== 'GET') {
        rsp.writeHead(405, { allow: 'GET' }).end();
        return;
      }
      const data = this.hooks.backup?.();
      if (!data) {
        rsp.writeHead(501).end('这个版本不支持导出');
        return;
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      rsp.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="self-awareness-backup-${stamp}.json"`,
        'cache-control': 'no-store',
      });
      rsp.end(JSON.stringify(data, null, 2));
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      let html = '';
      try {
        html = readFileSync(PAGE_FILE, 'utf8');
      } catch {
        rsp.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        rsp.end('页面文件丢了，重装一下插件。');
        return;
      }
      rsp.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      rsp.end(html);
      return;
    }
    rsp.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    rsp.end('not found');
  }
}
