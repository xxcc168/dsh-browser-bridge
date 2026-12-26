import "./adapter-fixture.mjs";
import {test} from "node:test";
import assert from "node:assert/strict";
import {BridgeClient,manifest} from "../lib/runtime.js";

// Exercise the public adapter against a deterministic HTTP peer. No ambient bridge or browser is used.
const capabilities=["atomic-session-v1","task-window-v1","terminal-prefill-v1","terminal-quick-v1",
  "terminal-v1","terminal-read-v1","observation-v1"];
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

// Count public registration bytes without a model dependency. Check safeguards and the nested batch schema too.
test("tool lists fit the compact metadata budget and still describe protected actions",async()=>{
  const {Client}=await import("@modelcontextprotocol/sdk/client/index.js");
  const {StdioClientTransport}=await import("@modelcontextprotocol/sdk/client/stdio.js");
  const {fileURLToPath}=await import("node:url");
  const mcp=new Client({name:"schema-budget",version:"1"});
  const entry=fileURLToPath(new URL("../examples/mcp-server.mjs",import.meta.url));
  const env={...process.env,DSH_BRIDGE_AUTOSTART:"false",DSH_BRIDGE_URL:"http://127.0.0.1:1",DSH_BRIDGE_PROFILE:"all"};
  const list=[],dispose=[];
  try{
    await mcp.connect(new StdioClientTransport({command:process.execPath,args:[entry],env,stderr:"pipe"}));
    const registry=await mcp.listTools();
    const {apply}=await import("../lib/index.js");
    apply({tools:{register:({name,description,parameters})=>list.push({name,description,parameters})},
      on:(event,fn)=>dispose.push(fn)},{autoStart:false,port:1,profile:"all",requestTimeoutMs:60000});
    const lookup=n=>registry.tools.find(t=>t.name==="browser_"+n);
    assert.equal(registry.tools.length,35);
    assert.deepEqual(list.map(t=>t.name),registry.tools.map(t=>t.name));
    assert.equal(lookup("batch").inputSchema.properties.steps.maxItems,20);
    assert.equal(lookup("terminal").inputSchema.properties.waitForApprovalMs.maximum,55000);
    assert.equal(lookup("handle_dialog").annotations.destructiveHint,true);
    assert.match(lookup("terminal").description,/批准/);
    assert.match(lookup("terminal").description,/重发/);
    const sizes=[registry,list].map(o=>Buffer.byteLength(JSON.stringify(o)));
    assert.ok(sizes[0]<=49000 && sizes[1]<=38500,"MCP / DSH registration bytes "+sizes);
  }finally{
    for(const fn of dispose)await fn();
    await mcp.close();
  }
});

// Optional fields differ across links, checkboxes and ordinary cells. Null in a compact row means absent.
const cells=Array.from({length:20},(_,i)=>({
  id:"",tag:"TD",href:"",className:"cell",text:i===2?"折行\n和制表\t符":"第"+i+"项",textTruncated:i===19,
  visible:i!==9,enabled:true,...(i===2?{checked:false,value:""}:i===4?{checked:true,value:"0"}:{})
}));
const page={items:cells,selector:".cell",totalCount:23,count:23,returnedCount:20,found:true,truncated:true,nextOffset:20,
  frameId:0,documentId:"doc",requestId:"read-id"};
function expandTable({common,columns,rows}){
  return rows.map(row=>({...common,...Object.fromEntries(columns.map((key,i)=>[key,row[i]]).filter(([,v])=>v!==null))}));
}

test("compact extraction reconstructs every cell, preserving absent values and all paging metadata",async t=>{
  const client=fixture(t,url=>{
    if(url.pathname==="/api/sessions")return current;
    assert.equal(url.searchParams.has("compact"),false);
    return page;
  });
  const select={...args,selector:".cell",limit:20};
  assert.deepEqual(await output(client,"extract",select),page);
  const result=await client.run("browser_extract",{...select,compact:true});
  assert.deepEqual(result.data,page);
  const {table,...metadata}=JSON.parse(result.content);
  assert.deepEqual({...metadata,items:expandTable(table)},page);
  assert.ok(result.content.length<JSON.stringify(page).length*.6);
  assert.equal(table.common.enabled,true);
  assert.equal(table.columns.includes("textTruncated"),true);
});

test("compact batch only packs successful extracts and leaves action receipts and omitted data intact",async t=>{
  const steps=[{action:"click",selector:"#query"},{action:"extract",selector:".cell"},{action:"extract",selector:".more"}];
  const batch={ok:true,requestId:"only",outputTruncated:true,steps:steps.map(({action},index)=>({index,action,ok:true,
    result:[{clicked:true},page,{omitted:true,reason:"OUTPUT_BUDGET"}][index]}))};
  const bodies=[];
  const client=fixture(t,(url,options)=>{
    if(url.pathname==="/api/sessions")return {...current,canWrite:true};
    bodies.push(JSON.parse(options.body));
    return batch;
  });
  const result=await client.run("browser_batch",{...args,steps,compact:true});
  const view=JSON.parse(result.content);
  assert.deepEqual(result.data,batch);
  const {table,...fields}=view.steps[1].result;
  view.steps[1].result={...fields,items:expandTable(table)};
  assert.deepEqual(view,batch);
  assert.equal(bodies.length,1);
  assert.deepEqual(bodies[0],{steps});
});

