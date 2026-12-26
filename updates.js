// DSH 0.3 manager integration. The browser can claim a short-lived ticket,
// never choose a package, version, registry, or install options.
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const QUIET_MS = 8000;
const EXPIRE_MS = 3 * 60_000;
const EXACT = /^(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})$/;
const REGISTRY = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const protectedNames = new Set(['dshmarket', 'dsh-market', 'dsh-tri-refresh']);
const restartReasons = new Set(['package-moved', 'host-module', 'no-hmr', 'unmanaged-plugin', 'module-comparison']);
const newer = (from, to) => {
  if (typeof from !== 'string' || typeof to !== 'string' || !EXACT.test(from) || !EXACT.test(to)) return false;
  const a = from.split('.').map(Number), b = to.split('.').map(Number);
  const i = a.findIndex((n, i) => n !== b[i]);
  return i !== -1 && b[i] > a[i];
};

// A removal alone has no destination version. Only the Market's *current*
// write-ahead record, paired with the manager's removing event, supplies it.
// Do not infer intent from old logs, the latest registry release or an uninstall.
function marketRecords(ctx) {
  const profile = ctx.get('profileContext');
  if (profile?.name !== 'desktop') return null;
  try {
    const path = join(profile.dir, '.dsh-market', 'pending-updates.json');
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 256 * 1024) return null;
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return data?.version === 1 && Array.isArray(data.operations) ? data.operations : null;
  } catch { return null; }
}

function marketUpdate(ctx, op) {
  const target = op.target;
  if (typeof target !== 'string' || target.length > 214 || !REGISTRY.test(target)
      || protectedNames.has(target) || target.startsWith('@deepseek-ai/')) return;
  const matches = marketRecords(ctx)?.filter(r => r?.profile === 'desktop' && r.name === target);
  if (matches?.length !== 1) return;
  const [r] = matches;
  const age = Date.now() - Date.parse(r.startedAt);
  if (!(age >= 0 && age < EXPIRE_MS) || r.step !== 'removing' || r.attempts !== 0
      || r.source !== undefined || r.from !== op.version || !newer(r.from, r.to)
      || r.spec !== target + '@' + r.to) return;
  return { target, from: r.from, to: r.to, startedAt: Date.parse(r.startedAt) };
}

function idle(ctx) {
  try {
    const agents = ctx.get('agents')?.list();
    return Array.isArray(agents) && agents.every(a => a?.status === 'idle');
  } catch { return false; }
}

async function bundle(manager, name) {
  return (await manager.listBundles({ names: [name] })).find(row => row.name === name);
}

async function activeEntry(manager, row) {
  if (!row?.enabled || !row.installed || row.error || !row.rows?.length) return false;
  const entries = await manager.listPlugins();
  return row.rows.every(r => r.entryId && entries.some(e => e.entryId === r.entryId
    && e.moduleName === r.moduleName && e.enabled && e.fiberPhase === 'active' && !e.readOnlyReason));
}

function eligible(row, job) {
  return row?.name === job.target && row.availability === 'profile' && row.installed === true
    && row.version === job.from && row.update === 'registry' && row.official === false
    && row.removable === true && !row.error && !row.readOnlyReason && row.overrides?.length === 0
    && row.rows?.length === 1 && row.rows[0].moduleName === job.target;
}

function capable(ctx) {
  try {
    if (ctx.get?.('profileContext')?.name !== 'desktop' || !ctx.get('hmr')) return false;
    const manager = ctx.get('pluginManager');
    return ['listBundles','listPlugins','setBundleEnabled','updateBundle','installBundle','removeBundle']
      .every(key => typeof manager?.[key] === 'function');
  } catch { return false; }
}

