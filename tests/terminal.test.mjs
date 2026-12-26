import "./adapter-fixture.mjs";
import {test} from "node:test";
import assert from "node:assert/strict";
import {worker} from "./worker-fixture.mjs";
import {BridgeClient,manifest,validate} from "../lib/runtime.js";

// An old peer must reject the entire operation before acquiring any tab.
test("terminal inspection negotiates its capability before taking control",async()=>{
  const client=new BridgeClient({autoStart:false}),calls=[];
  const peer={version:"2.0.0",protocolVersion:3,capabilities:["atomic-session-v1","task-window-v1"]};
  client.request=async(method,path)=>{calls.push(path);return {...peer,connected:true,extension:peer};};
  try{
    await assert.rejects(client.run("browser_terminal",{tabId:5,agentId:"g1",operation:"inspect"}),{code:"UPGRADE_REQUIRED"});
    assert.deepEqual(calls,["/api/status"]);
  }finally{client.close();}
});

// Simulate Chrome ScriptInjection on two real JS realms. Page text is deliberately unreadable during inspection.
async function fixture(){
  const vm=await import("node:vm"),w=await worker();
  w.tab.url="https://test.example/luna/?login_to=PRIVATE_HOST&login_account=PRIVATE_ACCOUNT";
  const page=(url,terminal)=>{
    const box={getClientRects:()=>[{}],getBoundingClientRect:()=>({x:5,y:6,width:200,height:80})};
    const input={...box,tagName:"TEXTAREA",disabled:false,readOnly:false};
    const root={...box,querySelectorAll:select,querySelector:s=>select(s)[0]??null};
    const map={".xterm":[root],".xterm-screen":[box],".xterm-screen canvas":[box,box],
      "textarea.xterm-helper-textarea":[input],".xterm-helper-textarea":[input],".xterm-viewport":[box]};
    function select(s){return terminal?map[s]||[]:[];}
    const document={querySelectorAll:select,querySelector:s=>select(s)[0]??null,activeElement:input,hasFocus:()=>true,
      get body(){throw Error("PRIVATE_TERMINAL_CONTENT");}};
    const realm=vm.createContext({document,location:new URL(url),URL,getComputedStyle:()=>({visibility:"visible",display:"block"})});
    realm.window=realm;realm.top=realm;return realm;
  };
  const top=page(w.tab.url,false),child=page("https://test.example/koko/connect/?token=PRIVATE_TOKEN",true);
  child.top=top;
  const frames=[{frameId:0,documentId:"top-doc",realm:top},{frameId:8,documentId:"child-doc",realm:child}];
  await w.control();await new Promise(done=>setImmediate(done));
  w.chrome.scripting.executeScript=async({target,func,args=[]})=>frames
    .filter(f=>target.allFrames||target.frameIds?.includes(f.frameId)||target.documentIds?.includes(f.documentId))
    .map(({realm,frameId,documentId})=>({frameId,documentId,result:vm.runInContext("("+func.toString()+")(..."+JSON.stringify(args)+")",realm)}));
  return {...w,child,top,frames};
}
test("structural inspection finds the nested terminal without reading or returning its contents",async()=>{
  const w=await fixture(),out=await w.command("terminal",{operation:"inspect"});
  assert.equal(out.kind,"jumpserver-luna");assert.equal(out.terminals.length,1);
  assert.equal(out.terminals[0].frameId,8);assert.equal(out.terminals[0].documentId,"child-doc");
  assert.equal(out.terminals[0].component,"koko-xterm");
  assert.equal(out.terminals[0].canvasLayers,2);assert.equal(out.terminals[0].focused,true);
  assert.doesNotMatch(JSON.stringify(out),/PRIVATE|login_to|test\\.example/);
});

// Inventory and diagnostics must not expose connection credentials carried by a Luna link.
test("JumpServer discovery redacts private parameters in inventories and session snapshots",async()=>{
  const w=await fixture();w.tab.title="PRIVATE_TITLE";
  const tabs=await w.command("listTabs"),session=(await w.control("inspect")).snapshot;
  assert.doesNotMatch(JSON.stringify([tabs,session.tab]),/PRIVATE|login_account|login_to/);
  assert.equal(tabs[0].url,"https://test.example/luna/");
  const frames=await w.command("frames");
  assert.doesNotMatch(JSON.stringify(frames),/PRIVATE|token=/);
});

// Before any UI or debugger work, reject unapproved and potentially multi-submit requests.
test("terminal input requires a separate grant and a single printable line",async()=>{
  const w=await worker();await w.control();
  const prepare=text=>w.command("terminal",{operation:"prepare",intent:"text",text,bindingId:"none"});
  await w.policy("readonly",["terminalRead"]);await assert.rejects(prepare("test"),/SITE_READ_ONLY/);
  await w.policy("standard",["terminalRead","input"]);await assert.rejects(prepare("test"),/SITE_PERMISSION_REQUIRED/);
  await w.policy("standard",["terminalRead","terminalInput"]);
  for(const text of ["","a\nb","a\rb","x\t","a\u001bb","x\u2028y","left\u202eright","a\u0000","a".repeat(513),"token=never-share"])
    await assert.rejects(prepare(text),/TERMINAL_TEXT_REJECTED/);
  await assert.rejects(prepare("普通测试"),/TERMINAL_BINDING_EXPIRED/);
  assert.equal(await w.popup({type:"dsb-terminal-approve"},"content.js"),null);
});

