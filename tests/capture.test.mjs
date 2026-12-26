import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {worker} from "./worker-fixture.mjs";
import {acceptImagePart,finishImage} from "../bridge/image-transfer.cjs";

// Chunks are bound to an admitted command, its exact lease and a one-use transfer id.
const png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";
const hash=base64=>createHash("sha256").update(base64).digest("hex");
test("image reassembly rejects another lease, missing chunks, order errors, corruption and excessive declared size",()=>{
  const request=()=>({action:"screenshot",transferId:"image-1",leaseId:"A",tabId:6});
  const part={transferId:"image-1",leaseId:"A",tabId:6,index:0,total:1,chars:png.length,digest:hash(png),payload:png};
  for(const wrong of [{leaseId:"B"},{tabId:7},{transferId:"other"},{index:1},{chars:20000000},{total:1000}])
    assert.throws(()=>acceptImagePart(request(),{...part,...wrong}),/IMAGE_TRANSFER/);
  const good=request();acceptImagePart(good,part);
  assert.equal(finishImage(good,{transferId:"image-1"}).dataUrl,"data:image/png;base64,"+png);
  const duplicate=request();acceptImagePart(duplicate,part);
  assert.throws(()=>acceptImagePart(duplicate,part),/IMAGE_TRANSFER/);
  const corrupt=request();acceptImagePart(corrupt,{...part,digest:hash("wrong")});
  assert.throws(()=>finishImage(corrupt,{transferId:"image-1"}),/IMAGE_TRANSFER/);
  assert.throws(()=>finishImage(request(),{transferId:"image-1"}),/IMAGE_TRANSFER/);
});

async function capturePage() {
  const w=await worker(),calls=[];
  const metrics={width:800,height:600,scrollX:0,scrollY:0,dpr:1,scale:1,offsetX:0,offsetY:0,contentWidth:800,contentHeight:1800};
  w.chrome.scripting.executeScript=async({func})=>[{frameId:0,documentId:"document-A",// The foreground compositor test page is already visible unless a test explicitly hides it.
    result:func.name==="foregroundVisibility"?true:func.name==="pageMetrics"?{...metrics}:{url:w.tab.url}}];
  w.chrome.debugger.sendCommand=async(target,method,p)=>{
    calls.push({method,p});
    if(method==="Emulation.setDeviceMetricsOverride")Object.assign(metrics,{width:p.width,height:p.height,dpr:p.deviceScaleFactor});
    if(method==="Emulation.clearDeviceMetricsOverride")Object.assign(metrics,{width:800,height:600,dpr:1});
    if(method==="Page.captureScreenshot")return {data:png};
    return {};
  };
  await w.control();return {...w,metrics,calls};
}
test("explicit background capture neither focuses nor falls back, and rejects excessive geometry before allocation",async()=>{
  const w=await capturePage();
  await assert.rejects(w.command("screenshot",{mode:"background"}),/SITE_PERMISSION_REQUIRED/);
  await w.policy("standard",["capture","viewport"]);
  await assert.rejects(w.command("screenshot",{mode:"full",maxPixels:50000}),/IMAGE_TOO_LARGE/);
  await assert.rejects(w.command("screenshot",{mode:"clip",x:-1,y:0,width:99,height:60}),/INVALID_CLIP/);
  assert.equal(w.calls.length,0);
  const result=await w.command("screenshot",{mode:"clip",x:0,y:0,width:1,height:1});
  assert.equal(result.width,1);assert.equal(result.height,1);assert.equal(result.focused,false);
  assert.equal(w.calls.filter(c=>c.method==="Page.captureScreenshot").length,1);
});
test("a viewport override restores on task release and never persists the requested size as the original",async()=>{
  const w=await capturePage();await w.policy("standard",["viewport"]);
  const first=await w.command("viewport",{operation:"set",width:390,height:844});
  assert.equal(first.verified,true);assert.equal(first.actual.width,390);
  const second=await w.command("viewport",{operation:"set",width:420,height:830});
  assert.equal(second.original.width,800);assert.equal(w.metrics.width,420);
  await w.control("revoke");assert.equal(w.metrics.width,800);assert.equal(w.metrics.height,600);
  assert.equal(w.calls.filter(c=>c.method==="Emulation.clearDeviceMetricsOverride").length,1);
});

