/**
 * Client half of dsh-tri-refresh.
 *
 * One button (shell.overlay) opens a three-row menu:
 *   normal  recompose changed client artifacts, then reload   (dsh-page-refresh)
 *   deep    normal + purge browser caches, then reload         (dsh-quick-reload)
 *   swap    host reconciles plugin code, recompose, then reload (dsh-unlag guards)
 *
 * All three share one guarded navigation pipeline ported from dsh-unlag:
 * open-window / beforeunload / failed-send guards, a no-store address probe,
 * desktop location.replace(freshAddress) vs web location.reload(), and a 6s
 * fallback that reports a held navigation instead of spinning forever.
 *
 * Auto-refresh first checks the live client entries. A guarded normal navigation
 * is the fallback. Retrying a refused package update is separately opt-in.
 *
 * Upstreams MIT: page-refresh (c) contributors, quick-reload (c) LYJS,
 * unlag (c) regrevia. See LICENSE.
 */
window.__ModuleLoader__.load({
  id: 'dsh-tri-refresh',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'tri-refresh';
    const AUTO_KEY = 'dsh-tri-refresh.auto';
    const RETRY_KEY = 'dsh-tri-refresh.retry-since';
    const LAST_AUTO_KEY = 'dsh-tri-refresh.last-auto';
    const TRIED_KEY = 'dsh-tri-refresh.tried';
    const RESULT_KEY = 'dsh-tri-refresh.result-v2';
    const STATE_PATH = 'tri-refresh/state';
    const RECOMPOSE_PATH = 'tri-refresh/recompose';
    const SWAP_PATH = 'tri-refresh/swap';
    const EVENTS_PATH = 'tri-refresh/events';

    const POLL_MS = 2500;
    const HOT_STEP_MS = 6000;
    const STABLE_POLLS = 3;
    const AUTO_COOLDOWN_MS = 60000;
    const NAV_FALLBACK_MS = 6000;
    const HOLD_CONSENT_MS = 60000;
    const PROBE_TIMEOUT_MS = 4000;

    // quick-reload purge budget.
    const RESOURCE_TIMEOUT_MS = 1200;
    const MAX_RESOURCES = 160;
    const PURGE_STEP_MS = 1400;
    const PURGE_TOTAL_MS = 2200;

    const MODES = ['normal', 'deep', 'swap'];

    const boot = typeof window.__DSH_BOOT__ === 'object' && window.__DSH_BOOT__ !== null ? window.__DSH_BOOT__ : null;
    const bootRev = boot !== null && typeof boot.rev === 'string' && boot.rev.length > 0 ? boot.rev : null;
    let commandSeq = null;
    let hostInstance = 0;
    let appContext;
    let disposed = false;

    const url = (path) => new URL(path, document.baseURI).href;

    // ---- pure decision helpers (unit-tested in tests/smoke.mjs) ----

    /** Auto may fire only when on, idle, stale, rev held still, cooled down, not already tried. */
    function autoDecision(s) {
      if (!s.auto || s.busy || !s.stale) return { fire: false, why: 'idle' };
      if (s.stableHits < STABLE_POLLS) return { fire: false, why: 'unstable' };
      if (s.triedRev === s.rev && s.bootRev !== s.rev) return { fire: false, why: 'stuck' };
      if (s.hidden) return { fire: false, why: 'hidden' };
      if (s.now - s.lastAuto < AUTO_COOLDOWN_MS) return { fire: false, why: 'cooldown' };
      return { fire: true, why: 'ok' };
    }

    /** A reload command is obeyed only when its number is above the boot number. */
    function shouldObey(value, current) {
      return typeof value === 'number' && Number.isFinite(value) && value > current;
    }

    /** The pre-step each mode runs before the shared navigation. */
    function preSteps(mode) {
      if (mode === 'deep') return ['recompose', 'purge'];
      if (mode === 'swap') return ['swap', 'recompose'];
      return ['recompose'];
    }

    // ---- store ----

    const store = {
      auto: readAuto(),
      retrySince: readRetry(),
      updateMessage: null,
      managing: false,
      hostStatus: 'hostUnknown',
      stale: false,
      busy: false,
      rev: bootRev,
      mode: null,
      menuOpen: false,
      notice: null,
      result: null,
      stableHits: 0,
      candidateRev: null,
      triedRev: readTried(),
      lastAuto: readLastAuto(),
      hold: null,
      listeners: new Set(),
      version: 0,
      emit() { this.version++; for (const fn of this.listeners) fn(); },
      setAuto(value) {
        this.auto = value;
        try { window.localStorage.setItem(AUTO_KEY, value ? 'on' : 'off'); } catch { /* private mode */ }
        this.emit();
      },
      setRetry(value) {
        try {
          if (value) window.localStorage.setItem(RETRY_KEY, String(Date.now()));
          else window.localStorage.removeItem(RETRY_KEY);
        } catch { /* without storage, do not authorize changes */ }
        this.retrySince = readRetry();
        this.emit();
      },
      setBusy(value, mode) { this.busy = value; this.mode = value ? mode : null; this.emit(); },
      setNotice(value) { this.notice = value; this.emit(); },
      setMenu(value) { this.menuOpen = value; this.emit(); },
      setStale(value, rev) { this.stale = value; this.rev = rev; this.emit(); },
    };

    function readAuto() {
      try { return window.localStorage.getItem(AUTO_KEY) !== 'off'; } catch { return true; }
    }
    function readRetry() {
      try {
        const since = Number(window.localStorage.getItem(RETRY_KEY));
        return Number.isSafeInteger(since) && since > 0 ? since : 0;
      } catch { return 0; }
    }
    function readTried() {
      try { return window.sessionStorage.getItem(TRIED_KEY); } catch { return null; }
    }
    function readLastAuto() {
      try { return Number(window.localStorage.getItem(LAST_AUTO_KEY)) || 0; } catch { return 0; }
    }
    function markTried(rev) {
      store.triedRev = rev;
      try { if (rev !== null) window.sessionStorage.setItem(TRIED_KEY, rev); else window.sessionStorage.removeItem(TRIED_KEY); } catch { /* ignore */ }
    }
    function markAuto(now) {
      store.lastAuto = now;
      try { window.localStorage.setItem(LAST_AUTO_KEY, String(now)); } catch { /* ignore */ }
    }

    const subscribe = (fn) => { store.listeners.add(fn); return () => store.listeners.delete(fn); };
    // useSyncExternalStore compares snapshots by identity; returning the same
    // mutable store object every call means React never sees a change and never
    // re-renders (click appeared to do nothing). Return a version counter that
    // increments on every emit; components read live fields off `store`.
    const getSnapshot = () => store.version;

    // ---- environment / navigation (ported from dsh-unlag) ----

    function inDesktopShell() {
      return location.protocol === 'dsh-app:' || /Electron/i.test(navigator.userAgent);
    }

    function freshAddress() {
      let stamp = String(Date.now());
      const rev = window.__DSH_BOOT__?.rev;
      if (typeof rev === 'string' && rev.length > 0) stamp = rev;
      try {
        const parsed = new URL(location.href);
        parsed.searchParams.set('interface', stamp);
        return parsed.toString();
      } catch { return null; }
    }

    function sameAddress() {
      try {
        const parsed = new URL(location.href);
        parsed.searchParams.delete('interface');
        return parsed.toString();
      } catch { return null; }
    }

    function documentCanBoot(body) {
      if (typeof body !== 'string' || body.length === 0) return false;
      if (body.includes('__DSH_BOOT__')) return true;
      return body.includes('__DSH_BOOT_READY__') && /id\s*=\s*["']root["']/u.test(body);
    }

    async function askAddress(target) {
      if (target === null) return { safe: false, why: 'invalid' };
      const read = async (u) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
        try {
          const res = await fetch(u, {
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { 'x-dsh-tri-refresh': '1' },
            signal: controller.signal,
          });
          if (!res.ok) return { why: `http:${res.status}` };
          const body = await res.text();
          return { why: documentCanBoot(body) ? 'ok' : 'noboot' };
        } catch (error) {
          return { why: error?.name === 'AbortError' ? 'timeout' : 'noanswer' };
        } finally { clearTimeout(timer); }
      };
      const first = await read(target);
      if (first.why === 'ok') return { safe: true, definite: true, why: 'ok' };
      if (first.why === 'http:401' || first.why === 'http:403') return { safe: false, why: first.why };
      const again = await read(target);
      if (again.why === 'ok') return { safe: true, definite: true, why: 'ok' };
      const definite = again.why.startsWith('http:') || again.why === 'noboot';
      return { safe: false, definite, why: again.why };
    }

    function reloadFreshPage(known) {
      try {
        const target = known ?? freshAddress();
        if (target !== null) window.location.replace(target);
        else window.location.reload?.();
      } catch { /* navigation refused; the fallback timer reports it */ }
    }

    function screenHasOpenWindow() {
      try { return document.querySelector('[aria-modal="true"], dialog[open]') !== null; } catch { return false; }
    }

    function stillHeldBack() {
      try {
        const probe = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(probe);
        if (probe.defaultPrevented === true) return true;
        if (probe.returnValue === false) return true;
        return typeof probe.returnValue === 'string' && probe.returnValue.length > 0;
      } catch { return false; }
    }

    // DSH retains a composer for each session, including background sessions.
    function failedSendDraft() {
      try {
        const input = appContext.get?.('conversation')?.input;
        const sessions = appContext.get?.('sessions');
        const listed = sessions?.list?.getSnapshot?.()?.byId;
        if (!listed || typeof listed !== 'object') return 'unreadable';
        const drafts = [];
        for (const id of Object.keys(listed)) {
          // The list includes historical sessions. shell(id) throws without a live binding.
          if (sessions.binding && !sessions.binding(id)) continue;
          const shell = input?.shell?.(id);
          const state = shell?.snapshot;
          if (!state) return 'unreadable';
          if (['sending', 'adjudicating', 'submitting'].includes(state?.phase)) return 'sending';
          const rev = state?.draftRev;
          const failed = shell?.failedDetached;
          const unrestored = failed?.size && (typeof rev !== 'number' || rev !== shell.failedRestoreRev);
          if (unrestored || state?.draft?.trim() || state?.attachmentIds?.length) {
            drafts.push([id, rev, state?.attachmentIds, unrestored ? [...failed.keys()] : []]);
          }
        }
        return drafts.length ? JSON.stringify(drafts) : null;
      } catch { return 'unreadable'; }
    }

    // ---- cache purge (ported from dsh-quick-reload) ----

    function timeoutSignal(ms) {
      try {
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
      } catch { /* older engine */ }
      return undefined;
    }

    function withDeadline(promise, ms, fallback) {
      return Promise.race([
        Promise.resolve(promise).catch(() => fallback),
        new Promise((resolve) => { setTimeout(() => resolve(fallback), ms); }),
      ]);
    }

    async function dropCacheStorage() {
      if (typeof caches === 'undefined' || typeof caches.keys !== 'function') return 0;
      const keys = await caches.keys();
      let dropped = 0;
      for (const key of keys) {
        try { if (await caches.delete(key)) dropped += 1; } catch { return null; }
      }
      return dropped;
    }

    async function refreshServiceWorkers() {
      // Electron registers dsh-app without allowServiceWorkers.
      if (location.protocol === 'dsh-app:') return 0;
      if (typeof navigator === 'undefined' || navigator.serviceWorker === undefined) return 0;
      const registrations = await navigator.serviceWorker.getRegistrations();
      let refreshed = 0;
      for (const registration of registrations) {
        try { await registration.update(); refreshed += 1; } catch { return null; }
      }
      return refreshed;
    }

    // The desktop pins its startup graph. HMR serves the current graph as
    // the first frame. Stop following immediately after that snapshot.
    async function currentGraph(signal) {
      const events = appContext.get?.('remote.pluginEvents');
      if (!events?.follow) return null;
      for await (const frame of events.follow(signal)) {
        return frame.type === 'baseline' && Array.isArray(frame.graph?.entries) ? frame.graph : null;
      }
      return null;
    }

    function pluginUrls(live) {
      // DSH loads combos first. The graph and its URLs are document-relative.
      const urls = new Set();
      const startup = boot?.graph ?? boot;
      const graph = live ?? startup;
      const revisions = new Map((startup?.entries ?? []).map(row => [row.id, row.rev]));
      // Entries covered by a startup combo have separate HMR URLs. After an
      // edit those old URLs can disappear even while the combo still works.
      const batched = new Set();
      for (const rows of [graph?.batches, graph?.urls, graph?.entries, graph]) {
        if (!Array.isArray(rows)) continue;
        for (const row of rows) {
          if (rows === graph?.entries && batched.has(row?.id) && revisions.get(row.id) === row.rev) continue;
          const path = typeof row === 'string' ? row : row?.url ?? row?.path;
          if (typeof path !== 'string') continue;
          try {
            const target = new URL(path, document.baseURI);
            if (target.origin !== location.origin || !target.pathname.includes('/plugins/')) continue;
            urls.add(target.href);
            if (rows === graph?.batches && Array.isArray(row.entries)) {
              for (const id of row.entries) batched.add(id);
            }
          } catch { continue; }
          if (urls.size >= MAX_RESOURCES) return [...urls];
        }
      }
      return [...urls];
    }

    async function refetchResources(urls, report) {
      await Promise.all(urls.map(async (u) => {
        try {
          const res = await fetch(u, { cache: 'reload', credentials: 'same-origin', signal: timeoutSignal(RESOURCE_TIMEOUT_MS) });
          if (res.ok) { await res.arrayBuffer(); report.resources += 1; }
          else report.error ??= 'HTTP ' + res.status;
        } catch (e) { report.error ??= e?.name ?? 'fetch'; }
      }));
      return report.resources;
    }

    async function purgeBrowserCaches() {
      const report = { buckets: 0, workers: 0, resources: 0, degraded: false };
      const end = Date.now() + PURGE_TOTAL_MS;
      const step = async (task, name) => {
        const left = Math.min(PURGE_STEP_MS, end - Date.now());
        const result = left > 0 ? await withDeadline(task(), left, null) : null;
        if (result === null) { report.degraded = true; report.error ??= name; }
        return result ?? 0;
      };
      report.buckets = await step(dropCacheStorage, 'CacheStorage');
      report.workers = await step(refreshServiceWorkers, 'ServiceWorker');
      const controller = new AbortController();
      const live = await withDeadline(currentGraph(controller.signal), Math.max(0, Math.min(500, end - Date.now())), null);
      controller.abort();
      const urls = pluginUrls(live);
      report.total = urls.length;
      await step(() => refetchResources(urls, report), '资源超时');
      if (!urls.length || report.resources < urls.length) report.degraded = true;
      return report;
    }

    // ---- host calls ----

    async function recompose() {
      try {
        const res = await fetch(url(RECOMPOSE_PATH), { signal: timeoutSignal(5000), cache: 'no-store' });
        return res.ok ? await res.json() : { ok: false };
      } catch { return { ok: false }; }
    }

    async function swapHost() {
      try {
        const res = await fetch(url(SWAP_PATH), { method: 'POST', signal: timeoutSignal(30000), cache: 'no-store' });
        return res.ok ? await res.json() : { ok: false, reason: `http:${res.status}` };
      } catch { return { ok: false, reason: 'noanswer' }; }
    }

    // ---- shared guarded navigation pipeline ----

    let navTimer = null;

    function consented(kind) {
      const hold = store.hold;
      const ok = hold !== null && hold.kind === kind && Date.now() - hold.at < HOLD_CONSENT_MS;
      if (ok) store.hold = null;
      return ok;
    }

    function holdPress(kind, notice) {
      store.hold = { kind, at: Date.now() };
      store.setNotice(notice);
      store.setBusy(false);
    }

    async function runMode(mode, command = null, manual = false) {
      if (!MODES.includes(mode)) mode = 'normal';
      if (store.busy || disposed) return;
      if (store.managing || retrying) return store.setNotice('heldUpdate');
      const automatic = !manual && !command;
      store.setMenu(false);
      store.setBusy(true, mode);
      let detail = '';
      store.result = null;
      store.setNotice(command?.esmNote ? 'swapEsm' : null);

      // Guards that always block (no second-press override).
      if (screenHasOpenWindow()) return holdPress('modal', 'heldModal');

      const draft = failedSendDraft();
      if (draft === 'unreadable' || draft === 'sending') return holdPress(null, 'heldUnreadable');
      if (draft && (!manual || !consented(draft))) {
        return holdPress(manual ? draft : null, 'heldDraft');
      }
      store.hold = null;
      if (stillHeldBack()) return holdPress('beforeunload', 'heldBeforeUnload');

      try {
        for (const step of preSteps(mode)) {
          if (command?.prepared && step !== 'purge') continue;
          if (step === 'recompose') {
            const result = await recompose();
            if (!result.ok || result.failed?.length) return holdPress('error', 'recomposeError');
            if (result.updates?.active) return holdPress(null, 'heldUpdate');
          } else if (step === 'purge') {
            const report = await purgeBrowserCaches();
            detail = [`缓存桶 ${report.buckets}`, `资源 ${report.resources}/${report.total}`, report.error].filter(Boolean).join(' · ');
            if (report.degraded) store.setNotice('deepDegraded');
          } else if (step === 'swap') {
            const result = await swapHost();
            if (result.ok !== true) {
              store.setNotice(result.reason === 'subagents-running' ? 'swapRunning' : 'swapError');
              store.setBusy(false);
              return;
            }
            if (result.warnings?.length) detail = `宿主警告 ${result.warnings.length}`;
            if (result.restartReason || result.pending?.length) store.setNotice('swapEsm');
          }
        }

        const desktop = inDesktopShell();
        const target = desktop ? freshAddress() : sameAddress();
        if (desktop) {
          const address = await askAddress(target);
          if (address.safe !== true) {
            store.setNotice('heldAddress');
            store.setBusy(false);
            return;
          }
        }

        if (disposed || store.managing || retrying) return holdPress(null, 'heldUpdate');
        if (automatic && (!store.auto || document.visibilityState === 'hidden')) return store.setBusy(false);
        if (screenHasOpenWindow()) return holdPress('modal', 'heldModal');
        const latest = failedSendDraft();
        if (latest && latest !== draft) return holdPress(null, 'heldDraft');

        if (stillHeldBack()) return holdPress('beforeunload', 'heldBeforeUnload');

        // Mark this rev tried so a cached HTML that boots the same old graph
        // does not loop. Auto uses the same ledger.
        if (automatic) markAuto(Date.now());
        markTried(store.rev);
        try {
          window.sessionStorage.setItem(RESULT_KEY, JSON.stringify({
            at: Date.now(), mode, detail, notice: store.notice, reason: command?.reason,
          }));
        } catch { /* storage disabled */ }
        if (navTimer !== null) clearTimeout(navTimer);
        navTimer = setTimeout(() => {
          navTimer = null;
          try { window.sessionStorage.removeItem(RESULT_KEY); } catch { /* storage disabled */ }
          store.setNotice('heldNavigation');
          store.setBusy(false);
        }, NAV_FALLBACK_MS);

        if (desktop) reloadFreshPage(target);
        else { try { window.location.reload(); } catch { /* held */ } }
      } catch {
        store.setNotice('heldNavigation');
        store.setBusy(false);
      }
    }

    // ---- polling + auto throttle (ported from dsh-page-refresh) ----

    let pendingCommand = null;

    // Baseline only on first contact. A replacement host starts a new sequence.
    function acceptHost(data) {
      if (!Number.isFinite(data?.seq)) return false;
      const instance = data.instance ?? 0;
      if (instance < hostInstance) return false;
      if (commandSeq === null) commandSeq = data.seq;
      else if (instance > hostInstance) {
        commandSeq = 0;
        pendingCommand = null;
      }
      hostInstance = instance;
      return true;
    }

    let polling = false;
    let retrying = false;
    let lastClaim = null;
    let updateKey = null;
    let blockedRev = null;
    let observedRev = null;
    let hotAttempt = null;
    let hotPending = false;
    let settling = false;

    function restartMessage(info) {
      const reason = {
        'package-moved': 'restartPath', 'host-module': 'restartHost', 'no-hmr': 'restartNoHmr',
        'unmanaged-plugin': 'restartUnmanaged', 'module-comparison': 'restartComparison',
      }[info.restartReason];
      const key = !info.version || !info.wanted ? 'needsRestart' : info.version === info.wanted
        ? 'restartNew' : info.live ? 'restartLive' : 'restartOld';
      const description = t(key).replace('{version}', info.version).replace('{wanted}', info.wanted);
      return [description, reason && t(reason)].filter(Boolean).join(' · ');
    }

    function receiveUpdate(data) {
      const info = data?.updates;
      store.managing = Boolean(info?.active);
      const status = store.managing ? 'heldUpdate' : info?.idle === false ? 'hostBusy'
        : info?.retrySupported === false ? 'hostNoRetry'
        : info?.idle === true && info.retrySupported === true ? 'hostIdle' : 'hostUnknown';
      if (status !== store.hostStatus) { store.hostStatus = status; store.emit(); }
      settling = store.managing || info?.quiet === false;
      if (store.notice === 'heldUpdate' && !store.managing) store.notice = null;
      const key = [data?.instance, info?.serial, info?.outcome].join(':');
      if (key !== updateKey) {
        updateKey = key;
        blockedRev = ['restart', 'in-use', 'restore-failed', 'failed', 'cancelled', 'restored', 'conflict'].includes(info?.outcome)
          ? data.rev : null;
      }
      const since = readRetry();
      const waiting = info?.retrySupported === true && info.retry && info.retry.id !== lastClaim
        && since && info.retry.startedAt >= since;
      const label = {
        'in-use': waiting ? 'retryWaiting' : 'inUse',
        'restore-failed': 'restoreFailed', retrying: 'retrying',
        updated: 'updated', restart: 'needsRestart', restored: 'restored',
        skipped: 'skipped', unverified: 'unverified', conflict: 'conflict',
      }[info?.outcome];
      const message = label && Date.now() - info.changedAt < 180000
        ? [info.target, label === 'needsRestart' ? restartMessage(info) : t(label)].filter(Boolean).join(' · ') : null;
      if (store.updateMessage !== message) { store.updateMessage = message; store.emit(); }
    }

    async function maybeRetry(ticket) {
      const since = readRetry();
      if (!since || !ticket?.ready || !(ticket.startedAt >= since) || !ticket.id
          || lastClaim === ticket.id || retrying || settling || store.busy || hotPending
          || document.visibilityState === 'hidden' || screenHasOpenWindow() || failedSendDraft() || stillHeldBack()) return;
      retrying = true;
      lastClaim = ticket.id;
      try {
        await fetch(url('tri-refresh/retry'), {
          method:'POST', cache:'no-store', credentials:'same-origin',
          headers:{'x-dsh-tri-retry':ticket.id}, signal:timeoutSignal(30000),
        });
        // A second window may own the claim. Follow state instead of
        // repeatedly posting the same id on every poll.
      } catch { /* do not resend a possibly successful claim; poll for its outcome */ }
      finally { retrying = false; }
    }

    function liveClient() {
      try {
        const modules = appContext.get?.('modules');
        const entries = modules?.entries;
        const state = entries?.state?.getSnapshot();
        if (typeof modules?.manifest?.rev !== 'string' || !Array.isArray(state?.failures)) return null;
        return { entries, rev: modules.manifest.rev, syncing: state.syncing, failed: state.failures.length > 0 };
      } catch { return null; }
    }

    // Let DSH finish its own event first. A rebuilt frame may update one
    // entry without replacing manifest.rev. Re-sync only the current baseline.
    async function catchUp(live, rev) {
      hotPending = true;
      hotAttempt = rev;
      const interrupted = () => disposed || !store.auto || settling || store.busy
        || document.visibilityState === 'hidden' || observedRev !== rev || blockedRev === rev;
      try {
        if (live.rev !== rev && typeof live.entries.sync === 'function') {
          const controller = new AbortController();
          const graph = await withDeadline(currentGraph(controller.signal), 1000, null);
          controller.abort();
          if (interrupted()) { hotAttempt = null; return; }
          const current = liveClient();
          if (!current || current.syncing || current.rev !== live.rev) return;
          // A stalled transport must not strand the button or automatic
          // fallback. The next poll still defers while DSH reports syncing.
          if (graph?.rev === rev) await withDeadline(current.entries.sync(graph), HOT_STEP_MS, null);
        }
        const latest = liveClient();
        if (!interrupted() && latest?.failed && !latest.syncing) {
          await withDeadline(latest.entries.retry?.(), HOT_STEP_MS, null);
        }
      } catch { /* the next stable poll decides whether navigation is needed */ }
      finally { hotPending = false; }
    }

    async function poll() {
      if (polling) return;
      polling = true;
      let data;
      try {
        const res = await fetch(url(STATE_PATH), { signal: timeoutSignal(4500), cache: 'no-store' });
        if (!res.ok) return;
        data = await res.json();
      } catch { return; } finally { polling = false; }
      if (disposed || !acceptHost(data)) return;
      observedRev = data.rev;
      receiveUpdate(data);
      if (data.last?.seq === data.seq) obey(data.last);
      if (data.updates?.retrySupported === true) void maybeRetry(data.updates.retry);
      if (settling || retrying || hotPending || blockedRev === data.rev || !data?.rev || typeof data.rev !== 'string') {
        store.stableHits = 0;
        return;
      }
      const rev = data.rev;
      const live = liveClient();
      if (live?.syncing) { store.stableHits = 0; return; }
      const stale = live ? live.rev !== rev || live.failed : bootRev !== null && rev !== bootRev;
      if (stale) {
        if (store.candidateRev === rev) store.stableHits += 1;
        else { store.candidateRev = rev; store.stableHits = 1; hotAttempt = null; }
      } else {
        store.candidateRev = null;
        store.stableHits = 0;
        hotAttempt = null;
        markTried(null);
      }
      store.setStale(stale, rev);
      if (live && stale && store.auto && !store.busy && store.stableHits >= STABLE_POLLS
          && document.visibilityState !== 'hidden' && hotAttempt !== rev) {
        await catchUp(live, rev);
        return;
      }
      maybeAutoReload();
    }

    function maybeAutoReload() {
      if (settling || retrying || hotPending || disposed || store.menuOpen || liveClient()?.syncing) return;
      // An already current page with a stubborn entry failure cannot be
      // repaired by repeatedly navigating to that same boot manifest.
      if (store.rev === bootRev || screenHasOpenWindow() || failedSendDraft()) return;
      const decision = autoDecision({
        auto: store.auto,
        busy: store.busy,
        stale: store.stale,
        stableHits: store.stableHits,
        triedRev: store.triedRev,
        rev: store.rev,
        bootRev,
        hidden: document.visibilityState === 'hidden',
        now: Date.now(),
        lastAuto: store.lastAuto,
      });
      if (!decision.fire) return;
      void runMode('normal');
    }

    function obey(command) {
      if (!acceptHost(command) || !shouldObey(command.seq, commandSeq)) return;
      commandSeq = command.seq;
      if (document.visibilityState === 'hidden') { pendingCommand = command; return; }
      void runMode(command.mode, command);
    }

    function onVisibility() {
      if (document.visibilityState !== 'visible') return;
      const command = pendingCommand;
      pendingCommand = null;
      if (command) void runMode(command.mode, command);
      else void poll();
    }

    function connectEvents() {
      let source;
      try { source = new EventSource(url(EVENTS_PATH)); } catch { return; }
      source.addEventListener('ready', (event) => {
        try {
          const data = JSON.parse(event.data);
          acceptHost(data);
        } catch { /* ignore */ }
      });
      source.addEventListener('reload', (event) => {
        try { obey(JSON.parse(event.data)); } catch { /* ignore */ }
      });
      return source;
    }

    // Electron intercepts page.refresh before DOM delivery on Windows. Let
    // the sidebar keep its own command, including a user-edited binding.
    function installKeys() {
      let composing = false;
      // A Windows desktop may deliver only F5 keyup. Track even a press
      // consumed by a local editor so that releasing it cannot fire twice.
      const desktop = inDesktopShell();
      const isF5 = e => e.code === 'F5' || e.key === 'F5' || e.keyCode === 116;
      let sawF5 = false;
      const capture = e => { if (isF5(e)) sawF5 = true; };
      const start = () => { composing = true; };
      const end = () => { composing = false; };
      function receive(input, element, event) {
        if (composing || input.alt || input.meta || input.secondCode || input.composing || input.defaultPrevented) return;
        const normalR = input.code === 'KeyR' && input.control && !input.shift;
        const plainF5 = input.code === 'F5' && !input.control && !input.shift;
        const deep = input.control && (input.code === 'KeyR' && input.shift || input.code === 'F5' && !input.shift);
        if (!normalR && !plainF5 && !deep) return;
        try {
          for (let node = element; node; node = node.getRootNode?.().host) {
            if (node.closest?.('iframe,webview,.xterm,[data-sidebar-right-session]')) return;
          }
          if (appContext.get?.('sidebarRight')?.focusedTarget?.(element)) return;
          const service = appContext.get?.('shortcuts');
          const catalog = service?.catalog?.getSnapshot?.() ?? [];
          const config = service?.config?.getSnapshot?.();
          if (!event && (input.kind !== 'keyboard' || !config || input.revision !== config.revision)) return;
          const match = b => b?.code === input.code && !b.secondCode
            && b.modifiers.length === Number(input.control) + Number(input.shift)
            && b.modifiers.includes('control') === input.control && b.modifiers.includes('shift') === input.shift;
          const owns = row => row.id === 'page.refresh' && normalR && service?.runtime === 'desktop';
          if (catalog.some(row => match(row.binding) && !owns(row))) return;
          if (service?.fixedCatalog?.getSnapshot?.().some(row => row.bindings.some(match))) return;
          const page = catalog.find(owns);
          if (page && (!match(page.binding) || page.issue || page.conflicts?.length || config?.status === 'loading')) return;
          if (!event && !page) return;
        } catch { return; } // An unreadable shortcut catalog cannot authorize a takeover.
        event?.preventDefault();
        // A release alone can ask for confirmation but never give it.
        if (event?.type === 'keyup') store.hold = null;
        if (!input.repeat) void runMode(deep ? 'deep' : 'normal', null, true);
      }
      const down = event => receive({
        code: isF5(event) ? 'F5' : event.code || (event.key?.toLowerCase() === 'r' ? 'KeyR' : event.key),
        control: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey,
        composing: event.isComposing || event.keyCode === 229 || event.getModifierState?.('AltGraph'),
        repeat: event.repeat, defaultPrevented: event.defaultPrevented,
      }, event.composedPath()[0] ?? document.activeElement, event);
      const up = event => {
        if (!isF5(event)) return;
        const paired = sawF5;
        sawF5 = false;
        if (paired || !event.isTrusted || event.repeat || event.ctrlKey || event.shiftKey || event.metaKey || event.altKey
            || !document.hasFocus() || document.visibilityState !== 'visible'
            || (store.result && performance.now() < 1200)) return;
        down(event);
      };
      let off;
      try {
        off = window.dshDesktop?.keyboard?.subscribe(input => {
          if (input.code === 'F5') sawF5 = true;
          let element = document.activeElement;
          while (element?.shadowRoot?.activeElement && !element.matches('webview')) element = element.shadowRoot.activeElement;
          receive(input, element);
        });
      } catch { /* web/older desktop: DOM only */ }
      if (desktop) {
        window.addEventListener('keydown', capture, true);
        window.addEventListener('keyup', up);
      }
      window.addEventListener('keydown', down);
      document.addEventListener('compositionstart', start, true);
      document.addEventListener('compositionend', end, true);
      window.addEventListener('blur', end);
      return () => {
        window.removeEventListener('keydown', capture, true);
        window.removeEventListener('keyup', up);
        window.removeEventListener('keydown', down);
        document.removeEventListener('compositionstart', start, true);
        document.removeEventListener('compositionend', end, true);
        window.removeEventListener('blur', end);
        off?.();
      };
    }

    // ---- UI ----

    const css = `
.dtr-wrap { position: fixed; right: 18px; bottom: 18px; z-index: 60; pointer-events: auto; display: inline-flex; }
.dtr-btn { position: relative; width: 32px; height: 32px; border-radius: 8px; border: 1px solid var(--dsh-border, #d0d7de); background: var(--dsh-bg-subtle, #f6f8fa); color: var(--dsh-fg, #1f2328); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.dtr-btn:hover { background: var(--dsh-bg-hover, #eaeef2); }
.dtr-btn[data-busy="true"] { opacity: .6; cursor: progress; }
.dtr-dot { position: absolute; top: 3px; right: 3px; width: 7px; height: 7px; border-radius: 50%; background: #d1242f; display: none; }
.dtr-btn[data-stale="true"] .dtr-dot { display: block; }
.dtr-menu { position: absolute; bottom: 38px; right: 0; width: min(300px, calc(100vw - 36px)); box-sizing: border-box; padding: 6px; border-radius: 10px; border: 1px solid var(--dsh-border, #d0d7de); background: var(--dsh-bg, #fff); color: var(--dsh-fg, #1f2328); box-shadow: 0 8px 24px rgba(0,0,0,.16); z-index: 60; display: flex; flex-direction: column; gap: 2px; }
.dtr-status { border-top: 1px solid var(--dsh-border, #d0d7de); padding: 8px 9px 4px; font-size: 12px; }
.dtr-status small { display:block; opacity:.75; margin-top:4px; }
.dtr-item { text-align: left; padding: 7px 9px; border-radius: 7px; border: none; background: transparent; color: var(--dsh-fg, #1f2328); cursor: pointer; display: flex; flex-direction: column; gap: 2px; }
.dtr-item:hover { background: var(--dsh-bg-hover, #eaeef2); }
.dtr-item b { font-size: 13px; font-weight: 600; }
.dtr-item .dtr-row { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 16px; }
.dtr-row kbd { font: 11px system-ui; opacity: .75; white-space: nowrap; }
.dtr-item span { font-size: 11px; opacity: .7; }
.dtr-note { position:absolute; right:0; bottom:40px; width:220px; overflow-wrap:anywhere; background:var(--dsh-bg,#fff); border-radius:6px; font-size: 11px; padding: 4px 9px; color: #d1242f; }
.dtr-switch { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; border:0; padding:0; color:inherit; background:none; font:inherit; }
.dtr-track { width: 34px; height: 20px; border-radius: 10px; background: var(--dsh-border, #d0d7de); position: relative; transition: background .15s; }
.dtr-switch[aria-checked="true"] .dtr-track { background: #2da44e; }
.dtr-knob { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: left .15s; }
.dtr-switch[aria-checked="true"] .dtr-knob { left: 16px; }
`;

    function RefreshButton() {
      React.useSyncExternalStore(subscribe, getSnapshot);
      const wrapRef = React.useRef(null);
      React.useEffect(() => {
        if (!store.menuOpen) return undefined;
        const onDown = (event) => {
          if (wrapRef.current !== null && !wrapRef.current.contains(event.target)) store.setMenu(false);
        };
        const onKey = (event) => { if (event.key === 'Escape') store.setMenu(false); };
        document.addEventListener('pointerdown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
          document.removeEventListener('pointerdown', onDown);
          document.removeEventListener('keydown', onKey);
        };
      }, [store.menuOpen]);

      const item = (mode, titleKey, hintKey, keys, aria) => h('button', {
        className: 'dtr-item',
        type: 'button',
        'aria-keyshortcuts': aria,
        onClick: () => { void runMode(mode, null, true); },
      }, h('div', { className:'dtr-row' }, h('b', null, t(titleKey)), keys && h('kbd', null, keys)), h('span', null, t(hintKey)));

      return h('div', { className: 'dtr-wrap', ref: wrapRef },
        h('button', {
          className: 'dtr-btn',
          type: 'button',
          title: t(store.notice ?? 'refresh'),
          disabled: store.busy,
          'aria-label': t('refresh'),
          'aria-haspopup': 'menu',
          'aria-expanded': store.menuOpen,
          'data-stale': store.stale ? 'true' : 'false',
          'data-busy': store.busy ? 'true' : 'false',
          onClick: () => store.setMenu(!store.menuOpen),
        },
          h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
            h('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }),
            h('polyline', { points: '21 3 21 9 15 9' })),
          h('span', { className: 'dtr-dot' })),
        store.menuOpen ? h('div', { className: 'dtr-menu', role: 'menu' },
          item('normal', 'modeNormal', 'modeNormalHint', 'Ctrl+R / F5', 'Control+r F5'),
          item('deep', 'modeDeep', 'modeDeepHint', 'Ctrl+Shift+R / Ctrl+F5', 'Control+Shift+r Control+F5'),
          item('swap', 'modeSwap', 'modeSwapHint'),
          h('div', {className:'dtr-status'},
            h(RetrySwitch),
            h('small', null, t(store.hostStatus)),
            store.updateMessage && h('small', null, store.updateMessage))) : null,
        !store.menuOpen && (store.notice || store.result || store.updateMessage)
          ? h('div', { className: 'dtr-note', role: 'status' }, store.notice ? t(store.notice) : store.result || store.updateMessage)
          : null);
    }

    function RetrySwitch() {
      return h('button', { type:'button', className:'dtr-switch', role:'switch',
        'aria-checked':!!store.retrySince, title:t('retryDescription'), onClick:()=>store.setRetry(!store.retrySince) },
        h('span', { className:'dtr-track' }, h('span', { className:'dtr-knob' })), t('retryTitle'));
    }

    function AutoSetting() {
      React.useSyncExternalStore(subscribe, getSnapshot);
      return h('div', { className: 'dtr-setting' },
        h('div', { className: 'dtr-switch', role: 'switch', 'aria-checked': store.auto, tabIndex: 0,
          onClick: () => store.setAuto(!store.auto),
          onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); store.setAuto(!store.auto); } },
        },
          h('span', { className: 'dtr-track' }, h('span', { className: 'dtr-knob' })),
          h('span', null, t('autoTitle'))),
        h('div', { style: { fontSize: 11, opacity: .7, marginTop: 2 } }, t('autoDescription')),
        h('div', {style:{marginTop:12}}, h(RetrySwitch)),
        h('div', { style: { fontSize: 11, opacity: .7, marginTop: 2 } }, t('retryDescription')));
    }

    // locale: the settings label comes from the locale module when available.
    let localeTable = null;
    try {
      const locale = require('@deepseek-ai/dsh-client-locale');
      localeTable = locale?.table ?? locale?.messages ?? null;
    } catch { /* fall back to bundled zh */ }
    const bundled = {
      done: '页面已重载', refresh: '刷新', menuTitle: '选择刷新方式',
      modeNormal: '普通刷新', modeNormalHint: '重新合成变过的客户端产物，然后整页重载',
      modeDeep: '深度刷新', modeDeepHint: '清理缓存并重新获取插件资源',
      modeSwap: '重载插件', modeSwapHint: '重新加载插件并刷新页面，部分改动需重启应用',
      autoTitle: '页面自动刷新', autoDescription: '优先原地同步插件，必要时等草稿和弹窗处理完再刷新。',
      retryTitle: '插件占用时自动重试一次',
      retryDescription: '仅限开启后发起的桌面市场更新。空闲时短暂停用目标插件，连接可能中断。失败后尝试恢复启用。',
      heldUpdate: '插件正在更新，结束后再刷新',
      hostIdle: '宿主空闲 · 支持占用重试', hostBusy: '任务运行中或无法确认空闲',
      hostUnknown: '尚未连接新版宿主，请选择「重载插件」', hostNoRetry: '当前宿主不支持占用重试',
      inUse: '旧版仍被占用，更新未完成。请核对启用状态。刷新页面无法解除占用。',
      retryWaiting: '旧版仍被占用。关闭弹窗并处理草稿后，空闲时会重试一次。',
      retrying: '正在重试更新，完成后会重新启用插件',
      updated: '更新成功，已恢复运行',
      restored: '更新未完成，旧版已恢复运行',
      needsRestart: '宿主要求重启，请在任务结束后完全退出并重新打开 DSH，再核对版本',
      restartNew: '已安装 {version}，重启 DSH 后请核对是否生效',
      restartLive: '旧版 {version} 仍在运行，重启 DSH 后再试更新到 {wanted}',
      restartOld: '已恢复旧版 {version} 的启用设置，重启 DSH 后再试更新到 {wanted}',
      restartPath: '包路径发生变化', restartHost: '涉及宿主模块', restartNoHmr: '仅启动时应用',
      restartUnmanaged: '涉及未托管的插件', restartComparison: '无法比对已加载的模块',
      restoreFailed: '未能确认插件已恢复。请在设置 → 插件中核对版本和启用状态',
      skipped: '插件状态已变化，已跳过自动重试',
      unverified: '插件已启用，更新结果仍需核对',
      conflict: '检测到同一插件有其他操作，已停止自动处理，请核对启用状态',
      heldModal: '有窗口开着，先关掉再刷新', heldDraft: '有未发送的内容。手动再次确认刷新可能丢失内容（60 秒内有效）',
      heldBeforeUnload: '页面阻止了刷新，请先保存内容或等待任务结束', heldAddress: '无法确认刷新地址可达，已取消',
      heldNavigation: '导航被拦下，页面未重载', swapRunning: '还有子任务在跑，重载插件会中止它们，已取消',
      heldUnreadable: '内容正在发送或无法检查草稿，已取消刷新', recomposeError: '客户端产物重建失败，已取消刷新',
      swapError: '宿主插件重载失败，已取消刷新',
      swapEsm: '宿主报告部分改动可能需要重启应用', deepDegraded: '部分缓存未能刷新，页面可能仍使用旧内容',
    };
    function t(key) {
      if (localeTable !== null && typeof localeTable[key] === 'string') return localeTable[key];
      return bundled[key] ?? key;
    }

    const style = document.createElement('style');
    style.textContent = css;
    const ensureStyle = () => { document.head.appendChild(style); return () => style.remove(); };

    // The slot service is only reachable through the factory's ctx (ctx.slots),
    // not by require()-ing the slots package. Mirror dsh-page-refresh's shape:
    // return { inject, apply } and register seats inside apply via
    // ctx.slots.inject(seat, () => ctx.slots.register({...}, Component)).
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        disposed = false;
        appContext = ctx;
        ctx.effect(() => ctx.locale.register(NS, { zh: bundled, en: bundled }), 'tri-refresh: dictionaries');
        ctx.effect(() => {
          try {
            const result = JSON.parse(window.sessionStorage.getItem(RESULT_KEY));
            if (!result) return;
            const now = Date.now();
            // The desktop can re-apply our client after booting its frozen manifest.
            // Let that mount finish showing the result on this document only.
            if (now - result.at > 30000 || !MODES.includes(result.mode)
                || (result.document && result.document !== performance.timeOrigin) || result.until <= now) {
              window.sessionStorage.removeItem(RESULT_KEY);
              return;
            }
            result.document = performance.timeOrigin;
            result.until ??= now + 5000;
            window.sessionStorage.setItem(RESULT_KEY, JSON.stringify(result));
            const key = { normal: 'modeNormal', deep: 'modeDeep', swap: 'modeSwap' }[result.mode];
            store.result = [t(key), t('done'), result.detail, result.notice && t(result.notice), result.reason].filter(Boolean).join(' · ');
            store.emit();
            const timer = setTimeout(() => {
              if (!store.result) return;
              store.result = null;
              store.emit();
              try { window.sessionStorage.removeItem(RESULT_KEY); } catch { /* storage disabled */ }
            }, result.until - now);
            return () => clearTimeout(timer);
          } catch { /* storage disabled */ }
        }, 'tri-refresh: navigation result');
        ctx.effect(ensureStyle, 'tri-refresh: styles');
        ctx.effect(installKeys, 'tri-refresh: keyboard');
        ctx.effect(() => {
          const sync = e => {
            if (e.key === RETRY_KEY || e.key === null) { store.retrySince = readRetry(); store.emit(); }
          };
          window.addEventListener('storage', sync);
          return () => window.removeEventListener('storage', sync);
        }, 'tri-refresh: retry setting');
        const face = () => ({ store, t });
        // shell.overlay is the frame-wide floating layer: global (every view),
        // additive (never displaces shipped entries), click-through so the entry
        // opts back in with pointer-events:auto. sidebar.footer.action is a single
        // contested flex row (dsh-context occupies it) — exactly what broke on the
        // sidebar foot — so mount the button on the overlay instead.
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'tri-refresh',
          order: 100,
          label: () => t('refresh'),
          locale: NS,
        }, RefreshButton));
        ctx.slots.inject('settings.general.item', () => ctx.slots.register({
          name: 'settings.general.item',
          id: 'tri-refresh-auto',
          order: 26,
          locale: NS,
          inject: face,
        }, AutoSetting));
        ctx.effect(() => {
          const source = connectEvents();
          document.addEventListener('visibilitychange', onVisibility);
          void poll();
          const id = setInterval(() => { void poll(); }, POLL_MS);
          return () => {
            disposed = true;
            clearInterval(id);
            source?.close();
            document.removeEventListener('visibilitychange', onVisibility);
            clearTimeout(navTimer);
          };
        }, 'tri-refresh: poll');
      },
    };
  },
});
