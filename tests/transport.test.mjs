import "./adapter-fixture.mjs";
import {test,before,after} from "node:test";
import assert from "node:assert/strict";
import {spawn,execFile} from "node:child_process";
import {promisify} from "node:util";
import {createRequire} from "node:module";
import net from "node:net";
import http from "node:http";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import {BridgeClient,manifest,resolveBridgeDir} from "../lib/runtime.js";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {apply} from "../lib/index.js";
const dir=resolveBridgeDir(process.env.DSH_BROWSER_BRIDGE_DIR);
assert.ok(dir,"Set DSH_BROWSER_BRIDGE_DIR");
const {WebSocket}=createRequire(dir+"/bridge.js")("ws");
let child,socket,base,port;
const calls=[],localControls=new Map(),running=new Map(),blocked=new Map();
// Native fixture can hold the actual bridge FIFO until an explicit dialog recovery arrives.
const nativeDialogs=new Map(),nativePaused=new Map();
const A="owner-A-000000000000",B="owner-B-000000000000";
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function attach() {
  const sock=new WebSocket(base.replace("http:","ws:")+"/ws");
  await once(sock,"open");
  sock.send(JSON.stringify({type:"hello",info:{version:manifest.version,protocolVersion:3,capabilities:["atomic-session-v1","native-dialog-v1","task-window-v1","handoff-v1"]},controls:[...localControls.values()],
    blocked:[...blocked].map(([tabId,owners])=>({tabId,owners:[...owners]}))}));
  sock.on("message",raw=>{
    const message=JSON.parse(raw);
    if(message.type==="ping"){sock.send(JSON.stringify({type:"pong",t:message.t}));return;}
    if(message.type==="control") {
      const l=message.lease;
      const snapshot=()=>({tab:l.tabId===404?null:{id:l.tabId,url:"https://fixture.test/",title:"Fixture",generation:"fixture-generation-"+l.tabId},
        control:localControls.get(l.tabId) || null,blocked:!!blocked.get(l.tabId)?.has(l.owner),running:running.has(l.tabId)?1:0,
        dialog:{observation:"monitoring",known:true,active:nativeDialogs.get(l.tabId) || null}});
      // Browser-generated prose must not be shortened to the first capital letter.
      if(message.action==="inspect" && l.tabId===751){
        sock.send(JSON.stringify({type:"controlAck",id:message.id,ok:false,error:"No tab with id: 751"}));return;
      }
      if(message.action==="inspect") {
        sock.send(JSON.stringify({type:"controlAck",id:message.id,ok:true,snapshot:snapshot()}));return;
      }
      if(message.action==="grant" && l.tabId===740){
        sock.send(JSON.stringify({type:"controlAck",id:message.id,ok:false,error:"CONTROL_STOPPED: stopped after tab creation"}));return;
      }
      if(message.action==="revoke") {
        const existing=localControls.get(l.tabId);if(existing)existing.state="stopping";
        const drained=!running.has(l.tabId);
        if(drained)localControls.delete(l.tabId);
        sock.send(JSON.stringify({type:"controlAck",id:message.id,ok:true,drained}));return;
      }
      if(blocked.get(l.tabId)?.has(l.owner)) {sock.send(JSON.stringify({type:"controlAck",id:message.id,ok:false,error:"CONTROL_STOPPED"}));return;}
      const existing=localControls.get(l.tabId);
      if(message.action==="renew" && (!existing || existing.expiresAt<=Date.now())) {
        sock.send(JSON.stringify({type:"controlAck",id:message.id,ok:false,error:"CONTROL_REVOKED"}));return;
      }
      if(existing && existing.id!==l.id){sock.send(JSON.stringify({type:"controlAck",id:message.id,ok:false,error:"TAB_OCCUPIED"}));return;}
      localControls.set(l.tabId,{...l,state:"active"});
      if(message.action==="grant" && l.tabId===84){
        // Deliberately delay an admitted claim so finish can arrive before the grant ACK.
        setTimeout(()=>sock.send(JSON.stringify({type:"controlAck",id:message.id,ok:true,drained:false,snapshot:snapshot()})),170);
        return;
      }
      sock.send(JSON.stringify({type:"controlAck",id:message.id,ok:true,drained:false,snapshot:snapshot()}));return;
    }
    if(message.type!=="command")return;
    const c=message.command;calls.push(c);
    if(c.selector==="#lost-document" || c.selector==="#plain-failure" || c.selector==="#coded-error"){
      const error=c.selector==="#lost-document"?"No document with id old in tab with id 752":
        c.selector==="#coded-error"?"SAMPLE_42: specific reason":"Failed to inject the script";
      sock.send(JSON.stringify({type:"response",id:message.id,ok:false,error}));return;
    }
    if(c.action==="finish"){
      const pages=c.targets.map(t=>({tabId:t.tabId,disposition:"kept",reason:"preserve_default",released:true}));
      sock.send(JSON.stringify({type:"response",id:message.id,ok:true,data:{pages,closed:0,state:"finished"}}));return;
    }
    if(c.action==="open" && c.url==="https://fixture.test/stopped-open"){
      sock.send(JSON.stringify({type:"response",id:message.id,ok:false,error:"CONTROL_REVOKED: 已创建标签 9 后撤销"}));return;
    }
    if(c.action==="dialog") {
      sock.send(JSON.stringify({type:"response",id:message.id,ok:true,data:{observation:"monitoring",known:true,active:nativeDialogs.get(c.tabId) || null}}));return;
    }
    if(c.action==="dialoghandle") {
      if(nativeDialogs.get(c.tabId)?.id!==c.dialogId) {
        sock.send(JSON.stringify({type:"response",id:message.id,ok:false,error:"STALE_DIALOG: replacement dialog"}));return;
      }
      nativeDialogs.delete(c.tabId);
      sock.send(JSON.stringify({type:"response",id:message.id,ok:true,data:{handled:true,dialogId:c.dialogId}}));
      const resume=nativePaused.get(c.tabId);nativePaused.delete(c.tabId);resume?.();return;
    }
    if(nativeDialogs.has(c.tabId) && c.action==="readPage") {
      sock.send(JSON.stringify({type:"response",id:message.id,ok:false,error:"NATIVE_DIALOG_OPEN: alert with blank body"}));return;
    }
    if(c.tabId!==undefined){
      const l=localControls.get(c.tabId);assert.equal(l?.id,message.leaseId);assert.equal(l?.owner,message.owner);
      running.set(c.tabId,message.leaseId);
    }
    if(c.selector==="#native-modal") {
      nativeDialogs.set(c.tabId,{id:"native-dialog-"+c.tabId,type:"alert",message:"",blank:true});
      nativePaused.set(c.tabId,()=>{running.delete(c.tabId);sock.send(JSON.stringify({type:"response",id:message.id,ok:true,data:{clicked:true}}));});
      return;
    }
    let data={ok:true};
    // A synthetic extension acknowledges only text in this transport test. Any later Enter is a failure.
    if(c.action==="terminal" && c.operation==="prefill")
      data={dispatched:true,submitted:false,approvalId:"mock-a",deliveryId:"mock-d",expiresAt:Date.now()+4000};
    if(c.action==="listTabs")data=[{id:1,title:"Fixture",url:"https://fixture.test/",active:false}];
    if(c.action==="open")data={id:c.url==="https://fixture.test/post-open-stop"?740:99,url:c.url,active:c.active};
    if(c.action==="click")data={clicked:true};
    if(c.action==="wait")data={found:c.selector!=="#missing"};
    if(c.action==="type")data={typed:true,verified:true,length:c.text?.length};
    if(c.action==="extract")data={items:[{tag:"A",text:"Result",href:"https://example.com/"}],totalCount:1,returnedCount:1};
    // Data for the three public adapters. The loopback bridge must never forward formatting hints.
    if(c.selector==="#format"){
      if(c.action==="extract")data={items:Array.from({length:12},(_,i)=>({tag:"TD",text:"记录"+i,visible:true,checked:false})),
        returnedCount:12,totalCount:15,nextOffset:12,truncated:true};
      if(c.action==="readPage")data={text:"正文😀",title:"Fixture",url:"https://fixture.test/",documentId:"doc-"+c.tabId,
        totalChars:4,offset:0,nextOffset:null,truncated:false};
    }
    if(c.action==="evaluate")data={ok:true,json:"42"};
    if(c.action==="close"){sock.send(JSON.stringify({type:"tabClosed",tabId:c.tabId}));data={closed:c.tabId};}
    if(c.action==="screenshot")data={dataUrl:"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII="};
    setTimeout(()=>{
      running.delete(c.tabId);
      if(sock.readyState===1)sock.send(JSON.stringify({type:"response",id:message.id,ok:true,data}));
      const l=localControls.get(c.tabId);
      if(l?.state==="stopping") {
        localControls.delete(c.tabId);
        if(socket.readyState===1)socket.send(JSON.stringify({type:"controlDrained",tabId:c.tabId,leaseId:l.id}));
      }
    },c.selector==="#hold"?250:0);
  });
  await pause(10);return sock;
}
before(async()=>{
  const temp=net.createServer();temp.listen(0,"127.0.0.1");await once(temp,"listening");port=temp.address().port;await new Promise(r=>temp.close(r));
  base="http://127.0.0.1:"+port;
  child=spawn(process.execPath,["bridge.js"],{cwd:dir,windowsHide:true,env:{...process.env,DSH_BRIDGE_PORT:String(port),DSH_BRIDGE_TOKEN:"",DSH_BRIDGE_WAIT:"300",DSH_BRIDGE_TIMEOUT:"500"},stdio:"pipe"});
  child.stdout.resume();child.stderr.resume();
  for(let i=0;i<50;i++){try{if((await fetch(base+"/api/status")).ok)break;}catch{}await pause(30);}
  socket=await attach();
});
after(async()=>{socket?.close();if(child){child.kill();await once(child,"exit");}});
async function api(path,body,headers={},method=body===undefined?"GET":"POST",signal) {
  const res=await fetch(base+path,{method,headers:{"Content-Type":"application/json","X-DSH-Owner":A,...headers},body:body===undefined?undefined:JSON.stringify(body),signal});
  return {status:res.status,data:await res.json()};
}
test("legacy peers refuse observations and marked batch steps before taking control",async()=>{
  const client=new BridgeClient({url:base,autoStart:false});
  try {
    await assert.rejects(client.run("browser_observe",{tabId:902,operation:"start",agentId:"mixed"}),/UPGRADE_REQUIRED/);
    const result=await api("/api/tabs/902/batch",{steps:[{action:"click",selector:"#run",observationId:"stale"}]});
    assert.equal(result.data.code,"UPGRADE_REQUIRED");assert.equal(localControls.has(902),false);
    const click=await api("/api/tabs/902/click",{selector:"#run"});
    const status=await api("/api/requests/"+click.data.requestId);
    assert.equal(status.data.timing.stage,"extension");assert.ok(status.data.timing.elapsedMs>=0);
  }finally{client.close();}
});

