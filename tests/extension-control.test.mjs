import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {webcrypto} from "node:crypto";
const source=readFileSync(new URL("../extension/control.js",import.meta.url),"utf8");
function setup(saved={}) {
  const messages=[],storage=[],ui=[];
  const context={
    chrome:{storage:{session:{get:async defaults=>({...defaults,...saved}),set:async value=>storage.push(value)}},
      tabs:{get:async id=>({id,windowId:1})},action:{setBadgeText:async info=>ui.push(info),setBadgeBackgroundColor:async()=>{},setTitle:async()=>{}},
      scripting:{executeScript:async()=>[{documentId:"current",frameId:0}]}},
    ws:{readyState:1},WebSocket:{OPEN:1},send:(_sock,msg)=>messages.push(msg),console,crypto:webcrypto,
  };
  vm.createContext(context);vm.runInContext(source,context);
  const get=expr=>vm.runInContext(expr,context);
  return {...context,context,messages,storage,ui,get,
    ready:()=>get("controlReady"),control:(action,lease)=>context.handleControl(context.ws,{id:"rpc",action,lease,instanceId:"bridge"})};
}
const lease={id:"lease-A",tabId:1,owner:"owner-A",agentName:"Task A",expiresAt:Date.now()+120000,state:"active"};

test("a revoked grant waiting for its owner's first window never installs after drain",async()=>{
  const e=setup();await e.ready();let enter,unblock;
  const entered=new Promise(resolve=>{enter=resolve;}),paused=new Promise(resolve=>{unblock=resolve;});
  e.context.chrome.tabs.get=async id=>{if(id===1){enter();await paused;}return {id,windowId:1};};
  const waiting={...lease,id:"queued",tabId:2};
  const first=e.control("grant",lease);await entered;
  const second=e.control("grant",waiting);
  await e.control("revoke",waiting);assert.equal(e.messages.at(-1).drained,true);
  unblock();await Promise.all([first,second]);
  assert.ok(e.messages.some(m=>!m.ok && /^CONTROL_REVOKED/.test(m.error)),"revoked grant was acknowledged or installed");
  await e.control("grant",{...waiting,id:"legitimate",owner:"another-owner"});assert.equal(e.messages.at(-1).ok,true);
});

test("concurrent first grants select only one window; reading status never selects it",async()=>{
  const e=setup();e.context.chrome.tabs.get=async id=>({id,windowId:id});
  await e.control("inspect",{...lease,tabId:2});assert.equal(e.messages.at(-1).snapshot.boundWindowId,null);
  await Promise.all([e.control("grant",lease),e.control("grant",{...lease,id:"another-lease",tabId:2})]);
  const grants=e.messages.slice(1);assert.equal(grants.filter(m=>m.ok).length,1);
  assert.equal(grants.find(m=>m.ok).snapshot.boundWindowId,1);assert.match(grants.find(m=>!m.ok).error,/WINDOW_SCOPE_MISMATCH/);
  // Chrome merges session-storage updates; restart a worker after every lease has drained.
  await e.control("revoke",lease);
  const resumed=setup(Object.assign({},...e.storage));resumed.context.chrome.tabs.get=async id=>({id,windowId:id});
  await resumed.control("grant",{...lease,id:"fresh",tabId:2});assert.match(resumed.messages.at(-1).error,/WINDOW_SCOPE_MISMATCH/);
  await resumed.control("grant",{...lease,id:"fresh"});assert.equal(resumed.messages.at(-1).ok,true);
});

