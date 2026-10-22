// Extension-owned control state. Never accept a stop/allow request from page JS.
const tabControls=new Map(),runningControls=new Map(),blockedOwners=new Map();
const tabGenerations=new Map();
const controlBannerJobs=new Map();
function tabGeneration(tabId) {
  if(!tabGenerations.has(tabId))tabGenerations.set(tabId,crypto.randomUUID());
  return tabGenerations.get(tabId);
}
function sessionSnapshot(tab,owner) {
  const l=tabControls.get(tab.id);
  return {tab:{id:tab.id,url:tab.url || "",title:tab.title || "",status:tab.status || "",generation:tabGeneration(tab.id)},
    control:l?{id:l.id,owner:l.owner,agentName:l.agentName,state:l.state,expiresAt:l.expiresAt}:null,
    blocked:!!blockedOwners.get(tab.id)?.has(owner),
    running:[...runningControls.values()].filter(r=>r.tabId===tab.id).length,
    dialog:typeof nativeDialogSnapshot==="function"?nativeDialogSnapshot(tab.id):undefined};
}
let controlInstance=null,controlStoreTail=Promise.resolve();
const controlReady=chrome.storage.session.get({dshControls:[],dshBlocked:[],dshRunning:[]}).then(saved=>{
  for(const l of saved.dshControls){l.state="stopping";l.reason="worker_restarted";tabControls.set(l.tabId,l);}
  for(const item of saved.dshBlocked)blockedOwners.set(item.tabId,new Set(item.owners));
  // A lost worker cannot prove injected async JS stopped. Retain unresolved work.
  for(const r of saved.dshRunning)runningControls.set(r.id,{...r,orphaned:true});
});
function persistControls() {
  const snapshot={dshControls:[...tabControls.values()],dshBlocked:[...blockedOwners].map(([tabId,owners])=>({tabId,owners:[...owners]})),
    dshRunning:[...runningControls.values()].map(r=>({id:r.id,tabId:r.tabId,leaseId:r.leaseId,documentId:r.documentId,frameId:r.frameId}))};
  controlStoreTail=controlStoreTail.then(()=>chrome.storage.session.set(snapshot)).catch(()=>{});
  return controlStoreTail;
}
function controlSnapshot() {
  return {controls:[...tabControls.values()].map(l=>({...l,sessionId:l.id,agentName:l.agentName})),
    blocked:[...blockedOwners].map(([tabId,owners])=>({tabId,owners:[...owners]}))};
}
function ownsCommand(msg) {
  const tabId=msg.command?.tabId;
  if(tabId===undefined || ["listTabs","getActive","ping"].includes(msg.command?.action))return;
  const l=tabControls.get(tabId);
  if(!l || l.id!==msg.leaseId || l.owner!==msg.owner || l.state!=="active" || l.expiresAt<=Date.now())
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
      button.textContent=current.state==="paused"?"允许旧任务重新申请":"停止控制";
      button.title=current.state==="paused"?"允许旧任务重新申请":"停止控制";
      button.disabled=current.state==="stopping";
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
      chrome.runtime.sendMessage({type:current.state==="paused"?"dsb-allow-control":"dsb-stop-control",leaseId:current.leaseId})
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
async function finishControl(tabId,leaseId) {
  const l=tabControls.get(tabId);
  if(!l || l.id!==leaseId || l.state!=="stopping")return false;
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
  l.state="stopping";l.reason=reason;
  await persistControls();await updateControlUI(tabId);
  await finishControl(tabId,l.id);
}
async function handleControl(sock,msg) {
  await controlReady;
  const incoming=msg.lease,tabId=incoming?.tabId;
  if(!Number.isInteger(tabId))return send(sock,{type:"controlAck",id:msg.id,ok:false,error:"INVALID_TAB"});
  try {
    let tab;
    try {tab=await chrome.tabs.get(tabId);}catch(error) {
      if(msg.action==="inspect")return send(sock,{type:"controlAck",id:msg.id,ok:true,snapshot:{tab:null,control:null,blocked:false,running:0}});
      if(msg.action!=="revoke")throw error;
      tabControls.delete(tabId);
      for(const [id,r] of runningControls)if(r.tabId===tabId)runningControls.delete(id);
      await persistControls();
      return send(sock,{type:"controlAck",id:msg.id,ok:true,drained:true});
    }
    if(msg.action==="inspect")return send(sock,{type:"controlAck",id:msg.id,ok:true,snapshot:sessionSnapshot(tab,incoming.owner)});
    const existing=tabControls.get(tabId);
    if(msg.action==="revoke") {
      if(existing?.id===incoming.id)await revokeLocal(tabId,incoming.reason || "revoked");
      const drained=![...runningControls.values()].some(r=>r.tabId===tabId && r.leaseId===incoming.id);
      return send(sock,{type:"controlAck",id:msg.id,ok:true,drained});
    }
    if(!["grant","renew"].includes(msg.action))throw new Error("INVALID_CONTROL_ACTION");
    if(blockedOwners.get(tabId)?.has(incoming.owner))throw new Error("CONTROL_STOPPED: 用户已终止该任务");
    if(msg.action==="renew" && (!existing || existing.id!==incoming.id || existing.owner!==incoming.owner || existing.expiresAt<=Date.now()))
      throw new Error("CONTROL_REVOKED: 扩展租约已失效，需要重新申请");
    if(existing && (existing.id!==incoming.id || existing.state==="stopping"))throw new Error("TAB_OCCUPIED: 旧任务尚未结束");
    if([...runningControls.values()].some(r=>r.tabId===tabId && r.leaseId!==incoming.id))throw new Error("CONTROL_STOPPING");
    controlInstance=msg.instanceId;
    const installed={...incoming,state:"active"};
    tabControls.set(tabId,installed);
    await persistControls();
    // Observe before granting page commands, without depending on DOM injection.
    if(typeof ensureNativeDialogObserver==="function")await ensureNativeDialogObserver(tabId);
    await updateControlUI(tabId);
    if(tabControls.get(tabId)!==installed || installed.state!=="active" || blockedOwners.get(tabId)?.has(incoming.owner))
      throw new Error("CONTROL_REVOKED: 同步期间控制权已变化");
    send(sock,{type:"controlAck",id:msg.id,ok:true,drained:false,snapshot:sessionSnapshot(tab,incoming.owner)});
  } catch(error) {send(sock,{type:"controlAck",id:msg.id,ok:false,error:error.message});}
}
async function controlTick() {
  await controlReady;
  for(const l of tabControls.values()) {
    if(l.state==="active" && Date.now()>=l.expiresAt)await revokeLocal(l.tabId,"lease_expired");
  }
}
async function documentChanged(tabId) {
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
