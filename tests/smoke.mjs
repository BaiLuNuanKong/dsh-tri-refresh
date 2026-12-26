/**
 * Headless smoke test for dsh-tri-refresh.
 *   node tests/smoke.mjs
 *
 * Checks: syntax of both halves, package metadata, the bundle patch row, the
 * client pure decision helpers (auto throttle / obey / mode pre-steps), and the
 * host routes + agent tool against a mock host (shape, seq monotonicity, swap
 * refusal while subagents run).
 */
import { readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

import { test as ok } from 'node:test';

// ---- syntax ----
const indexSrc = read('index.js');
const clientSrc = read('client.js');
ok('index.js compiles', () => { execFileSync(process.execPath, ['--check', join(root, 'index.js')], { stdio: 'pipe' }); });
ok('client.js compiles', () => { execFileSync(process.execPath, ['--check', join(root, 'client.js')], { stdio: 'pipe' }); });

// ---- package metadata ----
const pkg = JSON.parse(read('package.json'));
ok('package identity', () => {
  assert.equal(pkg.name, 'dsh-tri-refresh');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.dsh.client.immediately, true);
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-slots'));
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.ok(pkg.engines.dsh.length > 0);
});
ok('bundle patch inserts the host row', () => {
  const patch = read('cordis.patch.yml');
  assert.match(patch, /- insert:/);
  assert.match(patch, /name: dsh-tri-refresh/);
});

// ---- client pure helpers ----
function loadClientHelpers() {
  const start = clientSrc.indexOf('function autoDecision');
  const end = clientSrc.indexOf('// ---- store ----');
  assert.ok(start > 0 && end > start, 'pure helper block located');
  const block = clientSrc.slice(start, end);
  const consts = 'const STABLE_POLLS=3; const AUTO_COOLDOWN_MS=60000; const MODES=["normal","deep","swap"];';
  // eslint-disable-next-line no-new-func
  return new Function(`${consts}\n${block}\nreturn { autoDecision, shouldObey, preSteps };`)();
}
const helpers = loadClientHelpers();

ok('shouldObey only above boot number', () => {
  assert.equal(helpers.shouldObey(5, 3), true);
  assert.equal(helpers.shouldObey(3, 3), false);
  assert.equal(helpers.shouldObey(2, 3), false);
  assert.equal(helpers.shouldObey('5', 3), false);
  assert.equal(helpers.shouldObey(NaN, 3), false);
});

ok('preSteps maps each mode', () => {
  assert.deepEqual(helpers.preSteps('normal'), ['recompose']);
  assert.deepEqual(helpers.preSteps('deep'), ['recompose', 'purge']);
  assert.deepEqual(helpers.preSteps('swap'), ['swap', 'recompose']);
});

ok('autoDecision throttle', () => {
  const base = { auto: true, busy: false, stale: true, stableHits: 3, triedRev: null, rev: 'r2', bootRev: 'r1', hidden: false, now: 100000, lastAuto: 0 };
  assert.equal(helpers.autoDecision(base).fire, true);
  assert.equal(helpers.autoDecision({ ...base, auto: false }).why, 'idle');
  assert.equal(helpers.autoDecision({ ...base, busy: true }).why, 'idle');
  assert.equal(helpers.autoDecision({ ...base, stale: false }).why, 'idle');
  assert.equal(helpers.autoDecision({ ...base, stableHits: 2 }).why, 'unstable');
  assert.equal(helpers.autoDecision({ ...base, triedRev: 'r2' }).why, 'stuck');
  assert.equal(helpers.autoDecision({ ...base, hidden: true }).why, 'hidden');
  assert.equal(helpers.autoDecision({ ...base, lastAuto: 99000 }).why, 'cooldown');
});

// ---- host routes + tool against a mock host ----
const { name, apply } = await import('../index.js');
assert.equal(name, 'dsh-tri-refresh');

