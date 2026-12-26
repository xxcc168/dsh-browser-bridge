// One Chrome debugger target per tab. Tokens are internal, never passed to the bridge or a page.
const debugFailures=new Map(),debugTargets=new Map(),debugBlocked=new Set(),debugTails=new Map(),debugEventSinks=new Set();
// Only the tab IDs needed to tear down DSH-owned targets survive a worker restart.
// A surviving debugger can otherwise reject a second attach even after all JS tokens have expired.
function persistDebugSessions() {
  return chrome.storage.session.set({dshDebugAttached:[...debugTargets].filter(([,t])=>t.attached).map(([id])=>id)});
}
async function cleanPreviousTarget(tabId) {
  if(!Number.isInteger(tabId) || !await chrome.tabs.get(tabId).catch(()=>null))return;
  let timer;
  try {
    // Only our existing extension session can acknowledge this cleanup. Never attach to probe a tab.
    await Promise.race([chrome.debugger.sendCommand({tabId},"Network.disable"),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("cleanup timeout")),2000);})]);
    await chrome.debugger.detach({tabId});
  }catch {
    // A user may have canceled while the worker was unavailable. A popup decision is required.
    debugBlocked.add(tabId);
  }finally{clearTimeout(timer);}
}
const debugReady=Promise.all([chrome.storage.session.get({dshDebugBlocked:[],dshDebugAttached:[]}),chrome.storage.local.get({dshDebugBlocked:[]})])
  .then(async ([session,local])=>{
    for(const id of new Set([...(session.dshDebugBlocked || []),...(local.dshDebugBlocked || [])]))
      if(await chrome.tabs.get(id).catch(()=>null))debugBlocked.add(id);
    if(session.dshDebugAttached?.length) {
      await Promise.all(session.dshDebugAttached.map(cleanPreviousTarget));
      await saveDebugStops();
      await persistDebugSessions();
    }
  });