test("raw requests cannot bypass mandatory ownership",async()=>{
  const r=await api("/api/tabs/10/click",{selector:"#no"},{"X-DSH-Owner":""});
  assert.equal(r.status,409);assert.equal(r.data.code,"AGENT_ID_REQUIRED");assert.equal(calls.some(c=>c.tabId===10),false);
});
test("stopped provisional open is unknown, inspectable by request id and never replayed",async()=>{
  const body={url:"https://fixture.test/stopped-open"},headers={"X-DSH-Request-Id":"stopped-open"};
  const opened=await api("/api/tabs",body,headers);assert.equal(opened.data.code,"CONTROL_REVOKED");
  assert.equal(opened.data.state,"unknown");assert.equal(opened.data.recovery.automaticRetryAllowed,false);
  assert.equal((await api("/api/requests/stopped-open")).data.state,"unknown");
  await api("/api/tabs",body,headers);assert.equal(calls.filter(c=>c.action==="open" && c.url===body.url).length,1);
});
test("an acknowledged tab creation followed by a refused lease must report the tab and forbid replay",async()=>{
  const body={url:"https://fixture.test/post-open-stop"},headers={"X-DSH-Request-Id":"post-open-stop"};
  const opened=await api("/api/tabs",body,headers);
  assert.equal(opened.data.code,"CONTROL_STOPPED");assert.equal(opened.data.state,"unknown");assert.match(opened.data.error,/740/);
  assert.equal((await api("/api/requests/post-open-stop")).data.recovery.automaticRetryAllowed,false);
  await api("/api/tabs",body,headers);assert.equal(calls.filter(c=>c.action==="open" && c.url===body.url).length,1);
});
test("competing owner fails immediately during a busy queue and cannot execute after release",async()=>{
  const first=api("/api/tabs/11/click",{selector:"#hold"});
  await pause(30);const start=Date.now();
  const other=await api("/api/tabs/11/click",{selector:"#other"},{"X-DSH-Owner":B});
  assert.equal(other.status,409);assert.equal(other.data.code,"TAB_OCCUPIED");assert.ok(Date.now()-start<180);
  await first;assert.equal(calls.some(c=>c.selector==="#other"),false);
});
test("duplicate request is not replayed; request id and status are owner bound",async()=>{
  const head={"X-DSH-Request-Id":"dedupe"};
  const first=await api("/api/tabs/12/click",{selector:"#once"},head);
  const second=await api("/api/tabs/12/click",{selector:"#once"},head);
  assert.equal(first.status,200);assert.deepEqual(first.data,second.data);
  assert.equal(calls.filter(c=>c.selector==="#once").length,1);
  assert.equal((await api("/api/tabs/12/click",{selector:"#different"},head)).status,409);
  assert.equal((await api("/api/requests/dedupe",undefined,{"X-DSH-Owner":B})).status,403);
});
// Reformatting an already acknowledged batch must not change its deduplication key or replay a click.
test("switching compact mode reuses the original batch receipt and dispatches each step once",async()=>{
  const client=new BridgeClient({url:base,autoStart:false});
  const args={tabId:923,requestId:"batch-format",agentId:"batch-format",
    steps:[{action:"click",selector:"#once-formatted"},{action:"extract",selector:"#format"}]};
  try{
    const packed=await client.run("browser_batch",{...args,compact:true});
    assert.equal(JSON.parse(packed.content).steps[1].result.table.rows.length,12);
    const normal=await client.run("browser_batch",args);
    assert.equal(JSON.parse(normal.content).steps[1].result.items.length,12);
    assert.deepEqual(normal.data,packed.data);
    assert.deepEqual(calls.filter(c=>c.tabId===923).map(c=>c.action),["click","extract"]);
    const receipt=await client.run("browser_request_status",{requestId:args.requestId,agentId:args.agentId});
    assert.equal(receipt.data.state,"succeeded");
  }finally{await client.releaseControls();client.close();}
});
test("cancelled and expired queued clicks never reach extension",async()=>{
  const blocker=api("/api/tabs/13/click",{selector:"#hold"});await pause(25);
  const abort=new AbortController();
  const cancelled=api("/api/tabs/13/click",{selector:"#cancelled"},{"X-DSH-Request-Id":"cancelled"},"POST",abort.signal).catch(()=>{});
  const expired=api("/api/tabs/13/click",{selector:"#expired"},{"X-DSH-Deadline":String(Date.now()+30)});
  await pause(30);abort.abort();await cancelled;await blocker;
  assert.notEqual((await expired).status,200);assert.equal(calls.some(c=>["#expired","#cancelled"].includes(c.selector)),false);
});
test("manual stop cancels queued work, blocks old owner, and waits for in-flight drain",async()=>{
  const first=api("/api/tabs/14/click",{selector:"#hold"});await pause(25);
  const queued=api("/api/tabs/14/click",{selector:"#after-stop"});await pause(20);
  const l=localControls.get(14);blocked.set(14,new Set([A]));l.state="stopping";
  socket.send(JSON.stringify({type:"userStop",tabId:14,leaseId:l.id}));
  await pause(20);
  assert.equal((await api("/api/tabs/14/click",{selector:"#B"},{"X-DSH-Owner":B})).status,409);
  assert.notEqual((await first).status,200);assert.notEqual((await queued).status,200);
  await pause(280);
  assert.equal(calls.some(c=>c.selector==="#after-stop"),false);
  assert.equal((await api("/api/tabs/14/click",{selector:"#A-again"})).data.code,"CONTROL_STOPPED");
  assert.equal((await api("/api/tabs/14/click",{selector:"#B"},{"X-DSH-Owner":B})).status,200);
});
test("eval uses write queue; batch stops at failed condition",async()=>{
  const first=api("/api/tabs/15/click",{selector:"#hold"});await pause(20);
  const second=api("/api/tabs/15/evaluate",{expression:"42"});
  await pause(30);assert.equal(calls.some(c=>c.tabId===15&&c.action==="evaluate"),false);
  await Promise.all([first,second]);
  const r=await api("/api/tabs/15/batch",{steps:[{action:"type",selector:"#box",text:"x"},{action:"wait",selector:"#missing"},{action:"click",selector:"#never"}]});
  assert.equal(r.status,422);assert.equal(r.data.failedStep,1);assert.equal(calls.some(c=>c.selector==="#never"),false);
});
test("connection replacement quarantines dispatched write until the old operation settles",async()=>{
  const request=api("/api/tabs/16/click",{selector:"#hold"},{"X-DSH-Request-Id":"lost"});
  await pause(30);const old=socket;socket=await attach();old.close();
  const response=await request;assert.equal(response.status,503);assert.equal(response.data.state,"unknown");
  assert.equal((await api("/api/tabs/16/click",{selector:"#early"},{"X-DSH-Owner":B})).status,409);
  await pause(300);assert.equal((await api("/api/tabs/16/click",{selector:"#recovered"},{"X-DSH-Owner":B})).status,200);
});
test("MCP enforces task identity even when two agents share one connection",async()=>{
  const client=new Client({name:"bridge-test",version:"1"});
  const transport=new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL("../examples/mcp-server.mjs",import.meta.url))],
    env:{...process.env,DSH_BRIDGE_URL:base,DSH_BRIDGE_AUTOSTART:"false",DSH_AGENT_ID:""},stderr:"pipe"});
  try {
    await client.connect(transport);const list=await client.listTools();assert.equal(list.tools.length,manifest.tools.length);
    for(const spec of manifest.tools)assert.deepEqual(Object.keys(list.tools.find(t=>t.name===spec.name).inputSchema.properties).sort(),Object.keys(spec.inputSchema.properties).sort());
    const missing=await client.callTool({name:"browser_click",arguments:{tabId:17,selector:"#button"}});
    assert.equal(missing.isError,true);assert.match(missing.content[0].text,/AGENT_ID_REQUIRED/);
    const a=await client.callTool({name:"browser_click",arguments:{tabId:17,selector:"#button",agentId:"task-A"}});
    assert.notEqual(a.isError,true);
    const status=await client.callTool({name:"browser_session_status",arguments:{tabId:17,agentId:"task-A"}});
    const observed=JSON.parse(status.content[0].text);
    assert.equal(observed.canWrite,true);assert.equal(observed.versions.adapter,manifest.version);
    const ensured=await client.callTool({name:"browser_ensure_session",arguments:{tabId:17,agentId:"task-A"}});
    assert.equal(JSON.parse(ensured.content[0].text).sessionId,observed.sessionId);
    const b=await client.callTool({name:"browser_click",arguments:{tabId:17,selector:"#button",agentId:"task-B"}});
    assert.equal(b.isError,true);assert.match(b.content[0].text,/TAB_OCCUPIED/);
    const shot=await client.callTool({name:"browser_screenshot",arguments:{tabId:17,agentId:"task-A"}});
    assert.equal(shot.content[0].type,"image");
    const waited=await client.callTool({name:"browser_wait",arguments:{tabId:17,agentId:"task-A",selector:"#missing",timeout:1}});
    assert.equal(waited.isError,true);assert.match(waited.content[0].text,/WAIT_TIMEOUT/);
  }finally{await client.close();}
});
test("DSH, MCP and standalone CLI round-trip compact tables and cursors through the actual bridge",async()=>{
  const registered=new Map(),dispose=[],agent={};
  const client=new Client({name:"wire-formats",version:"1"});
  const env={...process.env,DSH_BRIDGE_URL:base,DSH_BRIDGE_AUTOSTART:"false",DSH_BRIDGE_TOKEN:"",DSH_BRIDGE_PROFILE:"all"};
  const entry=file=>fileURLToPath(new URL("../examples/"+file,import.meta.url));
  const transport=new StdioClientTransport({command:process.execPath,args:[entry("mcp-server.mjs")],env,stderr:"pipe"});
  const dsh=async (name,args)=>(await registered.get(name).execute(args,{agent})).content;
  const mcp=async (name,args)=>{
    const result=await client.callTool({name,arguments:{agentId:"mcp-format",...args}});
    assert.notEqual(result.isError,true,result.content[0].text);return result.content[0].text;
  };
  // Each CLI invocation is a new process. Remove just the newline added by console.log.
  const cli=async(name,args)=>{
    const {stdout}=await promisify(execFile)(process.execPath,[entry("cli.mjs"),"call",name,JSON.stringify({agentId:"cli-format",...args})],
      {windowsHide:true,env,timeout:12000});
    return stdout.replace(/\r?\n$/,"");
  };
  try{
    await client.connect(transport);
    apply({tools:{register:t=>registered.set(t.name,t)},on:(_name,fn)=>dispose.push(fn)},
      {profile:"all",port,autoStart:false,requestTimeoutMs:10000});
    for(const [tabId,run] of [[920,dsh],[921,mcp],[922,cli]]){
      const params={tabId,selector:"#format"};
      const first=await run("browser_read",{...params,delta:true});
      const [head,text]=first.split("\n");assert.equal(text,"正文😀");
      const {change,cursor}=JSON.parse(head);assert.equal(change,"snapshot");assert.ok(cursor);
      const second=await run("browser_read",{...params,cursor});
      assert.equal(second.endsWith("\n"),true);assert.equal(JSON.parse(second).change,"unchanged");
      const {table,nextOffset}=JSON.parse(await run("browser_extract",{...params,compact:true}));
      assert.equal(nextOffset,12);assert.equal(table.common.checked,false);
      assert.deepEqual(table.columns,["text"]);assert.deepEqual(table.rows.at(-1),["记录11"]);
      const seen=calls.filter(c=>c.tabId===tabId && c.selector==="#format");
      assert.deepEqual(seen.map(c=>c.action),["readPage","readPage","extract"]);
      assert.ok(seen.every(c=>!("compact" in c || "delta" in c || "cursor" in c)));
      const status=JSON.parse(await run("browser_session_status",{tabId,full:true}));
      assert.equal(status.canRead,true);assert.ok(status.instanceId);
      await run("browser_session",{action:"release",sessionId:status.sessionId});
    }
  }finally{
    for(const fn of dispose)await fn();
    await client.close();
  }
});
test("DSH agent context isolates tasks despite conflicting caller-provided labels",async()=>{
  const registered=[],dispose=[];
  apply({tools:{register:t=>registered.push(t)},on:(_name,fn)=>dispose.push(fn)},{port,autoStart:false,requestTimeoutMs:60000});
  const a={},b={};
  try {
    const click=registered.find(t=>t.name==="browser_click");
    await click.execute({tabId:18,selector:"#button",agentId:"same-label"},{agent:a});
    await assert.rejects(click.execute({tabId:18,selector:"#button",agentId:"same-label"},{agent:b}),/TAB_OCCUPIED/);
    await click.execute({tabId:18,selector:"#button"},{agent:a});
  }finally{for(const fn of dispose)await fn();}
});
test("automatic claim holds between calls and explicit release lets another task acquire",async()=>{
  const client=new BridgeClient({url:base,autoStart:false});
  try{
    await client.run("browser_click",{tabId:19,selector:"#button",agentId:"A"});
    await assert.rejects(client.run("browser_extract",{tabId:19,selector:"title",agentId:"B"}),/TAB_OCCUPIED/);
    const identity=client.identity("A");const l=client.claims.get(identity.owner+":19");
    await client.run("browser_session",{action:"release",sessionId:l.sessionId,agentId:"A"});
    await pause(30);
    await client.run("browser_extract",{tabId:19,selector:"title",agentId:"B"});
  }finally{await client.releaseControls();client.close();}
});
test("tabClosed notification does not cancel the close request that caused it",async()=>{
  const result=await api("/api/tabs/20",{},{},"DELETE");
  assert.equal(result.status,200);assert.equal(result.data.closed,20);
});

