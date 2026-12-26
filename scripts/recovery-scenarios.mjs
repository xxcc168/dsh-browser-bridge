import assert from "node:assert/strict";
import {createServer} from "node:http";
import {once} from "node:events";

// Two different loopback ports are distinct sites. Never send real business pages or credentials.
export async function verifyBoundaries({api,popup,workerEval,until,base,tabId}) {
  const denied=createServer((_req,res)=>{
    res.writeHead(200,{"Content-Type":"text/html;charset=utf-8"});
    res.end("<title>RestrictedTitle</title><p>RestrictedDocument</p>");
  });
  denied.listen(0,"127.0.0.1");await once(denied,"listening");
  const secret="http://127.0.0.1:"+denied.address().port+"/?restricted-query";
  const redirect=createServer((_req,res)=>{res.writeHead(302,{Location:secret});res.end();});
  redirect.listen(0,"127.0.0.1");await once(redirect,"listening");
  const jump="http://127.0.0.1:"+redirect.address().port+"/";
  const create=async url=>workerEval("chrome.tabs.create({url:"+JSON.stringify(url)+",active:false}).then(t=>t.id)");
  const protectedId=await create(secret);
  let navigated;
  try {
    await until(()=>workerEval("chrome.tabs.get("+protectedId+").then(t=>t.status==='complete')"),"denied fixture");
    await popup(({grant})=>grant(protectedId,"deny"));
    const hidden=(await api("/api/tabs")).data.find(t=>t.id===protectedId);
    assert.equal(hidden.restricted,true);assert.doesNotMatch(JSON.stringify(hidden),/RestrictedTitle|restricted-query/);
    const blocked=await api("/api/tabs",{url:secret});assert.equal(blocked.data.code,"SITE_DENIED");
    await workerEval(`chrome.scripting.executeScript({target:{tabId:${tabId}},func:()=>new Promise(resolve=>{
      const frame=document.createElement("iframe");frame.id="forbidden-frame";frame.src="${secret}";
      frame.onload=()=>resolve(true);document.body.append(frame);
    })}).then(()=>true)`);
    const frames=(await api("/api/tabs/"+tabId+"/frames")).data.frames;
    const target=frames.find(f=>f.restricted);
    assert.ok(target);assert.doesNotMatch(JSON.stringify(frames),/restricted-query|RestrictedTitle/);
    const refusal=await api("/api/tabs/"+tabId+"/content?frameId="+target.frameId);
    assert.equal(refusal.data.code,"SITE_DENIED");assert.doesNotMatch(JSON.stringify(refusal.data),/RestrictedDocument|restricted-query/);
    await popup(({grant})=>grant(tabId,"standard",["capture"]));
    for(const mode of ["foreground","background"]) {
      // Match the real transport: foreground uses GET while enhanced screenshot modes use POST.
      const shot=await api("/api/tabs/"+tabId+"/screenshot",mode==="foreground"?undefined:{mode});
      assert.equal(shot.data.code,"SITE_DENIED");assert.equal(shot.data.dataUrl,undefined);
    }
    const next=await api("/api/tabs",{url:base+"/test?redirect",active:false});navigated=next.data.id;
    await until(()=>workerEval("chrome.tabs.get("+navigated+").then(t=>t.status==='complete')"),"redirect source");
    await api("/api/tabs/"+navigated+"/navigate",{url:jump});
    await until(()=>workerEval("chrome.tabs.get("+navigated+").then(t=>t.url==="+JSON.stringify(secret)+")"),"redirect target");
    const view=(await api("/api/sessions",{action:"status",tabId:navigated})).data;
    assert.equal(view.canRead,false);assert.equal(view.reason,"SITE_DENIED");
    assert.doesNotMatch(JSON.stringify(view),/RestrictedTitle|restricted-query/);
    console.log("PASS real site boundaries: denied tab, redirect and iframe expose no secret URL, title, document or screenshot");
  } finally {
    await workerEval("chrome.scripting.executeScript({target:{tabId:"+tabId+"},func:()=>document.getElementById('forbidden-frame')?.remove()}).then(()=>true)").catch(()=>{});
    for(const id of [protectedId,navigated])if(id)await workerEval("chrome.tabs.remove("+id+").then(()=>true)").catch(()=>{});
    for(const server of [denied,redirect]){server.closeAllConnections();server.close();}
  }
}
// Runs only at the end: extension reload destroys the disposable worker's debugger target.
export async function verifyRestart({api,base,workerEval,until,connection,worker,isChrome,popup,tabId:stopped}) {
  const opened=await api("/api/tabs",{url:base+"/test?reconnect",temporary:true});
  const id=opened.data.id;assert.ok(id,JSON.stringify(opened.data));
  const call=(action,body)=>api("/api/tabs/"+id+"/"+action,body);
  const session=async()=>(await api("/api/sessions",{action:"status",tabId:id})).data;
  const state=async()=>(await api("/api/status")).data;
  const ready=async generation=>until(async()=>{const v=await state();return v.connected && v.connectionGeneration>generation && v;},"new extension generation",18000);
  const visible=await call("wait",{selector:"#box",timeout:5000});
  const snap=await call("snapshot",{root:"#btn"});assert.ok(snap.data.nodes?.[0]?.ref,JSON.stringify(snap.data));
  await workerEval("chrome.tabs.reload("+id+").then(()=>true)");
  await until(async()=>{const view=await session();return view.tab?.status==="complete" && view.tab.url===base+"/test?reconnect" &&
    (await call("wait",{selector:"#box",timeout:1000})).data.documentId!==visible.data.documentId;},"new same-URL document");
  assert.equal((await call("click",{mode:"trusted",ref:snap.data.nodes[0].ref})).data.code,"STALE_REFERENCE");
  // Grant an additional capability only to this lease. Socket replacement must drop it.
  await popup(({grant})=>grant(id,"standard",["snapshot","input","observe","files"],"lease"));
  const scoped=await session();
  assert.equal(scoped.site.scope,"lease");assert.ok(scoped.site.features.files.allowed);
  const begin=await call("observe",{operation:"start"});
  assert.ok(begin.data.observationId,JSON.stringify(begin.data));
  const previous=await state();await workerEval("connect(true).then(()=>true)");
  const reconnected=await ready(previous.connectionGeneration);
  await until(async()=>(await session()).canRead,"resumed ownership");
  const resumed=await session();
  assert.equal(resumed.site.scope,"site");assert.equal(resumed.site.features.files.allowed,false);
  assert.equal((await call("events",{observationId:begin.data.observationId})).data.code,"OBSERVATION_STALE");
  // A task with no remaining lease must still be restricted to its original window after reload.
  const owner="window-recovery-fixture",anchor=await api("/api/tabs",{url:base+"/test?window-anchor",active:false},owner);
  assert.ok(anchor.data.control?.sessionId,JSON.stringify(anchor.data));
  await api("/api/sessions",{action:"release",sessionId:anchor.data.control.sessionId},owner);
  const second=await workerEval("chrome.windows.create({url:'about:blank',focused:true}).then(w=>({id:w.id,tabId:w.tabs[0].id}))");
  assert.notEqual(second.id,anchor.data.windowId);
  const resized=await call("viewport",{operation:"set",width:530,height:740,dpr:1});
  assert.equal(resized.data.verified,true,JSON.stringify(resized.data));
  const current=await call("snapshot",{root:"#btn"});
  assert.ok(current.data.nodes?.[0]?.ref);
  // Branded Chrome disables pipe-loaded unpacked instances on runtime.reload(). Terminate only our
  // disposable worker, then open its popup to wake a fresh worker. Edge supports a full extension reload.
  if(isChrome) {
    const closed=await connection.send("Target.closeTarget",{targetId:worker.targetId});
    assert.equal(closed.success,true);
    await until(async()=>!(await connection.send("Target.getTargets")).targetInfos.some(t=>t.targetId===worker.targetId),"worker target closed");
    await popup(async({evaluate})=>{await until(()=>evaluate("!!document.getElementById('status-text')"),"wake from popup");});
  }else await workerEval("(()=>{setTimeout(()=>chrome.runtime.reload(),100);return true})()");
  await ready(reconnected.connectionGeneration);
  await until(async()=>(await session()).verified,"new worker session");
  const tabs=await api("/api/tabs",undefined,owner);
  assert.ok(tabs.data.length && tabs.data.every(t=>t.windowId===anchor.data.windowId),"released window binding lost on reload");
  const foreign=await api("/api/sessions",{action:"ensure",tabId:second.tabId},owner);
  assert.equal(foreign.data.code,"WINDOW_SCOPE_MISMATCH");
  const status=(await api("/api/sessions",{action:"ensure",tabId:id})).data;
  assert.equal(status.canRead,true,JSON.stringify(status));
  assert.equal(status.page.temporary,false);
  let after=await call("viewport",{operation:"measure"});
  if(after.data.recoveryRequired) {
    // A hidden tab may not redraw after detach. Require an explicit, site-authorized reset.
    assert.equal((await call("click",{mode:"trusted",selector:"#btn"})).data.code,"VIEWPORT_UNCONFIRMED");
    const reset=await call("viewport",{operation:"reset"});
    assert.equal(reset.data.verified,true,JSON.stringify(reset.data));
    after=await call("viewport",{operation:"measure"});
    console.log("PASS real restart: stale viewport fenced until verified reset");
  }
  assert.equal(after.data.actual?.width,resized.data.original.width,JSON.stringify(after.data));
  assert.equal(after.data.actual?.height,resized.data.original.height,JSON.stringify(after.data));
  assert.equal(after.data.recoveryRequired,false,JSON.stringify(after.data));
  const stale=await call("click",{mode:"trusted",ref:current.data.nodes[0].ref});
  assert.equal(stale.data.code,"STALE_REFERENCE");
  const refreshed=await call("snapshot",{root:"#btn"});
  assert.ok(refreshed.data.nodes?.[0]?.ref,JSON.stringify(refreshed.data));
  assert.notEqual(refreshed.data.nodes[0].ref,current.data.nodes[0].ref);
  const refused=(await api("/api/sessions",{action:"ensure",tabId:stopped})).data;
  assert.equal(refused.code,"CONTROL_STOPPED");
  console.log("PASS real recovery: same-URL reload, socket replacement, one-time permission expiry, retained window restriction, "+(isChrome?"worker restart":"extension reload")+", viewport recovery, new snapshot, reference expiry and user-stop fence");
}