function mockHost({ subagents = 0, baseline, agents, reconcile, rebuilt } = {}) {
  const routes = new Map();
  let tool = null;
  const graph = { rev: 'rev-A', release: '0.3.0-rc.1', entries: [{ id: 'p1' }, { id: 'p2' }] };
  const rebuiltCalls = [];
  const clientModules = {
    graph: () => graph,
    clientPath: (id) => `/plugins/${id}/client.js`,
    artifactBaseline: (id) => baseline ? baseline(id) : { path: `/tmp/${id}.js`, mtimeMs: 1, ctimeMs: 1, size: 10 },
    rebuilt: rebuilt ?? function (id) { rebuiltCalls.push(id); return `/plugins/${id}/client.js?rev=rev-B`; },
  };
  const host = {
    clientModules,
    webServer: { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path); } },
    tools: { register: (definition) => { tool = definition; return () => { tool = null; }; } },
  };
  const ctx = {
    inject: (_deps, cb) => cb(host),
    get: (key) => {
      if (key === 'agents') return agents;
      if (key === 'subagents' && !agents) return { list: () => Array.from({ length: subagents }, () => ({ status: 'running' })) };
      if (key === 'pluginManager') return { reload: async () => ({ reloaded: ['p1'], pending: [], warnings: [] }) };
      if (key === 'hmr') return { runExclusive: async (fn) => fn(), reconcileProfile: reconcile ?? (async () => ({ reloaded: ['p1'], pending: [], warnings: [] })) };
      return undefined;
    },
  };
  apply(ctx);
  return { routes, tool: () => tool, graph, rebuiltCalls, dispose: () => { routes.clear(); }, setRev: (r) => { graph.rev = r; } };
}

const jsonOf = async (route, request) => {
  if (route.resource) {
    const res = await route.resource(request ?? new Request('http://dsh.local' + route.path));
    return { status: res.status, body: await res.json() };
  }
  let status, data;
  await route.handler(request ?? { method: 'POST' }, {
    writeHead(code) { status = code; }, end(body) { data = body; },
  });
  assert.ok(data, route.path + ' did not end the HTTP response');
  return { status, body: JSON.parse(data) };
};

ok('state route shape', async () => {
  const m = mockHost();
  const { status, body } = await jsonOf(m.routes.get('/tri-refresh/state'));
  assert.equal(status, 200);
  assert.equal(body.rev, 'rev-A');
  assert.equal(body.count, 2);
  assert.equal(body.seq, 0);
  assert.equal(body.swapAvailable, true);
  m.dispose();
});

ok('recompose only changed entries', async () => {
  const path = join(root, 'client.js');
  const { mtimeMs, ctimeMs, size } = statSync(path);
  const m = mockHost({ baseline: id => ({ path, mtimeMs, ctimeMs, size: id === 'p1' ? size + 1 : size }) });
  const { body } = await jsonOf(m.routes.get('/tri-refresh/recompose'));
  assert.equal(body.ok, true);
  assert.deepEqual(m.rebuiltCalls, ['p1']);
  assert.deepEqual(body.rebuilt, ['p1']);
  assert.deepEqual(body.failed, []);
  assert.equal(body.rev, 'rev-A');
  m.dispose();
});

ok('reload bumps seq monotonically and broadcasts mode', async () => {
  const m = mockHost();
  const reload = m.routes.get('/tri-refresh/reload');
  const a = await jsonOf(reload, { url: 'http://dsh.local/tri-refresh/reload?mode=deep&reason=test', on: () => {} });
  const b = await jsonOf(reload, { url: 'http://dsh.local/tri-refresh/reload?mode=swap', on: () => {} });
  assert.equal(a.body.seq, 1);
  assert.equal(a.body.mode, 'deep');
  assert.equal(a.body.reason, 'test');
  assert.equal(b.body.seq, 2);
  assert.equal(b.body.mode, 'swap');
  const state = await jsonOf(m.routes.get('/tri-refresh/state'));
  assert.equal(state.body.seq, 2);
  m.dispose();
});

ok('reload defaults unknown mode to normal', async () => {
  const m = mockHost();
  const { body } = await jsonOf(m.routes.get('/tri-refresh/reload'), { url: 'http://dsh.local/tri-refresh/reload?mode=bogus', on: () => {} });
  assert.equal(body.mode, 'normal');
  m.dispose();
});