test("short or ambiguous tables remain in the original shape including real nulls",async t=>{
  let items;
  const client=fixture(t,url=>url.pathname==="/api/sessions"?current:{items});
  for(items of [[],[cells[0]],[...cells,{...cells[0],checked:null}],cells.map((_,i)=>({["key"+i]:i}))]){
    assert.deepEqual(await output(client,"extract",{...args,selector:"td",compact:true}),{items});
  }
});

// The delta path always performs a fresh authorized read of the same visible DOM region.
function documentPage(text,extra={}){
  return {title:"本机试验",url:"https://test.example/",documentId:"document",offset:0,
    totalChars:text.length,text,truncated:false,nextOffset:null,...extra};
}
function parts(content){
  const point=content.indexOf("\n");
  assert.ok(point>0);
  return [JSON.parse(content.slice(0,point)),content.slice(point+1)];
}
test("incremental read returns only verified suffixes and never changes normal read content",async t=>{
  let page=documentPage("首行\n第二行\t就绪");
  let checks=0,reads=0;
  const client=fixture(t,url=>{
    if(url.pathname==="/api/sessions"){checks++;return current;}
    assert.equal(url.pathname,"/api/tabs/12/content");
    assert.equal(url.searchParams.has("cursor"),false);assert.equal(url.searchParams.has("delta"),false);
    reads++;return page;
  });
  const read=async extra=>client.run("browser_read",{...args,selector:"#result",...extra});
  const normal=await read({});
  const [header,original]=parts(normal.content);
  assert.equal(header.change,undefined);assert.equal(header.cursor,undefined);
  assert.equal(original,page.text);
  const [first,all]=parts((await read({delta:true})).content);
  assert.equal(first.change,"snapshot");assert.ok(first.cursor);assert.equal(all,original);
  const same=await read({cursor:first.cursor});
  const [unchanged,empty]=parts(same.content);
  assert.equal(unchanged.change,"unchanged");assert.equal(unchanged.cursor,first.cursor);
  assert.equal(empty,"");assert.equal(same.data.text,original);
  page=documentPage(original+"\n新增 😀");
  const [appended,tail]=parts((await read({cursor:first.cursor})).content);
  assert.equal(appended.change,"appended");assert.equal(tail,"\n新增 😀");
  assert.equal(appended.totalChars,page.text.length);assert.notEqual(appended.cursor,first.cursor);
  page=documentPage("改动"+original+"\n新增 😀");
  const [replaced,body]=parts((await read({cursor:appended.cursor})).content);
  assert.equal(replaced.change,"replaced");assert.equal(body,page.text);
  assert.equal(reads,5);assert.equal(checks,5);
});

test("incremental cursors fail closed before control and never suppress unrelated or partial documents",async t=>{
  let page=documentPage("相同正文"),session=current,ops=0;
  const client=fixture(t,url=>{ops++;return url.pathname==="/api/sessions"?session:page;});
  const read=async extra=>parts((await client.run("browser_read",{...args,...extra})).content);
  for(const cursor of ["","r1.1.bad","r1.120001."+"X".repeat(43),"r1.02."+"X".repeat(43)])
    await assert.rejects(read({cursor}),{code:"INVALID_ARGUMENT"});
  assert.equal(ops,0);
  const [{cursor}]=await read({delta:true});
  await assert.rejects(read({delta:false,cursor}),{code:"INVALID_ARGUMENT"});
  for(const extra of [{agentId:"other"},{tabId:15},{frameId:4},{selector:"body"},{maxText:256}]){
    const [meta,body]=await read({cursor,...extra});
    assert.equal(meta.change,"replaced");assert.equal(body,page.text);
  }
  for(const change of [{sessionId:"other"},{tabGeneration:"reloaded"}]){
    session={...current,...change};
    assert.equal((await read({cursor}))[0].change,"replaced");
  }
  session=current;
  for(const change of [{url:"https://test.example/new"},{documentId:"new"},{title:"new"}]){
    page=documentPage("相同正文",change);
    assert.equal((await read({cursor}))[0].change,"replaced");
  }
  for(const change of [{offset:1},{totalChars:100,truncated:true,nextOffset:4},{documentId:undefined}]){
    page=documentPage("相同正文",change);
    const [result,body]=await read({cursor});
    assert.equal(result.change,"partial");assert.equal(result.cursor,null);assert.equal(body,page.text);
    assert.equal(result.nextOffset,page.nextOffset);assert.equal(result.truncated,page.truncated);
  }
  session={...current,canRead:false,canWrite:false,reason:"CONTROL_STOPPED"};
  const before=ops;
  await assert.rejects(read({cursor}),{code:"CONTROL_STOPPED"});
  assert.equal(ops,before+1);
});