// Upgrade visibility is a public contract: old guests must not be mistaken for the complete terminal release.
test("2.3.0 advertises the complete terminal contract and bounded recognition coordinates",()=>{
  assert.equal(manifest.version,"2.3.0");
  const spec=manifest.tools.find(t=>t.name==="browser_terminal");
  assert.deepEqual(spec.inputSchema.properties.operation.enum,["inspect","bind","status","read","prepare","prefill","send","file","download","vision"]);
  assert.equal(spec.concurrencySafe,false);
  validate(spec.inputSchema,{tabId:1,bindingId:"b",operation:"prefill",text:"echo TEST"});
  const region={x:0,y:0,width:128,height:96};
  validate(spec.inputSchema,{tabId:1,operation:"vision",region});
  assert.throws(()=>validate(spec.inputSchema,{tabId:1,operation:"vision",region:{...region,x:-1}}),/INVALID_ARGUMENT/);
  assert.throws(()=>validate(spec.inputSchema,{tabId:1,operation:"file",path:"forbidden"}),/INVALID_ARGUMENT/);
});

// The old grants cover only individual approvals. A draft transmits text immediately and must be opted in.
test("prefill requires a distinct site grant, never treats Enter as text and refuses expired targets",async()=>{
  const w=await worker();await w.control();
  const draft=(text,extra={})=>w.command("terminal",{operation:"prefill",text,bindingId:"none",...extra});
  const old=["terminalRead","terminalInput","input","capture","terminalVision"];
  await w.policy("standard",old);
  await assert.rejects(draft("demo"),/SITE_PERMISSION_REQUIRED/);
  await w.policy("readonly",[...old,"terminalPrefill"]);
  await assert.rejects(draft("demo"),/SITE_READ_ONLY/);
  await w.policy("standard",[...old,"terminalPrefill"]);
  for(const text of ["a\nb","a\r","a\u001b","token=secret","  ","x".repeat(513)])await assert.rejects(draft(text),/TERMINAL_TEXT_REJECTED/);
  for(const extra of [{approvalId:"x"},{key:"Enter"},{intent:"enter"},{deliveryId:"d"}])await assert.rejects(draft("demo",extra),/INVALID_ARGUMENT/);
  await assert.rejects(draft("demo"),/TERMINAL_BINDING_EXPIRED/);
});

// Refuse the new write before acquiring a tab when either partner still exposes the old workflow.
test("pre-2.2 peers cannot silently enter the new terminal workflow",async()=>{
  const client=new BridgeClient({autoStart:false}),requests=[];
  const old={version:"2.1.0",protocolVersion:3,capabilities:["atomic-session-v1","task-window-v1",
    "site-policy-v1","terminal-v1","terminal-read-v1","terminal-input-v1"]};
  client.request=async(method,path)=>{requests.push(path);return {...old,connected:true,extension:old};};
  try{
    await assert.rejects(client.run("browser_terminal",{tabId:1,agentId:"prefill",bindingId:"b",operation:"prefill",text:"echo TEST"}),
      {code:"UPGRADE_REQUIRED"});
    assert.deepEqual(requests,["/api/status"]);
  }finally{client.close();}
});

// Waiting for one human decision is opt-in. An older peer must refuse before taking the tab
// rather than treating a combined call as a plain prefill with no waiting task.
test("quick approval is bounded and negotiated before claiming a terminal",async()=>{
  const schema=manifest.tools.find(t=>t.name==="browser_terminal").inputSchema;
  const args={tabId:5,agentId:"review",bindingId:"B",operation:"prefill",text:"echo TEST",waitForApprovalMs:45000};
  validate(schema,args);
  for(const ms of [0,1.5,55001])assert.throws(()=>validate(schema,{...args,waitForApprovalMs:ms}),/INVALID_ARGUMENT/);
  const peer={version:"2.2.0",protocolVersion:3,capabilities:["atomic-session-v1","task-window-v1","terminal-v1",
    "terminal-read-v1","terminal-input-v1","terminal-prefill-v1","terminal-screen-guard-v1"]};
  const client=new BridgeClient({autoStart:false}),calls=[];
  client.request=async(method,path)=>{calls.push(path);return {...peer,connected:true,extension:peer};};
  try{
    await assert.rejects(client.run("browser_terminal",args),/terminal-quick-v1/);
    assert.deepEqual(calls,["/api/status"]);
  }finally{client.close();}
});

// A new adapter cannot promise a local screen check through peers which do not advertise it.
test("prefill requires a screen-guard-aware peer before the first write",async()=>{
  const client=new BridgeClient({autoStart:false}),requests=[];
  const legacy={version:"2.2.0",protocolVersion:3,capabilities:["atomic-session-v1","task-window-v1","terminal-v1",
    "terminal-read-v1","terminal-input-v1","terminal-prefill-v1","terminal-quick-v1"]};
  client.request=async(method,path)=>{requests.push(path);return {...legacy,connected:true,extension:legacy};};
  try{
    await assert.rejects(client.run("browser_terminal",{tabId:1,agentId:"local",bindingId:"one",
      operation:"prefill",text:"echo TEST"}),/terminal-screen-guard-v1/);
    assert.deepEqual(requests,["/api/status"]);
  }finally{client.close();}
});