test("session status is a verified read; ensure atomically acquires, renews and rejects competitors",async()=>{
  const unused=await api("/api/sessions",{action:"status",tabId:30});
  assert.equal(unused.data.verified,true);assert.equal(unused.data.canWrite,false);
  assert.equal(unused.data.reacquireAllowed,true);assert.equal(localControls.has(30),false);
  const first=await api("/api/sessions",{action:"ensure",tabId:30});
  assert.equal(first.data.canWrite,true);assert.equal(first.data.currentOwner.isCurrentTask,true);
  assert.equal(first.data.tabGeneration,"fixture-generation-30");assert.ok(first.data.remainingLeaseMs>59000);
  assert.equal(JSON.stringify(first.data).includes(A),false);
  const expiry=localControls.get(30).expiresAt;
  const status=await api("/api/sessions",{action:"status",tabId:30,sessionId:first.data.sessionId});
  assert.equal(status.data.canRead,true);assert.equal(localControls.get(30).expiresAt,expiry);
  const stale=await api("/api/sessions",{action:"status",tabId:30,sessionId:"stale"});
  assert.equal(stale.data.canWrite,false);assert.equal(stale.data.reason,"SESSION_EXPIRED");
  const competitor=await api("/api/sessions",{action:"ensure",tabId:30},{"X-DSH-Owner":B});
  assert.equal(competitor.status,409);assert.equal(competitor.data.code,"TAB_OCCUPIED");
  assert.equal(competitor.data.session.currentOwner.isCurrentTask,false);
  assert.equal(competitor.data.recovery.action,"wait_for_owner");
  assert.equal(competitor.data.session.verified,true);
  assert.equal(competitor.data.session.tabGeneration,"fixture-generation-30");
  const renewed=await api("/api/sessions",{action:"ensure",tabId:30});
  assert.equal(renewed.data.sessionId,first.data.sessionId);
  const missing=await api("/api/sessions",{action:"status",tabId:404});
  assert.equal(missing.data.reason,"TAB_NOT_FOUND");assert.equal(missing.data.canWrite,false);
});

