import {test} from "node:test";
import assert from "node:assert/strict";
import {worker} from "./worker-fixture.mjs";
import {BridgeClient} from "../lib/runtime.js";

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
