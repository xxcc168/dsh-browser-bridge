import assert from "node:assert/strict";
import {mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";

// Reuse the native smoke test's disposable extension and debugger; never attach to user tabs.
export async function verifyControlBanner({popup,workerEval,tabId,api,until,artifacts}) {
  const pageEval=(func,arg=null)=>workerEval(`(async()=>{
    const [reply]=await chrome.scripting.executeScript({target:{tabId:${tabId},frameIds:[0]},func:${func.toString()},args:[${JSON.stringify(arg)}]});
    return reply.result;
  })()`);
  const command=(method,params)=>workerEval(`chrome.debugger.sendCommand({tabId:${tabId}},${JSON.stringify(method)},${JSON.stringify(params)}).then(result=>result || true)`);
  const snapshot=()=>pageEval(()=>{
    const ui=globalThis.__dshControlBannerV3;if(!ui?.host.isConnected)return null;
    const bounds=element=>{const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom};};
    return {host:bounds(ui.host),handle:bounds(ui.handle),toggle:bounds(ui.toggle),button:bounds(ui.button),
      viewport:{width:document.documentElement.clientWidth,height:document.documentElement.clientHeight},
      collapsed:ui.collapsed,dragging:!!ui.drag,label:ui.label.textContent,labelWidth:ui.label.getBoundingClientRect().width,
      buttonText:ui.button.textContent,disabled:ui.button.disabled,
      expanded:ui.toggle.getAttribute("aria-expanded"),state:globalThis.__dshControlV3.state,
      count:document.querySelectorAll("[data-dsh-control-ui]").length,closed:ui.host.shadowRoot===null,
      focused:ui.handle.getRootNode().activeElement===ui.handle};
  });
  const fits=view=>view.host.x>=0 && view.host.y>=0 && view.host.right<=view.viewport.width+1 && view.host.bottom<=view.viewport.height+1;
  const visible=view=>{
    assert.ok(view.host.x>=0 && view.host.y>=0,JSON.stringify(view.host));
    assert.ok(view.host.right<=view.viewport.width+1 && view.host.bottom<=view.viewport.height+1,JSON.stringify(view));
    assert.ok(view.toggle.width>0 && view.toggle.right<=view.viewport.width+1);
    if(!view.collapsed)assert.ok(view.button.width>0 && view.button.right<=view.viewport.width+1);
  };
  let pressed=false;
  const mouse=(type,x,y)=>{
    if(type==="mousePressed")pressed=true;if(type==="mouseReleased")pressed=false;
    // Preserve the pressed button during CDP moves so Chromium processes pointer capture.
    return command("Input.dispatchMouseEvent",{type,x,y,button:type==="mouseMoved" && !pressed?"none":"left",buttons:pressed?1:0,clickCount:1});
  };
  const click=async target=>{
    const view=await snapshot(),r=view[target],x=r.x+r.width/2,y=r.y+r.height/2;
    await mouse("mouseMoved",x,y);await mouse("mousePressed",x,y);await mouse("mouseReleased",x,y);
  };
  const key=async(key,code,virtualKey)=>{
    // Chromium needs the Enter character to produce its native button activation/keypress.
    for(const type of ["keyDown","keyUp"])await command("Input.dispatchKeyEvent",{type,key,code,windowsVirtualKeyCode:virtualKey,
      ...(type==="keyDown" && key==="Enter"?{text:"\r",unmodifiedText:"\r"}:{})});
  };
  const drag=async(x,y)=>{
    const view=await snapshot(),start={x:view.handle.x+view.handle.width/2,y:view.handle.y+view.handle.height/2};
    const end={x:start.x+x-view.host.x,y:start.y+y-view.host.y};
    await mouse("mouseMoved",start.x,start.y);await mouse("mousePressed",start.x,start.y);
    for(const progress of [.25,.5,1])await mouse("mouseMoved",start.x+(end.x-start.x)*progress,start.y+(end.y-start.y)*progress);
    await mouse("mouseReleased",end.x,end.y);
    return snapshot();
  };
  const picture=async name=>{
    mkdirSync(artifacts,{recursive:true});
    const png=await command("Page.captureScreenshot",{format:"png"});
    writeFileSync(join(artifacts,name+".png"),Buffer.from(png.data,"base64"));
  };

  const initial=await until(snapshot,"control banner mounted");
  visible(initial);assert.equal(initial.collapsed,false);assert.equal(initial.closed,true);assert.equal(initial.count,1);
  await picture("control-banner-expanded");
  // Native .click()/PointerEvent from page JS must not fold, move, or stop the extension-owned UI.
  await pageEval(()=>{
    const ui=globalThis.__dshControlBannerV3;
    ui.toggle.click();ui.handle.click();ui.button.click();
    for(const [type,x] of [["pointerdown",100],["pointermove",300],["pointerup",300]])
      ui.handle.dispatchEvent(new PointerEvent(type,{bubbles:true,pointerId:1,isPrimary:true,button:0,clientX:x,clientY:100}));
  });
  const synthetic=await snapshot();assert.equal(synthetic.collapsed,false);assert.equal(synthetic.state,"active");
  assert.equal(synthetic.host.x,initial.host.x);assert.equal(synthetic.host.y,initial.host.y);
  const content=await api("/api/tabs/"+tabId+"/content");assert.equal(content.status,200);
  assert.ok(!content.data.text.includes("正在控制此页面"));
  console.log("PASS banner isolation: closed shadow, synthetic events refused, control text excluded from reads");

  await click("toggle");
  const compact=await until(async()=>{const v=await snapshot();return v.collapsed && v;},"trusted collapse");
  assert.equal(compact.expanded,"false");assert.equal(compact.buttonText,"停止控制");assert.equal(compact.disabled,false);
  // The folded view must contain only the draggable dot and expand control, regardless of the task name.
  assert.equal(compact.labelWidth,0);assert.equal(compact.button.width,0);assert.ok(compact.host.width<=100,JSON.stringify(compact));
  assert.ok(compact.host.height<initial.host.height);visible(compact);
  await picture("control-banner-collapsed");
  await click("handle");assert.equal((await snapshot()).collapsed,false);
  await key("Enter","Enter",13);assert.equal((await snapshot()).collapsed,true,JSON.stringify(await snapshot()));
  await key("Enter","Enter",13);assert.equal((await snapshot()).collapsed,false);
  const beforeKey=await snapshot();await key("ArrowLeft","ArrowLeft",37);
  assert.ok(Math.abs((await snapshot()).host.x-beforeKey.host.x+12)<1);
  console.log("PASS banner toggle: trusted clicks/keyboard; collapsed view shows only a dot and expand control");

  const moved=await drag(60,110);assert.ok(Math.abs(moved.host.x-60)<1 && Math.abs(moved.host.y-110)<1,JSON.stringify(moved));
  assert.equal(moved.collapsed,false);assert.equal(moved.dragging,false);visible(moved);
  // A sub-threshold movement remains a click, while a real drag must never trigger folding.
  const jitter=await drag(moved.host.x+2,moved.host.y+1);assert.equal(jitter.collapsed,true);
  const compactMove=await drag(90,140);assert.equal(compactMove.collapsed,true);visible(compactMove);
  assert.ok(Math.abs(compactMove.host.x-90)<1 && Math.abs(compactMove.host.y-140)<1);
  const renewed=await api("/api/sessions",{action:"acquire",tabId});assert.equal(renewed.status,200);
  const retained=await snapshot();assert.equal(retained.count,1);assert.equal(retained.collapsed,true);
  assert.ok(Math.abs(retained.host.x-compactMove.host.x)<1 && Math.abs(retained.host.y-compactMove.host.y)<1);
  await picture("control-banner-dragged");
  console.log("PASS banner drag: threshold, pointer capture, no accidental fold, compact drag and renewal persistence");

  // Changing viewport/name near an edge must keep both the label and control actions visible.
  await drag(retained.viewport.width-compactMove.host.width-12,retained.viewport.height-compactMove.host.height-12);
  await command("Emulation.setDeviceMetricsOverride",{width:360,height:240,deviceScaleFactor:1,mobile:false});
  const resized=await until(async()=>{const v=await snapshot();return v.viewport.width<=360 && v.viewport.height<=240 && fits(v) && v;},"small viewport");visible(resized);
  await click("toggle");const expanded=await snapshot();assert.equal(expanded.collapsed,false);visible(expanded);
  await workerEval(`(async()=>{tabControls.get(${tabId}).agentName='长任务名称'.repeat(30);await updateControlUI(${tabId});return true;})()`);
  const longName=await until(async()=>{const v=await snapshot();return v.label.includes("长任务名称") && v;},"long agent name");visible(longName);
  await picture("control-banner-small-viewport");
  await command("Emulation.clearDeviceMetricsOverride",{});
  await until(async()=>{const v=await snapshot();return v.viewport.width===initial.viewport.width && v;},"viewport restored");
  console.log("PASS banner bounds: resize, expand near edge and long task names keep actions in the viewport");

  await click("toggle");assert.equal((await snapshot()).collapsed,true);
  await click("toggle");assert.equal((await snapshot()).collapsed,false);
  await click("button");
  const paused=await until(async()=>{const v=await snapshot();return v?.state==="paused" && v;},"expanded user stop");
  assert.equal(paused.collapsed,false);assert.equal(paused.buttonText,"请在扩展弹窗恢复");assert.equal(paused.disabled,true);
  const stopped=await api("/api/sessions",{action:"status",tabId});assert.equal(stopped.data.canWrite,false);assert.equal(stopped.data.reason,"CONTROL_STOPPED");
  const refused=await api("/api/sessions",{action:"acquire",tabId});assert.equal(refused.data.code,"CONTROL_STOPPED");
  // Idle stop detaches the native observer. Attach an input driver only to this disposable fixture to verify page clicks cannot restore control.
  await until(()=>workerEval(`chrome.debugger.getTargets().then(targets=>!targets.find(target=>target.tabId===${tabId})?.attached)`),"idle observer detached");
  await workerEval(`chrome.debugger.attach({tabId:${tabId}},'1.3').then(()=>true)`);
  await click("toggle");const foldedPause=await snapshot();assert.equal(foldedPause.collapsed,true);
  assert.equal(foldedPause.labelWidth,0);assert.equal(foldedPause.button.width,0);assert.ok(foldedPause.host.width<=100);
  await click("toggle");await click("button");assert.equal((await snapshot()).state,"paused");
  await workerEval(`chrome.debugger.detach({tabId:${tabId}}).then(()=>true)`);
  await popup(async({clickElement})=>{
    await clickElement(`[...document.querySelectorAll("#tab-list li")].find(el=>el.querySelector(".tabid").textContent==="#${tabId}")?.querySelector("button.control-button")`);
    await until(async()=>!(await snapshot()),"popup allow removes free banner");
  });
  const acquired=await api("/api/sessions",{action:"acquire",tabId});assert.equal(acquired.status,200,JSON.stringify(acquired.data));
  const restored=await until(snapshot,"banner restored after manual allow");assert.equal(restored.count,1);assert.equal(restored.collapsed,false);visible(restored);
  console.log("PASS banner recovery: popup-only recovery; stopped owner is fenced and re-acquire preserves one banner");
}
