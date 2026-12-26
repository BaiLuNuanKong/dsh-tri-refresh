// Reproduce the rc.5 manager's event order and Market v1 journal in a disposable profile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { apply } from '../index.js';

const name = '@example/clock-panel', from = '1.2.0', to = '1.3.0';
const kept = { application: 'applied', changed: true };
function setup(t, behavior = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tri-fixture-'));
  const folder = join(dir, '.dsh-market');
  mkdirSync(folder);
  const file = join(folder, 'pending-updates.json');
  const events = new EventEmitter(), routes = new Map(), calls = [], agents = [];
  const persist = operations => writeFileSync(file, JSON.stringify({version:1,operations}));
  persist([]);
  const row = {name, version:from, installed:true, availability:'profile', official:false, enabled:true, removable:true,
    update:'registry', rows:[{rowId:'example-clock-panel', moduleName:name, entryId:'clock'}], overrides:[]};
  const manager = {
    async removeBundle() { throw Error('unexpected removal'); },
    async installBundle() { throw Error('unexpected install'); },
    listBundles: async () => row.installed ? [structuredClone(row)] : [],
    listPlugins: async () => row.enabled ? [{ entryId:'clock', moduleName:name, enabled:true, fiberPhase:behavior.phase ?? 'active' }] : [],
    async setBundleEnabled(pkg, on) {
      calls.push([pkg, on]);
      if (on && behavior.restoreFails) throw Error('cannot start');
      row.enabled = on;
      row.rows[0].entryId = on || behavior.stillLive ? 'clock' : undefined;
      if (!on && behavior.disable) return behavior.disable(row);
      return kept;
    },
    async updateBundle(pkg, version) {
      calls.push([pkg, version]);
      if (behavior.update) return behavior.update(row);
      row.version = version;
      return { step:'install', from, to:version, result:{...kept, version} };
    },
  };
  let dispose;
  const ctx = {
    inject(_, cb) { dispose = cb(ctx); },
    on(key, fn) { events.on(key, fn); return () => events.off(key, fn); },
    webServer:{ register(r) { routes.set(r.path,r); return () => routes.delete(r.path); }},
    tools:{ register() { return () => {}; } },
    clientModules:{graph:()=>({rev:'v',entries:[]})},
    get(key) { return {pluginManager:manager, hmr:{}, agents:{list:()=>agents}, profileContext:{name:'desktop',dir}}[key]; },
  };
  apply(ctx);
  t.after(() => { dispose(); unlinkSync(file); rmdirSync(folder); rmdirSync(dir); });
  const state = async () => (await (await routes.get('/tri-refresh/state').resource()).json()).updates;
  const send = data => events.emit('plugin-manager/operation', {time:new Date().toISOString(), ...data});
  const start = (overrides = {}, announce = true) => {
    persist([{profile:'desktop', id:'market-a', step:'removing', name, from, to, spec:name+'@'+to, attempts:0,
      startedAt:new Date().toISOString(), ...overrides}]);
    if (announce) for (const step of ['checking','removing']) events.emit('plugin-manager/update-state', {step,requestId:'test-id'});
    send({id:'a', phase:'started', reason:'remove', stage:'remove', target:name, version:from});
  };
  const fail = (overrides = {}) => {
    send({id:'a',phase:'settled',reason:'remove',stage:'remove',target:name,version:from,
      application:'failed',changed:true,errorCode:'bundle-in-use',...overrides});
    persist([]);
  };
  const retry = async (id, method='POST',site='same-origin') => {
    let status,body;
    await routes.get('/tri-refresh/retry').handler({method,headers:{'x-dsh-tri-retry':id,'sec-fetch-site':site}}, {
      writeHead(s) { status=s; }, end(data) { body=JSON.parse(data); },
    });
    return {status,body};
  };
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const ready = async () => { t.mock.timers.tick(12000); return (await state()).retry?.id; };
  return {state, send, start, fail, retry, ready, calls, agents, row, events, manager, persist, dispose};
}