// Because the manager preserves the paused selection, it can install a build
// whose entry later fails at startup. Only roll back a proven failed fiber.
async function rollbackFailedStart(manager, job, {canStart, mutate, conflict, checkRestart, restartResult}) {
  const { target, from, to } = job;
  if (!manager.removeBundle || !manager.installBundle || !canStart()) return 'restore-failed';
  const current = await bundle(manager, target);
  if (!eligible(current, {target,from:to}) || !current.enabled) return 'restore-failed';
  const failed = (await manager.listPlugins()).find(e => e.entryId === current.rows[0].entryId
    && e.moduleName === target && e.fiberPhase === 'failed' && !e.readOnlyReason);
  if (!failed || !canStart()) return 'restore-failed';
  try { checkRestart(await mutate(() => manager.removeBundle(target))); } catch { /* verify before restoring */ }
  const left = await bundle(manager, target);
  if (conflict()) return 'conflict';
  if (left) return 'restore-failed';
  const result = await mutate(() => manager.installBundle(target + '@' + from, {
    enabled:true, saveExact:true, expected:{name:target, version:from},
  }));
  const old = await bundle(manager, target);
  if (old?.version !== from || !old.enabled || !old.installed) return 'restore-failed';
  if (checkRestart(result)) return restartResult(old);
  return await activeEntry(manager, old) ? 'restored' : 'restore-failed';
}

// Updating a deselected bundle keeps it deselected, including on manager
// rollback. Restore the selection on every exit, even when a call threw
// after persisting it. Never report a live update from a disk version alone.
async function recover(manager, job, canStart, mutate, conflict, receipt) {
  const {target, from, to} = job;
  const before = await bundle(manager, target);
  if (!eligible(before, job) || !await activeEntry(manager, before) || !canStart()) return 'skipped';
  let restart = false, installed = false, rollbackMissing = false;
  function checkRestart(change) {
    if (change?.application === 'restart-required') {
      restart = true;
      if (restartReasons.has(change.restartReason)) receipt.restartReason ??= change.restartReason;
    }
    return restart;
  }
  async function restartResult(after) {
    // A live fiber may still belong to the old package even when the
    // on-disk version has changed. Never infer that the new build is live.
    receipt.version = after.version;
    receipt.wanted = to;
    receipt.live = after.version === from && await activeEntry(manager, after).catch(() => false);
    return 'restart';
  }
  try {
    const stop = await mutate(() => manager.setBundleEnabled(target, false));
    checkRestart(stop);
    if (stop?.application === 'applied') {
      const paused = await bundle(manager, target);
      if (eligible(paused, job) && paused.enabled === false && !paused.rows.some(row => row.entryId)
          && canStart()) {
        const answer = await mutate(() => manager.updateBundle(target, to));
        rollbackMissing = answer?.from === from && answer.to === to && answer.result?.application === 'failed'
          && ((answer.step === 'install' && answer.restore?.application === 'failed')
            || (answer.step === 'remove' && answer.result.changed === true));
        checkRestart(answer?.result);
        checkRestart(answer?.restore);
        installed = answer?.step === 'install' && answer.from === from && answer.to === to
          && answer.result?.application === 'applied';
      }
    }
  } catch { /* manager may have persisted the change; always inspect and resume below */ }
  try {
    if (conflict()) return 'conflict';
    let current = await bundle(manager, target);
    if (!current && rollbackMissing && canStart() && typeof manager.installBundle === 'function') {
      // A remove error can occur after pnpm dropped the dependency. DSH
      // only attempts rollback at the install step. Verify absence first.
      checkRestart(await mutate(() => manager.installBundle(target + '@' + from, {
        saveExact: true, enabled: false, expected: { name: target, version: from },
      })));
      current = await bundle(manager, target);
    }
    if (conflict()) return 'conflict';
    if (!current?.installed || ![from, to].includes(current.version)) return 'restore-failed';
    if (!current.enabled) {
      try {
        const resume = await mutate(() => manager.setBundleEnabled(target, true));
        checkRestart(resume);
      } catch { /* verify persisted selection and actual fiber below */ }
    }
    const after = await bundle(manager, target);
    if (conflict()) return 'conflict';
    if (!after?.installed || !after.enabled || ![from, to].includes(after.version)) return 'restore-failed';
    if (restart) return restartResult(after);
    if (!await activeEntry(manager, after)) {
      return installed && after.version === to
        ? await rollbackFailedStart(manager, job, {canStart, mutate, conflict, checkRestart, restartResult}) : 'restore-failed';
    }
    if (after.version === from) return 'restored';
    return installed ? 'updated' : 'unverified';
  } catch { return 'restore-failed'; }
}

