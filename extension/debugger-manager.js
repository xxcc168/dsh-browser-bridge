// One Chrome debugger target per tab. Tokens are internal, never passed to the bridge or a page.
const debugTargets=new Map(),debugBlocked=new Set(),debugTails=new Map(),debugEventSinks=new Set();
const debugReady=chrome.storage.session.get({dshDebugBlocked:[]}).then(state=>{
  for(const id of state.dshDebugBlocked || [])debugBlocked.add(id);
});
function saveDebugStops(){return chrome.storage.session.set({dshDebugBlocked:[...debugBlocked]});}
function debuggerStatus(tabId) {
  const target=debugTargets.get(tabId);
  return {attached:!!target?.attached,blocked:debugBlocked.has(tabId),generation:target?.generation || null,
    purposes:[...new Set([...(target?.tokens || [])].map(token=>token.purpose))]};
}
// Serialize attach/detach only. An outstanding page action must not prevent native dialog recovery.
async function debugSerial(tabId,job) {
  const next=(debugTails.get(tabId) || debugReady).catch(()=>{}).then(job);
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
    if(!chrome.debugger || !await chrome.permissions.contains({permissions:["debugger"]}))throw new Error("DEBUGGER_UNAVAILABLE");
    let target=debugTargets.get(tabId);
    if(!target) {
      target={tokens:new Set(),generation:crypto.randomUUID(),attached:false};
      debugTargets.set(tabId,target);
      try {
        await chrome.debugger.attach({tabId},"1.3");
        if(debugTargets.get(tabId)!==target)throw new Error("DEBUGGER_DETACHED");
        target.attached=true;
      } catch {
        if(debugTargets.get(tabId)===target)debugTargets.delete(tabId);
        throw new Error("DEBUGGER_UNAVAILABLE: 无法附加，请检查权限、页面类型及开发者工具占用");
      }
    }
    const token={tabId,purpose,generation:target.generation};target.tokens.add(token);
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
  if(reason!=="target_closed"){debugBlocked.add(id);void saveDebugStops();}
  void invalidateTab(id,"detach");
});
cleanupHooks.add((id,reason)=>{
  if(reason==="removed"){debugTargets.delete(id);if(debugBlocked.delete(id))return saveDebugStops();}
});
// Capture a single immutable document identity before routing an enhanced operation.
// The same checks run again before every CDP input, and after waits or cross-process reads.
async function executeEnhanced(cmd,tab,feature) {
  const id=tab.id,epoch=tabGeneration(id),url=tab.url;
  if(cmd.frameId!==undefined && cmd.frameId!==0)throw new Error("FRAME_UNSUPPORTED: 此能力仅支持顶层文档");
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
    if(current.url!==url || (current.pendingUrl && current.pendingUrl!==url))throw new Error("STALE_PAGE: 页面正在切换");
    check();return current;
  };
  const ctx={id,cmd,tab,epoch,url,origin:siteOrigin(url),check,guard};
  await guard();
  if(!feature.passive) {
    assertNativeDialogClear(id);
    const [probe]=await chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},func:()=>({url:location.href})});
    if(!probe?.documentId || probe.result?.url!==url || (cmd.documentId!==undefined && cmd.documentId!==probe.documentId))
      throw new Error("STALE_DOCUMENT: 请重新获取文档或控件快照");
    ctx.documentId=probe.documentId;
    const running=runningControls.get(cmd.commandId);
    if(running){running.documentId=probe.documentId;await persistControls();}
    ctx.inject=async(func,args=[],world="ISOLATED")=>{
      await guard();check();assertNativeDialogClear(id);
      const [result]=await chrome.scripting.executeScript({target:{tabId:id,documentIds:[ctx.documentId]},func,args,world});
      check();
      if(!result || result.documentId!==ctx.documentId || result.frameId!==0 || result.error)throw new Error("STALE_DOCUMENT");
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
    const value=await debugCommand(token,method,params);
    check();checkDebugger(token);return value;
  };
  await guard();check();
  return feature.run(ctx);
}