test("an unconfirmed reset blocks stale coordinates until an explicit verified recovery",async()=>{
  const w=await capturePage();await w.policy("standard",["viewport","capture","input"]);
  await w.command("viewport",{operation:"set",width:390,height:844});
  const original=w.chrome.debugger.sendCommand;
  w.chrome.debugger.sendCommand=async(t,m,p)=>{
    if(m==="Emulation.clearDeviceMetricsOverride")throw Error("device unavailable");
    return original(t,m,p);
  };
  await assert.rejects(w.command("viewport",{operation:"reset"}),/VIEWPORT_UNCONFIRMED/);
  await assert.rejects(w.command("click",{mode:"trusted",selector:"button"}),/VIEWPORT_UNCONFIRMED/);
  assert.ok((await w.control("inspect")).snapshot.site.viewport.recoveryRequired);
  w.chrome.debugger.sendCommand=original;
  const restored=await w.command("viewport",{operation:"reset"});assert.equal(restored.verified,true);
  assert.equal(restored.actual.width,800);
});

test("a generated large image crosses actual worker framing and checks the digest before delivery",async()=>{
  const w=await capturePage();
  const bytes=Buffer.alloc(4*1024*1024+64,7);
  Buffer.from(png,"base64").copy(bytes);
  const dataUrl="data:image/png;base64,"+bytes.toString("base64");
  const replies=[];
  w.chrome.tabs.query=async()=>[w.tab];w.chrome.tabs.update=async()=>w.tab;
  w.chrome.windows={update:async()=>{}};
  w.chrome.tabs.captureVisibleTab=async()=>dataUrl;
  const socket={readyState:1,bufferedAmount:0,send:data=>replies.push(JSON.parse(data))};
  w.ctx.testSocket=socket;
  const {runInContext}=await import("node:vm");
  runInContext("ws=testSocket",w.ctx);
  const msg={type:"command",command:{tabId:5,action:"screenshot"},owner:w.lease.owner,leaseId:w.lease.id,
    transferId:"framing",id:"request:1",instanceId:"bridge"};
  await w.ctx.handleMessage(socket,JSON.stringify(msg));
  const parts=replies.filter(p=>p.type==="imagePart"),response=replies.find(p=>p.type==="response");
  assert.ok(parts.length>8);assert.equal(response.ok,true);assert.equal(response.data.dataUrl,undefined);
  const pending={action:"screenshot",leaseId:w.lease.id,tabId:5,transferId:msg.transferId};
  for(const part of parts)acceptImagePart(pending,part);
  assert.equal(finishImage(pending,response.data).dataUrl===dataUrl,true);
  replies.length=0;
  await w.ctx.handleMessage(socket,JSON.stringify(msg));
  assert.equal(replies.length,1);assert.match(replies[0].error,/RESULT_NOT_RETAINED/);
});

test("stopping a tab during composition cancels the transfer and stops background rendering immediately",async()=>{
  const w=await capturePage();w.tab.active=false;await w.policy("standard",["capture"]);
  const original=w.chrome.debugger.sendCommand;
  let unblock,notify;
  const started=new Promise(r=>notify=r),pending=new Promise(r=>unblock=r);
  w.chrome.debugger.sendCommand=async(t,m,p)=>{
    const result=await original(t,m,p);
    if(m==="Page.captureScreenshot"){notify();await pending;}
    return result;
  };
  const image=w.command("screenshot",{mode:"clip",x:0,y:0,width:1,height:1});
  const rejection=assert.rejects(image,/CONTROL_REVOKED|CAPTURE_CANCELLED|DEBUGGER_DETACHED/);
  await started;
  try {
    await w.popup({type:"dsb-stop-control",tabId:5});
    assert.equal(w.calls.filter(c=>c.method==="Page.stopScreencast").length,1);
  }finally{unblock();}
  await rejection;
  assert.equal(w.calls.filter(c=>c.method==="Page.stopScreencast").length,1);
});