export function observeUpdates(ctx) {
  const pending = new Map(), tickets = new Map();
  const own = new AsyncLocalStorage();
  let checking = null, removing = null, generation = 0;
  let contested = false;
  let running = false, closed = false, changedAt = 0, outcome = null, target = null, serial = 0;
  let receipt = {};
  function report(status, name, details = {}) {
    changedAt = Date.now();
    outcome = status;
    receipt = status === 'restart' ? details : {};
    target = typeof name === 'string' && name.length <= 214 && REGISTRY.test(name) ? name : null;
    serial++;
  }

  function progress(event) {
    removing = event?.step === 'removing' && event.requestId && checking === event.requestId ? Date.now() : null;
    checking = event?.step === 'checking' ? event.requestId : null;
    if (checking && !own.getStore()) generation++;
  }
  function operation(op) {
    if (!op?.id) return;
    if (op.phase === 'started') {
      if (!own.getStore()) {
        generation++;
        if (running && op.target === target) contested = true;
      }
      // A later choice wins even when its operation settles before the
      // removal that would otherwise mint a retry ticket.
      let overlap = false;
      if (op.target) for (const earlier of pending.values()) {
        if (earlier.target !== op.target) continue;
        earlier.update = undefined;
        overlap = true;
      }
      const update = !running && !overlap && op.reason === 'remove' && op.stage === 'remove'
        && removing !== null && Date.now() - removing < 1000 ? marketUpdate(ctx, op) : undefined;
      removing = null;
      if (op.target) tickets.delete(op.target);
      pending.set(op.id, {target:op.target, update});
      return;
    }
    if (!pending.has(op.id)) return;
    const {update} = pending.get(op.id);
    pending.delete(op.id);
    if (running) return;
    if (op.phase === 'settled' && op.application === 'failed' && op.errorCode === 'bundle-in-use') {
      if (update && op.changed === true && op.target === update.target && op.version === update.from
          && op.reason === 'remove' && op.stage === 'remove') {
        tickets.set(op.target, { ...update, id:randomUUID(), expires:Date.now()+EXPIRE_MS });
      }
      report('in-use', op.target);
    } else {
      const status = op.phase === 'settled' ? op.application : 'unknown';
      report(status === 'restart-required' ? 'restart' : status, op.target,
        restartReasons.has(op.restartReason) ? { restartReason: op.restartReason } : {});
    }
  }
  const off = [ctx.on?.('plugin-manager/update-state', progress), ctx.on?.('plugin-manager/operation', operation)];
  const active = () => running || pending.size > 0;
  function state() {
    const now = Date.now();
    for (const [key, ticket] of tickets) if (ticket.expires <= now) tickets.delete(key);
    // An older incident from before opt-in must not prevent a more recent
    // claim. The browser checks the original market timestamp as well.
    const retry = [...tickets.values()].at(-1);
    const quiet = now - changedAt >= QUIET_MS;
    const available = !active() && idle(ctx);
    const retrySupported = capable(ctx);
    return { active:active(), idle:available, quiet, serial, changedAt, outcome, target, retrySupported, ...receipt,
      ...(retry ? {retry:{...retry,ready:quiet && available && retrySupported && marketRecords(ctx)?.length === 0}} : {}) };
  }
  async function claim(id) {
    const job = state().retry;
    if (closed || !job?.ready || job.id !== id) return false;
    const manager = ctx.get('pluginManager');
    const initial = generation;
    const safe = () => !closed && generation === initial && !pending.size && idle(ctx) && marketRecords(ctx)?.length === 0;
    if (!safe()) return false;
    tickets.delete(job.target);
    running = true;
    contested = false;
    report('retrying',job.target);
    const details = {};
    try { report(await recover(manager, job, safe, fn => own.run(job.id, fn), () => contested, details), job.target, details); }
    catch { report('skipped',job.target); }
    finally { running = false; }
    return true;
  }
  return {
    state,
    async handler(request, response) {
      const headers = request.headers ?? {};
      const site = headers['sec-fetch-site'];
      const status = request.method !== 'POST' ? 405 : site && site !== 'same-origin' ? 403
        : await claim(headers['x-dsh-tri-retry']) ? 200 : 409;
      response.writeHead(status, {'content-type':'application/json; charset=utf-8', 'cache-control':'no-store',allow:'POST'});
      response.end(JSON.stringify({ok:status===200,updates:state()}));
    },
    dispose() {
      closed = true;
      for (const fn of off) if (typeof fn === 'function') fn();
      tickets.clear();
    },
  };
}