test("stale client cache recovers a drained lease before clicking exactly once",async()=>{
  const client=new BridgeClient({url:base,autoStart:false});
  try {
    const first=await client.run("browser_ensure_session",{tabId:31,agentId:"resume"});
    localControls.delete(31); // Browser expired first; bridge still believes its lease is active.
    const stale=await client.run("browser_session_status",{tabId:31,agentId:"resume"});
    assert.equal(stale.data.connected,true);assert.equal(stale.data.canWrite,false);
    await client.run("browser_click",{tabId:31,agentId:"resume",selector:"#resume-once"});
    assert.notEqual(localControls.get(31).id,first.data.sessionId);
    assert.equal(calls.filter(c=>c.selector==="#resume-once").length,1);
    await assert.rejects(client.run("browser_click",{tabId:31,agentId:"resume",sessionId:first.data.sessionId,selector:"#stale-never"}),/SESSION_EXPIRED/);
    assert.equal(calls.some(c=>c.selector==="#stale-never"),false);
  }finally{await client.releaseControls();client.close();}
});

test("ensure never bypasses user stop or an unresolved operation",async()=>{
  const first=api("/api/tabs/32/click",{selector:"#hold"});await pause(30);
  const l=localControls.get(32);l.state="stopping";blocked.set(32,new Set([A]));
  socket.send(JSON.stringify({type:"userStop",tabId:32,leaseId:l.id}));await pause(20);
  const other=await api("/api/sessions",{action:"ensure",tabId:32},{"X-DSH-Owner":B});
  assert.equal(other.status,409);assert.equal(other.data.session.canWrite,false);
  const result=await first;
  assert.equal(result.data.state,"unknown");assert.equal(result.data.recovery.action,"inspect_request_and_page");
  assert.equal(result.data.recovery.automaticRetryAllowed,false);
  await pause(280);
  const stopped=await api("/api/sessions",{action:"ensure",tabId:32});
  assert.equal(stopped.data.code,"CONTROL_STOPPED");assert.equal(stopped.data.recovery.action,"user_allow_control");
});