test("a worker restart requires a new measurement before trusting a previous viewport override",async()=>{
  const w=await capturePage();await w.policy("standard",["viewport","capture","input"]);
  await w.command("viewport",{operation:"set",width:390,height:844});
  const reloaded=await worker(w.chrome.storage.local);
  assert.equal((await reloaded.control("inspect")).snapshot.site.viewport.recoveryRequired,true);
  const fresh=await worker(w.chrome.storage.local,w.chrome.storage.session);
  const status=(await fresh.control("inspect")).snapshot;
  assert.equal(status.site.viewport.recoveryRequired,true);
  assert.equal(status.site.viewport.overridden,false);
  assert.deepEqual(JSON.parse(JSON.stringify((await fresh.chrome.storage.session.get({})).dshViewportRecovery)),
    [[5,{width:800,height:600,dpr:1}]]);
  await fresh.control("revoke");await fresh.control();
  fresh.chrome.scripting.executeScript=w.chrome.scripting.executeScript;
  const first=await fresh.command("viewport",{operation:"measure"});
  assert.equal(first.recoveryRequired,true);
  await assert.rejects(fresh.command("click",{mode:"trusted",selector:"#btn"}),/VIEWPORT_UNCONFIRMED/);
  Object.assign(w.metrics,{width:800,height:600,dpr:1});
  const actual=await fresh.command("viewport",{operation:"measure"});
  assert.equal(actual.recoveryRequired,false);
  assert.equal((await fresh.chrome.storage.session.get({})).dshViewportRecovery.length,0);
  assert.equal((await fresh.chrome.storage.local.get({})).dshViewportRecovery.length,0);
});

// A browser can acknowledge activation before the renderer becomes visible. Never replay the actual capture.
async function foregroundPage(){
  const w=await worker(),probe={checks:0,shots:0,activations:0};
  w.chrome.tabs.update=async()=>{probe.activations++;return w.tab;};
  w.chrome.windows={update:async()=>({focused:true})};
  w.chrome.scripting.executeScript=async({func})=>[{
    frameId:0,documentId:"doc",result:func.name==="foregroundVisibility"?++probe.checks>1:{url:w.tab.url}
  }];
  w.chrome.tabs.captureVisibleTab=async()=>{probe.shots++;if(probe.checks<2)throw Error("Failed to capture tab: image readback failed");return "data:image/png;base64,"+png;};
  await w.control();return {...w,probe};
}
test("foreground capture waits for visibility and captures exactly once",async()=>{
  const w=await foregroundPage();const r=await w.command("screenshot");
  assert.ok(r.dataUrl.endsWith(png));assert.equal(w.probe.activations,1);assert.equal(w.probe.shots,1);
});
test("foreground capture stops on focus change and never captures another tab",async()=>{
  const w=await foregroundPage();w.chrome.tabs.query=async()=>[{...w.tab,id:77}];
  await assert.rejects(w.command("screenshot"),/FOCUS_CHANGED/);assert.equal(w.probe.shots,0);
});
test("foreground readback errors are actionable and no screenshot is replayed",async()=>{
  const w=await foregroundPage();
  w.chrome.tabs.captureVisibleTab=async()=>{w.probe.shots++;throw Error("Failed to capture tab: image readback failed");};
  await assert.rejects(w.command("screenshot"),/CAPTURE_UNAVAILABLE.*background/);assert.equal(w.probe.shots,1);
});

// A permanently hidden surface must not consume even one screenshot or implicitly request debugger access.
test("a renderer that stays hidden returns a visible-window recovery without a capture",async()=>{
  const w=await foregroundPage();
  w.chrome.scripting.executeScript=async({func})=>[{frameId:0,documentId:"doc",result:func.name==="foregroundVisibility"?false:{url:w.tab.url}}];
  await assert.rejects(w.command("screenshot"),/CAPTURE_UNAVAILABLE.*background/);
  assert.equal(w.probe.shots,0);assert.equal(w.probe.activations,1);
});
