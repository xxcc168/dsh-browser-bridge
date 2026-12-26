import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {cpSync,existsSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {tmpdir} from "node:os";
import {join,resolve,basename} from "node:path";
import {fileURLToPath} from "node:url";
import net from "node:net";
import {once} from "node:events";
import {verifyControlBanner} from "./control-banner-scenarios.mjs";
import {verifySearchAndMovedTabs} from "./window-scope-scenarios.mjs";

import {verifyBoundaries,verifyRestart} from "./recovery-scenarios.mjs";
import {verifyHandoff} from "./handoff-scenarios.mjs";
import {verifyEnhancements} from "./enhanced-scenarios.mjs";
import {privatePipe,withPopup,verifySitePolicy} from "./extension-fixture.mjs";

const root=fileURLToPath(new URL("..",import.meta.url));
// This process and its disposable children exercise the default 35-tool release contract.
delete process.env.DSH_BRIDGE_PROFILE;
delete process.env.DSH_BRIDGE_FULL_STATUS;
const browserPath=process.argv.slice(2).find(arg=>!arg.startsWith("--")) || process.env.DSH_BROWSER_BINARY || [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
].find(existsSync);
assert.ok(browserPath && existsSync(browserPath),"Pass an already installed Chromium browser executable; this script never downloads one.");
const temporary=mkdtempSync(join(tmpdir(),"dsh-native-smoke-"));
const extensionPath=join(temporary,"extension"),profilePath=join(temporary,"profile");
const owner="native-smoke-"+randomUUID();
let bridge,browser,connection,debugSocket;
const delay=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
async function until(probe,label,timeout=10000) {
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline) {const result=await probe();if(result)return result;await delay(40);}
  throw new Error("Timed out: "+label);
}
async function availablePort() {
  const server=net.createServer();server.listen(0,"127.0.0.1");await once(server,"listening");
  const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;
}
// This CDP client is attached only to the disposable browser and extension worker, never user tabs.
async function connectDebugger(url) {
  const socket=new WebSocket(url);await once(socket,"open");
  const requests=new Map();let sequence=0;
  socket.addEventListener("message",event=>{
    const message=JSON.parse(String(event.data)),request=requests.get(message.id);
    if(!request)return;requests.delete(message.id);clearTimeout(request.timer);
    message.error?request.reject(new Error(message.error.message)):request.resolve(message.result);
  });
  return {socket,send:(method,params={},sessionId)=>new Promise((resolve,reject)=>{
    const id=++sequence,timer=setTimeout(()=>{requests.delete(id);reject(new Error("CDP timeout: "+method));},10000);
    requests.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));
  })};
}
acceptance: try {
  const port=await availablePort(),base="http://127.0.0.1:"+port;
  bridge=spawn(process.execPath,[join(root,"bridge","bridge.js")],{cwd:root,windowsHide:true,
    env:{...process.env,DSH_BRIDGE_PORT:String(port),DSH_BRIDGE_TOKEN:"",DSH_BRIDGE_TIMEOUT:"30000"},stdio:"ignore"});
  await until(async()=>{try{return (await fetch(base+"/api/status")).ok;}catch{return false;}},"isolated bridge");
  cpSync(join(root,"extension"),extensionPath,{recursive:true});
  // Default runs always use the production manifest unchanged.
  const manifest=JSON.parse(readFileSync(join(extensionPath,"manifest.json"),"utf8"));
  assert.ok(manifest.optional_permissions.includes("downloads") && !manifest.permissions.includes("downloads"));
  if(process.env.DSH_TEST_DOWNLOAD_RECORDS) {
    // Separate, disposable granted-permission fixture. No real permission toggle or user profile is touched.
    manifest.permissions.push("downloads");manifest.optional_permissions=[];
    writeFileSync(join(extensionPath,"manifest.json"),JSON.stringify(manifest));
    console.log("TEST VARIANT: downloads pre-granted solely inside the disposable fixture");
  }
  const workerPath=join(extensionPath,"background.js");
  // Set the isolated URL before worker startup; never connect this copy to the user's port 8765.
  writeFileSync(workerPath,readFileSync(workerPath,"utf8").replace('"ws://127.0.0.1:8765/ws"',JSON.stringify("ws://127.0.0.1:"+port+"/ws")));
  const common=["--headless=new","--no-first-run","--no-default-browser-check","--disable-gpu",
    "--disable-background-networking","--disable-sync","--user-data-dir="+profilePath];
  if(/chrome\.exe$/i.test(browserPath)) {
    // Branded Chrome no longer supports --load-extension. Access only our private child pipes.
    browser=spawn(browserPath,[...common,"--remote-debugging-pipe","--enable-unsafe-extension-debugging","about:blank"],
      {windowsHide:true,stdio:["ignore","ignore","ignore","pipe","pipe"]});
    connection=privatePipe(browser);
    await connection.send("Extensions.loadUnpacked",{path:extensionPath});
  } else {
    browser=spawn(browserPath,[...common,"--remote-debugging-port=0","--disable-extensions-except="+extensionPath,
      "--load-extension="+extensionPath,"about:blank"],{windowsHide:true,stdio:"ignore"});
    const endpoint=await until(()=>{
      const path=join(profilePath,"DevToolsActivePort");if(!existsSync(path))return false;
      const [port,pathSuffix]=readFileSync(path,"utf8").trim().split(/\r?\n/);
      return /^\d+$/.test(port) && pathSuffix?.startsWith("/devtools/browser/")?"ws://127.0.0.1:"+port+pathSuffix:false;
    },"disposable browser debugging endpoint");
    connection=await connectDebugger(endpoint);
  }
  debugSocket=connection.socket;
  // Branded Chromium builds can have several built-in background.js workers in a fresh profile.
  const {worker,sessionId}=await until(async()=>{
    const {targetInfos}=await connection.send("Target.getTargets");
    for(const target of targetInfos.filter(t=>t.type==="service_worker" && t.url.startsWith("chrome-extension://") && t.url.endsWith("/background.js"))) {
      const {sessionId}=await connection.send("Target.attachToTarget",{targetId:target.targetId,flatten:true});
      const probe=await connection.send("Runtime.evaluate",{expression:"chrome.runtime?.getManifest().name",returnByValue:true},sessionId);
      if(probe.result?.value===manifest.name)return {worker:target,sessionId};
      await connection.send("Target.detachFromTarget",{sessionId});
    }
  },"unpacked extension worker (some branded Chromium builds disable --load-extension)");
  await connection.send("Runtime.enable",{},sessionId);
  const workerEval=async expression=>{
    const result=await connection.send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true},sessionId);
    if(result.exceptionDetails)throw new Error(result.exceptionDetails.text+": "+JSON.stringify(result.exceptionDetails.exception));
    return result.result.value;
  };
  await until(()=>workerEval("typeof chrome !== 'undefined' && chrome.runtime?.getManifest().name === 'DSH Browser Bridge'"),"extension runtime initialized");
  // The terminal suite runs with no native observer or debugger pre-attached, in its own local profile.
  if(process.argv.includes("--terminal-only")){
    const {verifyTerminals}=await import("./terminal-scenarios.mjs");
    const popup=(fn,options)=>withPopup({connection,worker,until},fn,options);
    // V8 usedSize covers the disposable extension worker's isolate, not the entire browser process.
    const heapUsage=async()=>(await connection.send("Runtime.getHeapUsage",{},sessionId)).usedSize;
    await verifyTerminals({base,root,popup,workerEval,until,connection,temporary,heapUsage});
    break acceptance;
  }
  // Exercise the real popup's trusted click before any native-dialog fixture or direct storage change.
  const {targetId:popupTarget}=await connection.send("Target.createTarget",{url:worker.url.replace(/background\.js$/,"popup.html")});
  const {sessionId:popupSession}=await connection.send("Target.attachToTarget",{targetId:popupTarget,flatten:true});
  await connection.send("Runtime.enable",{},popupSession);
  const popupEval=async expression=>{
    const result=await connection.send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true},popupSession);
    if(result.exceptionDetails)throw new Error(result.exceptionDetails.text);
    return result.result.value;
  };
  await until(()=>popupEval("document.readyState === 'complete' && typeof document.getElementById('btn-dialogs')?.onclick === 'function'"),"real extension popup");
  const button=await popupEval("(() => { const button=document.getElementById('btn-dialogs'),bounds=button.getBoundingClientRect(); return {disabled:button.disabled,x:bounds.x+bounds.width/2,y:bounds.y+bounds.height/2,status:document.getElementById('dialog-status').textContent}; })()");
  assert.equal(button.disabled,false,button.status);
  await connection.send("Input.dispatchMouseEvent",{type:"mousePressed",x:button.x,y:button.y,button:"left",clickCount:1},popupSession);
  await connection.send("Input.dispatchMouseEvent",{type:"mouseReleased",x:button.x,y:button.y,button:"left",clickCount:1},popupSession);
  const activation=await until(()=>popupEval("(async () => { const config=await chrome.storage.local.get({dialogObservationEnabled:false}),status=document.getElementById('dialog-status').textContent; return config.dialogObservationEnabled || status.startsWith('启用失败') ? {enabled:config.dialogObservationEnabled,status} : false; })()"),"popup activation result");
  assert.equal(activation.enabled,true,activation.status);
  assert.deepEqual(await workerEval("chrome.runtime.getManifest().permissions"),manifest.permissions);
  assert.equal(await workerEval("chrome.permissions.contains({permissions:['debugger']})"),true);
  console.log("PASS real popup activation: trusted click, debugger permission present");
  await connection.send("Target.closeTarget",{targetId:popupTarget});
  await until(async()=>{const state=await (await fetch(base+"/api/status")).json();return state.connected;},"isolated extension connection");
  // Exercise all MCP registrations against the isolated loopback site. Its grants are temporary.
  if(process.argv.includes("--live-release")){
    const id=await workerEval("chrome.tabs.create({url:'"+base+"/test',active:true}).then(t=>t.id)");
    await until(()=>workerEval("chrome.tabs.get("+id+").then(t=>t.status==='complete')"),"permission fixture");
    await withPopup({connection,worker,until},({grant})=>grant(id,"standard",["observe","snapshot","input","capture","viewport","files","downloads","temporary"]));
    await workerEval("chrome.tabs.remove("+id+").then(()=>true)");
    const live=spawn(process.execPath,[join(root,"scripts","live-browser-smoke.mjs")],{cwd:root,windowsHide:true,stdio:"inherit",
      env:{...process.env,DSH_TEST_ISOLATED:"1",DSH_TEST_ARTIFACTS:join(temporary,"release"),DSH_BRIDGE_URL:base,DSH_BRIDGE_TOKEN:"",DSH_BRIDGE_AUTOSTART:"false"}});
    const [code,signal]=await once(live,"exit");assert.equal(code,0,"isolated live release acceptance failed: "+(signal || code));
  }
  const api=async(path,body,taskOwner=owner)=>{
    const response=await fetch(base+path,{method:body===undefined?"GET":"POST",headers:{"Content-Type":"application/json","X-DSH-Owner":taskOwner},
      body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(35000)});
    return {status:response.status,data:await response.json()};
  };
  // The task starts on an existing tab in A. Focus B as the user, without involving a real profile.
  const seed=await workerEval("chrome.tabs.query({active:true,lastFocusedWindow:true}).then(([t])=>({id:t.id,windowId:t.windowId}))");
  assert.equal((await api("/api/sessions",{action:"ensure",tabId:seed.id})).status,200);
  const other=await workerEval("chrome.windows.create({url:'about:blank',focused:true}).then(w=>({id:w.id,tabId:w.tabs[0].id}))");
  assert.notEqual(other.id,seed.windowId);
  await until(()=>workerEval("chrome.windows.getLastFocused().then(w=>w.id==="+other.id+")"),"user focus on window B");
  const opened=await api("/api/tabs",{url:base+"/test",active:true});assert.equal(opened.status,200,JSON.stringify(opened.data));
  assert.equal(opened.data.windowId,seed.windowId,"opening a tab must follow the task's first controlled window, not the foreground");
  // Reading the inventory/active tab is not a new selection; both stay in A while B has focus.
  assert.ok((await api("/api/tabs")).data.every(t=>t.windowId===seed.windowId),"bound task inventory exposed window B");
  assert.equal((await api("/api/tabs/active")).data.windowId,seed.windowId);
  const beforeB=await workerEval("chrome.tabs.query({windowId:"+other.id+"}).then(ts=>ts.map(t=>t.id))");
  for(const [path,body] of [["/api/tabs",{url:base+"/test",windowId:other.id}],
    ["/api/tabs/"+other.tabId+"/content"],["/api/tabs/"+other.tabId+"/screenshot"],
    ["/api/tabs/"+other.tabId+"/activate",{}],["/api/sessions",{action:"status",tabId:other.tabId}]]) {
    assert.equal((await api(path,body)).data.code,"WINDOW_SCOPE_MISMATCH",path);
  }
  assert.deepEqual(await workerEval("chrome.tabs.query({windowId:"+other.id+"}).then(ts=>ts.map(t=>t.id))"),beforeB);
  console.log("PASS real window affinity: defaults, scoped inventory, cross-window read/activate/screenshot/open refused");
  const tabId=opened.data.id;
  const ready=await api("/api/tabs/"+tabId+"/wait",{selector:"#blank-alert",timeout:5000});assert.equal(ready.status,200,JSON.stringify(ready.data));
  await verifySearchAndMovedTabs({base,api,workerEval,tabId,windowA:seed.windowId,windowB:other.id});
  const observed=await api("/api/tabs/"+tabId+"/dialog");assert.equal(observed.data.observation,"monitoring",JSON.stringify(observed.data));
  // Verify trusted banner interactions on the same isolated fixture before opening native modals.
  const popup=fn=>withPopup({connection,worker,until},fn);
  const env={popup,workerEval,api,until,tabId,base,other,seed,connection,temporary,worker,isChrome:/chrome\.exe$/i.test(browserPath)};
  await verifyEnhancements(env);
  await verifySitePolicy(env);
  if(!process.env.DSH_TEST_DOWNLOAD_RECORDS)await verifyBoundaries(env);
  await verifyControlBanner({...env,artifacts:join(temporary,"pictures")});
  for(const fixture of [
    {selector:"#blank-alert",type:"alert",accept:true,expected:"alert closed"},
    {selector:"#native-confirm",type:"confirm",accept:false,expected:"cancelled"},
    {selector:"#native-prompt",type:"prompt",accept:true,promptText:"isolated reply",expected:"reply: isolated reply"},
  ]) {
    const paused=api("/api/tabs/"+tabId+"/click",{selector:fixture.selector});
    const active=await until(async()=>{
      const state=await api("/api/sessions",{action:"status",tabId});return state.data.dialog?.active;
    },"real native "+fixture.type);
    assert.equal(active.type,fixture.type);if(fixture.type==="alert")assert.equal(active.blank,true);
    const read=await api("/api/tabs/"+tabId+"/content");assert.equal(read.data.code,"NATIVE_DIALOG_OPEN");
    const stale=await api("/api/tabs/"+tabId+"/dialoghandle",{dialogId:"old-dialog",accept:true});assert.equal(stale.data.code,"STALE_DIALOG");
    const recovery=await api("/api/tabs/"+tabId+"/dialoghandle",{dialogId:active.id,accept:fixture.accept,
      ...(fixture.promptText!==undefined?{promptText:fixture.promptText}:{})});
    assert.equal(recovery.status,200,JSON.stringify(recovery.data));assert.equal((await paused).status,200);
    const content=await api("/api/tabs/"+tabId+"/content");assert.ok(content.data.text.includes(fixture.expected));
    console.log("PASS real native "+fixture.type+": detected, stale ID refused, blocked DOM read refused, FIFO recovered explicitly");
  }
  // Beforeunload requires sticky user activation; generate it only inside our disposable fixture.
  const gesture=await workerEval("(async()=>{const results=await chrome.scripting.executeScript({target:{tabId:"+tabId+",frameIds:[0]},world:'MAIN',func:()=>{window.addEventListener('beforeunload',event=>{event.preventDefault();event.returnValue='';});const bounds=document.getElementById('btn').getBoundingClientRect();return {x:bounds.x+bounds.width/2,y:bounds.y+bounds.height/2};}});return results[0].result;})()");
  for(const type of ["mousePressed","mouseReleased"])await workerEval("chrome.debugger.sendCommand({tabId:"+tabId+"},'Input.dispatchMouseEvent',"+
    JSON.stringify({type,x:gesture.x,y:gesture.y,button:"left",clickCount:1})+").then(()=>true)");
  const destination=base+"/test?beforeunload=accepted";
  for(const accept of [false,true]) {
    const navigation=api("/api/tabs/"+tabId+"/navigate",{url:destination});
    const dialog=await until(async()=>{const state=await api("/api/sessions",{action:"status",tabId});return state.data.dialog?.active;},"real beforeunload");
    assert.equal(dialog.type,"beforeunload");
    assert.equal((await api("/api/tabs/"+tabId+"/dialoghandle",{dialogId:dialog.id,accept})).status,200);
    assert.equal((await navigation).status,200);
    await until(async()=>{
      const inventory=await api("/api/tabs"),tab=inventory.data.find(item=>item.id===tabId);
      return tab?.status==="complete" && tab.url===(accept?destination:base+"/test");
    },accept?"accepted navigation completion":"cancelled navigation remains on fixture");
  }
  assert.equal((await api("/api/tabs/"+tabId+"/wait",{selector:"#blank-alert",timeout:5000})).status,200);
  console.log("PASS real beforeunload: trusted fixture gesture, cancel preserves page, accept completes navigation");
  // Real modal stop must acknowledge while executeScript is suspended, and agents stay blocked.
  const stoppedClick=api("/api/tabs/"+tabId+"/click",{selector:"#blank-alert"});
  const stoppedDialog=await until(async()=>{const state=await api("/api/sessions",{action:"status",tabId});return state.data.dialog?.active;},"stop fixture dialog");
  await workerEval("revokeLocal("+tabId+",'user_stopped',true).then(()=>true)");
  const stopped=await api("/api/sessions",{action:"status",tabId});assert.equal(stopped.data.canWrite,false);assert.equal(stopped.data.pageBlocked,true);
  const forbidden=await api("/api/tabs/"+tabId+"/dialoghandle",{dialogId:stoppedDialog.id,accept:true});assert.equal(forbidden.data.code,"CONTROL_STOPPED");
  await workerEval("handleNativeDialog("+JSON.stringify({tabId,dialogId:stoppedDialog.id,accept:true})+",true)");
  const unknown=await stoppedClick;assert.equal(unknown.data.state,"unknown");
  await until(()=>workerEval("!tabControls.has("+tabId+") && ![...runningControls.values()].some(operation=>operation.tabId==="+tabId+")"),"actual suspended work drain");
  console.log("PASS real native stop: immediate acknowledgement, original task fenced, manual recovery does not replay SQL or commands");
  if(!process.env.DSH_TEST_DOWNLOAD_RECORDS){await verifyHandoff(env);await verifyRestart(env);}
  console.log(JSON.stringify({browser:basename(browserPath),bridgeVersion:JSON.parse(readFileSync(join(root,"package.json"),"utf8")).version,
    isolated:true,manifestVariant:process.env.DSH_TEST_DOWNLOAD_RECORDS?"download-grant":"default",
    recovery:process.env.DSH_TEST_DOWNLOAD_RECORDS?"not-run":env.isChrome?"worker":"extension",taskWindow:true,controlBanner:true,blankAlert:true,confirmCancel:true,promptReply:true,beforeUnload:true,stopWhileNativeModal:true},null,2));
} finally {
  // Only the debugger endpoint from our fresh profile is allowed to close this test browser.
  if(connection)await connection.send("Browser.close").catch(()=>{});
  debugSocket?.close();
  if(browser && browser.exitCode===null) {await Promise.race([once(browser,"exit"),delay(3000)]);if(browser.exitCode===null)browser.kill();}
  if(bridge && bridge.exitCode===null) {bridge.kill();await Promise.race([once(bridge,"exit"),delay(3000)]);}
  // Validate the resolved disposal target before any recursive filesystem cleanup on Windows.
  const resolved=resolve(temporary),parent=resolve(tmpdir());
  assert.equal(resolve(resolved,".."),parent);assert.ok(basename(resolved).startsWith("dsh-native-smoke-"));
  try {rmSync(resolved,{recursive:true,force:true,maxRetries:3,retryDelay:200});}catch {console.log("Test profile remains for inspection: "+resolved);}
}
