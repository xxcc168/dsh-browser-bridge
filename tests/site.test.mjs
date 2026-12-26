import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {webcrypto} from "node:crypto";

// Use only the worker's public message and control interfaces. The fixture implements Chrome's API boundary.
export async function worker(){
  const events={},on=name=>({addListener:fn=>(events[name]??=[]).push(fn)});
  const settings={},messages=[],tab={id:5,windowId:7,url:"https://test.example/app?id=1",title:"Private title"};
  const store=()=>{const data={};return {get:async d=>({...d,...data}),set:async d=>Object.assign(data,d)};};
  class Socket {static OPEN=1;static CONNECTING=0;constructor(){this.readyState=1;}send(s){messages.push(JSON.parse(s));}}
  const chrome={runtime:{id:"fixture",getURL:p=>"chrome-extension://fixture/"+p,getManifest:()=>({name:"fixture",version:"1"}),onMessage:on("ui")},
    storage:{local:store(),session:store()},permissions:{contains:async()=>true},
    tabs:{get:async()=>({...tab}),query:async()=>[{...tab}],onUpdated:on("update"),onAttached:on("move"),onRemoved:on("remove")},
    scripting:{executeScript:async()=>[{frameId:0,documentId:"document-A",result:{url:tab.url}}]},
    action:{setBadgeText:async()=>{},setBadgeBackgroundColor:async()=>{},setTitle:async()=>{}},
    alarms:{create(){},onAlarm:on("alarm")},debugger:{onDetach:on("detach"),onEvent:on("debug"),attach:async()=>{},detach:async()=>{},sendCommand:async()=>({})}};
  const ctx=vm.createContext({chrome,WebSocket:Socket,crypto:webcrypto,console,URL,setTimeout:(fn,ms)=>setTimeout(fn,ms).unref(),clearTimeout,setInterval:()=>0,clearInterval(){},TextEncoder,TextDecoder,structuredClone});
  ctx.importScripts=(...names)=>names.forEach(f=>vm.runInContext(readFileSync(new URL("../extension/"+f,import.meta.url),"utf8"),ctx,{filename:f}));
  ctx.importScripts("background.js");await new Promise(r=>setImmediate(r));
  const popup=(msg,source="popup.html")=>new Promise(resolve=>{
    const sender={id:"fixture",url:chrome.runtime.getURL(source),...(source!=="popup.html"?{tab,frameId:0}:{})};
    if(!events.ui[0](msg,sender,resolve))resolve(null);
  });
  const lease={id:"lease-1",tabId:tab.id,owner:"owner-test",state:"active",expiresAt:Date.now()+240000};
  const control=async(action="grant",l=lease)=>{await ctx.handleControl(new Socket(),{id:"rpc",lease:l,action,instanceId:"test"});return messages.findLast(x=>x.id==="rpc");};
  const command=(action,params={})=>ctx.runCommand({tabId:tab.id,action,leaseId:lease.id,owner:lease.owner,...params});
  const policy=(mode,allow=[],scope="site")=>popup({type:"dsb-set-site",tabId:tab.id,origin:new URL(tab.url).origin,mode,allow,scope});
  return {events,tab,chrome,command,policy,control,popup,lease,settings,ctx};
}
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
