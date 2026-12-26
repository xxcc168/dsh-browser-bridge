import assert from "node:assert/strict";

// Local editor contract fixtures, not shipped editor libraries. Track mutating API calls and model identity.
export const inputHtml=`
<style>
#controls{display:flex;gap:8px;align-items:center}#controls button{padding:5px}
#covered{position:relative}#cover{position:absolute;inset:0;background:grey}
#editors>div{display:inline-block;padding:6px;background:#fafafa;margin:2px}
#drag{width:48px;background:#bbdefb;touch-action:none;padding:8px}
</style>
<div id="controls"><button id="trusted" aria-label="执行一次">执行</button>
<textarea id="note">旧内容</textarea><input id="password" type=password value="HIDDEN_VALUE">
<span id="covered"><button id="bottom">不能被点</button><span id="cover"></span></span>
<button class="twice">重复</button><button class="twice">重复</button></div>
<div id="editors"><div class="ace_editor" id="ace">ACE model<textarea class="ace_text-input" hidden></textarea></div>
<div class="monaco-editor" id="monaco">Monaco model</div><div id="absent">No model</div></div>
<div id="drag" data-x="0">拖动</div>
<script>
const log={clicks:0,moves:0,keys:0,input:0,ace:"已有内容",monaco:"old",undo:0};window.fixtureLog=log;
const button=document.querySelector("#trusted"),note=document.querySelector("#note"),drag=document.querySelector("#drag");
button.onclick=e=>{if(e.isTrusted)log.clicks++};
button.onmouseenter=e=>{if(e.isTrusted)log.moves++};
note.oninput=e=>{if(e.isTrusted)log.input++};
note.onkeydown=e=>{if(e.isTrusted && e.key==="End")log.keys++};
drag.onpointerdown=e=>{if(e.isTrusted){drag.setPointerCapture(e.pointerId);log.start=e.clientX;}};
drag.onpointermove=e=>{if(e.buttons)log.moves++};
drag.onpointerup=e=>{if(e.isTrusted)drag.dataset.x=String(Math.round(e.clientX-log.start));};
const aceEl=document.querySelector("#ace"),monacoEl=document.querySelector("#monaco");
aceEl.env={editor:{container:aceEl,getValue:()=>log.ace,selectAll(){},getSelectionRange:()=>({all:true}),
  session:{replace(range,text){if(range.all)log.ace=text;}}}};
const model={getFullModelRange:()=>({full:true}),getValue:()=>log.monaco};
const instance={getDomNode:()=>monacoEl,getModel:()=>model,pushUndoStop:()=>log.undo++,
  executeEdits(source,[edit]){if(!edit.range.full)return false;log.monaco=edit.text;return true;}};
window.monaco={editor:{getEditors:()=>[instance]}};
</script>`;
export async function verifyInputs({popup,tabId,call,workerEval,until}) {
  const read=expression=>workerEval(`chrome.scripting.executeScript({target:{tabId:${tabId}},world:"MAIN",func:()=>${expression}}).then(r=>r[0].result)`);
  await popup(({grant})=>grant(tabId,"standard",["observe","snapshot","input"]));
  const snap=await call("snapshot",{root:"#controls",depth:5});
  assert.doesNotMatch(JSON.stringify(snap),/HIDDEN_VALUE|停止控制|允许旧任务/);
  const target=snap.nodes.find(n=>n.name==="执行一次" && n.role==="button");
  assert.ok(target,JSON.stringify(snap));
  const mode="trusted";
  await call("wait",{selector:"#trusted",strict:true});
  await call("hover",{mode,role:"button",name:"执行一次",root:"#controls"});
  await call("click",{mode,ref:target.ref,documentId:snap.documentId});
  await until(()=>read("window.fixtureLog.clicks===1"),"trusted single click");
  assert.equal((await call("click",{mode,selector:"#bottom"},false)).code,"TARGET_OCCLUDED");
  assert.equal((await call("click",{mode,selector:".twice"},false)).code,"AMBIGUOUS_TARGET");
  assert.equal((await call("click",{mode,selector:"[data-dsh-control-ui]"},false)).code,"CONTROL_UI_PROTECTED");
  await read("document.getElementById('trusted').replaceWith(document.getElementById('trusted').cloneNode(true))");
  assert.equal((await call("click",{mode,ref:target.ref},false)).code,"STALE_REFERENCE");
  assert.equal(await read("window.fixtureLog.clicks"),1);
  console.log("PASS real AX snapshot, ref identity, unique name, obstruction, control banner and click count");
  for(const text of ["第一次\ncase one","第二次\n中文🙂"]) {
    const typed=await call("type",{selector:"#note",mode,text});
    assert.equal(typed.verified,true);assert.equal(await read("document.querySelector('#note').value"),text);
    for(const editor of ["ace","monaco"]) {
      const model=await call("type",{selector:"#"+editor,editor,text});
      assert.equal(model.verification,"editor_model");assert.equal(await read("window.fixtureLog."+editor),text);
    }
  }
  await call("key",{selector:"#note",mode,key:"End"});
  const counters=await read("window.fixtureLog");
  // A single insertText containing newlines can generate multiple trusted input events in Chromium.
  // Each replacement was independently verified as exact above, and the worker test counts insertText calls.
  assert.equal(counters.keys,1);assert.ok(counters.input>=2);assert.equal(counters.undo,4);assert.ok(counters.moves>=1);
  assert.equal((await call("type",{selector:"#absent",editor:"auto",text:"no model"},false)).code,"EDITOR_MODEL_UNAVAILABLE");
  console.log("PASS real trusted input and key events, ACE/Monaco model contract fixtures, unverified editor rejected");
  const drag=await call("drag",{selector:"#drag",dx:92,steps:5,verifySelector:"#drag",verifyAttribute:"data-x",expectedValue:"92"});
  assert.equal(drag.released,true);assert.equal(drag.verified,true,JSON.stringify(drag));assert.equal(drag.trajectoryVerified,false);
  console.log("PASS real drag release and endpoint");
  // Couple model verification to the same network/result checks used for the stale-table regression.
  const observation=await call("observe",{operation:"start",path:"/api/query",method:"POST",resultSelector:"#data",
    versionAttribute:"data-version",successSelector:"#success"});
  const typed=await call("type",{selector:"#ace",editor:"ace",text:"fixture only\nsecond line"});
  assert.equal(typed.verified,true);
  const action=await call("click",{selector:"#run",mode,observationId:observation.observationId});
  const result=await call("events",{...action.observation,timeout:2000});assert.equal(result.verdict.verified,true,JSON.stringify(result));
  await call("observe",{operation:"stop",observationId:observation.observationId});
  console.log("PASS real editor fixture to single trusted query and verified result");
}
