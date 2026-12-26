import {test} from "node:test";
import assert from "node:assert/strict";
import {worker} from "./worker-fixture.mjs";

test("an origin marked read-only keeps its lease readable but refuses writes, including eval and navigation",async()=>{
  const w=await worker();assert.equal((await w.control()).ok,true);
  assert.equal((await w.policy("readonly")).ok,true);
  assert.equal((await w.control("inspect")).snapshot.site.mode,"readonly");
  assert.ok(await w.command("readPage"));
  for(const name of ["click","type","evaluate","navigate","activate","close","key","dialoghandle"])
    await assert.rejects(w.command(name),/SITE_READ_ONLY/);
});

test("site denial hides titles and URLs, excludes frames, and is never lifted by page messages",async()=>{
  const w=await worker(),source="untrusted.html";
  await w.control();
  assert.equal((await w.policy("deny")).ok,true);
  const denied=await w.command("listTabs");
  assert.equal(denied[0].restricted,true);
  assert.doesNotMatch(JSON.stringify(denied),/Private|id=1/);
  assert.equal(await w.popup({type:"dsb-set-site",mode:"standard",scope:"site",allow:[],tabId:5,origin:"https://test.example"},source),null);
  assert.equal(await w.popup({type:"dsb-allow-control",tabId:5},source),null);
  assert.match((await w.control()).error,/SITE_DENIED/);
  await assert.rejects(w.command("open",{url:w.tab.url}),/SITE_DENIED/);
  const deniedUrl=w.tab.url;
  w.tab.url="https://test.example:8080/app";
  assert.equal((await w.control()).ok,true);
  await assert.rejects(w.command("navigate",{url:deniedUrl}),/SITE_DENIED/);
  w.chrome.scripting.executeScript=async()=>[{frameId:1,documentId:"child",result:{url:deniedUrl,title:"Secret"}}];
  await assert.rejects(w.command("readPage",{frameId:1}),/SITE_DENIED/);
  assert.equal((await w.command("frames")).frames[0].restricted,true);
  // A screenshot of an allowed parent could still contain pixels from the denied child frame.
  await w.policy("standard",["capture"]);
  let focused=false;w.chrome.tabs.update=async()=>{focused=true;};
  for(const opts of [{},{mode:"background"},{mode:"clip",x:0,y:0,width:20,height:20}])
    await assert.rejects(w.command("screenshot",opts),/SITE_DENIED/);
  assert.equal(focused,false);
  w.events.update[0](5,{url:deniedUrl});
  await assert.rejects(w.command("click"),/CONTROL_REVOKED/);
});
test("a canceled debugger stays blocked across renewals and can only resume in the popup",async()=>{
  const w=await worker();let count=0;
  w.chrome.debugger.attach=async()=>{count++;};
  await w.chrome.storage.local.set({dialogObservationEnabled:true});
  await w.control();assert.equal(count,1);
  w.events.detach.forEach(fn=>fn({tabId:5},"canceled_by_user"));
  const renewed=await w.control("renew");
  assert.equal(renewed.ok,true);assert.equal(count,1);
  assert.equal(renewed.snapshot.site.debugger.blocked,true);
  assert.equal(renewed.snapshot.dialog.known,false);
  const resume={type:"dsb-resume-debugger",tabId:5,origin:"https://test.example"};
  assert.equal(await w.popup(resume,"page.html"),null);
  assert.equal((await w.popup(resume)).ok,true);
  assert.equal(count,2);
});

test("popup decisions cannot follow a replaced tab or an expired lease",async()=>{
  const w=await worker();await w.control();
  const change={type:"dsb-set-site",origin:"https://test.example",tabId:5,scope:"lease",mode:"readonly",allow:[],leaseId:"bad"};
  assert.match((await w.popup(change)).error,/CONTROL_REQUIRED/);
  assert.equal((await w.popup({...change,leaseId:w.lease.id})).ok,true);
  assert.equal((await w.control("inspect")).snapshot.site.mode,"readonly");
  await w.control("revoke");assert.equal((await w.control()).snapshot.site.mode,"standard");
  w.tab.url="https://other.example/";
  assert.match((await w.popup({...change,leaseId:w.lease.id})).error,/SITE_CHANGED/);
});