test("an old live bridge is diagnosed and receives no page commands",async()=>{
  const received=[];
  const legacy=http.createServer((req,res)=>{
    received.push(req.url);req.resume();res.setHeader("Content-Type","application/json");
    if(req.url==="/api/status")return res.end(JSON.stringify({ok:true,connected:true,version:"1.3.0",protocolVersion:3,extension:{version:"1.2.0",protocolVersion:3}}));
    res.statusCode=400;res.end(JSON.stringify({code:"INVALID_ARGUMENT",error:"未知控制会话操作"}));
  });
  legacy.listen(0,"127.0.0.1");await once(legacy,"listening");
  const client=new BridgeClient({url:"http://127.0.0.1:"+legacy.address().port,autoStart:false});
  try {
    const status=await client.run("browser_session_status",{tabId:1,agentId:"upgrade"});
    assert.equal(status.data.canWrite,false);assert.equal(status.data.reason,"UPGRADE_REQUIRED");
    assert.equal(status.data.versions.bridge,"1.3.0");assert.equal(status.data.versions.adapter,manifest.version);
    await assert.rejects(client.run("browser_click",{tabId:1,agentId:"upgrade",selector:"#never"}),/UPGRADE_REQUIRED/);
    // Native feature probing must not grant or mutate a page on a legacy live service.
    await assert.rejects(client.run("browser_dialog",{tabId:1,agentId:"upgrade"}),/UPGRADE_REQUIRED/);
    await assert.rejects(client.run("browser_handle_dialog",{tabId:1,agentId:"upgrade",dialogId:"old-dialog",accept:true}),/UPGRADE_REQUIRED/);
    assert.equal(received.some(path=>path.includes("/api/tabs/")),false);
  }finally{client.close();await new Promise(resolve=>legacy.close(resolve));}
});

