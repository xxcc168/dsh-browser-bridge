import {test} from "node:test";
import assert from "node:assert/strict";
import {BridgeClient} from "../lib/runtime.js";
import {main as cli} from "../examples/cli.mjs";

// A mixed install must not quietly use the old foreground-window behavior for any task operation.
test("a protocol-3 bridge without window affinity is rejected before any grant, inventory or open",async ctx=>{
  const client=new BridgeClient({autoStart:false}),paths=[];
  const legacy={version:"1.6.2",protocolVersion:3,capabilities:["atomic-session-v1","native-dialog-v1"]};
  ctx.mock.method(globalThis,"fetch",async url=>{
    const path=new URL(url).pathname;paths.push(path);
    return Response.json(path==="/api/status"?{ok:true,connected:true,...legacy,extension:legacy}:{error:"unexpected legacy request",code:"UNSCOPED_CALL"},
      {status:path==="/api/status"?200:400});
  });
  try {
    for(const [name,args] of [["browser_open",{url:"about:blank"}],["browser_read",{tabId:3}],["browser_tabs",{}],
      ["browser_ensure_session",{tabId:3}],["browser_search",{query:"fixture"}]]) {
      await assert.rejects(client.run(name,{...args,agentId:"window-test"}),err=>err.code==="UPGRADE_REQUIRED");
    }
    assert.ok(paths.every(p=>p==="/api/status"));
  }finally{client.close();}
});

test("CLI HTML and raw page operations refuse an old bridge; diagnostics and releases remain available",async ctx=>{
  const paths=[],legacy={version:"1.6.2",protocolVersion:3,capabilities:["atomic-session-v1","native-dialog-v1"]};
  const previous=process.env.DSH_AGENT_ID;process.env.DSH_AGENT_ID="cli-window-review";
  ctx.mock.method(console,"log",()=>{});
  ctx.mock.method(globalThis,"fetch",async url=>{
    const path=new URL(url).pathname;paths.push(path);
    return Response.json(path==="/api/status"?{ok:true,connected:true,...legacy,extension:legacy}:{html:"fixture",released:true});
  });
  try {
    for(const argv of [["read","3","--html"],["raw","GET","/api/tabs/3/content"],["raw","POST","/api/tabs",'{"url":"about:blank"}']])
      await assert.rejects(cli(argv),e=>e.code==="UPGRADE_REQUIRED");
    assert.deepEqual(paths,["/api/status","/api/status","/api/status"]);
    await cli(["raw","GET","/api/requests/existing"]);
    await cli(["raw","POST","/api/sessions",'{"action":"release","sessionId":"existing"}']);
    assert.deepEqual(paths.slice(3),["/api/requests/existing","/api/sessions"]);
  }finally{if(previous===undefined)delete process.env.DSH_AGENT_ID;else process.env.DSH_AGENT_ID=previous;}
});

test("CLI open honors the first explicit window and rejects malformed flags before contacting Chrome",async ctx=>{
  const opened=[],current={version:"1.7.0",protocolVersion:3,capabilities:["atomic-session-v1","task-window-v1"]};
  ctx.mock.method(console,"log",()=>{});
  ctx.mock.method(globalThis,"fetch",async (url,options)=>{
    if(new URL(url).pathname==="/api/status")return Response.json({connected:true,...current,extension:current});
    opened.push(JSON.parse(options.body));return Response.json({id:99,windowId:7});
  });
  const run=flag=>cli(["open","about:blank","--agentId=window-flag-test",flag]);
  await run("--windowId=7");assert.deepEqual(opened,[{url:"about:blank",active:false,windowId:7}]);
  for(const bad of ["--windowId","--windowId=","--windowId=bad","--windowId=-1","--windowId=2147483648"])
    await assert.rejects(run(bad),/windowId/);
  assert.equal(opened.length,1);
});

// A slow search navigation may be polled, but never inject into a modal or re-acquire after user stop.
test("search waits without DOM activity on a stopped or modal-blocked initial navigation",async()=>{
  for(const [snapshot,code] of [[{canRead:false,reason:"CONTROL_STOPPED"},"CONTROL_STOPPED"],
    [{canRead:true,dialog:{known:true,active:{type:"alert",blank:true}}},"NATIVE_DIALOG_OPEN"]]){
    const client=new BridgeClient({autoStart:false}),paths=[];
    client.request=async(_method,path)=>{
      paths.push(path);
      if(path==="/api/tabs")return {id:9,url:"",status:"loading",control:{sessionId:"test"}};
      if(path==="/api/sessions")return snapshot;
      throw Error("unexpected DOM operation");
    };
    try {
      await assert.rejects(client.search({query:"fixture"},{owner:"task",deadline:Date.now()+3000}),
        err=>err.code===code && err.details?.preserved===true && err.details.tabId===9);
      assert.deepEqual(paths,["/api/tabs","/api/sessions"]);
    }finally{client.close();}
  }
});