test("a busy debugger is reported in capability availability without silently changing execution mode",async()=>{
  const w=await worker();await w.control();await w.policy("standard",["snapshot"]);
  w.chrome.debugger.attach=async()=>{throw Error("occupied");};
  await assert.rejects(w.command("snapshot"),/DEBUGGER_UNAVAILABLE/);
  const state=(await w.control("inspect")).snapshot.site.features.snapshot;
  assert.ok(state.allowed);assert.equal(state.available,false);assert.equal(state.reason,"DEBUGGER_UNAVAILABLE");
});
test("a missing legacy response cannot be interpreted as an acknowledged click",async()=>{
  const w=await worker();await w.control();
  w.chrome.scripting.executeScript=async({func})=>[{frameId:0,documentId:"doc-A",result:func.name==="pageAction"?undefined:{url:w.tab.url}}];
  await assert.rejects(w.command("click",{selector:"#x"}),/ACTION_UNCONFIRMED/);
});

test("a fresh extension session retains only negative user decisions and the popup can restore control",async()=>{
  const w=await worker();await w.control();
  await w.chrome.storage.local.set({dialogObservationEnabled:true});await w.control("renew");
  w.events.detach.forEach(fn=>fn({tabId:5},"canceled_by_user"));
  await w.popup({type:"dsb-stop-control",tabId:5});
  const fresh=await worker(w.chrome.storage.local);
  const view=(await fresh.control("inspect")).snapshot;
  assert.equal(view.control,null);assert.equal(view.blocked,true);assert.ok(view.site.debugger.blocked);
  assert.match((await fresh.control()).error,/CONTROL_STOPPED/);
  await fresh.popup({type:"dsb-allow-control",tabId:5});
  const resumed=await fresh.control();assert.ok(resumed.ok);
  assert.equal(resumed.snapshot.site.debugger.attached,false);
  await fresh.popup({type:"dsb-resume-debugger",tabId:5,origin:"https://test.example"});
  assert.equal((await fresh.control("inspect")).snapshot.site.debugger.attached,true);
});

test("a new worker clears only a verified DSH attachment, without reusing its tokens or reviving canceled targets",async()=>{
  const w=await worker();
  const old=await w.ctx.acquireDebugger(5,"snapshot");
  const stored=await w.chrome.storage.session.get({});
  assert.deepEqual(Array.from(stored.dshDebugAttached || []),[5]);
  const seen=[];
  const fresh=await worker(w.chrome.storage.local,w.chrome.storage.session,{
    sendCommand:async({tabId},method)=>seen.push([tabId,method]),detach:async({tabId})=>seen.push([tabId,"detach"]),
  });
  const active=await fresh.ctx.acquireDebugger(5,"snapshot");
  assert.deepEqual(seen,[[5,"Network.disable"],[5,"detach"]]);
  assert.notEqual(active.generation,old.generation);
  assert.throws(()=>fresh.ctx.checkDebugger(old),/DEBUGGER_DETACHED/);
  await fresh.ctx.releaseDebugger(active);
  assert.equal((await w.chrome.storage.session.get({})).dshDebugAttached.length,0);
  // If the old connection no longer belongs to the extension, never detach the other client.
  await w.chrome.storage.session.set({dshDebugAttached:[5]});
  let attempts=0;
  const busy=await worker(w.chrome.storage.local,w.chrome.storage.session,{
    sendCommand:async()=>{throw Error("not attached");},detach:async()=>{attempts++;},attach:async()=>{attempts++;},
  });
  await assert.rejects(busy.ctx.acquireDebugger(5,"snapshot"),/DEBUGGER_STOPPED/);
  assert.equal(attempts,0);
});

test("stopping still drains an active lease when local persistence fails",async()=>{
  const w=await worker();await w.control();
  w.chrome.storage.local.set=async()=>{throw Error("local write failed");};
  const answer=await w.popup({type:"dsb-stop-control",tabId:5});
  assert.equal(answer.ok,false);
  const status=(await w.control("inspect")).snapshot;
  assert.equal(status.control,null);
  assert.equal(status.blocked,true);
  assert.match((await w.control()).error,/CONTROL_STOPPED/);
});

test("the worker preserves declared DOM errors even when Chromium drops rejected injected promises",async()=>{
  const w=await worker();await w.control();
  w.ctx.document={querySelectorAll:()=>[]};
  w.ctx.__dshControlV3={leaseId:w.lease.id,state:"active",expiresAt:w.lease.expiresAt};
  w.chrome.scripting.executeScript=async({func,args})=>{
    const result=func.name==="pageAction"?await func(...args).catch(()=>undefined):{url:w.tab.url};
    return [{documentId:"doc-A",frameId:0,result}];
  };
  await assert.rejects(w.command("wait",{selector:"#missing",timeout:1,deadline:Date.now()+1000}),/WAIT_TIMEOUT/);
  await assert.rejects(w.command("click",{selector:"#missing"}),/ELEMENT_NOT_FOUND/);
});
