import {test} from "node:test";
import assert from "node:assert/strict";
import {worker} from "./worker-fixture.mjs";

// The worker is the only authority for provenance. The bridge may not relabel a pre-existing tab.
async function pages() {
  const w=await worker(),tabs=new Map([[5,w.tab]]),closed=[];
  let sequence=10;
  w.chrome.tabs.get=async id=>{if(!tabs.has(id))throw Error("closed");return {...tabs.get(id)};};
  w.chrome.tabs.create=async options=>{
    const tab={...w.tab,id:sequence++,active:false,...options,status:"complete"};
    tabs.set(tab.id,tab);return {...tab};
  };
  w.chrome.tabs.remove=async id=>{tabs.delete(id);closed.push(id);w.events.remove.forEach(fn=>fn(id));};
  w.chrome.scripting.executeScript=async({target,func})=>[{
    documentId:"doc-"+target.tabId,frameId:0,result:func.name==="handoffProbe"?{url:tabs.get(target.tabId)?.url,adopted:false}:true}];
  await w.control();await w.policy("standard",["temporary"]);
  const open=async(temporary=true,active=false)=>{
    const next=await w.command("open",{tabId:undefined,url:w.tab.url,provisionalId:"created-"+sequence,temporary,active});
    return {tabId:next.id,leaseId:"created-"+next.id};
  };
  const finish=(targets,options={})=>w.command("finish",{tabId:undefined,targets,...options});
  return {...w,tabs,closed,open,finish};
}
test("explicit finish closes only untouched, authorized, task-created temporary pages",async()=>{
  const w=await pages(),original={tabId:5,leaseId:w.lease.id};
  const safe=await w.open(),normal=await w.open(false),active=await w.open(true,true),
    adopted=await w.open(),delivered=await w.open(),reloaded=await w.open();
  w.events.activate[0]({tabId:adopted.tabId,windowId:7});
  w.events.update[0](reloaded.tabId,{status:"loading"});
  const all=[original,safe,normal,active,adopted,delivered,reloaded];
  const result=await w.finish(all,{closeTemporary:true,keepTabIds:[delivered.tabId]});
  assert.deepEqual(w.closed,[safe.tabId]);assert.equal(result.pages.length,all.length);
  assert.ok(w.tabs.has(5));assert.equal((await w.control("inspect")).snapshot.control,null);
  assert.equal(result.pages.find(p=>p.tabId===delivered.tabId).reason,"delivered");
});
test("default finish never closes tabs; denial, disconnect and another owner cannot authorize closing",async()=>{
  for(const reason of ["default","permission","disconnect","owner","lease"]) {
    const w=await pages(),opened=await w.open();
    if(reason==="permission")await w.policy("readonly",[]);
    if(reason==="disconnect")await w.ctx.connect(true);
    if(reason==="lease")opened.leaseId="old";
    await w.finish([opened],{closeTemporary:reason!=="default",owner:reason==="owner"?"another":w.lease.owner});
    assert.deepEqual(w.closed,[]);
  }
});

test("an outstanding restoration fences lease drain even if a running command finishes first",async()=>{
  const w=await pages();let release,started;
  const gated=new Promise(resolve=>release=resolve),entered=new Promise(resolve=>started=resolve);
  w.ctx.blockCleanup=()=>{started();return gated;};
  const {runInContext}=await import("node:vm");
  runInContext("cleanupHooks.add(blockCleanup)",w.ctx);
  const stop=w.popup({type:"dsb-stop-control",tabId:5});await entered;
  try {
    assert.equal(await w.ctx.finishControl(5,w.lease.id),false);
    assert.equal((await w.control("inspect")).snapshot.control.state,"stopping");
    const other={...w.lease,id:"other",owner:"new-owner"};
    assert.equal((await w.control("grant",other)).ok,false);
  }finally{release();await stop;}
  assert.equal((await w.control("inspect")).snapshot.control,null);
});

test("an editable region or uninspected child document makes an otherwise quiet tab ineligible",async()=>{
  const {ctx}=await worker();
  ctx.location={href:"https://test.example/"};
  ctx.navigator={userActivation:{hasBeenActive:false}};
  ctx.document={hasFocus:()=>false,getElementsByTagName:()=>[],querySelectorAll:()=>[],querySelector:()=>null};
  assert.equal(ctx.handoffProbe().adopted,false);
  for(const selector of ["[contenteditable]","iframe","object"]){
    ctx.document.querySelector=css=>css.includes(selector)?{}:null;
    assert.equal(ctx.handoffProbe().adopted,true,selector);
  }
  ctx.document.querySelector=()=>null;
  ctx.document.getElementsByTagName=()=>[{shadowRoot:{}}];
  assert.equal(ctx.handoffProbe().adopted,true);
});

// Automatic cleanup of a successful search is allowed only while the original document is untouched.
test("search cleanup never removes a focused, pinned, navigating or replaced result",async()=>{
  const w=await pages(),id=w.tab.id,params={expectedGeneration:w.ctx.tabGeneration(id),expectedUrl:w.tab.url};
  for(const changed of [{active:true},{pinned:true},{pendingUrl:"https://other.example/"}]){
    Object.assign(w.tab,changed);
    await assert.rejects(w.command("close",params),/STALE_PAGE/);
    for(const key of Object.keys(changed))delete w.tab[key];
  }
  w.events.update[0](id,{status:"loading"});
  await assert.rejects(w.command("close",params),/STALE_PAGE/);assert.equal(w.closed.length,0);
  // An explicit close by its owner is unaffected.
  assert.equal((await w.command("close")).closed,id);
});