// Recovery must unblock, not queue behind, the paused action; normal writes remain FIFO.
test("native recovery bypasses a modal-blocked FIFO without bypassing ownership or replaying writes",async()=>{
  const first=api("/api/tabs/81/click",{selector:"#native-modal"});
  for(let attempt=0;attempt<40 && !nativeDialogs.has(81);attempt++)await pause(5);
  assert.ok(nativeDialogs.has(81));
  const state=await api("/api/sessions",{action:"status",tabId:81});
  assert.equal(state.data.pageBlocked,true);assert.equal(state.data.dialog.active.blank,true);
  assert.equal(state.data.recovery.tool,"browser_handle_dialog");
  const observed=await api("/api/tabs/81/dialog");assert.equal(observed.data.active.id,"native-dialog-81");
  const blockedRead=await api("/api/tabs/81/content");
  assert.equal(blockedRead.data.code,"NATIVE_DIALOG_OPEN");assert.equal(blockedRead.data.session.pageBlocked,true);
  const other=await api("/api/tabs/81/dialoghandle",{dialogId:"native-dialog-81",accept:true},{"X-DSH-Owner":B});
  assert.equal(other.data.code,"TAB_OCCUPIED");
  const competitor=await api("/api/sessions",{action:"status",tabId:81},{"X-DSH-Owner":B});
  assert.equal(competitor.data.dialog.active.message,undefined);
  const stale=await api("/api/tabs/81/dialoghandle",{dialogId:"old-dialog",accept:true});
  assert.equal(stale.data.code,"STALE_DIALOG");assert.ok(nativeDialogs.has(81));
  const queued=api("/api/tabs/81/click",{selector:"#after-native"});await pause(10);
  assert.equal(calls.some(command=>command.selector==="#after-native"),false);
  const recovered=await api("/api/tabs/81/dialoghandle",{dialogId:"native-dialog-81",accept:true});
  assert.equal(recovered.status,200);assert.equal((await first).status,200);assert.equal((await queued).status,200);
  assert.equal(calls.filter(command=>command.selector==="#native-modal").length,1);
  assert.equal(calls.filter(command=>command.selector==="#after-native").length,1);
});