test("failed first-window persistence does not grant a lease or leak a binding into the next owner's save",async()=>{
  const e=setup();await e.ready();let failNext=true;
  e.context.chrome.tabs.get=async id=>({id,windowId:id});
  e.context.chrome.storage.session.set=async value=>{
    if(value.dshTaskWindows && failNext){failNext=false;throw Error("test storage unavailable");}
    e.storage.push(structuredClone(value));
  };
  const other={...lease,id:"other",owner:"other-owner",tabId:2};
  await Promise.all([e.control("grant",lease),e.control("grant",other)]);
  const acks=e.messages.filter(m=>m.type==="controlAck");
  assert.ok(acks.some(m=>!m.ok && /^WINDOW_SCOPE_STORAGE_FAILED/.test(m.error)),"a failed save was acknowledged");
  await e.control("inspect",lease);assert.equal(e.messages.at(-1).snapshot.control,null);
  const restored=setup(Object.assign({},...e.storage));restored.context.chrome.tabs.get=e.context.chrome.tabs.get;
  await restored.control("inspect",{...lease,tabId:3});assert.equal(restored.messages.at(-1).snapshot.boundWindowId,null);
  await restored.control("inspect",other);assert.equal(restored.messages.at(-1).snapshot.boundWindowId,2);
});

test("revoking the first grant during a session save leaves the next successful window free to bind",async()=>{
  const e=setup();await e.ready();let enter,unblock;
  const entered=new Promise(resolve=>{enter=resolve;}),paused=new Promise(resolve=>{unblock=resolve;});
  e.context.chrome.tabs.get=async id=>({id,windowId:id});
  e.context.chrome.storage.session.set=async value=>{
    if(value.dshTaskWindows && enter){enter();enter=null;await paused;}
    e.storage.push(structuredClone(value));
  };
  const first=e.control("grant",lease);await entered;
  const stop=e.context.revokeLocal(1,"user_stopped",true);unblock();await Promise.all([first,stop]);
  assert.ok(e.messages.some(m=>!m.ok && /^CONTROL_REVOKED/.test(m.error)));
  const fresh=setup(Object.assign({},...e.storage));fresh.context.chrome.tabs.get=e.context.chrome.tabs.get;
  for(const worker of [e,fresh]){
    await worker.control("grant",{...lease,id:"next",tabId:2});
    assert.equal(worker.messages.at(-1).snapshot?.boundWindowId,2,"a cancelled window survived in memory or session storage");
  }
});

test("ordinary navigation in an uncontrolled window does not probe or inject into the page",async()=>{
  const e=setup();await e.ready();let injections=0;
  e.context.chrome.scripting.executeScript=async()=>{injections++;return [];};
  await e.context.documentChanged(99);assert.equal(injections,0);
});

