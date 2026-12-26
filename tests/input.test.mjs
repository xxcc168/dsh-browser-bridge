import {test} from "node:test";
import assert from "node:assert/strict";
import {worker} from "./worker-fixture.mjs";

// A page with one input and one button. Chrome supplies the accessible name and backend identity.
async function inputPage() {
  const w=await worker(),signals=[];
  const page={backend:77,scrollX:0,scrollY:0,width:800,height:600,dpr:1,scale:1,x:120,y:96};
  w.chrome.debugger.sendCommand=async(target,method,params)=>{
    signals.push({method,params});
    if(method==="DOM.getDocument")return {root:{nodeId:1}};
    if(method==="DOM.querySelector")return {nodeId:11};
    if(method==="Accessibility.getPartialAXTree")return {nodes:[{
      nodeId:"21",backendDOMNodeId:page.backend,role:{value:"button"},name:{value:"执行查询"},value:{value:"never-return"}}]};
    return {};
  };
  w.chrome.scripting.executeScript=async({func})=>{
    let result={url:w.tab.url};
    if(func.name==="snapshotCandidates")result={basis:{...page},candidates:[{selector:"#run",depth:2,tag:"button",visible:true}],total:1};
    if(func.name==="inspectInput")result=page.error?{error:page.error}:{tag:"BUTTON",x:page.x,y:page.y,selector:"#run",
      width:100,height:32,basis:{...page},focused:true};
    return [{documentId:"document-A",frameId:0,result}];
  };
  await w.control();await w.policy("standard",["snapshot","input"]);
  return {...w,page,signals,mouse:()=>signals.filter(x=>x.method==="Input.dispatchMouseEvent").map(x=>x.params.type)};
}
test("a scoped accessibility snapshot supplies ephemeral node references that reject DOM replacement and navigation",async()=>{
  const w=await inputPage();
  const snap=await w.command("snapshot",{role:"button",name:"执行查询"});
  assert.equal(snap.nodes.length,1);assert.equal(snap.nodes[0].name,"执行查询");
  assert.doesNotMatch(JSON.stringify(snap),/never-return|backendDOMNodeId/);
  const ref=snap.nodes[0].ref;
  assert.ok(ref);w.page.backend++;
  await assert.rejects(w.command("click",{mode:"trusted",ref}),/STALE_REFERENCE/);
  w.events.update[0](5,{status:"loading"});
  await assert.rejects(w.command("click",{mode:"trusted",ref}),/STALE_REFERENCE/);
  assert.deepEqual(w.mouse(),[]);
});

test("trusted clicks use one press and release, and refuse obstruction, the banner or stale coordinates",async()=>{
  const w=await inputPage();
  const action={mode:"trusted",selector:"#run"};
  for(const error of ["CONTROL_UI_PROTECTED","TARGET_OCCLUDED","AMBIGUOUS_TARGET"]) {
    w.page.error=error;await assert.rejects(w.command("click",action),new RegExp(error));
  }
  delete w.page.error;
  await assert.rejects(w.command("click",{mode:"trusted",x:10,y:10,basisId:"expired"}),/STALE_COORDINATES/);
  assert.deepEqual(w.mouse(),[]);
  const result=await w.command("click",action);
  assert.equal(result.clicked,true);
  assert.equal(w.mouse().filter(type=>type==="mousePressed").length,1);
  assert.equal(w.mouse().filter(type=>type==="mouseReleased").length,1);
});
test("drag abort after pointer down performs cleanup and stops further input",async()=>{
  const w=await inputPage(),send=w.chrome.debugger.sendCommand;
  w.chrome.debugger.sendCommand=async(t,m,p)=>{
    const result=await send(t,m,p);
    if(p.type==="mousePressed")await w.popup({type:"dsb-stop-control",tabId:5});
    return result;
  };
  await assert.rejects(w.command("drag",{selector:"#run",dx:50,dy:0,steps:4}),/CONTROL_REVOKED|INPUT_INTERRUPTED/);
  assert.deepEqual(w.mouse().slice(-2),["mousePressed","mouseReleased"]);
  assert.equal(w.mouse().filter(t=>t==="mousePressed").length,1);
});
test("typed text cannot claim model verification for an ACE or Monaco buffer",async()=>{
  const w=await inputPage();w.page.error="EDITOR_MODEL_REQUIRED";
  await assert.rejects(w.command("type",{mode:"trusted",selector:".ace_text-input",text:"not confirmed"}),/EDITOR_MODEL_REQUIRED/);
  assert.equal(w.signals.some(c=>c.method==="Input.insertText"),false);
});