// A cancelled queue entry must finish while a real modal is still holding the FIFO head.
test("queued cancellation is acknowledged and removed before a native FIFO head resumes",async()=>{
  const paused=api("/api/tabs/82/click",{selector:"#native-modal"});
  for(let attempt=0;attempt<40 && !nativeDialogs.has(82);attempt++)await pause(5);
  assert.ok(nativeDialogs.has(82));
  const queued=api("/api/tabs/83/click",{selector:"#cancel-before-native-resume"},
    {"X-DSH-Request-Id":"cancel-before-native-resume","X-DSH-Deadline":String(Date.now()+50)});
  try {
    const outcome=await Promise.race([queued,pause(150).then(()=>({status:"blocked_by_fifo"}))]);
    assert.equal(outcome.status,499);
    const record=await api("/api/requests/cancel-before-native-resume");
    assert.equal(record.data.state,"cancelled");
    assert.equal((await api("/api/status")).data.queuedWrites,1);
    assert.equal(calls.some(command=>command.selector==="#cancel-before-native-resume"),false);
  }finally {
    await api("/api/tabs/82/dialoghandle",{dialogId:"native-dialog-82",accept:true});
    await Promise.all([paused,queued]);
  }
});

test("finish waits for claims already in progress and cannot abandon them after reporting completion",async()=>{
  const client=new BridgeClient({url:base,autoStart:false}),agentId="concurrent-grant";
  try {
    const acquire=client.run("browser_ensure_session",{tabId:84,agentId});
    for(let i=0;i<100 && !localControls.has(84);i++)await pause(5);
    assert.ok(localControls.has(84));
    const finish=client.run("browser_session",{agentId,action:"finish"});
    const [,result]=await Promise.all([acquire,finish]);
    assert.deepEqual(result.data.pages.map(p=>p.tabId),[84]);
    await pause(20);assert.equal(localControls.has(84),false);
  }finally{await client.releaseControls();client.close();}
});
test("an old finish receipt cannot remove a replacement lease from the adapter's renewal list",async()=>{
  const client=new BridgeClient({url:base,autoStart:false}),agentId="finish-receipt";
  const key=client.identity(agentId).owner+":85",finish={action:"finish",agentId,requestId:"receipt-85"};
  try{
    await client.run("browser_ensure_session",{tabId:85,agentId});
    const first=await client.run("browser_session",finish);
    assert.equal(client.claims.has(key),false);
    const next=await client.run("browser_ensure_session",{tabId:85,agentId});
    const replay=await client.run("browser_session",finish);
    assert.deepEqual(replay.data,first.data);
    assert.equal(client.claims.get(key)?.sessionId,next.data.sessionId);
    assert.equal(localControls.get(85)?.id,next.data.sessionId);
  }finally{await client.releaseControls();client.close();}
});