// A paused banner should retain one injection plus the latest state, not one per renewal.
test("banner updates coalesce a paused injection and eventually apply the stopped state",async()=>{
  const fixture=setup();await fixture.ready();await fixture.control("grant",lease);
  const injections=[];let finishInjection;
  fixture.context.chrome.scripting.executeScript=options=>{
    injections.push(options);
    return injections.length===1?new Promise(resolve=>{finishInjection=resolve;}):Promise.resolve([]);
  };
  await fixture.context.updateControlUI(1);await fixture.context.updateControlUI(1);
  await fixture.context.revokeLocal(1,"user_stopped",true);
  const beforeResume=injections.length;
  finishInjection([]);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(beforeResume,1);
  assert.equal(injections.at(-1).args[0].state,"paused");
  assert.equal(fixture.get("tabControls.has(1)"),false);
});
// A native alert pauses page injection, but extension-local stop must still acknowledge.
test("blank native dialog cannot delay stop acknowledgement or drain idle control",async()=>{
  const e=setup();await e.ready();await e.control("grant",lease);
  e.context.chrome.scripting.executeScript=()=>new Promise(()=>{});
  const result=await Promise.race([
    e.context.revokeLocal(1,"user_stopped",true).then(()=>"stopped"),
    new Promise(resolve=>setTimeout(()=>resolve("blocked_by_dialog"),60)),
  ]);
  assert.equal(result,"stopped");
  assert.equal(e.get("tabControls.has(1)"),false);
  assert.equal(e.messages.at(-1).type,"controlDrained");
});
// Stopping UI must not hide unresolved work or permit another task to take over.
test("blank native dialog stop acknowledges without discarding in-flight work",async()=>{
  const e=setup();await e.ready();await e.control("grant",lease);
  e.get("runningControls.set('paused',{id:'paused',tabId:1,leaseId:'lease-A',documentId:'old'})");
  e.context.chrome.scripting.executeScript=()=>new Promise(()=>{});
  const result=await Promise.race([
    e.context.revokeLocal(1,"user_stopped",true).then(()=>"stopped"),
    new Promise(resolve=>setTimeout(()=>resolve("blocked_by_dialog"),60)),
  ]);
  assert.equal(result,"stopped");
  assert.equal(e.get("tabControls.get(1).state"),"stopping");
  assert.equal(e.get("runningControls.has('paused')"),true);
  assert.equal(await e.context.finishControl(1,lease.id),false);
});
test("grant installs badge; competing/stale lease cannot replace active ownership",async()=>{
  const e=setup();await e.ready();await e.control("grant",lease);
  assert.equal(e.get("tabControls.get(1).id"),lease.id);assert.equal(e.ui.at(-1).text,"AI");
  await e.control("grant",{...lease,id:"lease-B",owner:"owner-B"});
  assert.equal(e.messages.at(-1).ok,false);assert.equal(e.get("tabControls.get(1).id"),lease.id);
  assert.throws(()=>e.context.ownsCommand({command:{tabId:1,action:"click"},owner:"owner-B",leaseId:lease.id}),/CONTROL_REVOKED/);
});
test("offline user stop persists blocked owner and rejects later re-grant",async()=>{
  const e=setup();await e.ready();await e.control("grant",lease);
  e.context.ws=null;await e.context.revokeLocal(1,"user_stopped",true);
  assert.equal(e.get("tabControls.has(1)"),false);
  assert.equal(e.get("blockedOwners.get(1).has('owner-A')"),true);
  const saved=e.storage.at(-1);assert.ok(saved.dshBlocked.some(b=>b.owners.includes("owner-A")));
  await e.control("grant",lease);assert.equal(e.messages.at(-1).ok,false);
  assert.match(e.messages.at(-1).error,/CONTROL_STOPPED/);
});
test("stop waits for in-flight work, even after lease expiry; terminal notification frees it",async()=>{
  const e=setup();await e.ready();await e.control("grant",lease);
  e.get("runningControls.set('operation',{id:'operation',tabId:1,leaseId:'lease-A',documentId:'old'})");
  await e.context.revokeLocal(1,"user_stopped",true);
  assert.equal(e.get("tabControls.get(1).state"),"stopping");
  assert.equal(await e.context.finishControl(1,lease.id),false);
  assert.throws(()=>e.context.ownsCommand({command:{tabId:1,action:"click"},owner:lease.owner,leaseId:lease.id}),/CONTROL_REVOKED/);
  e.get("runningControls.delete('operation')");
  assert.equal(await e.context.finishControl(1,lease.id),true);
  assert.equal(e.messages.at(-1).type,"controlDrained");
});
test("worker restart retains unresolved scripts; document replacement permits recovery",async()=>{
  const e=setup({dshControls:[lease],dshRunning:[{id:"lost",tabId:1,leaseId:lease.id,documentId:"old",frameId:0}]});
  await e.ready();assert.equal(e.get("tabControls.get(1).state"),"stopping");
  await e.context.documentChanged(1);
  assert.equal(e.get("runningControls.size"),0);assert.equal(e.get("tabControls.has(1)"),false);
});
test("banner uses closed shadow, trusted clicks, top frame only, and no page-visible control token",()=>{
  assert.match(source,/attachShadow\(\{mode:"closed"\}\)/);
  assert.match(source,/if\(!event\.isTrusted\)return/);
  assert.match(source,/if\(window!==window\.top\)return/);
  assert.doesNotMatch(source,/setAttribute\([^)]*(?:sessionId|owner)/);
});
test("user-stop runtime handler accepts extension UI senders and rejects foreign senders",async()=>{
  let listener;const e=setup();await e.ready();
  const event={addListener(){}};
  Object.assign(e.context.chrome,{
    alarms:{create(){},onAlarm:event},
    tabs:{...e.context.chrome.tabs,onUpdated:event,onAttached:event,onRemoved:event},
    runtime:{id:"bridge-extension",getManifest:()=>({name:"DSH",version:"1.2.0"}),
      getURL:path=>"chrome-extension://bridge-extension/"+path,
      onMessage:{addListener:fn=>{listener=fn;}}},
  });
  e.context.chrome.storage.local={get:async()=>({wsUrl:"ws://127.0.0.1:8765/ws"})};
  e.context.importScripts=()=>{};
  e.context.setInterval=()=>1;e.context.clearInterval=()=>{};e.context.setTimeout=()=>1;e.context.clearTimeout=()=>{};
  e.context.WebSocket=class {static OPEN=1;static CONNECTING=0;readyState=0;close(){}send(){}};
  // Background's lexical ws shadows the test global; this is deliberately offline.
  delete e.context.ws;delete e.context.send;
  vm.runInContext(readFileSync(new URL("../extension/background.js",import.meta.url),"utf8"),e.context);
  await e.control("grant",lease);
  listener({type:"dsb-stop-control",tabId:1},{id:"another-extension",url:"https://untrusted.test/"},()=>{});
  assert.equal(e.get("tabControls.get(1).state"),"active");
  const response=await new Promise(resolve=>listener({type:"dsb-stop-control",tabId:1},
    {id:"bridge-extension",url:"chrome-extension://bridge-extension/popup.html"},resolve));
  assert.equal(response.ok,true);
  assert.equal(e.get("blockedOwners.get(1).has('owner-A')"),true);
  assert.equal(e.get("tabControls.has(1)"),false);
});

