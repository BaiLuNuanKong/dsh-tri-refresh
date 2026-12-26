/**
 * Host half of dsh-tri-refresh.
 *
 * Merges three upstream refresh mechanisms into one host surface:
 *   - dsh-page-refresh: expose the composed graph rev + a manual recompose, and
 *     number reload requests so a cached tab cannot replay an old one (SSE).
 *   - dsh-quick-reload: an in-place plugin reconcile (hmr.runExclusive over
 *     reconcileProfile / pluginManager.reload) for the "swap" mode.
 *   - dsh-unlag: refuse a host swap while subagents are running.
 *
 * The browser half compares window.__DSH_BOOT__.rev with the rev reported here;
 * a difference means "the bundle you booted from is stale". The agent tool
 * tri_refresh recomposes (and optionally swaps) then broadcasts a numbered
 * reload request; the page obeys only numbers above the one it booted with.
 *
 * Upstreams are MIT: page-refresh (c) contributors, quick-reload (c) LYJS,
 * unlag (c) regrevia. See LICENSE.
 */
import { statSync } from 'node:fs';
import { observeUpdates } from './updates.js';

export const name = 'dsh-tri-refresh';

const STATE_PATH = '/tri-refresh/state';
const RECOMPOSE_PATH = '/tri-refresh/recompose';
const EVENTS_PATH = '/tri-refresh/events';
const RELOAD_PATH = '/tri-refresh/reload';
const SWAP_PATH = '/tri-refresh/swap';