// Exercise real WebSocket response and control ACK handling, including HTTP error serialization.
for(const [selector,expected] of [["#lost-document","STALE_DOCUMENT"],["#plain-failure","EXTENSION_ERROR"],["#coded-error","SAMPLE_42"]])
test("extension error codes preserve complete identifiers: "+selector,async()=>{
  const r=await api("/api/tabs/752/wait",{selector,timeout:120});
  assert.equal(r.data.code,expected);
});
// A lost write receipt may correspond to an action that already happened. Querying it cannot repeat the click.
test("a write to a lost document stays unknown and never replays the command",async()=>{
  const path="/api/tabs/753/click",body={selector:"#lost-document"},headers={"X-DSH-Request-Id":"stale-write-receipt"};
  const count=()=>calls.filter(c=>c.tabId===753&&c.action==="click").length;
  const result=await api(path,body,headers);
  assert.equal(result.data.code,"STALE_DOCUMENT");assert.equal(result.data.state,"unknown");
  assert.equal((await api("/api/requests/stale-write-receipt")).data.state,"unknown");
  await api(path,body,headers);assert.equal(count(),1);
});
test("control acknowledgment errors never return a single initial",async()=>{
  const r=await api("/api/sessions",{action:"status",tabId:751});
  assert.equal(r.data.code,"CONTROL_SYNC_FAILED");
});

test("quick review releases the queue and never sends Enter after cancellation or disconnect",async()=>{
  socket.send(JSON.stringify({type:"hello",info:{version:manifest.version,protocolVersion:3,capabilities:[
    "atomic-session-v1","task-window-v1","terminal-v1","terminal-quick-v1","terminal-screen-guard-v1","terminal-prefill-v1","terminal-input-v1","terminal-read-v1"]},
    controls:[]}));
  await pause(35);
  for(const [tabId,cancel] of [[761,true],[762,false]]){
    const id="terminal-interrupt-"+tabId,signal=new AbortController();
    const task=api("/api/tabs/"+tabId+"/terminal",{operation:"prefill",bindingId:"fixture",text:"local",waitForApprovalMs:4000},
      {"X-DSH-Request-Id":id},"POST",signal.signal).catch(err=>{if(err.name!=="AbortError")throw err;});
    const get=async()=> (await api("/api/requests/"+id)).data;
    for(let i=0;i<100 && !(await get()).textDispatched;i++)await pause(10);
    const progress=await get();
    assert.equal(progress.textDispatched,true);assert.equal(progress.state,"dispatched");
    assert.equal((await api("/api/status")).data.queuedWrites,0);
    const old=calls.find(c=>c.tabId===tabId&&c.operation==="prefill");
    const wake={type:"terminalDecision",tabId,leaseId:localControls.get(tabId).id,reviewKey:old.reviewKey,
      approvalId:"mock-a",deliveryId:"mock-d",decision:"approved"};
    if(cancel){signal.abort();await task;}
    else{const prior=socket;socket=await attach();prior.close();await task;}
    for(let i=0;i<100 && (await get()).state==="dispatched";i++)await pause(10);
    const stopped=await get();
    assert.equal(stopped.state,"unknown");assert.equal(stopped.automaticRetryAllowed,false);
    assert.equal(stopped.textDispatched,true);
    socket.send(JSON.stringify(wake));await pause(40);
    assert.deepEqual(calls.filter(c=>c.tabId===tabId).map(c=>c.operation),["prefill"]);
  }
});

test("old extension and disconnected transport report non-writable diagnostic state",async()=>{
  socket.send(JSON.stringify({type:"hello",info:{version:"1.2.0",protocolVersion:3},controls:[]}));await pause(20);
  const old=await api("/api/sessions",{action:"status",tabId:30});
  assert.equal(old.data.canWrite,false);assert.equal(old.data.reason,"UPGRADE_REQUIRED");
  assert.equal(old.data.recovery.action,"reload_extension");
  socket.close();await once(socket,"close");await pause(20);
  const offline=await api("/api/sessions",{action:"status",tabId:30});
  assert.equal(offline.data.connected,false);assert.equal(offline.data.canWrite,false);
  assert.equal(offline.data.recovery.action,"reconnect_extension");
});