test("session inspection does not grant or renew; expired controls cannot be renewed back to life",async()=>{
  const e=setup();await e.ready();
  await e.control("inspect",lease);
  assert.equal(e.messages.at(-1).snapshot.control,null);
  assert.equal(e.get("tabControls.size"),0);
  await e.control("grant",lease);
  const expiry=e.get("tabControls.get(1).expiresAt");
  await e.control("inspect",lease);
  assert.equal(e.get("tabControls.get(1).expiresAt"),expiry);
  assert.equal(e.messages.at(-1).snapshot.control.id,lease.id);
  assert.ok(e.messages.at(-1).snapshot.tab.generation);
  e.get("tabControls.get(1).expiresAt=0");
  await e.control("renew",{...lease,expiresAt:Date.now()+60000});
  assert.equal(e.messages.at(-1).ok,false);assert.match(e.messages.at(-1).error,/CONTROL_REVOKED/);
  assert.equal(e.get("tabControls.get(1).expiresAt"),0);
});

test("a user stop during control synchronization cannot produce an active acknowledgement",async()=>{
  const e=setup();await e.ready();
  e.context.chrome.scripting.executeScript=async()=>{
    e.get("tabControls.get(1).state='stopping'; blockedOwners.set(1,new Set(['owner-A']))");
    return [];
  };
  await e.control("grant",lease);
  assert.equal(e.messages.at(-1).ok,false);assert.match(e.messages.at(-1).error,/CONTROL_REVOKED/);
  await e.control("inspect",lease);
  assert.equal(e.messages.at(-1).snapshot.blocked,true);
});

test("a surviving bridge can restore a window restriction after reload, but cannot move an existing binding",async()=>{
  const e=setup();await e.ready();
  e.context.chrome.tabs.get=async id=>({id,windowId:id});
  const restricted=(id,boundWindowId)=>e.context.handleControl(e.context.ws,{id:"scope",action:"grant",
    lease:{...lease,tabId:id},boundWindowId,instanceId:"bridge"});
  await restricted(2,1);
  assert.match(e.messages.at(-1).error || "",/WINDOW_SCOPE_MISMATCH/);
  assert.equal(e.get("tabControls.size"),0);
  await restricted(1,1);assert.equal(e.messages.at(-1).ok,true);
  await restricted(2,2);
  assert.match(e.messages.at(-1).error || "",/WINDOW_SCOPE_MISMATCH/);
  assert.equal(e.get("taskWindows.get('owner-A')"),1);
});