test('manager events suppress intermediate reloads and do not issue page commands', async t => {
  const m=setup(t);
  m.start();
  assert.equal((await m.state()).active,true);
  m.fail();
  const state=await m.state();
  assert.equal(state.active,false);
  assert.equal(state.outcome,'in-use');
  assert.equal(state.retry.to,to);
  assert.equal(state.retry.target,name);
  assert.ok(!JSON.stringify(state).includes('profile'));
  assert.deepEqual(m.calls,[]);
  m.dispose();
  assert.equal(m.events.listenerCount('plugin-manager/operation'),0);
});

test('only one window can claim the same exact update and it ends active on the requested version', async t => {
  const m=setup(t);
  m.start(); m.fail();
  const id=await m.ready();
  assert.ok(id);
  assert.equal((await m.retry(id,'GET')).status,405);
  assert.equal((await m.retry(id,'POST','cross-site')).status,403);
  assert.equal((await m.retry('made-up')).status,409);
  assert.deepEqual(m.calls,[]);
  const responses=await Promise.all([m.retry(id),m.retry(id)]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  assert.deepEqual(m.calls,[[name,false],[name,to],[name,true]]);
  assert.equal(m.row.enabled,true);
  assert.equal(m.row.version,to);
  assert.equal((await m.state()).outcome,'updated');
  assert.equal((await m.retry(id)).status,409);
});

for (const [desc, record, announce, end] of [
  ['uninstall without update progress',{},false,{}],
  ['wrong package',{name:'other'},true,{}],
  ['wrong previous version',{from:'1.1.0'},true,{}],
  ['range instead of pinned version',{spec:name+'@latest'},true,{}],
  ['old journal',{startedAt:'2000-01-01T00:00:00Z'},true,{}],
  ['git install',{source:'github:other/repo'},true,{}],
  ['unrelated management failure',{},true,{errorCode:'operation-error'}],
  ['cancelled removal',{},true,{application:'cancelled'}],
  ['no disabled bundle to restore',{},true,{changed:false}],
]) test('no retry for '+desc,async t=>{
  const m=setup(t);
  m.start(record,announce); m.fail(end);
  assert.equal(await m.ready(),undefined);
  assert.deepEqual(m.calls,[]);
});

test('waits for idle, expires stale requests and suppresses retries superseded by another operation',async t=>{
  const m=setup(t); m.start(); m.fail();
  const id=(await m.state()).retry.id;
  assert.equal((await m.retry(id)).status,409);
  await m.ready();
  m.agents.push({status:'running'});
  assert.equal((await m.retry(id)).status,409);
  m.agents.length=0;
  m.send({id:'new',phase:'started',reason:'bundle',target:name,stage:'enable',enabled:false});
  assert.equal((await m.retry(id)).status,409);
  m.send({id:'new',phase:'settled',reason:'bundle',target:name,stage:'enable',enabled:false,application:'applied',changed:true});
  assert.equal(await m.ready(),undefined);
  assert.deepEqual(m.calls,[]);
});

test('an expired claim cannot touch the profile',async t=>{
  const m=setup(t); m.start(); m.fail(); const id=await m.ready();
  t.mock.timers.tick(3600000);
  assert.equal((await m.retry(id)).status,409);
  assert.equal((await m.state()).retry,undefined);
  assert.deepEqual(m.calls,[]);
});

for (const [desc,changes] of [
  ['already upgraded',{version:to}],['disabled by user',{enabled:false}],['protected',{readOnlyReason:'management-required'}],
  ['overrides other plugins',{overrides:['other']}],['other source',{update:'git'}],['official',{official:true}],
]) test('rechecks current selection before disabling: '+desc,async t=>{
  const m=setup(t); m.start(); m.fail();
  Object.assign(m.row,changes);
  await m.retry(await m.ready());
  assert.deepEqual(m.calls,[]);
  assert.equal((await m.state()).retry,undefined);
});

for (const [desc,behavior,expected] of [
  ['refusal at disable',{disable:()=>({application:'restart-required',restartReason:'package-moved'})},'restart'],
  ['live row after disable',{stillLive:true},'restored'],
  ['thrown disable',{disable:()=>{throw Error('stop failed')}},'restored'],
  ['thrown update',{update:()=>{throw Error('network')}},'restored'],
  ['manager rollback',{update:()=>({step:'install',result:{application:'failed'},restore:kept})},'restored'],
  ['reported success but stale disk',{update:()=>({step:'install',result:kept})},'restored'],
  ['reenable failure',{restoreFails:true},'restore-failed'],
  ['restart after install',{update:row=>{row.version=to;return {step:'install',result:{application:'restart-required'}}}},'restart'],
]) test('final state after '+desc,async t=>{
  const m=setup(t,behavior); m.start(); m.fail();
  await m.retry(await m.ready());
  assert.equal((await m.state()).outcome,expected);
  assert.equal((await m.state()).active,false);
  assert.equal((await m.state()).retry,undefined);
  if(expected!=='restore-failed') assert.equal(m.row.enabled,true);
  if(behavior.disable||behavior.stillLive) assert.deepEqual(m.calls,[[name,false],[name,true]]);
});

test('manager restart, cancellation and successful application are distinguished',async t=>{
  const m=setup(t);
  for(const [application,outcome] of [['restart-required','restart'],['cancelled','cancelled'],['failed','failed'],['applied','applied']]){
    const data={id:application,stage:'enable',reason:'install',target:name};
    m.send({...data,phase:'started'}); m.send({...data,phase:'settled',application,changed:true});
    assert.equal((await m.state()).outcome,outcome);
  }
});

test('exposes idle without disclosing roster and reports busy during a retry',async t=>{
  const m=setup(t);
  assert.equal((await m.state()).idle,true);
  m.agents.push({status:'running',id:'private-session'});
  assert.equal((await m.state()).idle,false);
  assert.doesNotMatch(JSON.stringify(await m.state()),/private-session/);
});

test('does not update when a task starts while pausing the bundle',async t=>{
  const m=setup(t,{disable:()=>{m.agents.push({status:'running'});return kept}});
  m.start();m.fail();await m.retry(await m.ready());
  assert.deepEqual(m.calls,[[name,false],[name,true]]);
  assert.equal((await m.state()).outcome,'restored');
});

test('a confirmed missing package after a failed manager rollback is restored at exactly the old version',async t=>{
  const m=setup(t,{update:row=>{
    row.installed=false;
    return {from,to,step:'install',result:{application:'failed'},restore:{application:'failed'}};
  }});
  m.manager.installBundle=async (spec,opts)=>{
    m.calls.push([spec,opts.expected,opts.enabled,opts.approvedBuilds]);
    m.row.installed=true; return kept;
  };
  m.start();m.fail();await m.retry(await m.ready());
  assert.deepEqual(m.calls,[[name,false],[name,to],[name+'@'+from,{name,version:from},false,undefined],[name,true]]);
  assert.equal(m.row.enabled,true);
  assert.equal((await m.state()).outcome,'restored');
});

test('a second manager change between preflight and disable invalidates the attempt', async t=>{
  const m=setup(t);m.start();m.fail();const id=await m.ready();
  const original=m.manager.listPlugins;
  m.manager.listPlugins=async()=>{
    m.send({id:'b',phase:'started',reason:'bundle',target:name,stage:'enable',enabled:false});
    m.send({id:'b',phase:'settled',reason:'bundle',target:name,stage:'enable',enabled:false,application:'applied',changed:true});
    return original();
  };
  await m.retry(id);
  assert.deepEqual(m.calls,[]);
});

test('a removing notification for an unrelated request cannot authorize a market retry',async t=>{
  const m=setup(t);
  m.events.emit('plugin-manager/update-state',{step:'checking',requestId:'first'});
  m.events.emit('plugin-manager/update-state',{step:'removing',requestId:'other'});
  m.start({},false);m.fail();
  assert.equal(await m.ready(),undefined);
});

test('an uncertain previous result never installs over an unexpected version',async t=>{
  const m=setup(t,{update:row=>{row.version='2.0.0';throw Error('changed elsewhere')}});
  m.start();m.fail();await m.retry(await m.ready());
  assert.deepEqual(m.calls,[[name,false],[name,to]]);
  assert.equal((await m.state()).outcome,'restore-failed');
});

test('a removal can fail after the package was deleted; recover only that exact copy',async t=>{
  const m=setup(t,{update:row=>{
    row.installed=false;
    return {from,to,step:'remove',result:{application:'failed',changed:true,stage:'remove'}};
  }});
  m.manager.installBundle=async (spec,opts)=>{
    m.calls.push([spec,opts.expected,opts.enabled]);m.row.installed=true;return kept;
  };
  m.start();m.fail();await m.retry(await m.ready());
  assert.deepEqual(m.calls,[[name,false],[name,to],[name+'@'+from,{name,version:from},false],[name,true]]);
  assert.equal((await m.state()).outcome,'restored');
});

test('a user disable racing the automatic pause takes precedence over automatic re-enable', async t=>{
  let resolvePause, enterPause;
  const entered=new Promise(resolve=>{enterPause=resolve});
  const m=setup(t,{disable:()=>new Promise(resolve=>{resolvePause=resolve;enterPause()})});
  m.start();m.fail();const retry=m.retry(await m.ready());
  await entered;
  const op={id:'outside',reason:'bundle',target:name,stage:'enable',enabled:false};
  m.send({...op,phase:'started'});
  m.send({...op,phase:'settled',application:'applied',changed:false});
  resolvePause(kept);await retry;
  assert.deepEqual(m.calls,[[name,false]]);
  assert.equal(m.row.enabled,false);
  assert.equal((await m.state()).outcome,'conflict');
});


test('a pending market operation blocks readiness and claim until the market is idle',async t=>{
  const m=setup(t);m.start();m.fail();const id=await m.ready();
  m.persist([{profile:'desktop',name:'another'}]);
  assert.equal((await m.state()).retry.ready,false);
  assert.equal((await m.retry(id)).status,409);
  assert.deepEqual(m.calls,[]);
  m.persist([]);
  assert.equal((await m.state()).retry.ready,true);
});

test('definite activation failure rolls back only the confirmed new package and verifies the old live entry',async t=>{
  const m=setup(t);
  const set=m.manager.setBundleEnabled;
  m.manager.setBundleEnabled=async (pkg,on)=>{
    await set(pkg,on);
    return on ? {application:'failed',stage:'enable',error:{code:'operation-error'}} : kept;
  };
  m.manager.listPlugins=async()=>[{entryId:'clock',moduleName:name,enabled:true,fiberPhase:m.row.version===to?'failed':'active'}];
  m.manager.removeBundle=async pkg=>{
    m.calls.push(['rollback',pkg]);m.row.installed=false;m.row.enabled=false;return kept;
  };
  m.manager.installBundle=async (spec,opts)=>{
    m.calls.push([spec,opts.expected,opts.enabled]);Object.assign(m.row,{installed:true,enabled:opts.enabled,version:from});return kept;
  };
  m.start();m.fail();await m.retry(await m.ready());
  assert.deepEqual(m.calls.slice(-2),[['rollback',name],[name+'@'+from,{name,version:from},true]]);
  assert.equal((await m.state()).outcome,'restored');
  assert.equal(m.row.version,from);
});

test('an ambiguous activation failure never removes a running new version',async t=>{
  const m=setup(t);m.manager.removeBundle=async()=>{m.calls.push('danger')};
  m.manager.installBundle=async()=>{m.calls.push('danger')};
  const set=m.manager.setBundleEnabled;
  m.manager.setBundleEnabled=async(pkg,on)=>{await set(pkg,on);if(on)throw Error('timeout');return kept};
  m.start();m.fail();await m.retry(await m.ready());
  assert.equal(m.row.version,to);
  assert.ok(!m.calls.includes('danger'));
});

test('the restart report distinguishes the retained live old version from a pending new version',async t=>{
  const m=setup(t,{disable:()=>({application:'restart-required', restartReason:'package-moved'})});
  m.start();m.fail();await m.retry(await m.ready());
  const status=await m.state();
  assert.equal(status.outcome,'restart');
  assert.equal(status.restartReason,'package-moved');
  assert.equal(status.version,from);
  assert.equal(status.live,true);
  assert.equal(status.wanted,to);
});
test('no running claim is made for a new package awaiting restart',async t=>{
  const m=setup(t,{update:row=>{row.version=to;return {step:'install',from,to,result:{application:'restart-required',restartReason:'host-module'}}}});
  m.start();m.fail();await m.retry(await m.ready());
  const status=await m.state();
  assert.equal(status.version,to);
  assert.equal(status.live,false);
  assert.equal(status.restartReason,'host-module');
});

test('a newer operation on the same plugin must invalidate a removal even if it settles first',async t=>{
  const m=setup(t);m.start();
  const newer={id:'later',reason:'bundle',target:name,stage:'enable',enabled:false};
  m.send({...newer,phase:'started'});
  m.send({...newer,phase:'settled',application:'applied',changed:true});
  m.fail();
  assert.equal(await m.ready(),undefined);
  assert.deepEqual(m.calls,[]);
});

test('a stale ticket from before opting in cannot hide a later update for a different plugin',async t=>{
  const m=setup(t);m.start();m.fail();
  const first=(await m.state()).retry;
  t.mock.timers.tick(21000);
  const other='test-other';
  m.persist([{profile:'desktop',id:'b',name:other,step:'removing',spec:other+'@'+to,
    from,to,attempts:0,startedAt:new Date().toISOString()}]);
  for(const step of ['checking','removing']) m.events.emit('plugin-manager/update-state',{step,requestId:'b'});
  const op={id:'b',reason:'remove',target:other,version:from,stage:'remove'};
  m.send({...op,phase:'started'});
  m.send({...op,phase:'settled',application:'failed',errorCode:'bundle-in-use',changed:true});
  m.persist([]);
  const ready=await m.ready();
  assert.notEqual(ready,first.id);
  assert.equal((await m.state()).retry.target,other);
  assert.deepEqual(m.calls,[]);
});

test('a user enable still pending when removal fails prevents a later retry',async t=>{
  const m=setup(t);m.start();
  const external={id:'control',reason:'bundle',target:name,stage:'enable',enabled:true};
  m.send({...external,phase:'started'});
  m.fail();
  m.send({...external,phase:'settled',application:'applied',changed:true});
  assert.equal(await m.ready(),undefined);
  assert.deepEqual(m.calls,[]);
});

test('a recovery install requesting restart must retain its cause after enabling',async t=>{
  const m=setup(t,{update:row=>{
    row.installed=false;
    return {from,to,step:'remove',result:{application:'failed',changed:true,stage:'remove'}};
  }});
  m.manager.installBundle=async()=>{
    m.row.installed=true;
    return {application:'restart-required',restartReason:'package-moved'};
  };
  m.start();m.fail();await m.retry(await m.ready());
  const result=await m.state();
  assert.equal(result.outcome,'restart');
  assert.equal(result.version,from);
  assert.equal(result.restartReason,'package-moved');
  assert.equal(m.row.enabled,true);
});

test('host advertises retry support only when the manager can pause and replace bundles',async t=>{
  const m=setup(t);
  assert.equal((await m.state()).retrySupported,true);
  m.manager.updateBundle=undefined;
  assert.equal((await m.state()).retrySupported,false);
});
