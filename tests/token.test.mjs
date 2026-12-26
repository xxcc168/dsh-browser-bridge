import {test} from "node:test";
import assert from "node:assert/strict";
import {BridgeClient,manifest} from "../lib/runtime.js";

// Exercise the public adapter against a deterministic HTTP peer. No ambient bridge or browser is used.
const capabilities=["atomic-session-v1","task-window-v1","terminal-prefill-v1","terminal-quick-v1"];
const peer={version:manifest.version,protocolVersion:3,capabilities};
const ready={...peer,ok:true,connected:true,extension:{...peer,name:"Example"},port:8765,
  controlPolicy:manifest.controlPolicy,instanceId:"instance",heartbeatAgeMs:25,pending:2,queuedWrites:3,controlledTabs:4};
const args={agentId:"fixture",tabId:12};
function fixture(t,reply){
  const client=new BridgeClient({autoStart:false});
  t.after(()=>client.close());
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    const target=new URL(url);
    return Response.json(target.pathname==="/api/status"?ready:reply(target,options));
  });
  return client;
}
const output=async(client,name,params)=>JSON.parse((await client.run("browser_"+name,params)).content);

test("status gives one negotiated list, preserves health, and offers complete diagnostics",async t=>{
  const client=fixture(t);
  const brief=await output(client,"status",{});
  assert.equal(brief.capabilities,undefined);
  assert.equal(brief.extension.capabilities,undefined);
  assert.equal(brief.extension.version,manifest.version);
  assert.ok(brief.versionsMatch && brief.sessionApiAvailable && brief.taskWindowAvailable);
  assert.deepEqual([...brief.negotiatedCapabilities].sort(),[...capabilities].sort());
  assert.deepEqual([brief.pending,brief.queuedWrites,brief.controlledTabs,brief.heartbeatAgeMs],[2,3,4,25]);
  assert.deepEqual(brief.controlPolicy,manifest.controlPolicy);
  const full=await client.run("browser_status",{full:true});
  assert.deepEqual(JSON.parse(full.content),full.data);
  assert.deepEqual(full.data.extension,ready.extension);
  assert.equal(full.data.instanceId,"instance");
  assert.deepEqual((await client.run("browser_status")).data,full.data);
  await assert.rejects(client.run("browser_status",{full:"false"}),{code:"INVALID_ARGUMENT"});
});

// A site grant can outlive a debugger attachment. Never turn "allowed" into "available".
const current={tabId:12,connected:true,verified:true,state:"active",tab:{id:12,url:"https://test.example/",generation:"doc"},
  tabGeneration:"doc",controlGeneration:"lease",sessionId:"lease",observedAt:40,remainingLeaseMs:460,
  idleExpiresAt:500,currentOwner:{isCurrentTask:true,agentName:"fixture"},canRead:true,canWrite:false,
  versions:{bridge:manifest.version},site:{scope:"lease",mode:"readonly",allow:["capture","terminalRead"],
    features:{capture:{allowed:true,available:false,reason:"DEBUGGER_STOPPED"},
      terminalRead:{allowed:true,available:true,reason:null},input:{allowed:false,available:false,reason:"SITE_PERMISSION_REQUIRED"}},
    debugger:{attached:false,blocked:true,reason:"DEBUGGER_STOPPED",generation:"obsolete"}},
  dialog:{known:false,observation:"disabled",active:null},pageBlocked:false,
  recovery:{action:"use_session",automaticRetryAllowed:false}};
test("session summaries distinguish grants from availability without changing ownership checks",async t=>{
  const actions=[];
  const client=fixture(t,(url,options)=>{
    assert.equal(url.pathname,"/api/sessions");
    const {action,...rest}=JSON.parse(options.body);
    assert.deepEqual(rest,{tabId:12});actions.push(action);return current;
  });
  for(const name of ["session_status","ensure_session"]){
    const result=await client.run("browser_"+name,args);
    const s=JSON.parse(result.content);
    assert.equal(s.site.features,undefined);
    assert.deepEqual(s.site.allow,["capture","terminalRead"]);
    assert.deepEqual(s.site.available,["terminalRead"]);
    assert.equal(s.site.unavailable.capture,"DEBUGGER_STOPPED");
    for(const k of ["canWrite","canRead","observedAt","idleExpiresAt","tabGeneration","sessionId","currentOwner","recovery","dialog"])
      assert.deepEqual(s[k],current[k],k);
    assert.equal(s.site.debugger.blocked,true);
    assert.equal(s.versions.adapter,manifest.version);
    const full=await output(client,name,{...args,full:true});
    assert.deepEqual(full.site,current.site);
    assert.deepEqual(result.data,full);
  }
  assert.deepEqual(actions,["status","status","ensure","ensure"]);
});

test("CLI and global status compatibility honor explicit per-call overrides",async t=>{
  const {main}=await import("../examples/cli.mjs");
  const client=fixture(t,()=>current);
  const records=[];
  t.mock.method(console,"log",text=>records.push(JSON.parse(text)));
  const saved=process.env.DSH_BRIDGE_FULL_STATUS;
  t.after(()=>{if(saved===undefined)delete process.env.DSH_BRIDGE_FULL_STATUS;else process.env.DSH_BRIDGE_FULL_STATUS=saved;});
  delete process.env.DSH_BRIDGE_FULL_STATUS;
  await main(["status","--full"]);
  assert.deepEqual(records.pop().capabilities,capabilities);
  await main(["session_status","12","--agentId=compat","--full"]);
  assert.deepEqual(records.pop().site.features,current.site.features);
  process.env.DSH_BRIDGE_FULL_STATUS="1";
  assert.deepEqual((await output(client,"ensure_session",args)).site,current.site);
  assert.equal((await output(client,"ensure_session",{...args,full:false})).site.features,undefined);
  await main(["status","--brief"]);
  assert.equal(records.pop().capabilities,undefined);
  await assert.rejects(main(["status","--full","--brief"]),{code:"INVALID_ARGUMENT"});
});

test("stopped, occupied, blocked and mixed-peer snapshots keep all diagnostic details",async t=>{
  let event;
  const client=fixture(t,()=>event);
  for(const extra of [
    {verified:false},{state:"CONTROL_STOPPED",reason:"CONTROL_STOPPED"},{state:"TAB_OCCUPIED"},
    {pageBlocked:true,dialog:{known:false,active:{type:"prompt",blank:true}}},
    {versions:{bridge:"1.7.0"}},{versions:{bridge:manifest.version,extensionMatches:false}}
  ]){
    event={...current,...extra};
    const result=await client.run("browser_session_status",{...args,full:false});
    assert.deepEqual(JSON.parse(result.content),result.data);
    assert.deepEqual(result.data.dialog,event.dialog);
  }
});
