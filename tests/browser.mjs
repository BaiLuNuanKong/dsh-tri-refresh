// Integration test with real HTTP, an isolated Edge profile and the shipped client.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';
import { apply } from '../index.js';

const require = createRequire(import.meta.url);
const scripts = {
  '/react.js': readFileSync(require.resolve('react').replace('index.js', 'umd/react.production.min.js')),
  '/dom.js': readFileSync(require.resolve('react-dom').replace('index.js', 'umd/react-dom.production.min.js')),
  '/client.js': readFileSync(new URL('../client.js', import.meta.url)),
};

const routes = new Map();
let hang = false, reconciliation = {}, updateState, retryClaims = [];
let tool, swaps = 0, version = 'A', rev = 'initial', requests = 0, probes = 200;
const host = {
  webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
  tools: { register(t) { tool = t; return () => {}; } },
  clientModules: { graph: () => ({ rev, entries: [] }) },
};
let dispose = applyHost();
function applyHost() {
  let cleanup;
  apply({
    inject(_, cb) { cleanup = cb(host); },
    get(key) {
      if (key === 'hmr') return { runExclusive: fn => fn(), reconcileProfile() { swaps++; return reconciliation; } };
    },
  });
  return cleanup;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/tri-refresh/recompose' && hang) return;
  if (updateState && url.pathname === '/tri-refresh/state') {
    const data = await (await routes.get(url.pathname).resource()).json();
    return res.end(JSON.stringify({...data, updates:updateState}));
  }
  if (updateState && url.pathname === '/tri-refresh/retry') {
    retryClaims.push([req.method,req.headers['x-dsh-tri-retry']]);
    updateState = {serial:9, active:false, quiet:true, outcome:'updated',target:'@example/clock-panel',changedAt:Date.now()};
    return res.end(JSON.stringify({ok:true,updates:updateState}));
  }
  const route = routes.get(url.pathname);
  if (route?.handler) return route.handler(req, res);
  if (route?.resource) {
    const response = await route.resource(new Request(url));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    return res.end(await response.text());
  }
  if (scripts[url.pathname]) {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    return res.end(scripts[url.pathname]);
  }
  if (url.pathname === '/plugins/') {
    requests++;
    res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=31536000, immutable' });
    return res.end('window.loadedVersion=' + JSON.stringify(version));
  }
  if (url.pathname !== '/') return res.writeHead(404).end();
  if (req.headers['x-dsh-tri-refresh'] && probes !== 200) return res.writeHead(probes).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><div id="root"></div><div id="settings"></div><script src="react.js"></script><script src="dom.js"></script>
    <script src="plugins/?fixed-rev"></script>
    <script>
      window.__DSH_BOOT__ = {rev:'initial', batches:[{url:'plugins/?fixed-rev'}], entries:[]};
      window.shell = {snapshot:{draft:'', draftRev:0}};
      window.nativeListeners = new Set();
      window.dshDesktop = {keyboard:{subscribe(fn){nativeListeners.add(fn);return ()=>nativeListeners.delete(fn)}}};
      window.binding = {id:'page.refresh',binding:{code:'KeyR',modifiers:['control']},conflicts:[],issue:null};
      window.shortcuts = {runtime:'desktop',platform:'windows',config:{getSnapshot:()=>({revision:'current',status:'ready'})},
        catalog:{getSnapshot:()=>[binding]}};
      window.nativeKey = (options={}) => { for (const fn of nativeListeners)
        fn({kind:'keyboard',revision:'current',code:'KeyR',control:true,repeat:false,alt:false,shift:false,meta:false,...options}); };
      window.cleanups = [];
      window.disposeClient = () => { while (cleanups.length) cleanups.pop()(); };
      window.__ModuleLoader__ = { load({ factory }) {
        window.remount = () => { disposeClient();window.__ModuleLoader__.load({factory}); };
        factory(name => name === 'react' ? React : {}).apply({
          get(name) {
            if (name === 'modules') return window.modules;
            if (name === 'shortcuts') return window.shortcuts;
            if (name === 'remote.pluginEvents') return window.events;
            if (name === 'sessions') return {list:{getSnapshot:()=>({byId:{old:{},x:{}}})},binding:id=>id==='x'?{}:undefined};
            if (name === 'conversation') return {input:{shell:id=>{if(id==='old') throw Error('not retained');return shell}}};
          },
          effect(fn) { const off=fn();if(typeof off==='function')cleanups.push(off); }, locale: { register(){} },
          slots: { inject(_, fn) { fn(); }, register(meta, component) {
            const root=ReactDOM.createRoot(document.querySelector(meta.name==='shell.overlay'?'#root':'#settings'));
            root.render(React.createElement(component));
            cleanups.push(()=>root.unmount());
          }}
        });
      }};
    </script><script src="client.js"></script>`);
});
const browser = await chromium.launch({ channel: 'msedge', headless: true });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
after(async () => {
  await browser.close();
  dispose();
  server.closeAllConnections();
  server.close();
});

async function open(t, init) {
  const page = await browser.newPage({ userAgent: 'Test Electron' });
  t.after(() => page.close());
  page.setDefaultTimeout(3500);
  if (init) await page.addInitScript(init);
  await page.goto(base);
  await page.waitForSelector('.dtr-btn');
  return page;
}
async function click(page, index) {
  await page.click('.dtr-btn');
  await page.locator('.dtr-item').nth(index).click();
}
async function navigate(page, action) {
  await Promise.all([page.waitForEvent('load'), action()]);
  await page.waitForSelector('.dtr-btn');
}

test('ordinary keeps immutable A, deep fetches B under identical URL and drops CacheStorage', async t => {
  const page = await open(t);
  assert.equal(await page.evaluate(() => loadedVersion), 'A');
  version = 'B';
  await navigate(page, () => click(page, 0));
  assert.equal(await page.evaluate(() => loadedVersion), 'A');
  await page.evaluate(() => caches.open('dsh-remote-shell-v1').then(() => true));
  const before = requests;
  await navigate(page, () => click(page, 1));
  assert.equal(await page.evaluate(() => loadedVersion), 'B');
  assert.equal(requests - before, 1);
  assert.deepEqual(await page.evaluate(() => caches.keys()), []);
});

test('manual swap reconciles once and navigates', async t => {
  const page = await open(t);
  const before = swaps;
  await navigate(page, () => click(page, 2));
  assert.equal(swaps - before, 1);
});

for (const [name, setup, reason] of [
  ['dialog', () => document.body.appendChild(document.createElement('dialog')).show(), /窗口/],
  ['missing input', () => { window.shell = undefined; }, /检查/],
  ['failed draft', () => { shell.failedDetached = new Map([['x', { draft: 'unsent' }]]); }, /未发送/],
  ['current draft', () => { shell.snapshot = {draft: 'unsent', draftRev: 2}; }, /未发送/],
  ['beforeunload', () => addEventListener('beforeunload', e => e.preventDefault()), /挽留|阻止/],
  ['unauthorized probe', () => {}, /地址/],
]) test('holds on ' + name, async t => {
  const page = await open(t);
  if (name === 'unauthorized probe') probes = 401;
  t.after(() => { probes = 200; });
  await page.evaluate(setup);
  await click(page, 0);
  await page.waitForSelector('.dtr-note');
  assert.match(await page.textContent('.dtr-note'), reason);
  assert.equal(page.url(), base + '/');
});

test('tool swap over SSE performs just one swap and never replays on next boot', async t => {
  const page = await open(t);
  const before = swaps;
  await navigate(page, async () => {
    const result = await tool.execute({ mode: 'swap' });
    assert.equal(result.clients, 1);
  });
  await page.waitForTimeout(400);
  assert.equal(swaps - before, 1);
});

test('hidden page defers one command until visible', async t => {
  const page = await open(t);
  await page.evaluate(() => Object.defineProperty(document, 'visibilityState', {value:'hidden', configurable:true}) && true);
  await tool.execute({ mode: 'normal' });
  await page.waitForTimeout(150);
  assert.equal(page.url(), base + '/');
  await navigate(page, () => page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  }));
});

test('polling without EventSource ignores existing sequence on startup', async t => {
  await tool.execute({ mode: 'normal' });
  const page = await browser.newPage({userAgent:'Test Electron'});
  t.after(() => page.close());
  await page.addInitScript(() => { delete window.EventSource; });
  await page.goto(base);
  await page.waitForTimeout(400);
  assert.equal(page.url(), base + '/');
});

test('automatic refresh waits for three stable polls, then suppresses a stuck rev', async t => {
  const page = await open(t);
  t.after(() => { rev = 'initial'; });
  rev = 'updated';
  await page.waitForSelector('.dtr-btn[data-stale=true]');
  await page.waitForTimeout(3000);
  assert.equal(page.url(), base + '/');
  await page.waitForEvent('load', { timeout: 4500 });
  assert.equal(await page.evaluate(() => sessionStorage.getItem('dsh-tri-refresh.tried')), rev);
  assert.ok(await page.evaluate(() => Number(localStorage.getItem('dsh-tri-refresh.last-auto')) > 0));
  await page.waitForTimeout(5500);
  assert.equal(await page.evaluate(() => performance.now() > 5000), true);
});

test('stalled recompose recovers and leaves the button enabled', async t => {
  const page = await open(t);
  hang = true;
  t.after(() => { hang = false; });
  await click(page, 0);
  await page.waitForSelector('.dtr-note', { timeout: 7000 });
  assert.equal(await page.isEnabled('.dtr-btn'), true);
  assert.equal(page.url(), base + '/');
});

test('tool deep over SSE refreshes bytes and shows reason after navigation', async t => {
  const page = await open(t);
  version = 'C';
  await navigate(page, () => tool.execute({mode:'deep', reason:'new revision'}));
  assert.equal(await page.evaluate(() => loadedVersion), 'C');
  assert.match(await page.textContent('.dtr-note'), /new revision/);
});

test('agent cannot confirm a user draft or reuse a previous manual confirmation', async t => {
  const page = await open(t);
  await page.evaluate(() => { shell.snapshot = {draft:'message', draftRev:3}; });
  await click(page, 0);
  await page.waitForSelector('.dtr-note');
  await tool.execute({mode:'normal'});
  await page.waitForTimeout(300);
  assert.equal(page.url(), base + '/');
  await click(page, 0);
  await page.waitForSelector('.dtr-note');
  assert.equal(page.url(), base + '/');
  await navigate(page, () => click(page, 0));
});

test('existing page accepts the first command after host replacement', async t => {
  await tool.execute({ mode: 'normal' });
  await tool.execute({ mode: 'normal' });
  const page = await open(t);
  dispose();
  dispose = applyHost();
  await navigate(page, () => tool.execute({ mode:'normal' }));
  assert.match(await page.textContent('.dtr-note'), /普通刷新/);
});

test('deep refresh reports actual cache and resource counts', async t => {
  const page = await open(t);
  await page.evaluate(() => caches.open('fixture').then(() => true));
  await navigate(page, () => click(page, 1));
  assert.match(await page.textContent('.dtr-note'), /缓存桶 1.*资源 1\/1/);
});

test('a host warning alone does not imply an ESM restart', async t => {
  const page = await open(t);
  reconciliation = { warnings: ['unrelated warning'] };
  t.after(() => { reconciliation = {}; });
  await navigate(page, () => click(page, 2));
  const notice = await page.textContent('.dtr-note');
  assert.match(notice, /宿主警告 1/);
  assert.doesNotMatch(notice, /重启|ESM/);
  await navigate(page, () => tool.execute({mode:'swap'}));
  assert.doesNotMatch(await page.textContent('.dtr-note'), /重启|ESM/);
});

test('refresh confirmation survives a client remount on the same document', async t => {
  const page = await open(t);
  await navigate(page, () => click(page, 0));
  await page.evaluate(() => window.remount());
  await page.waitForSelector('.dtr-btn');
  assert.match(await page.locator('#root').innerText(), /页面已重载/);
});

test('refreshes startup combos and unbatched scripts without obsolete standalone URLs', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    __DSH_BOOT__.batches[0].entries = ['batched'];
    __DSH_BOOT__.entries = [
      { id: 'batched', url: 'plugins/obsolete.js' },
      { id: 'single', url: 'plugins/?single' },
    ];
  });
  const before = requests;
  await navigate(page, () => click(page, 1));
  assert.equal(requests - before, 2);
  assert.match(await page.textContent('.dtr-note'), /资源 2\/2/);
});

test('deep refresh follows current host batch and changed HMR script when boot graph is stale', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    __DSH_BOOT__.batches = [{ url:'plugins/obsolete.js', entries:['x'] }];
    __DSH_BOOT__.entries = [{ id:'x', rev:'old', url:'plugins/old.js' }];
    window.events = { async *follow() {
      try {
        yield { type:'baseline', graph:{ rev:'r2', batches:[{url:'plugins/?fresh', entries:['x']}],
          entries:[{id:'x', rev:'new', url:'plugins/?hmr'}] } };
      } finally { sessionStorage.setItem('closed','yes'); }
    }};
  });
  const seen = [];
  page.on('request', req => { if (req.resourceType() === 'fetch' && req.url().includes('/plugins/')) seen.push(new URL(req.url()).search); });
  await navigate(page, () => click(page, 1));
  assert.deepEqual(seen.sort(), ['?fresh', '?hmr']);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('closed')), 'yes');
  assert.match(await page.textContent('.dtr-note'), /资源 2\/2/);
});

for (const [key,label] of [['Control+r','普通刷新'],['Control+Shift+r','深度刷新'],['F5','普通刷新'],['Control+F5','深度刷新']]) {
  test('shortcut '+key+' uses the guarded '+label+' pipeline',async t=>{
    const page=await open(t);
    await navigate(page,()=>page.keyboard.press(key));
    assert.match(await page.textContent('.dtr-note'),new RegExp(label+' · 页面已重载'));
    if(label==='深度刷新') assert.match(await page.textContent('.dtr-note'),/资源 1\/1/);
  });
}

test('shortcut labels and repeat protection keep a draft intact until a second deliberate press',async t=>{
  const page=await open(t);
  await page.click('.dtr-btn');
  assert.match(await page.locator('.dtr-item').first().innerText(),/Ctrl\+R/);
  await page.evaluate(()=>{shell.snapshot.draft='keep me'});
  await page.keyboard.down('Control'); await page.keyboard.down('r');
  await page.waitForSelector('.dtr-note');
  await page.keyboard.down('r');
  await page.keyboard.up('r');await page.keyboard.up('Control');
  assert.match(await page.textContent('.dtr-note'),/未发送/);
  assert.equal(await page.evaluate(()=>shell.snapshot.draft),'keep me');
  await navigate(page,()=>page.keyboard.press('Control+r'));
});

test('native shortcut handles only current main-frame page.refresh and releases its listener',async t=>{
  const page=await open(t);
  await page.evaluate(()=>{
    window.remount();
    const el=document.createElement('input');
    document.body.append(el); el.focus();
    el.setAttribute('data-sidebar-right-session','1');nativeKey(); el.removeAttribute('data-sidebar-right-session');
    el.className='xterm';nativeKey();el.className='';
    for(const other of [{kind:'iframe'},{kind:'webview'},{repeat:true},{kind:'menu'},{revision:'old'},{secondCode:'KeyQ'}]) nativeKey(other);
    binding.conflicts=['other'];nativeKey();binding.conflicts=[];
    binding.binding.code='KeyP';nativeKey();binding.binding.code='KeyR';
  });
  assert.equal(await page.evaluate(()=>nativeListeners.size),1);
  assert.equal(await page.getAttribute('.dtr-btn','data-busy'),'false');
  assert.equal(page.url(),base+'/');
  await navigate(page,()=>page.evaluate(()=>nativeKey()));
  assert.match(await page.textContent('.dtr-note'),/普通刷新/);
  await page.evaluate(()=>disposeClient());
  assert.equal(await page.evaluate(()=>nativeListeners.size),0);
});

test('shortcut does not steal other commands, terminal, composition, or modified bindings',async t=>{
  const page=await open(t);
  const handled=await page.evaluate(()=>{
    const el=document.createElement('input');
    document.body.append(el); el.focus();
    function key(extra={}) {
      return !el.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,cancelable:true,key:'r',code:'KeyR',ctrlKey:true,...extra}));
    }
    const flags=[key({altKey:true}),key({isComposing:true}),key({metaKey:true})];
    el.className='xterm';flags.push(key());el.className='';
    binding.binding.code='KeyA'; flags.push(key());
    binding.binding={code:'KeyR',modifiers:['control','shift']};binding.id='other';flags.push(key({shiftKey:true}));
    return flags;
  });
  assert.deepEqual(handled,[false,false,false,false,false,false]);
});

function manualClock() {
  const original=window.setInterval;
  window.setInterval=(fn,ms,...args)=>{
    if(ms!==2500)return original(fn,ms,...args);
    window.tick=fn;return -1;
  };
}
async function pollPage(page,n=1) {
  for(let i=0;i<n;i++) {
    await Promise.all([page.waitForResponse(r=>r.url().includes('tri-refresh/state')),page.evaluate(()=>window.tick())]);
    await page.waitForFunction(()=>document.querySelector('.dtr-btn')!==null);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  }
}
async function managedPage(t) {
  rev='initial';
  t.after(()=>{rev='initial';updateState=undefined;retryClaims=[]});
  const page=await open(t,manualClock);
  await page.waitForLoadState('networkidle');
  return page;
}

test('auto waits through modal without consuming cooldown and resumes on first clear poll',async t=>{
  const page=await managedPage(t);
  await page.evaluate(()=>document.body.appendChild(document.createElement('dialog')).show());
  rev='new-modal';
  await pollPage(page,3);
  assert.equal(await page.evaluate(()=>localStorage.getItem('dsh-tri-refresh.last-auto')),null);
  await page.evaluate(()=>document.querySelector('dialog').close());
  await navigate(page,()=>page.evaluate(()=>tick()));
});

test('auto sees a completed HMR instead of refreshing a frozen startup page',async t=>{
  const page=await managedPage(t);
  await page.evaluate(()=>{
    window.modules={manifest:{rev:'live'},entries:{state:{getSnapshot:()=>({syncing:false,failures:[]})}}};
  });
  rev='live';
  await pollPage(page,4);
  assert.equal(await page.getAttribute('.dtr-btn','data-stale'),'false');
  assert.equal(page.url(),base+'/');
});

test('auto catches up with the current host graph in place even when boot is frozen',async t=>{
  const page=await managedPage(t);
  await page.evaluate(()=>{
    window.attempts=0;
    window.events={async *follow(){yield {type:'baseline',graph:{rev:'live',entries:[]}}}};
    window.modules={manifest:{rev:'initial'},entries:{state:{getSnapshot:()=>({syncing:false,failures:[]})},
      async sync(g){attempts++;modules.manifest.rev=g.rev}}};
  });
  rev='live';
  await pollPage(page,4);
  assert.equal(page.url(),base+'/');
  assert.equal(await page.evaluate(()=>attempts),1);
  assert.equal(await page.getAttribute('.dtr-btn','data-stale'),'false');
});

test('auto retries a failed HMR once, defers while syncing and checks the final snapshot',async t=>{
  const page=await managedPage(t);
  await page.evaluate(()=>{
    window.attempts=0;window.statusInfo={syncing:true,failures:[{id:'fixture'}]};
    window.modules={manifest:{rev:'live'},entries:{state:{getSnapshot:()=>statusInfo},
      async retry(){attempts++;statusInfo.failures=[]}}};
  });
  rev='live';
  await pollPage(page,3);
  assert.equal(await page.evaluate(()=>attempts),0);
  await page.evaluate(()=>{statusInfo.syncing=false});
  await pollPage(page,4);
  assert.equal(await page.evaluate(()=>attempts),1);
  assert.equal(page.url(),base+'/');
});

test('auto retries new same-revision client failures once and does not loop',async t=>{
  const page=await managedPage(t);
  await page.evaluate(()=>{
    window.attempts=0;window.statusInfo={syncing:false,failures:[{id:'fixture'}]};
    window.modules={manifest:{rev:'initial'},entries:{state:{getSnapshot:()=>statusInfo},async retry(){attempts++}}};
    shell.snapshot.draft='hold';
  });
  await pollPage(page,6);
  assert.equal(await page.evaluate(()=>attempts),1);
  assert.equal(await page.evaluate(()=>shell.snapshot.draft),'hold');
});

test('auto guards manager transitions and reports a refusal without reloading the page',async t=>{
  const page=await managedPage(t);
  updateState={active:true,serial:1};rev='temporary';
  await pollPage(page,3);
  assert.equal(page.url(),base+'/');
  rev='initial'; updateState={active:false,quiet:true,serial:2,target:'@example/clock-panel',outcome:'in-use',changedAt:Date.now()};
  await pollPage(page);
  assert.match(await page.textContent('.dtr-note'),/clock-panel.*占用|clock-panel.*使用/);
  assert.equal(retryClaims.length,0);
});

// Use the same clock as the preference, even when Node and Edge disagree on the current millisecond.
async function optInTime(page) {
  const since=await page.evaluate(()=>Number(localStorage.getItem('dsh-tri-refresh.retry-since')));
  assert.ok(Number.isSafeInteger(since) && since>0,'retry preference saved an opt-in timestamp');
  return since;
}

test('optional retry is off by default, never claims a past incident, waits for drafts and reports success',async t=>{
  const page=await managedPage(t);
  updateState={active:false,quiet:true,serial:2,target:'@example/clock-panel',outcome:'in-use',changedAt:Date.now(),
    retrySupported:true,retry:{id:'ticket',ready:true,startedAt:Date.now()-5000}};
  await pollPage(page);
  const toggle=page.locator('#settings [role=switch]').nth(1);
  assert.equal(await toggle.getAttribute('aria-checked'),'false');
  await toggle.click();
  const since=await optInTime(page);
  updateState.retry.startedAt=since-1;
  await pollPage(page);
  assert.deepEqual(retryClaims,[]);
  await page.evaluate(()=>{shell.snapshot.draft='hold'});
  updateState.retry.startedAt=since+1;
  await pollPage(page);
  assert.deepEqual(retryClaims,[]);
  await page.evaluate(()=>{shell.snapshot.draft=''});
  await pollPage(page,2);
  assert.deepEqual(retryClaims,[['POST','ticket']]);
  assert.match(await page.textContent('.dtr-note'),/clock-panel.*更新/);
});

test('menu shows host readiness and mirrors the retry preference with general settings',async t=>{
  const page=await managedPage(t);
  updateState={active:false,quiet:true,serial:0,idle:true,retrySupported:true};
  await pollPage(page);
  await page.click('.dtr-btn');
  assert.match(await page.textContent('.dtr-menu'),/宿主空闲/);
  const toggle=page.locator('.dtr-menu [role=switch]');
  assert.equal(await toggle.getAttribute('aria-checked'),'false');
  await toggle.click();
  assert.equal(await page.locator('#settings [role=switch]').last().getAttribute('aria-checked'),'true');
  await page.keyboard.press('Escape');
  await page.reload();
  assert.equal(await page.locator('#settings [role=switch]').last().getAttribute('aria-checked'),'true');
});

test('automatic refresh waits through a host restart request without discarding the notice',async t=>{
  const page=await managedPage(t);
  updateState={active:false,quiet:true,serial:5,target:'fixture',outcome:'restart',changedAt:Date.now()};
  rev='host-not-applied';
  await pollPage(page,4);
  assert.equal(page.url(),base+'/');
  assert.match(await page.textContent('.dtr-note'),/重启/);
});

test('a transient missing revision cannot reset the loop guard',async t=>{
  const page=await managedPage(t);
  rev=null;
  await page.evaluate(()=>{
    sessionStorage.setItem('dsh-tri-refresh.tried','stale');window.remount();
  });
  await pollPage(page);
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('dsh-tri-refresh.tried')),'stale');
});

test('auto does not replace a page after the user disabled it during the probe',async t=>{
  const page=await managedPage(t);
  rev='racing';
  await pollPage(page,2);
  let release;
  const ready=new Promise(resolve=>{release=resolve});
  await page.route('**/?interface=*',async route=>{
    if(route.request().headers()['x-dsh-tri-refresh']) await ready;
    await route.continue();
  });
  await Promise.all([page.waitForRequest(r=>r.headers()['x-dsh-tri-refresh']),page.evaluate(()=>tick())]);
  await page.locator('#settings [role=switch]').first().click();
  release();
  await page.waitForSelector('.dtr-btn[data-busy=false]');
  assert.equal(page.url(),base+'/');
  assert.equal(await page.evaluate(()=>localStorage.getItem('dsh-tri-refresh.last-auto')),null);
});

test('closing retry or expiring the ticket clears the waiting promise',async t=>{
  const page=await managedPage(t);
  const toggle=page.locator('#settings [role=switch]').last();
  await toggle.click();
  updateState={active:false,quiet:true,serial:2,target:'fixture',outcome:'in-use',changedAt:Date.now(),
    retrySupported:true,retry:{id:'waiting',ready:false,startedAt:await optInTime(page)+1}};
  await pollPage(page);
  assert.match(await page.textContent('.dtr-note'),/重试一次/);
  await toggle.click();
  await pollPage(page);
  assert.doesNotMatch(await page.textContent('.dtr-note'),/重试一次/);
  assert.deepEqual(retryClaims,[]);
});

test('a rejected retry claim is not posted every poll',async t=>{
  const page=await managedPage(t);
  await page.locator('#settings [role=switch]').last().click();
  let claims=0;
  await page.route('**/tri-refresh/retry',route=>{claims++;return route.fulfill({status:409,body:'{}'})});
  updateState={active:false,quiet:true,serial:2,target:'fixture',outcome:'in-use',changedAt:Date.now(),
    retrySupported:true,retry:{id:'waiting',ready:true,startedAt:await optInTime(page)+1}};
  await pollPage(page,4);
  assert.equal(claims,1);
});

test('restart notice tells a retained running version from a pending installation',async t=>{
  const page=await managedPage(t);
  updateState={active:false,quiet:true,serial:1,changedAt:Date.now(),target:'@example/clock-panel',
    outcome:'restart',version:'1.2.0',wanted:'1.3.0',live:true,restartReason:'package-moved'};
  await pollPage(page);
  assert.match(await page.textContent('.dtr-note'),/1\.2\.0.*仍在运行.*重启.*1\.3\.0.*包路径/);
  Object.assign(updateState,{version:'1.3.0',live:false,serial:2,restartReason:'host-module'});
  await pollPage(page);
  assert.match(await page.textContent('.dtr-note'),/已安装 1\.3\.0.*重启.*宿主模块/);
  assert.doesNotMatch(await page.textContent('.dtr-note'),/仍在运行/);
});

test('desktop accepts a trusted F5 release when the press never reached either keyboard channel',async t=>{
  const page=await open(t);
  await navigate(page,()=>page.keyboard.up('F5'));
  assert.match(await page.textContent('.dtr-note'),/普通刷新 · 页面已重载/);
});

test('a release without a press cannot confirm a draft, repeat a press, or take a remapped F5',async t=>{
  const page=await open(t);
  await page.evaluate(()=>{shell.snapshot.draft='untouched';});
  await page.keyboard.press('F5');
  await page.waitForSelector('.dtr-note');
  await page.keyboard.up('F5');
  await page.keyboard.up('F5');
  await page.waitForTimeout(180);
  assert.equal(await page.evaluate(()=>shell.snapshot.draft),'untouched');
  assert.match(await page.textContent('.dtr-note'),/未发送/);
  await page.evaluate(()=>{
    shell.snapshot.draft='';
    binding.id='other'; binding.binding={code:'F5',modifiers:[]};
  });
  await page.keyboard.up('F5');
  await page.evaluate(()=>{
    binding.binding={code:'KeyV',modifiers:['control']};
    window.dispatchEvent(new KeyboardEvent('keyup',{code:'F5',key:'F5',cancelable:true}));
    document.addEventListener('keydown',e=>{if(e.key==='F5')e.stopPropagation()},{once:true});
  });
  await page.keyboard.press('F5');
  await page.keyboard.down('Shift');await page.keyboard.down('F5');
  await page.keyboard.up('Shift');await page.keyboard.up('F5');
  await page.waitForTimeout(180);
  assert.equal(page.url(),base+'/');
  assert.equal(await page.getAttribute('.dtr-btn','data-busy'),'false');
});

test('a desktop F5 release leaves terminal and composing inputs alone',async t=>{
  const page=await open(t);
  await page.evaluate(()=>{
    const el=document.createElement('input');el.className='xterm';document.body.append(el);el.focus();
  });
  await page.keyboard.up('F5');
  await page.evaluate(()=>{document.activeElement.className='';document.dispatchEvent(new CompositionEvent('compositionstart'))});
  await page.keyboard.up('F5');
  await page.waitForTimeout(180);
  assert.equal(page.url(),base+'/');
});

test('a hung module sync does not block the guarded refresh fallback forever',async t=>{
  const page=await managedPage(t);
  await page.evaluate(()=>{
    const set=window.setTimeout;
    window.setTimeout=(fn,ms,...args)=>set(fn,ms>=4000?80:ms,...args);
    window.events={async *follow(){yield {type:'baseline',graph:{rev:'stalled',entries:[]}}}};
    window.syncAttempts=0;
    window.modules={manifest:{rev:'initial'},entries:{state:{getSnapshot:()=>({syncing:false,failures:[]})},
      sync:()=>{syncAttempts++;return new Promise(()=>{})}}};
  });
  rev='stalled';
  await pollPage(page,2);
  await page.evaluate(()=>void tick());
  await page.waitForFunction(()=>syncAttempts===1);
  await page.waitForTimeout(210);
  assert.equal(await page.evaluate(()=>syncAttempts),1);
  await navigate(page,()=>page.evaluate(()=>tick()));
});

test('a stale baseline must not be applied after the tab goes into the background',async t=>{
  const page=await managedPage(t);
  await page.evaluate(()=>{
    window.release=null;window.syncAttempts=0;
    window.events={async *follow(){await new Promise(r=>{release=r});yield {type:'baseline',graph:{rev:'fresh',entries:[]}}}};
    window.modules={manifest:{rev:'initial'},entries:{state:{getSnapshot:()=>({syncing:false,failures:[]})},
      sync:()=>{syncAttempts++}}};
  });
  rev='fresh';await pollPage(page,2);
  await page.evaluate(()=>void tick());
  await page.waitForFunction(()=>!!window.release);
  await page.evaluate(()=>{
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    window.release();
  });
  await page.waitForTimeout(130);
  assert.equal(await page.evaluate(()=>syncAttempts),0);
  assert.equal(page.url(),base+'/');
});

test('an older or unsupported host cannot use an opt-in saved by a newer client',async t=>{
  const page=await managedPage(t);
  await page.locator('#settings [role=switch]').last().click();
  updateState={active:false,quiet:true,idle:true,serial:7,target:'fixture',outcome:'in-use',changedAt:Date.now(),
    retry:{id:'old-host',ready:true,startedAt:await optInTime(page)+1}};
  await pollPage(page);
  assert.deepEqual(retryClaims,[]);
  await page.click('.dtr-btn');
  assert.match(await page.textContent('.dtr-menu'),/重载插件.*宿主|新版宿主/);
  updateState.retrySupported=false;
  await pollPage(page);
  assert.match(await page.textContent('.dtr-menu'),/不支持占用重试/);
  assert.deepEqual(retryClaims,[]);
});