// Node's DOMException exposes numeric legacy codes; agent errors need stable string codes and honest uncertainty.
for(const scenario of [
  {method:"GET",name:"TimeoutError",expected:"DEADLINE_EXCEEDED"},
  {method:"POST",name:"TimeoutError",expected:"DEADLINE_EXCEEDED"},
  {method:"POST",name:"AbortError",expected:"CANCELLED"},
])test("DOMException normalization preserves write uncertainty: "+scenario.method+" "+scenario.name,async testContext=>{
  const client=new BridgeClient({autoStart:false});
  const controller=new AbortController(),cause=new DOMException("fixture aborted",scenario.name);
  testContext.mock.method(globalThis,"fetch",async()=>{
    if(scenario.name==="AbortError")controller.abort();
    throw cause;
  });
  try {
    await assert.rejects(client.request(scenario.method,"/fixture",undefined,
      {signal:controller.signal,requestId:"dom-exception-fixture"}),error=>{
      assert.equal(error.code,scenario.expected);
      assert.equal(error.requestId,"dom-exception-fixture");
      assert.equal(error.state,scenario.method==="POST"?"unknown":undefined);
      assert.equal(error.cause,cause);return true;
    });
  }finally{client.close();}
});

function fixture(owner="owner-fixture-000000",sessionId="lease-old",activity=Date.now()) {
  const client=new BridgeClient({autoStart:false});
  const key=owner+":1",lease={owner,sessionId,tabId:1,activity,idleExpiresAt:activity+300000};
  client.claims.set(key,lease);
  return {client,key,lease};
}

// These tests exercise the actual adapter renewal loop without a browser or wall-clock wait.
test("adapter renews a four-minute-idle owner instead of pruning it at three minutes",async()=>{
  const {client,key,lease}=fixture(undefined,undefined,Date.now()-240000);let requests=0;
  client.request=async()=>{requests++;return {renewed:[lease.sessionId]};};
  try {await client.renewControls();assert.equal(requests,1);assert.equal(client.claims.get(key),lease);}
  finally{client.close();}
});

test("adapter renewal passes are single-flight",async()=>{
  const {client,lease}=fixture();const finishes=[];let requests=0;
  client.request=()=>{requests++;return new Promise(resolve=>finishes.push(resolve));};
  const first=client.renewControls();await new Promise(resolve=>setImmediate(resolve));
  const second=client.renewControls();await new Promise(resolve=>setImmediate(resolve));
  const beforeFinish=requests;finishes.forEach(finish=>finish({renewed:[lease.sessionId]}));
  try {await Promise.all([first,second]);assert.equal(beforeFinish,1);}finally{client.close();}
});

for(const replaceObject of [false,true])test("old renewal cannot delete a newer claim (replace="+replaceObject+")",async()=>{
  const {client,key,lease}=fixture();let finish;
  client.request=()=>new Promise(resolve=>{finish=resolve;});
  const renewal=client.renewControls();await new Promise(resolve=>setImmediate(resolve));
  const newer={...lease,sessionId:"lease-new"};
  client.claims.set(key,replaceObject?newer:Object.assign(lease,newer));
  finish({renewed:replaceObject?[]:["lease-old"]});
  try {await renewal;assert.equal(client.claims.get(key)?.sessionId,"lease-new");}
  finally{client.close();}
});

test("a slow owner does not serialize other owners' renewal traffic",async()=>{
  const {client}=fixture("owner-slow-000000");let finishSlow;const owners=[];
  client.claims.set("owner-fast-000000:2",{owner:"owner-fast-000000",sessionId:"lease-fast",tabId:2,activity:Date.now()});
  client.request=async(_method,_path,body,options)=>{
    owners.push(options.owner);
    if(options.owner==="owner-slow-000000")await new Promise(resolve=>{finishSlow=resolve;});
    return {renewed:body.sessionIds};
  };
  const renewal=client.renewControls();await new Promise(resolve=>setImmediate(resolve));
  const fastStarted=owners.includes("owner-fast-000000");finishSlow();
  try {await renewal;assert.equal(fastStarted,true);}finally{client.close();}
});

test("renewal concurrency stays bounded and idle claims expire after five minutes",async()=>{
  const {client}=fixture();let active=0,peak=0;
  for(let index=2;index<10;index++) {
    const owner="owner-bounded-"+index;
    client.claims.set(owner+":"+index,{owner,tabId:index,sessionId:"lease-"+index,activity:Date.now()});
  }
  client.claims.set("expired:10",{owner:"expired",tabId:10,sessionId:"expired",activity:Date.now()-300001});
  client.request=async(_method,_path,body)=>{
    active++;peak=Math.max(peak,active);
    await new Promise(resolve=>setTimeout(resolve,5));active--;return {renewed:body.sessionIds};
  };
  try {await client.renewControls();assert.ok(peak>1 && peak<=4);assert.equal(client.claims.has("expired:10"),false);}
  finally{client.close();}
});

test("raw CLI cannot silently downgrade trusted input or background capture on a 1.7 peer",async ctx=>{
  const client=new BridgeClient({autoStart:false}),requested=[];
  const legacy={version:"1.7.0",protocolVersion:3,capabilities:["atomic-session-v1","task-window-v1"]};
  ctx.mock.method(globalThis,"fetch",async url=>{
    requested.push(new URL(url).pathname);
    return Response.json({ok:true,connected:true,...legacy,extension:legacy});
  });
  try {
    const owner=client.identity("compat");
    for(const [method,path,body] of [["POST","/api/tabs/1/click",{mode:"trusted",selector:"#x"}],
      ["POST","/api/tabs/1/batch",{steps:[{action:"type",editor:"ace",selector:"#x",text:""}]}],
      ["GET","/api/tabs/1/screenshot?mode=background"],["POST","/api/sessions",{action:"finish"}]])
      await assert.rejects(client.rawRequest(method,path,body,owner),/UPGRADE_REQUIRED/);
    assert.ok(requested.every(p=>p==="/api/status"));
  }finally{client.close();}
});
