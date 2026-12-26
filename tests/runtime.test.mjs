import "./adapter-fixture.mjs";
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

// Reproduce verification pages and a document disappearing mid-wait without making public network calls.
function searchPage(engine,tab,waitError){
  const client=new BridgeClient({autoStart:false}),requests=[];
  const control={sessionId:"search-lease",tabId:94};
  const state={...control,canRead:true,canWrite:true,tab:{id:94,status:"complete",generation:"fresh",...tab}};
  client.request=async(method,path,body)=>{
    requests.push({method,path,body});
    if(path==="/api/tabs")return {id:94,url:body.url,status:"loading",control};
    if(path==="/api/sessions")return state;
    if(method==="DELETE")return {closed:94};
    if(path.endsWith("/wait")){
      const err=waitError?.(requests.filter(r=>r.path.endsWith("/wait")).length);
      if(err)throw err;
      return {found:true,documentId:"fresh"};
    }
    if(path.includes("/extract?"))return {documentId:"fresh",items:tab.title==="Results"?[{text:"Real result",href:"https://result.test/"}]:[]};
    throw Error("unexpected operation "+path);
  };
  const run=()=>client.search({engine,query:"fixture"},{owner:"test-task",deadline:Date.now()+2500});
  return {client,run,requests,state,close:()=>client.close()};
}
for(const [engine,tab] of [
  ["baidu",{url:"https://bioc-static.cdn.bcebos.com/verification/?sample=DO_NOT_RETURN",title:"百度安全验证"}],
  ["google",{url:"https://www.google.com/sorry/index?continue=DO_NOT_RETURN",title:"Google"}]
])test("verification page requires a person and preserves exactly one search tab: "+engine,async()=>{
  const s=searchPage(engine,tab,()=>Object.assign(Error("wait timed out"),{code:"WAIT_TIMEOUT"}));
  try{
    await assert.rejects(s.run(),err=>{
      assert.equal(err.code,"SEARCH_VERIFICATION_REQUIRED");
      assert.equal(err.details.tabId,94);assert.equal(err.details.preserved,true);
      assert.equal(err.details.engine,engine);assert.doesNotMatch(JSON.stringify(err.details),/DO_NOT_RETURN/);return true;
    });
    assert.equal(s.requests.filter(r=>r.path==="/api/tabs").length,1);
    assert.equal(s.requests.filter(r=>r.method==="DELETE").length,0);
  }finally{s.close();}
});
test("search follows a replaced document using read-only operations on the original tab",async()=>{
  const s=searchPage("google",{url:"https://www.google.com/search?q=fixture",title:"Results"},
    n=>n===1?Object.assign(Error("No document with id old in tab with id 94"),{code:"STALE_DOCUMENT"}):null);
  try{
    const answer=await s.run();assert.equal(answer.data.results[0].url,"https://result.test/");
    assert.equal(s.requests.filter(r=>r.path==="/api/tabs").length,1);
    assert.equal(s.requests.filter(r=>r.method==="DELETE").length,1);
  }finally{s.close();}
});

// A retained tab is explicit, read-only and still bound to the same task. No new searches or closes.
test("search resume reads from the controlled result page only, even across CLI processes",async()=>{
  const client=new BridgeClient({autoStart:false,namespace:"cli"}),calls=[];
  const state={sessionId:"s",canRead:true,tab:{url:"https://www.baidu.com/s?wd=hello+world",status:"complete",title:"Results"}};
  client.request=async(method,path,body,options)=>{
    calls.push([method,path]);
    if(path==="/api/sessions"){assert.equal(body.action,"status");return state;}
    assert.equal(options.sessionId,"s");
    if(path.endsWith("/wait"))return {found:true,documentId:"page"};
    if(path.includes("/extract?"))return {documentId:"page",items:[{text:"Verified",href:"https://example.org/"}]};
    throw Error("Unexpected navigation");
  };
  const resume=()=>client.search({engine:"baidu",query:"hello world",resumeTabId:19},{owner:"task",deadline:Date.now()+2500});
  try{
    const data=(await resume()).data;
    assert.equal(data.results[0].title,"Verified");assert.equal(data.preserved,true);
    assert.ok(calls.every(([method,path])=>method!=="DELETE"&&path!=="/api/tabs"));
    state.tab.url="https://www.baidu.com/s?wd=other";await assert.rejects(resume(),{code:"SEARCH_CONTEXT_CHANGED"});
    state.tab.url="https://www.baidu.com.example.org/s?wd=hello+world";await assert.rejects(resume(),{code:"SEARCH_CONTEXT_CHANGED"});
    state.canRead=false;state.reason="TAB_OCCUPIED";await assert.rejects(resume(),{code:"TAB_OCCUPIED"});
  }finally{client.close();}
});

// On a slow first load the dialog observer can time out before any document commits.
// A late positive readiness probe must unblock reads without touching the DOM while it is pending.
test("search polls a slow first navigation with a suspected blocker and never probes its DOM early",async()=>{
  const s=searchPage("bing",{url:"https://www.bing.com/search?q=fixture",title:"Results"});
  const request=s.client.request;let checks=0;
  s.client.request=async(...args)=>{
    if(args[1]==="/api/sessions"&&++checks===1)
      return {...s.state,pageBlocked:true,tab:{...s.state.tab,url:"",status:"loading"}};
    if(args[1].endsWith("/wait"))assert.ok(checks>=2);
    return request(...args);
  };
  try{assert.equal((await s.run()).data.results.length,1);}finally{s.close();}
});

// An empty page, continuous navigation and a user stop require different recoveries, all without a new tab.
test("a real empty search is not a verification signal or a reason to close the tab",async()=>{
  const s=searchPage("google",{url:"https://www.google.com/search?q=fixture",title:"安全验证 - Google 搜索"},
    ()=>Object.assign(Error("No heading"),{code:"WAIT_TIMEOUT"}));
  try{
    await assert.rejects(s.run(),e=>e.code==="SEARCH_EMPTY"&&e.details.preserved&&!e.details.requiresUserAction);
    assert.equal(s.requests.filter(r=>r.method==="DELETE").length,0);
  }finally{s.close();}
});
test("rapid document replacement has a bounded read budget and never replays navigation",async()=>{
  const s=searchPage("bing",{url:"https://www.bing.com/search?q=fixture",title:"Results"},
    ()=>Object.assign(Error("Replaced"),{code:"STALE_DOCUMENT"}));
  try{
    await assert.rejects(s.run(),{code:"SEARCH_NAVIGATION_TIMEOUT"});
    assert.equal(s.requests.filter(r=>r.path.endsWith("/wait")).length,4);
    assert.equal(s.requests.filter(r=>r.path==="/api/tabs").length,1);
    assert.equal(s.requests.filter(r=>r.method==="DELETE").length,0);
  }finally{s.close();}
});
test("search stops when the user revokes control during a stale read",async()=>{
  const s=searchPage("bing",{url:"https://www.bing.com/search?q=fixture",title:"Results"},()=>{
    Object.assign(s.state,{canRead:false,reason:"CONTROL_STOPPED"});
    return Object.assign(Error("Replaced"),{code:"STALE_DOCUMENT"});
  });
  try{
    await assert.rejects(s.run(),{code:"CONTROL_STOPPED"});
    assert.equal(s.requests.filter(r=>r.path.endsWith("/wait")).length,1);
    assert.equal(s.requests.filter(r=>r.method==="DELETE").length,0);
  }finally{s.close();}
});