test("text insertion reports a verified value only after complete readback and rejects privileged shortcuts",async()=>{
  const w=await inputPage(),original=w.chrome.scripting.executeScript;
  w.chrome.scripting.executeScript=async options=>{
    const reply=await original(options);
    if(options.func.name==="inspectInput" && options.args[0].phase==="verifyType")
      Object.assign(reply[0].result,{length:4,verified:options.args[0].expectedValue==="中\nAB"});
    return reply;
  };
  const answer=await w.command("type",{mode:"trusted",selector:"#run",text:"中\nAB"});
  assert.equal(answer.verified,true);assert.equal(answer.length,4);
  assert.equal(w.signals.filter(x=>x.method==="Input.insertText").length,1);
  await assert.rejects(w.command("type",{mode:"trusted",selector:"#run",text:"will not persist"}),/STATE_MISMATCH/);
  await assert.rejects(w.command("key",{mode:"trusted",key:"w",modifiers:["Control"]}),/KEY_UNSUPPORTED/);
});

test("trusted input waits for an explicit single target and refuses an unstable basis",async()=>{
  const w=await inputPage(),snap=await w.command("snapshot");
  w.page.scrollY=100;
  await assert.rejects(w.command("click",{mode:"trusted",basisId:snap.basis.id,x:128,y:50}),/STALE_COORDINATES/);
  await assert.rejects(w.command("click",{mode:"trusted",selector:"#run",ref:snap.nodes[0].ref}),/AMBIGUOUS_LOCATOR/);
  assert.deepEqual(w.mouse(),[]);
});
test("a drag with a failed endpoint condition cannot claim success",async()=>{
  const w=await inputPage();
  await assert.rejects(w.command("drag",{selector:"#run",steps:1,dx:40,verifySelector:"#run",
    verifyAttribute:"data-x",expectedValue:"40"}),/DRAG_MISMATCH/);
  assert.equal(w.mouse().filter(name=>name==="mouseReleased").length,1);
});

// A Chromium debugger notification can resize the viewport immediately after attach, before any button is pressed.
test("trusted click waits for an initial viewport transition without replaying the press",async()=>{
  const w=await inputPage(),original=w.chrome.scripting.executeScript;
  let samples=0;
  w.chrome.scripting.executeScript=async options=>{
    if(options.func.name==="inspectInput" && ++samples===2)w.page.height-=44;
    return original(options);
  };
  const r=await w.command("click",{selector:"#run",mode:"trusted"});
  assert.equal(r.clicked,true);assert.ok(samples>=3);
  assert.equal(w.mouse().filter(t=>t==="mousePressed").length,1);
  assert.equal(w.mouse().filter(t=>t==="mouseReleased").length,1);
});

// The settling window applies only to a resizing viewport, not to a moving target, replacement or stale coordinates.
test("trusted clicks reject independent movement and replacement during viewport settling",async()=>{
  for(const replace of [false,true]){
    const w=await inputPage(),original=w.chrome.scripting.executeScript;let n=0;
    w.chrome.scripting.executeScript=async options=>{
      if(options.func.name!=="inspectInput")return original(options);
      if(++n===2){if(replace)w.page.height-=44;else w.page.x+=40;}
      const list=await original(options);list[0].result.nodeId=replace?n:1;return list;
    };
    await assert.rejects(w.command("click",{mode:"trusted",selector:"#run"}),/STALE_REFERENCE|TARGET_MOVED/);
    assert.deepEqual(w.mouse(),[]);
  }
});

// A height change that never settles is not permission to pick a new target or replay any event.
test("a continuously changing viewport declines the click before pointer dispatch",async()=>{
  const w=await inputPage(),run=w.chrome.scripting.executeScript;
  w.chrome.scripting.executeScript=async opts=>{
    if(opts.func.name==="inspectInput")w.page.height--;
    return run(opts);
  };
  await assert.rejects(w.command("click",{selector:"#run",mode:"trusted"}),/TARGET_MOVED/);
  assert.deepEqual(w.mouse(),[]);
});
