// Extension-owned control state. Never accept a stop/allow request from page JS.
const tabControls=new Map(),runningControls=new Map(),blockedOwners=new Map();
const tabGenerations=new Map();
const controlBannerJobs=new Map();
// Task affinity outlives individual tab leases, but never crosses a browser session.
const taskWindows=new Map(),firstWindowClaims=new Map();
// In-flight grants are keyed by the actual request object so revoking a lease cancels every waiting copy.
const installingControls=new Set();
function checkTaskWindow(bound,actual) {
  if(bound!==undefined && bound!==actual)throw new Error(`WINDOW_SCOPE_MISMATCH: 本任务已绑定窗口 ${bound}，不能操作窗口 ${actual}`);
}
// Only a bridge envelope can supply a prior restriction. Never honor hints from page arguments
// or overwrite a locally confirmed binding. This restores no leases, handles or permissions.
function restrictTaskWindow(owner,windowId) {
  if(!owner || !Number.isInteger(windowId) || windowId<0)return;
  checkTaskWindow(taskWindows.get(owner),windowId);
  taskWindows.set(owner,windowId);
}
async function useTaskWindow(owner,leaseId,useTab) {
  // Only the first successful grant/open chooses the window. Concurrent first calls wait for that decision.
  while(firstWindowClaims.has(owner))await firstWindowClaims.get(owner).catch(()=>{});
  if(taskWindows.has(owner))return useTab(taskWindows.get(owner));
  const first=Promise.resolve().then(()=>useTab(undefined)).then(async tab=>{
    let bound;
    try {bound=await persistControls({owner,tabId:tab.id,windowId:tab.windowId,leaseId});}
    catch {
      // Never acknowledge an unpersisted window. Opening may already have created this tab; do not close or replay it.
      if(tabControls.get(tab.id)?.id===leaseId)await revokeLocal(tab.id,"window_storage_failed");
      throw new Error(`WINDOW_SCOPE_STORAGE_FAILED: 窗口 ${tab.windowId} 的绑定未保存，请核对标签 ${tab.id}，勿自动重试`);
    }
    if(!bound)throw new Error(`CONTROL_REVOKED: 标签 ${tab.id} 的首次控制在保存窗口时已撤销或过期`);
    return tab;
  }).finally(()=>firstWindowClaims.delete(owner));
  firstWindowClaims.set(owner,first);return first;
}
function tabGeneration(tabId) {
  if(!tabGenerations.has(tabId))tabGenerations.set(tabId,crypto.randomUUID());
  return tabGenerations.get(tabId);
}
// Only the worker needs identifiers embedded in connection links. Publish the route, never login arguments.
function publicTabLocation(tab){
  const url=tab?.url || "",title=tab?.title || "";
  try{
    const p=new URL(url);
    const route=/^(.*?\/(?:luna|koko\/connect|lion\/connect))(?:\/|$)/i.exec(p.pathname);
    if(route)return {url:p.origin+route[1]+"/",title:"JumpServer",redacted:true};
  }catch{/* Ordinary non-web locations keep their existing display metadata. */}
  return {url,title};
}
function sessionSnapshot(tab,owner) {
  const l=tabControls.get(tab.id);
  const guarded=typeof protectTabInfo==="function"?protectTabInfo(tab):null;
  const site=guarded?{mode:"deny"}:typeof siteSnapshot==="function"?siteSnapshot(tab):undefined;
  return {site,page:typeof pageDisposition==="function"?pageDisposition(tab.id,owner):undefined,boundWindowId:taskWindows.get(owner) ?? null,tab:guarded || {id:tab.id,windowId:tab.windowId,...publicTabLocation(tab),status:tab.status || "",generation:tabGeneration(tab.id)},
    control:l?{id:l.id,owner:l.owner,agentName:l.agentName,state:l.state,expiresAt:l.expiresAt}:null,
    blocked:!!blockedOwners.get(tab.id)?.has(owner),
    running:[...runningControls.values()].filter(r=>r.tabId===tab.id).length,
    dialog:!guarded && typeof nativeDialogSnapshot==="function"?nativeDialogSnapshot(tab.id):undefined};
}
let controlInstance=null,controlStoreTail=Promise.resolve();
// Installation reload clears storage.session. Retain only manual blocks, never a positive grant,
// script argument, lease credential, URL, file, dialog or owner display name.
async function saveUserStops() {
  if(!chrome.storage.local?.set)return;
  const dshUserStops=[...blockedOwners].map(([tabId,owners])=>({tabId,owners:[...owners]}));
  await chrome.storage.local.set({dshUserStops});
}
const controlReady=Promise.all([
  chrome.storage.session.get({dshControls:[],dshBlocked:[],dshRunning:[],dshTaskWindows:[]}),
  chrome.storage.local?.get({dshUserStops:[]}),
]).then(async ([saved,local])=>{
  for(const [owner,windowId] of saved.dshTaskWindows)taskWindows.set(owner,windowId);
  for(const l of saved.dshControls){l.state="stopping";l.reason="worker_restarted";tabControls.set(l.tabId,l);}
  for(const item of saved.dshBlocked)blockedOwners.set(item.tabId,new Set(item.owners));
  for(const item of local?.dshUserStops || []) {
    if(!await chrome.tabs.get(item.tabId).catch(()=>null))continue;
    blockedOwners.set(item.tabId,new Set([...(blockedOwners.get(item.tabId) || []),...item.owners]));
  }
  // A lost worker cannot prove injected async JS stopped. Retain unresolved work.
  for(const r of saved.dshRunning)runningControls.set(r.id,{...r,orphaned:true});
});
function persistControls(binding) {
  const snapshot={dshControls:[...tabControls.values()],dshBlocked:[...blockedOwners].map(([tabId,owners])=>({tabId,owners:[...owners]})),
    dshRunning:[...runningControls.values()].map(r=>({id:r.id,tabId:r.tabId,leaseId:r.leaseId,documentId:r.documentId,frameId:r.frameId}))};
  const write=controlStoreTail.then(async()=>{
    if(!binding)return chrome.storage.session.set(snapshot);
    const {owner,tabId,windowId,leaseId}=binding;
    if(!activeControl(tabId,owner,leaseId))return false;
    // Only committed bindings enter other writes. A stop during set() wins, including on worker restart.
    await chrome.storage.session.set({...snapshot,dshTaskWindows:[...taskWindows,[owner,windowId]]});
    if(!activeControl(tabId,owner,leaseId)){
      await chrome.storage.session.set({dshTaskWindows:[...taskWindows]});return false;
    }
    taskWindows.set(owner,windowId);return true;
  });
  controlStoreTail=write.catch(()=>{});return binding?write:controlStoreTail;
}
function controlSnapshot() {
  return {controls:[...tabControls.values()].map(l=>({...l,sessionId:l.id,agentName:l.agentName})),
    blocked:[...blockedOwners].map(([tabId,owners])=>({tabId,owners:[...owners]}))};
}
// A lease must still be current after asynchronous work, including the first window's storage write.
function activeControl(tabId,owner,leaseId) {
  const l=tabControls.get(tabId);
  return !!l && l.id===leaseId && l.owner===owner && l.state==="active" && l.expiresAt>Date.now();
}
function ownsCommand(msg) {
  const tabId=msg.command?.tabId;
  if(tabId===undefined || ["listTabs","getActive","ping"].includes(msg.command?.action))return;
  if(!activeControl(tabId,msg.owner,msg.leaseId))
    throw new Error("CONTROL_REVOKED: 当前任务没有有效页面控制权");
}
function scheduleControlBanner(tabId,info) {
  const generation=tabGeneration(tabId),previous=controlBannerJobs.get(tabId);
  if(previous?.generation===generation){previous.next=info;return;}
  const job={generation,next:info};controlBannerJobs.set(tabId,job);
  // At most one injection per current document is pending; renewals replace only its latest state.
  void (async()=>{
    while(job.next && controlBannerJobs.get(tabId)===job) {
      const latest=job.next;job.next=null;
      await chrome.scripting.executeScript({target:{tabId,allFrames:true},func:renderControl,args:[latest]}).catch(()=>{});
    }
  })().finally(()=>{if(controlBannerJobs.get(tabId)===job)controlBannerJobs.delete(tabId);});
}
async function updateControlUI(tabId) {
  const l=tabControls.get(tabId);
  const paused=blockedOwners.has(tabId);
  const state=l?.state || (paused?"paused":"free");
  // Browser badges remain available when the native modal prevents a page banner refresh.
  const native=typeof nativeDialogSnapshot==="function"?nativeDialogSnapshot(tabId):null;
  const blocker=native?.active?(native.known?"原生 "+native.active.type+(native.active.blank?"（空正文）":""):"原生弹窗待核验"):
    native?.blocked?"页面脚本阻塞，待核验":"";
  const badge=state==="active"?(blocker?"阻":"AI"):state==="stopping"?"…":paused?"停":"";
  await chrome.action.setBadgeText({tabId,text:badge}).catch(()=>{});
  await chrome.action.setBadgeBackgroundColor({tabId,color:state==="active"?"#166534":"#b45309"}).catch(()=>{});
  await chrome.action.setTitle({tabId,title:l?l.agentName+" · "+(blocker || (state==="active"?"正在控制":"正在停止")):"DSH Browser Bridge"}).catch(()=>{});
  const info={leaseId:l?.id || "",state,agentName:l?.agentName || "",expiresAt:l?.expiresAt || 0,connected:ws?.readyState===WebSocket.OPEN};
  // The isolated-world guard reaches all injectable frames. The banner is top-frame only.
  // The page banner is best-effort: a native modal must not delay stop/grant acknowledgements.
  const banner=controlBannerJobs.get(tabId);if(banner)banner.next=info;
  if(typeof nativeDialogSnapshot!=="function" || (!nativeDialogSnapshot(tabId).active && !nativeDialogSnapshot(tabId).blocked))
    scheduleControlBanner(tabId,info);
}
function renderControl(info) {
  globalThis.__dshControlV3=info;
  if(window!==window.top)return;
  const key="__dshControlBannerV3";
  let ui=globalThis[key];
  if(info.state==="free"){ui?.finishDrag();ui?.host.remove();return;}
  if(!ui) {
    const host=document.createElement("div");
    host.setAttribute("data-dsh-control-ui","");
    // Keep placement in the isolated world; dragging never writes page storage or exposes control IDs.
    host.style.cssText="all:initial!important;position:fixed!important;top:0!important;left:0!important;right:auto!important;width:max-content!important;z-index:2147483647!important;pointer-events:auto!important";
    const shadow=host.attachShadow({mode:"closed"});
    const style=document.createElement("style");
    style.textContent=`
      :host{color-scheme:light}
      .bar{box-sizing:border-box;font:13px/1.5 system-ui,'Microsoft YaHei',sans-serif;background:#16342b;color:white;
        padding:10px 12px;border-radius:10px;box-shadow:0 3px 14px #0003;display:flex;gap:8px;align-items:center;
        max-width:min(520px,calc(100vw - 24px));transition:box-shadow 120ms ease-out}
      .bar[data-state="paused"],.bar[data-state="stopping"],.bar[data-state="offline"]{background:#633f18}
      .bar[data-dragging="true"]{box-shadow:0 6px 22px #0005}
      button{font:inherit;border:1px solid #fff8;background:#ffffff15;color:inherit;border-radius:6px;padding:4px 8px;cursor:pointer}
      button:focus-visible{outline:2px solid white;outline-offset:2px}button:disabled{cursor:default;opacity:.65}
      .handle{display:flex;gap:8px;align-items:center;min-width:0;border:0;background:transparent;padding:4px 2px;
        cursor:grab;touch-action:none;user-select:none;text-align:left}
      .bar[data-dragging="true"] .handle{cursor:grabbing}
      .dot{width:8px;height:8px;border-radius:50%;background:#86efac;flex:none}
      .bar[data-state="paused"] .dot,.bar[data-state="stopping"] .dot,.bar[data-state="offline"] .dot{background:#fcd34d}
      .label{min-width:0;overflow-wrap:anywhere;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden}
      .toggle,.action{flex:none;white-space:nowrap}
      /* Keep the folded view to the draggable status dot and expand control only. */
      .bar[data-collapsed="true"]{padding:4px 6px}
      .bar[data-collapsed="true"] .label,.bar[data-collapsed="true"] .action{display:none}
      @media(prefers-reduced-motion:reduce){.bar{transition:none}}
    `;
    const bar=document.createElement("div");bar.className="bar";bar.setAttribute("role","group");bar.setAttribute("aria-label","DSH 页面控制");
    const handle=document.createElement("button");handle.type="button";handle.className="handle";
    const dot=document.createElement("span");dot.className="dot";dot.setAttribute("aria-hidden","true");
    const label=document.createElement("span");label.className="label";
    const toggle=document.createElement("button");toggle.type="button";toggle.className="toggle";
    const button=document.createElement("button");button.type="button";button.className="action";
    ui={host,bar,handle,label,toggle,button,info,collapsed:false,position:null,drag:null,suppressClick:false};globalThis[key]=ui;
    // Clamp the complete bar after resizing, folding or a status/name change so actions remain reachable.
    ui.place=()=>{
      if(!host.isConnected)return;
      const bounds=host.getBoundingClientRect(),width=document.documentElement.clientWidth,height=document.documentElement.clientHeight;
      const gapX=Math.max(0,Math.min(12,(width-bounds.width)/2)),gapY=Math.max(0,Math.min(12,(height-bounds.height)/2));
      const x=Math.max(gapX,Math.min(ui.position?.x ?? width-bounds.width-gapX,Math.max(gapX,width-bounds.width-gapX)));
      const y=Math.max(gapY,Math.min(ui.position?.y ?? gapY,Math.max(gapY,height-bounds.height-gapY)));
      if(ui.position)ui.position={x,y};
      host.style.setProperty("transform",`translate3d(${x}px,${y}px,0)`,"important");
    };
    ui.refresh=()=>{
      // Page-command guards carry lease fields only; retain display metadata from the latest banner update.
      const current=ui.info;
      const full=current.state==="paused"?"已停止旧任务控制":current.state==="stopping"?"正在停止，等待旧操作结束":
        !current.connected?"连接中断，控制已暂停":current.agentName+" 正在控制此页面";
      label.textContent=full;
      const caption=ui.collapsed?"展开":"收起";
      for(const target of [handle,toggle])target.setAttribute("aria-expanded",String(!ui.collapsed));
      handle.title=full+"；拖动移动，点击"+caption+"，方向键移动";
      handle.setAttribute("aria-label",handle.title);
      toggle.textContent=caption;toggle.title=caption+"控制条";toggle.setAttribute("aria-label",toggle.title);
      bar.setAttribute("data-collapsed",String(ui.collapsed));
      bar.setAttribute("data-state",current.state==="active" && !current.connected?"offline":current.state);
      button.textContent=current.state==="paused"?"请在扩展弹窗恢复":"停止控制";
      button.title=current.state==="paused"?"请在扩展弹窗恢复":"停止控制";
      button.disabled=current.state!=="active";
      ui.place();
    };
    const toggleCollapsed=event=>{
      if(!event.isTrusted)return;
      // Pointer capture can produce a click after a drag; only a separate click should fold the bar.
      if(event.currentTarget===handle && ui.suppressClick && event.detail!==0){ui.suppressClick=false;return;}
      ui.suppressClick=false;ui.collapsed=!ui.collapsed;ui.refresh();
    };
    handle.onclick=toggleCollapsed;toggle.onclick=toggleCollapsed;
    ui.finishDrag=(suppressClick=false)=>{
      const drag=ui.drag;if(!drag)return;
      ui.drag=null;ui.suppressClick=suppressClick && drag.moved;bar.removeAttribute("data-dragging");
      if(handle.hasPointerCapture(drag.id))handle.releasePointerCapture(drag.id);
    };
    // Accept user gestures only, just like stop/allow; page-dispatched pointer events cannot move the UI.
    handle.onpointerdown=event=>{
      if(!event.isTrusted || !event.isPrimary || event.button!==0 || ui.drag)return;
      const bounds=host.getBoundingClientRect();
      ui.suppressClick=false;ui.drag={id:event.pointerId,x:event.clientX,y:event.clientY,left:bounds.left,top:bounds.top,moved:false};
      handle.setPointerCapture(event.pointerId);
    };
    handle.onpointermove=event=>{
      const drag=ui.drag;if(!event.isTrusted || !drag || event.pointerId!==drag.id)return;
      const dx=event.clientX-drag.x,dy=event.clientY-drag.y;
      if(!drag.moved && Math.hypot(dx,dy)<5)return;
      drag.moved=true;bar.setAttribute("data-dragging","true");
      ui.position={x:drag.left+dx,y:drag.top+dy};ui.place();
    };
    handle.onpointerup=event=>{if(event.isTrusted && event.pointerId===ui.drag?.id)ui.finishDrag(true);};
    handle.onpointercancel=handle.onlostpointercapture=event=>{if(event.isTrusted && event.pointerId===ui.drag?.id)ui.finishDrag();};
    handle.onkeydown=event=>{
      if(!event.isTrusted)return;
      if(event.key==="Escape" && ui.drag){ui.finishDrag();event.preventDefault();return;}
      const direction={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[event.key];
      if(!direction)return;
      event.preventDefault();const bounds=host.getBoundingClientRect(),step=event.shiftKey?24:12;
      ui.position={x:bounds.left+direction[0]*step,y:bounds.top+direction[1]*step};ui.place();
    };
    button.onclick=event=>{
      if(!event.isTrusted)return;
      button.disabled=true;
      const current=globalThis.__dshControlV3;
      // CDP-generated clicks can be trusted too. A page may only stop, never widen permissions.
      if(current.state!=="active")return;
      chrome.runtime.sendMessage({type:"dsb-stop-control",leaseId:current.leaseId})
        .catch(()=>{button.disabled=false;});
    };
    handle.append(dot,label);bar.append(handle,toggle,button);shadow.append(style,bar);
    window.addEventListener("resize",()=>{ui.finishDrag();ui.place();});
    // One observer per document handles text wrapping/font changes without renewal-time listeners.
    new ResizeObserver(()=>ui.place()).observe(bar);
  }
  if(!ui.host.isConnected)document.documentElement.append(ui.host);
  ui.info=info;
  ui.refresh();
}
// Revoke synchronously. A completed command cannot hand the page to another owner
// while the same lease is still restoring its viewport, pointer or subscriptions.
const controlCleanups=new Map();
function fenceControl(l,reason) {
  l.state="stopping";l.reason=reason;
  if(!controlCleanups.has(l.id) && typeof invalidateTab==="function") {
    const cleanup=Promise.resolve().then(()=>invalidateTab(l.tabId,"release"))
      .finally(()=>controlCleanups.delete(l.id));
    controlCleanups.set(l.id,cleanup);
  }
  return controlCleanups.get(l.id);
}
async function finishControl(tabId,leaseId) {
  const l=tabControls.get(tabId);
  if(!l || l.id!==leaseId || l.state!=="stopping" || controlCleanups.has(leaseId))return false;
  if([...runningControls.values()].some(r=>r.tabId===tabId && r.leaseId===leaseId))return false;
  tabControls.delete(tabId);
  await persistControls();await updateControlUI(tabId);
  send(ws,{type:"controlDrained",tabId,leaseId});
  // Detach only idle observers; an unresolved native modal remains explicitly observable.
  if(typeof releaseNativeDialogObserver==="function")void releaseNativeDialogObserver(tabId);
  return true;
}
async function revokeLocal(tabId,reason="user_stopped",manual=false) {
  const l=tabControls.get(tabId);if(!l)return;
  if(manual) {
    const blocked=blockedOwners.get(tabId) || new Set();blocked.add(l.owner);blockedOwners.set(tabId,blocked);
    send(ws,{type:"userStop",tabId,leaseId:l.id});
  }
  // Even a failed disk write must not strand the running lease or give the task back its tab.
  const [,saved]=await Promise.allSettled([fenceControl(l,reason),manual?saveUserStops():undefined]);
  await persistControls();await updateControlUI(tabId);
  await finishControl(tabId,l.id);
  if(saved.status==="rejected")throw saved.reason;
}
async function handleControl(sock,msg) {
  await controlReady;
  if(typeof siteReady!=="undefined")await Promise.all([siteReady,debugReady,viewportReady]);
  const incoming=msg.lease,tabId=incoming?.tabId;
  if(!Number.isInteger(tabId))return send(sock,{type:"controlAck",id:msg.id,ok:false,error:"INVALID_TAB"});
  try {
    if(msg.action!=="revoke")restrictTaskWindow(incoming.owner,msg.boundWindowId);
    if(msg.action==="inspect" || msg.action==="revoke") {
      if(msg.action==="revoke"){
        for(const grant of installingControls)if(grant.tabId===tabId && grant.id===incoming.id)installingControls.delete(grant);
        // Fence the matching generation before even the async tabs.get() needed to confirm drain.
        const current=tabControls.get(tabId);if(current?.id===incoming.id)void fenceControl(current,incoming.reason || "revoked");
      }
      let tab;
      try {tab=await chrome.tabs.get(tabId);}catch {
        if(msg.action==="inspect")return send(sock,{type:"controlAck",id:msg.id,ok:true,snapshot:{tab:null,control:null,blocked:false,running:0}});
        tabControls.delete(tabId);
        for(const [id,r] of runningControls)if(r.tabId===tabId)runningControls.delete(id);
        await persistControls();return send(sock,{type:"controlAck",id:msg.id,ok:true,drained:true});
      }
      if(msg.action==="inspect") {
        checkTaskWindow(taskWindows.get(incoming.owner),tab.windowId);
        return send(sock,{type:"controlAck",id:msg.id,ok:true,snapshot:sessionSnapshot(tab,incoming.owner)});
      }
      // Releasing an old lease must still work when the user has moved its tab out of scope.
      if(tabControls.get(tabId)?.id===incoming.id)await revokeLocal(tabId,incoming.reason || "revoked");
      const drained=!controlCleanups.has(incoming.id) && ![...runningControls.values()].some(r=>r.tabId===tabId && r.leaseId===incoming.id);
      return send(sock,{type:"controlAck",id:msg.id,ok:true,drained});
    }
    if(msg.action==="keep") {
      if(!activeControl(tabId,incoming.owner,incoming.id))throw new Error("SESSION_EXPIRED");
      protectTaskPage(tabId,"delivered");
      return send(sock,{type:"controlAck",id:msg.id,ok:true,kept:true});
    }
    if(!["grant","renew"].includes(msg.action))throw new Error("INVALID_CONTROL_ACTION");
    installingControls.add(incoming);
    const tab=await useTaskWindow(incoming.owner,incoming.id,async bound=>{
      const tab=await chrome.tabs.get(tabId),existing=tabControls.get(tabId);
      if(!installingControls.has(incoming) || incoming.expiresAt<=Date.now())throw new Error("CONTROL_REVOKED: 等待期间控制申请已撤销或过期");
      checkTaskWindow(bound,tab.windowId);
      if(typeof checkSite==="function")checkSite(tabId,tab.url);
      if(blockedOwners.get(tabId)?.has(incoming.owner))throw new Error("CONTROL_STOPPED: 用户已终止该任务");
      if(msg.action==="renew" && (!existing || existing.id!==incoming.id || existing.owner!==incoming.owner || existing.expiresAt<=Date.now()))
        throw new Error("CONTROL_REVOKED: 扩展租约已失效，需要重新申请");
      if(existing && (existing.id!==incoming.id || existing.state==="stopping"))throw new Error("TAB_OCCUPIED: 旧任务尚未结束");
      if([...runningControls.values()].some(r=>r.tabId===tabId && r.leaseId!==incoming.id))throw new Error("CONTROL_STOPPING");
      controlInstance=msg.instanceId;
      if(typeof trackSite==="function")trackSite(tab);
      const installed={...incoming,windowId:tab.windowId,state:"active"};
      tabControls.set(tabId,installed);await persistControls();
      if(typeof ensureNativeDialogObserver==="function")await ensureNativeDialogObserver(tabId);
      await updateControlUI(tabId);
      if(tabControls.get(tabId)!==installed || installed.state!=="active" || blockedOwners.get(tabId)?.has(incoming.owner))
        throw new Error("CONTROL_REVOKED: 同步期间控制权已变化");
      return tab;
    });
    // The first binding persists asynchronously; a stop during that write still wins over the acknowledgement.
    if(!activeControl(tabId,incoming.owner,incoming.id))throw new Error("CONTROL_REVOKED: 确认前控制权已变化");
    send(sock,{type:"controlAck",id:msg.id,ok:true,drained:false,snapshot:sessionSnapshot(tab,incoming.owner)});
  } catch(error) {send(sock,{type:"controlAck",id:msg.id,ok:false,error:error.message});}
  finally {installingControls.delete(incoming);}
}
async function controlTick() {
  await controlReady;
  for(const l of tabControls.values()) {
    if(l.state==="active" && Date.now()>=l.expiresAt)await revokeLocal(l.tabId,"lease_expired");
  }
}
async function documentChanged(tabId) {
  // Chrome reports navigations for the whole profile. Do not inject into unrelated user tabs.
  if(!tabControls.has(tabId) && !blockedOwners.has(tabId) && ![...runningControls.values()].some(r=>r.tabId===tabId))return;
  try {
    const current=await chrome.scripting.executeScript({target:{tabId,allFrames:true},func:()=>true});
    const ids=new Set(current.map(r=>r.documentId));
    for(const [id,r] of runningControls)
      if(r.tabId===tabId && r.documentId && !ids.has(r.documentId))runningControls.delete(id);
    const l=tabControls.get(tabId);
    if(l?.state==="stopping")await finishControl(tabId,l.id);
    await persistControls();await updateControlUI(tabId);
  } catch { /* A protected/transitional page cannot prove old work has stopped. */ }
}