function saveDebugStops() {
  // A debugger canceled by the user stays canceled after reload until confirmed in the popup.
  const state={dshDebugBlocked:[...debugBlocked]};
  return Promise.all([chrome.storage.session.set(state),chrome.storage.local.set?.(state)]);
}
function debuggerStatus(tabId) {
  const target=debugTargets.get(tabId);
  return {attached:!!target?.attached,blocked:debugBlocked.has(tabId),
    reason:debugBlocked.has(tabId)?"DEBUGGER_STOPPED":debugFailures.get(tabId) || null,generation:target?.generation || null,
    purposes:[...new Set([...(target?.tokens || [])].map(token=>token.purpose))]};
}
// Serialize attach/detach only. An outstanding page action must not prevent native dialog recovery.
async function debugSerial(tabId,job) {
  const next=(debugTails.get(tabId)?.catch(()=>{}) || Promise.resolve()).then(()=>debugReady).then(job);
  debugTails.set(tabId,next);
  try{return await next;}finally{if(debugTails.get(tabId)===next)debugTails.delete(tabId);}
}
function checkDebugger(token) {
  const target=debugTargets.get(token.tabId);
  if(!target?.attached || !target.tokens.has(token) || debugBlocked.has(token.tabId))
    throw new Error("DEBUGGER_DETACHED: 调试连接已变化，旧引用失效");
}
async function acquireDebugger(tabId,purpose) {
  return debugSerial(tabId,async()=>{
    if(debugBlocked.has(tabId))throw new Error("DEBUGGER_STOPPED: 请在扩展弹窗恢复此标签的调试");
    if(!chrome.debugger || !await chrome.permissions.contains({permissions:["debugger"]})) {
      debugFailures.set(tabId,"DEBUGGER_UNAVAILABLE");throw new Error("DEBUGGER_UNAVAILABLE");
    }
    let target=debugTargets.get(tabId);
    if(!target) {
      target={tokens:new Set(),generation:crypto.randomUUID(),attached:false};
      debugTargets.set(tabId,target);
      try {
        await chrome.debugger.attach({tabId},"1.3");
        if(debugTargets.get(tabId)!==target)throw new Error("DEBUGGER_DETACHED");
        // A fresh attach can temporarily change the visible page height while Chrome displays its notification.
        target.attached=true;target.attachedAt=Date.now();
        await persistDebugSessions();
        if(debugTargets.get(tabId)!==target || debugBlocked.has(tabId))throw new Error("DEBUGGER_DETACHED");
        debugFailures.delete(tabId);
      } catch {
        if(debugTargets.get(tabId)===target) {
          debugTargets.delete(tabId);
          if(target.attached)await chrome.debugger.detach({tabId}).catch(()=>{});
        }
        debugFailures.set(tabId,"DEBUGGER_UNAVAILABLE");
        throw new Error("DEBUGGER_UNAVAILABLE: 无法附加，请检查权限、页面类型及开发者工具占用");
      }
    }
    const token={tabId,purpose,generation:target.generation,attachedAt:target.attachedAt};target.tokens.add(token);
    return token;
  });
}
function debugCommand(token,method,params={}) {
  checkDebugger(token);
  return chrome.debugger.sendCommand({tabId:token.tabId},method,params);
}
async function releaseDebugger(token) {
  if(!token)return;
  return debugSerial(token.tabId,async()=>{
    const target=debugTargets.get(token.tabId);
    if(!target?.tokens.delete(token) || target.tokens.size)return;
    debugTargets.delete(token.tabId);
    await chrome.debugger.detach({tabId:token.tabId}).catch(()=>{});
    await persistDebugSessions();
  });
}
chrome.debugger?.onEvent.addListener((source,method,params)=>{
  if(source.sessionId || !debugTargets.get(source.tabId)?.attached)return;
  for(const listener of debugEventSinks)listener(source.tabId,method,params);
});
chrome.debugger?.onDetach.addListener((source,reason)=>{
  const id=source.tabId;
  if(source.sessionId || !debugTargets.delete(id))return;
  // A user cancel or developer tools takeover is not an invitation to retry on the next heartbeat.
  if(reason!=="target_closed"){debugBlocked.add(id);void saveDebugStops().catch(()=>{});}
  void persistDebugSessions().catch(()=>{});
  void invalidateTab(id,"detach");
});
cleanupHooks.add((id,reason)=>{
  if(reason==="removed"){
    debugFailures.delete(id);
    const removed=debugTargets.delete(id),blocked=debugBlocked.delete(id);
    return Promise.all([removed && persistDebugSessions(),blocked && saveDebugStops()]);
  }
});
// Capture a single immutable document identity before routing an enhanced operation.
// The same checks run again before every CDP input, and after waits or cross-process reads.
async function executeEnhanced(cmd,tab,feature) {
  const id=tab.id,epoch=tabGeneration(id),url=tab.url;
  const frame=cmd.frameId ?? 0;
  if(frame!==0){
    // Only ordinary CSS-targeted input can be translated. AX handles, drag paths and image coordinates are top-level.
    if(feature.group!=="input" || !["click","type","hover","key"].includes(cmd.action) || !cmd.selector ||
       cmd.mode!=="trusted" || cmd.basisId || cmd.ref || cmd.name!==undefined || cmd.role!==undefined || cmd.editor)
      throw Error("FRAME_UNSUPPORTED: 子页可信输入需要单一 CSS 定位");
    if(publicTabLocation(tab).redacted)throw Error("TERMINAL_REVIEW_REQUIRED: 运维页须通过终端确认流程");
    if(!cmd.documentId)throw Error("FRAME_DOCUMENT_REQUIRED: 先用 browser_frames 确认当前子文档");
  }
  if(cmd.expectedUrl!==undefined && cmd.expectedUrl!==url)throw new Error("STALE_PAGE: URL 已变化");
  const check=()=>{
    ownsCommand({command:cmd,leaseId:cmd.leaseId,owner:cmd.owner});
    if(cmd.deadline && Date.now()>=cmd.deadline)throw new Error("DEADLINE_EXCEEDED: 操作已过期");
    if(epoch!==tabGeneration(id))throw new Error("STALE_PAGE: 文档、调试连接或授权已变化");
    checkSite(id,url,feature.read,feature.group);
  };
  const guard=async()=>{
    check();
    const current=await chrome.tabs.get(id);
    checkTaskWindow(tab.windowId,current.windowId);
    if(frame && !current.active)throw Error("FOCUS_CHANGED: 请先激活目标标签");
    if(current.url!==url || (current.pendingUrl && current.pendingUrl!==url))throw new Error("STALE_PAGE: 页面正在切换");
    check();return current;
  };
  const ctx={id,cmd,tab,epoch,url,origin:siteOrigin(url),check,guard};
  await guard();
  if(!feature.passive) {
    assertNativeDialogClear(id);
    const [probe]=await chrome.scripting.executeScript({target:{tabId:id,frameIds:[frame]},func:()=>({url:location.href})});
    if(!probe?.documentId || probe.frameId!==frame || !probe.result?.url)throw Error("FRAME_UNAVAILABLE");
    if(frame){
      if(siteOrigin(probe.result.url)!==ctx.origin)throw Error("FRAME_UNSUPPORTED: 仅限同源子页");
      if(publicTabLocation(probe.result).redacted)throw Error("TERMINAL_REVIEW_REQUIRED");
      checkSite(id,probe.result.url,false,"input");
    }
    if((!frame && probe.result.url!==url) || (cmd.documentId!==undefined && cmd.documentId!==probe.documentId))
      throw new Error("STALE_DOCUMENT: 请重新获取文档或控件快照");
    ctx.documentId=probe.documentId;ctx.frameId=frame;
    const running=runningControls.get(cmd.commandId);
    if(running){running.documentId=probe.documentId;await persistControls();}
    ctx.inject=async(func,args=[],world="ISOLATED")=>{
      await guard();check();assertNativeDialogClear(id);
      const [result]=await chrome.scripting.executeScript({target:{tabId:id,documentIds:[ctx.documentId]},func,args,world});
      check();
      if(!result || result.documentId!==ctx.documentId || result.frameId!==frame || result.error)throw new Error("STALE_DOCUMENT");
      return result.result;
    };
  }
  ctx.acquire=async purpose=>{
    await guard();check();
    const token=await acquireDebugger(id,purpose);
    try {check();checkDebugger(token);return token;}catch(error){await releaseDebugger(token);throw error;}
  };
  ctx.send=async(token,method,params)=>{
    await guard();check();assertNativeDialogClear(id);
    if(ctx.confirmChild)await ctx.confirmChild();
    const value=await debugCommand(token,method,params);
    check();checkDebugger(token);return value;
  };
  await guard();check();
  return feature.run(ctx);
}