ok('swap refuses while subagents run', async () => {
  const m = mockHost({ subagents: 2 });
  const { body } = await jsonOf(m.routes.get('/tri-refresh/swap'));
  assert.equal(body.ok, false);
  assert.equal(body.reason, 'subagents-running');
  assert.equal(body.n, 2);
  m.dispose();
});

ok('swap reconciles when idle', async () => {
  const m = mockHost({ subagents: 0 });
  const { body } = await jsonOf(m.routes.get('/tri-refresh/swap'));
  assert.equal(body.ok, true);
  assert.deepEqual(body.reloaded, ['p1']);
  m.dispose();
});

ok('tri_refresh tool: normal sends numbered event', async () => {
  const m = mockHost();
  const tool = m.tool();
  assert.equal(tool.name, 'tri_refresh');
  const out = await tool.execute({ mode: 'normal', reason: 'hello' });
  assert.equal(out.ok, true);
  assert.equal(out.mode, 'normal');
  assert.equal(out.seq, 1);
  assert.equal(out.page, 'event-sent');
  assert.equal(out.reason, 'hello');
  m.dispose();
});

ok('tri_refresh tool: swap blocked by subagents is honest', async () => {
  const m = mockHost({ subagents: 1 });
  const out = await m.tool().execute({ mode: 'swap' });
  assert.equal(out.ok, false);
  assert.equal(out.page, 'not-reloaded');
  assert.equal(out.swap.reason, 'subagents-running');
  m.dispose();
});

ok('tri_refresh tool: defaults to normal', async () => {
  const m = mockHost();
  const out = await m.tool().execute({});
  assert.equal(out.mode, 'normal');
  m.dispose();
});

ok('swap requires POST', async () => {
  const m = mockHost();
  assert.equal((await jsonOf(m.routes.get('/tri-refresh/swap'), { method: 'GET' })).status, 405);
});

ok('agent swap excludes root and publishes a prepared command with restart info', async () => {
  const root = { status: 'running' };
  const m = mockHost({ agents: { list: () => [root], roots: () => [root] },
    reconcile: async () => ({ restartReason: 'package-moved' }) });
  const result = await m.tool().execute({ mode: 'swap' });
  assert.equal(result.ok, true);
  assert.equal(result.swap.restartReason, 'package-moved');
  const { body } = await jsonOf(m.routes.get('/tri-refresh/state'));
  assert.equal(body.last.prepared, true);
  assert.ok(body.last.esmNote);
});

ok('busy non-root child blocks swap even outside running state', async () => {
  const m = mockHost({ agents: { list: () => [{ status: 'waiting' }], roots: () => [] } });
  assert.equal((await m.tool().execute({ mode: 'swap' })).swap.reason, 'subagents-running');
});

ok('tool does not publish a reload if recomposition failed', async () => {
  const m = mockHost({
    baseline: () => ({ path: join(root, 'client.js'), size: -1 }),
    rebuilt: () => { throw new Error('build failed'); },
  });
  const result = await m.tool().execute({ mode: 'normal' });
  assert.equal(result.ok, false);
  assert.equal(result.page, 'not-reloaded');
  assert.equal(result.failed.length, 2);
  assert.equal((await jsonOf(m.routes.get('/tri-refresh/state'))).body.seq, 0);
});

ok('desktop scheme skips unsupported service workers, web updates registrations', async () => {
  const start = clientSrc.indexOf('async function refreshServiceWorkers');
  const end = clientSrc.indexOf('function pluginUrls', start);
  const run = new Function('location', 'navigator', clientSrc.slice(start, end) + 'return refreshServiceWorkers()');
  const desktop = { get serviceWorker() { throw new Error('scheme disallows service workers'); } };
  assert.equal(await run({protocol:'dsh-app:'}, desktop), 0);
  let updates = 0;
  const web = {serviceWorker:{ getRegistrations: async () => [{update() { updates++; }}] }};
  assert.equal(await run({protocol:'https:'}, web), 1);
  assert.equal(updates, 1);
});