// Only browser_read may handle its cursor locally. Existing event and terminal cursors are opaque.
test("the adapter forwards terminal and event cursors unchanged to the extension",async t=>{
  const commands=[];
  const client=fixture(t,(url,options)=>{
    if(url.pathname==="/api/sessions")return current;
    commands.push([url.pathname,JSON.parse(options.body)]);
    return {cursor:"next",truncated:false};
  });
  const event={observationId:"observe-1",cursor:321},terminal={bindingId:"local",operation:"read",cursor:"opaque-previous"};
  assert.equal((await output(client,"events",{...args,...event})).cursor,"next");
  assert.equal((await output(client,"terminal",{...args,...terminal})).cursor,"next");
  assert.deepEqual(commands,[["/api/tabs/12/events",event],["/api/tabs/12/terminal",terminal]]);
});

test("CLI shorthand supports cross-invocation deltas and compact rows without changing raw HTML",async t=>{
  const {main}=await import("../examples/cli.mjs"),log=[];
  fixture(t,url=>url.pathname==="/api/sessions"?current:url.pathname.endsWith("extract")?page:documentPage("demo"));
  t.mock.method(console,"log",s=>log.push(s));
  const read=["read","12","--agentId=short"];
  await main([...read,"--delta"]);
  const [first,text]=parts(log.pop());
  assert.equal(first.change,"snapshot");assert.equal(text,"demo");
  await main([...read,"--cursor="+first.cursor]);
  assert.equal(parts(log.pop())[0].change,"unchanged");
  for(const extra of [["--cursor"],["--html","--delta"],["--html","--cursor="+first.cursor]])
    await assert.rejects(main([...read,...extra]),{code:"INVALID_ARGUMENT"});
  await main(["extract","12",".cell","--agentId=short","--compact"]);
  assert.deepEqual(expandTable(JSON.parse(log.pop()).table),cells);
});

// Keep recovery tools visible in every profile. This narrows discovery, not site permissions.
test("MCP, DSH and CLI expose matching opt-in profiles and reject hidden tool calls before HTTP",async t=>{
  const {Client}=await import("@modelcontextprotocol/sdk/client/index.js");
  const {StdioClientTransport}=await import("@modelcontextprotocol/sdk/client/stdio.js");
  const {fileURLToPath}=await import("node:url");
  const {main}=await import("../examples/cli.mjs"),{apply}=await import("../lib/index.js");
  const saved=process.env.DSH_BRIDGE_PROFILE;
  t.after(()=>{if(saved===undefined)delete process.env.DSH_BRIDGE_PROFILE;else process.env.DSH_BRIDGE_PROFILE=saved;});
  const help=[];
  t.mock.method(console,"log",message=>help.push(message));
  const entry=fileURLToPath(new URL("../examples/mcp-server.mjs",import.meta.url));
  const names=manifest.tools.map(t=>t.name);
  const terminal="status tabs activate request_status session session_status dialog handle_dialog ensure_session terminal"
    .split(" ").map(k=>"browser_"+k);
  for(const [profile,expected] of [["core",names.slice(0,27)],["terminal",terminal]]){
    const list=[],dispose=[];
    const mcp=new Client({name:"profile-test",version:"1"});
    const env={...process.env,DSH_BRIDGE_AUTOSTART:"false",DSH_BRIDGE_URL:"http://127.0.0.1:1",DSH_BRIDGE_PROFILE:profile};
    try{
      await mcp.connect(new StdioClientTransport({command:process.execPath,args:[entry],env,stderr:"pipe"}));
      assert.deepEqual((await mcp.listTools()).tools.map(t=>t.name),expected);
      // Explicit DSH configuration takes priority over the server's ambient default.
      process.env.DSH_BRIDGE_PROFILE="all";
      apply({tools:{register:tool=>list.push(tool.name)},on:(event,fn)=>dispose.push(fn)},
        {profile,autoStart:false,port:1,requestTimeoutMs:60000});
      assert.deepEqual(list,expected);
      process.env.DSH_BRIDGE_PROFILE=profile;
      await main(["help"]);
      assert.deepEqual(help.pop().split("\n")[1].split(" | ").map(k=>"browser_"+k),expected);
      await assert.rejects(main(["call",profile==="core"?"terminal":"type","{}"]),{code:"UNKNOWN_TOOL"});
      if(profile==="terminal")await assert.rejects(main(["read","12","--html"]),{code:"UNKNOWN_TOOL"});
    }finally{
      for(const fn of dispose)await fn();
      await mcp.close();
    }
  }
});

test("profiles default to all 35 tools and invalid names cannot silently widen the tool list",t=>{
  const saved=process.env.DSH_BRIDGE_PROFILE;
  t.after(()=>{if(saved===undefined)delete process.env.DSH_BRIDGE_PROFILE;else process.env.DSH_BRIDGE_PROFILE=saved;});
  delete process.env.DSH_BRIDGE_PROFILE;
  const client=new BridgeClient({autoStart:false});
  t.after(()=>client.close());
  assert.deepEqual(client.tools,manifest.tools);
  assert.equal(client.tools.length,35);
  for(const profile of ["none","constructor","__proto__","term"]){
    assert.throws(()=>new BridgeClient({profile,autoStart:false}),{code:"INVALID_PROFILE"});
  }
});