const MODES = ['normal', 'deep', 'swap'];
const BUSY = /exclusive|busy|already|in progress|running/i;
const APPLY_RETRY_MS = 120;

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function apply(ctx) {
  ctx.inject(['webServer', 'clientModules', 'tools'], (host) => {
    const modules = host.clientModules;
    const instance = Date.now();
    let seq = 0;
    let last = null;
    const clients = new Set();
    const updates = observeUpdates(host);

    const entries = () => {
      const graph = modules.graph();
      return graph !== undefined && Array.isArray(graph.entries) ? graph.entries : [];
    };

    const state = () => {
      const graph = modules.graph();
      return {
        rev: typeof graph?.rev === 'string' ? graph.rev : null,
        release: graph?.release ?? null,
        count: entries().length,
        updates: updates.state(),
        instance,
        seq,
        last,
      };
    };

    const changed = (id) => {
      const baseline = modules.artifactBaseline(id);
      if (baseline === undefined || typeof baseline.path !== 'string') return false;
      try {
        const stat = statSync(baseline.path);
        return stat.mtimeMs !== baseline.mtimeMs
          || stat.ctimeMs !== baseline.ctimeMs
          || stat.size !== baseline.size;
      } catch {
        return false;
      }
    };

    const recompose = () => {
      const rebuilt = [];
      const failed = [];
      for (const entry of entries()) {
        const id = entry?.id;
        if (typeof id !== 'string') continue;
        if (typeof modules.clientPath(id) !== 'string') continue;
        if (!changed(id)) continue;
        try {
          if (modules.rebuilt(id) === undefined) failed.push({ id, error: 'no artifact registered' });
          else rebuilt.push(id);
        } catch (error) {
          failed.push({ id, error: describe(error) });
        }
      }
      return { rebuilt, failed, ...state() };
    };

    /**
     * In-place plugin reconcile, ported from dsh-quick-reload. runExclusive
     * refuses to nest; that refusal means "come back in a moment", so retry once.
     * The Node ESM URL cache means a changed host index.js may still serve old
     * code after this — the caller is told so (esmNote) rather than promised.
     */
    const reconcile = async (hmr, manager) => {
      const once = () => (typeof hmr?.reconcileProfile === 'function'
        ? hmr.runExclusive(() => hmr.reconcileProfile([]))
        : hmr.runExclusive(() => manager.reload([])));
      try {
        return await once();
      } catch (error) {
        if (!BUSY.test(describe(error))) throw error;
        await sleep(APPLY_RETRY_MS);
        return await once();
      }
    };

    const swap = async () => {
      // unlag's guard: a host swap aborts running subagents. Refuse rather than
      // silently kill work the user did not ask to lose.
      const running = runningSubagents(ctx);
      if (running > 0) {
        return { ok: false, reason: 'subagents-running', n: running };
      }
      const hmr = ctx.get('hmr');
      const manager = ctx.get('pluginManager');
      if (manager === undefined && hmr === undefined) {
        return { ok: false, reason: 'unavailable' };
      }
      try {
        const result = hmr !== undefined
          ? await reconcile(hmr, manager)
          : await manager.reload([]);
        const pending = Array.isArray(result?.pending) ? result.pending : [];
        const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
        return {
          ok: !result?.failed?.length,
          restartReason: result?.restartReason ?? null,
          reloaded: Array.isArray(result?.reloaded) ? result.reloaded : [],
          failed: Array.isArray(result?.failed) ? result.failed : [],
          pending,
          warnings: warnings.slice(0, 6),
          // Host index.js edits are bound by the Node ESM URL cache: a reconcile
          // re-applies rows but cannot force a re-import of changed host code.
          esmNote: result?.restartReason || pending.length > 0
            ? 'host-code-may-need-restart'
            : null,
        };
      } catch (error) {
        return { ok: false, reason: 'error', error: describe(error) };
      }
    };

    const requestReload = (mode, reason, prepared = false, esmNote = null) => {
      seq += 1;
      const command = { instance, seq, at: Date.now(), mode, reason, prepared, esmNote };
      last = command;
      const frame = `event: reload\ndata: ${JSON.stringify(command)}\n\n`;
      let delivered = 0;
      for (const client of clients) {
        try {
          client.write(frame);
          delivered += 1;
        } catch {
          clients.delete(client);
        }
      }
      return { ...command, clients: delivered };
    };

    const register = host.webServer.register.bind(host.webServer);
    const disposers = [
      updates.dispose,
      register({ kind: 'exact', path: '/tri-refresh/retry', handler: updates.handler }),
      register({
        kind: 'exact',
        path: STATE_PATH,
        resource: async () => json({ ...state(), swapAvailable: ctx.get('pluginManager') !== undefined || ctx.get('hmr') !== undefined }),
      }),
      register({
        kind: 'exact',
        path: RECOMPOSE_PATH,
        resource: async () => json({ ok: true, ...recompose() }),
      }),
      register({
        kind: 'exact',
        path: SWAP_PATH,
        handler: async (request, response) => {
          const post = request.method === 'POST';
          const result = post ? await swap() : { ok: false, reason: 'method' };
          response.writeHead(post ? 200 : 405, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            allow: 'POST',
          });
          response.end(JSON.stringify(result));
        },
      }),
      register({
        kind: 'exact',
        path: RELOAD_PATH,
        resource: async (request) => {
          const url = new URL(request.url, 'http://dsh.local');
          const reason = (url.searchParams.get('reason') ?? '').slice(0, 200);
          const mode = MODES.includes(url.searchParams.get('mode')) ? url.searchParams.get('mode') : 'normal';
          return json({ ok: true, ...requestReload(mode, reason) });
        },
      }),
      register({
        kind: 'exact',
        path: EVENTS_PATH,
        handler: (request, response) => {
          response.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
          });
          response.write('retry: 2000\n\n');
          response.write(`event: ready\ndata: ${JSON.stringify({ instance, seq })}\n\n`);
          clients.add(response);
          const heartbeat = setInterval(() => {
            try { response.write(': ping\n\n'); } catch { clients.delete(response); }
          }, 30_000);
          const drop = () => { clearInterval(heartbeat); clients.delete(response); };
          request.on?.('close', drop);
          request.on?.('error', drop);
          response.on?.('close', drop);
          response.on?.('error', drop);
        },
      }),
      host.tools.register({
        name: 'tri_refresh',
        description: '刷新 Web UI：重新合成变过的客户端插件产物，然后请页面整页重载。'
          + 'mode=normal 普通刷新（默认）；mode=deep 深度刷新（页面先清浏览器缓存再重载，≈Ctrl+Shift+R）；'
          + 'mode=swap 重载插件（宿主先换插件代码，子任务在跑时会被拒绝）。'
          + '本工具只发出带编号的重载请求，页面收到后才真正重载；返回 page=event-sent 表示已发布请求，clients 是写入的连接数，不代表页面已重载完成。'
          + 'reason 会显示在页面上，用一句话说明为什么刷新。',
        parameters: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: MODES, description: '刷新方式，默认 normal。' },
            reason: { type: 'string', description: '一句话说明本次刷新的原因，会显示给使用者。' },
          },
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          const mode = MODES.includes(args?.mode) ? args.mode : 'normal';
          const reason = typeof args?.reason === 'string' ? args.reason.slice(0, 200) : '';
          let swapResult = null;
          if (mode === 'swap') {
            swapResult = await swap();
            if (swapResult.ok !== true) {
              return { ok: false, mode, reason, swap: swapResult, page: 'not-reloaded' };
            }
          }
          const result = recompose();
          if (result.failed.length) {
            return { ok: false, mode, reason, rebuilt: result.rebuilt, failed: result.failed, swap: swapResult, page: 'not-reloaded' };
          }
          const command = requestReload(mode, reason, true, swapResult?.esmNote);
          return {
            ok: true,
            mode,
            seq: command.seq,
            reason,
            clients: command.clients,
            rebuilt: result.rebuilt,
            failed: result.failed,
            swap: swapResult,
            page: 'event-sent',
          };
        },
      }),
    ];

    return () => {
      for (const dispose of disposers) {
        try { dispose(); } catch { /* already gone */ }
      }
      for (const client of clients) {
        try { client.end(); } catch { /* already closed */ }
      }
      clients.clear();
    };
  });
}

/**
 * Count running subagents the way unlag does, best-effort across host shapes.
 * A host that exposes no readable roster answers 0 (the swap proceeds); the
 * tool description still warns that a swap can interrupt work.
 */
function runningSubagents(ctx) {
  try {
    const roster = ctx.get('agents');
    if (typeof roster?.list === 'function' && typeof roster.roots === 'function') {
      const roots = new Set(roster.roots());
      return roster.list().filter(agent => agent && !roots.has(agent) && agent.status !== 'idle').length;
    }
    const agents = ctx.get('subagents') ?? roster;
    if (agents === undefined || agents === null) return 0;
    const list = typeof agents.list === 'function' ? agents.list()
      : Array.isArray(agents) ? agents
      : typeof agents.getAll === 'function' ? agents.getAll()
      : null;
    if (!Array.isArray(list)) return 0;
    return list.filter((a) => a?.status === 'running' || a?.state === 'running').length;
  } catch {
    return 0;
  }
}
