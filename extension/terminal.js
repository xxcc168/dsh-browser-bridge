// Terminal discovery never reads text, form values, query strings or remote connection state.
// This function is serialized by chrome.scripting and runs in each document's isolated world.
function terminalStructure(origin) {
  if(location.origin!==origin)return {foreign:true};
  try{if(top.location.origin!==location.origin)return {foreign:true};}catch{return {foreign:true};}
  const count=css=>document.querySelectorAll(css).length;
  const visible=el=>!!el?.getClientRects().length && getComputedStyle(el).visibility!=="hidden";
  const pane=document.querySelector(".xterm"),input=pane?.querySelector("textarea.xterm-helper-textarea");
  const path=location.pathname;
  const role=/\/luna(?:\/|$)/i.test(path)?"jumpserver-luna":/\/koko(?:\/|$)/i.test(path)?"koko":
    /\/ui(?:\/|$)/i.test(path) && /^#\/workbench(?:\/|$)/i.test(location.hash)?"jumpserver-workbench":"web";
  const roots=count(".xterm");
  if(!roots)return {role,roots};
  return {role,roots,component:role==="koko"?"koko-xterm":"xterm",
    visible:visible(pane?.querySelector(".xterm-screen")),inputPresent:!!input,
    focused:!!input && document.activeElement===input && document.hasFocus(),
    canvasLayers:count(".xterm-screen canvas"),viewport:!!count(".xterm-viewport"),
    textRows:!!count(".xterm-rows > div,.xterm-accessibility-tree [role=listitem]"),
    fileControl:!!count('input[type="file"]')};
}

// Keep owner, site, navigation and document checks independent of the component's CSS claims.
function terminalGuard(cmd,tab) {
  const epoch=tabGeneration(tab.id);
  return async()=>{
    const now=await chrome.tabs.get(tab.id);
    ownsCommand({command:cmd,leaseId:cmd.leaseId,owner:cmd.owner});
    if(cmd.deadline && Date.now()>=cmd.deadline)throw Error("DEADLINE_EXCEEDED");
    if(epoch!==tabGeneration(tab.id) || now.url!==tab.url || now.windowId!==tab.windowId ||
       (now.pendingUrl && now.pendingUrl!==tab.url))throw Error("STALE_PAGE: 运维页面已变化");
    assertNativeDialogClear(tab.id);checkSite(tab.id,now.url,true);
    return now;
  };
}
async function inspectTerminal(cmd,tab) {
  const guard=terminalGuard(cmd,tab),origin=siteOrigin(tab.url);
  if(!origin)throw Error("UNSUPPORTED_PAGE");
  await guard();
  const frames=await chrome.scripting.executeScript({target:{tabId:tab.id,allFrames:true},func:terminalStructure,args:[origin]});
  await guard();
  const main=frames.find(f=>f.frameId===0);
  if(!main?.documentId || !main.result?.role)throw Error("STALE_DOCUMENT");
  const terminals=[];
  for(const {frameId,documentId,result} of frames){
    if(!documentId || !result?.roots)continue;
    terminals.push({frameId,documentId,...result});
  }
  if(terminals.length)terminalPages.add(tab.id);
  const kind=main.result.role==="web" && terminals.length?"web-terminal":main.result.role;
  return {kind,tabId:tab.id,documentId:main.documentId,terminals,
    foreignFrames:frames.filter(item=>item.result?.foreign).length,
    ambiguous:terminals.length>1 || terminals.some(item=>item.roots!==1),contentRead:false};
}
async function runTerminal(cmd,tab){
  if(cmd.operation==="inspect")return inspectTerminal(cmd,tab);
  if(cmd.operation==="bind")return bindTerminal(cmd,tab);
  if(cmd.operation==="read")return readTerminal(cmd,tab);
  if(cmd.operation==="prefill")return prefillTerminal(cmd,tab);
  if(cmd.operation==="prepare")return prepareTerminal(cmd,tab);
  if(cmd.operation==="send")return sendTerminal(cmd,tab);
  if(cmd.operation==="file")return terminalFile(cmd,tab);
  if(cmd.operation==="download")return terminalDownload(cmd,tab);
  if(cmd.operation==="vision")return terminalVision(cmd,tab);
  if(cmd.operation==="visionResult")return confirmTerminalVision(cmd,tab);
  if(cmd.operation==="status"){
    const {binding,view}=await checkedTerminal(cmd,tab);
    return {...bindingSummary(binding,view),...terminalReviewStatus(binding,view),valid:true};
  }
  throw Error("INVALID_ARGUMENT: 未知终端操作");
}

// Bindings live only in this worker. A lease, policy or navigation change also discards pending approvals.
const terminalBindings=new Map(),terminalPages=new Set();
// A component binding can disappear while its unsubmitted line stays on the host.
// Keep only the lease identity, never command text or a reusable approval, until control ends.
const unresolvedTerminalLines=new Map();
function dropTerminalBinding(id){
  const b=terminalBindings.get(id);
  if(b?.review)notifyTerminalDecision(b,"invalidated");
  if(b && (b.uncertain || b.delivery || b.textInFlight))
    unresolvedTerminalLines.set(id,b.leaseId);
  terminalBindings.delete(id);
  if(pendingFiles.get(id)?.bindingId)dropFile(id);
  if(downloadWatches.get(id)?.bindingId)void stopDownload(id);
}
cleanupHooks.add((id,reason)=>{
  dropTerminalBinding(id);
  if(reason==="release" || reason==="removed")unresolvedTerminalLines.delete(id);
  if(reason==="removed" || reason==="navigation")terminalPages.delete(id);
});
// A terminal output grant covers only the dedicated bounded, redacting read. A generic extract could include secrets.
function terminalBoundary(cmd,tab){
  if(!terminalPages.has(tab.id) && !publicTabLocation(tab).redacted)return;
  if(["click","type","key","check","select","hover","scroll","drag","evaluate","file","download"].includes(cmd.action))
    throw Error("TERMINAL_REVIEW_REQUIRED: 请通过终端专用确认流程操作");
  if(["readPage","extract","snapshot","observe","events","screenshot"].includes(cmd.action) ||
     (cmd.action==="wait" && (cmd.contains!==undefined || cmd.strict || !/^(iframe|body|html)$/.test(cmd.selector))))
    throw Error("TERMINAL_READ_REQUIRED: 使用已授权的终端专用读取");
}
function expireTerminalBindings(){
  for(const [id,b] of terminalBindings){
    if(b.expiresAt<=Date.now())dropTerminalBinding(id);
    else expireTerminalReview(b);
  }
}

// Only read UI identity indicators. Do not inspect transport traffic, credentials or terminal history.
// Both the selected asset and the actual frame/root must stay the same across every operation.
function terminalIdentity(origin){
  if(location.origin!==origin || top.location.origin!==origin || (window!==top && parent!==top))
    return {error:"FRAME_UNSUPPORTED"};
  const host=top.document,frame=window.frameElement;
  const shown=el=>!!el?.getClientRects().length && el.ownerDocument.defaultView.getComputedStyle(el).visibility!=="hidden";
  const roots=document.querySelectorAll(".xterm"),root=roots[0],screen=root?.querySelector(".xterm-screen");
  if(roots.length!==1 || !shown(screen) || (frame && !shown(frame)))return {error:"TERMINAL_NOT_VISIBLE"};
  const input=root.querySelector("textarea.xterm-helper-textarea");
  const broadcast='[data-broadcast="true"],[data-broadcast="on"],[data-broadcast="1"],.broadcast-active,.broadcast.active,'+
    '[aria-pressed="true"]:is([title*="广播"],[aria-label*="广播"],[aria-label*="broadcast" i],[title*="broadcast" i]),'+
    '[role=switch][aria-checked=true]:is([aria-label*="广播"],[aria-label*="broadcast" i])';
  if([host,document].some(d=>d.querySelector(broadcast)))return {error:"TERMINAL_BROADCAST"};
  const selected=[...host.querySelectorAll('[role="tab"][aria-selected=true],.nav-tabs .active,.ant-tabs-tab-active,.mat-mdc-tab.mdc-tab--active')].filter(shown);
  if(selected.length>1 || (frame && [...host.querySelectorAll("iframe")].filter(shown).length!==1))
    return {error:"TERMINAL_AMBIGUOUS"};
  const params=new URL(top.location.href).searchParams;
  const markers=[...new Set([host,document].flatMap(d=>[...d.querySelectorAll("[data-asset-id],[data-account-id],[data-session-id]")].filter(shown)))];
  const values=key=>[...new Set(markers.map(el=>el.getAttribute("data-"+key+"-id")).filter(Boolean))];
  const assets=values("asset"),accounts=values("account"),sessions=values("session");
  if(assets.length>1 || accounts.length>1 || sessions.length>1 ||
     params.getAll("login_to").length>1 || params.getAll("login_account").length>1)return {error:"TERMINAL_AMBIGUOUS"};
  // Refuse a new binding too when the selected host or account contradicts the launch link.
  if((assets[0] && params.has("login_to") && assets[0]!==params.get("login_to")) ||
     (accounts[0] && params.has("login_account") && accounts[0]!==params.get("login_account")))
    return {error:"TERMINAL_TARGET_CHANGED"};
  const asset=assets[0] || params.get("login_to"),account=accounts[0] || params.get("login_account");
  const ids=globalThis.__dshTerminalIds ??= {map:new WeakMap(),seq:0};
  const nodeKey=el=>{if(!el)return 0;if(!ids.map.has(el))ids.map.set(el,++ids.seq);return ids.map.get(el);};
  // Pointer events on the helper textarea are deliberately disabled by xterm.
  // Check the visible terminal surface and the active frame instead of focusing it programmatically.
  const box=screen.getBoundingClientRect(),x=box.left+box.width/2,y=box.top+box.height/2;
  const rect=frame?.getBoundingClientRect(),css=frame && top.getComputedStyle(frame);
  const point={x:frame?rect.x+frame.clientLeft+parseFloat(css.paddingLeft)+x:x,
    y:frame?rect.y+frame.clientTop+parseFloat(css.paddingTop)+y:y};
  // Equal bounding dimensions are insufficient for a rotated or mirrored iframe.
  let geometry=visualViewport?.scale===1 && top.visualViewport?.scale===1;
  if(frame){
    if(Math.abs(rect.width-frame.offsetWidth)>.5 || Math.abs(rect.height-frame.offsetHeight)>.5)geometry=false;
    for(let el=frame;el;el=el.parentElement){
      const style=top.getComputedStyle(el);
      if(style.transform!=="none" || style.perspective!=="none" || style.scale!=="none" ||
         style.rotate!=="none" || parseFloat(style.zoom)!==1 || Number(style.opacity)!==1)geometry=false;
    }
  }
  const clear=geometry && !!root.contains(document.elementFromPoint(x,y)) &&
    (!frame || host.elementFromPoint(point.x,point.y)===frame);
  const focus=!!input && document.activeElement===input && document.hasFocus() && (!frame || host.activeElement===frame);
  // An active tab can still belong to a background window. Expose no window title or other application.
  const focusState=focus?"ready":!host.hasFocus()?"window":frame && host.activeElement!==frame?"frame":"input";
  const label=(selected[0]?.innerText || frame?.getAttribute("title") || "").trim().slice(0,128);
  const validId=s=>typeof s==="string" && !!s.trim() && s.length<=160 && !/[\x00-\x1f]/.test(s);
  const known=validId(asset)&&validId(account);
  // Only these short hints go to the extension-owned review dialog, never to MCP or the request log.
  const hint=s=>validId(s)?"…"+s.slice(-6):"未知";
  return {identity:[asset,account,sessions[0],params.get("login_to"),params.get("login_account"),label,
    nodeKey(root),nodeKey(screen),nodeKey(input),location.pathname,top.location.pathname],
    hints:{asset:hint(asset),account:hint(account),label},known,focused:focus,focusState,clear,
    editTicket:globalThis.__dshTerminalGuard?.id,
    broadcastOff:!!host.querySelector('[data-broadcast="off"],[data-broadcast="false"],[data-broadcast="0"]'),
    point,geometry,
    selected:window.getSelection()?.isCollapsed===false,
    input:!!input && !input.readOnly && !input.disabled,hasFrame:!!frame};
}

async function terminalInject(binding,func,args=[]){
  const {tabId,documentId,frameId}=binding;
  const [item]=await chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},func,args})
    .catch(()=>{throw Error("STALE_DOCUMENT: 终端子页面已更换");});
  if(!item?.result || item.frameId!==frameId || item.documentId!==documentId)throw Error("STALE_DOCUMENT");
  if(item.result.error)throw Error(item.result.error);
  return item.result;
}
function bindingSummary(b,view){
  return {bindingId:b.id,expiresAt:b.expiresAt,frameId:b.frameId,documentId:b.documentId,identityConfirmed:view.known,
    focused:view.focused,focusState:view.focusState,inputPresent:view.input,unobstructed:view.clear,broadcast:view.broadcastOff?"off":"unconfirmed"};
}
async function measureTerminal(cmd,tab,b){
  const guard=terminalGuard(cmd,tab);
  const state=await inspectTerminal(cmd,tab);
  if(state.ambiguous || state.terminals.length!==1)throw Error("TERMINAL_AMBIGUOUS");
  const slot=state.terminals[0];
  if(state.documentId!==b.topDocumentId || slot.documentId!==b.documentId || slot.frameId!==b.frameId)
    throw Error("STALE_DOCUMENT: 终端文档不匹配");
  const view=await terminalInject(b,terminalIdentity,[b.origin]);
  const fingerprint=await digestText(JSON.stringify(view.identity));
  const active=await guard();
  if(!active.active)throw Error("FOCUS_CHANGED: 请先激活运维标签");
  if(b.epoch!==tabGeneration(tab.id) || (b.fingerprint && b.fingerprint!==fingerprint))
    throw Error("TERMINAL_TARGET_CHANGED: 当前终端、资产或账号已更换");
  return {view,fingerprint};
}
async function bindTerminal(cmd,tab){
  const old=terminalBindings.get(tab.id);
  if(old)expireTerminalReview(old);
  // A rejected or edited line is still in the terminal. Binding again cannot silently clear this stop.
  if(unresolvedTerminalLines.get(tab.id)===cmd.leaseId ||
     (old?.uncertain && old.owner===cmd.owner && old.leaseId===cmd.leaseId))
    throw Error("TERMINAL_OUTPUT_UNCERTAIN: 请人工核验当前行并结束本次控制");
  if(old && old.expiresAt>Date.now() && (old.review || old.sending || old.delivery))
    throw Error("TERMINAL_REVIEW_PENDING: 有待确认的终端输入");
  if(!Number.isInteger(cmd.frameId)||!cmd.documentId||!cmd.topDocumentId)throw Error("INVALID_ARGUMENT: 先检查终端，提供框架及两个文档标识");
  const b={id:crypto.randomUUID(),tabId:tab.id,owner:cmd.owner,leaseId:cmd.leaseId,epoch:tabGeneration(tab.id),
    origin:siteOrigin(tab.url),frameId:cmd.frameId,documentId:cmd.documentId,topDocumentId:cmd.topDocumentId,
    expiresAt:Date.now()+300000};
  const {view,fingerprint}=await measureTerminal(cmd,tab,b);
  if(!view.known)throw Error("TERMINAL_IDENTITY_UNKNOWN: 无法确认资产和账号，保留结构检查");
  b.fingerprint=fingerprint;
  dropTerminalBinding(tab.id);terminalBindings.set(tab.id,b);
  return bindingSummary(b,view);
}
async function checkedTerminal(cmd,tab){
  const b=terminalBindings.get(tab.id);
  if(!b || b.id!==cmd.bindingId || b.owner!==cmd.owner || b.leaseId!==cmd.leaseId || Date.now()>=b.expiresAt)
    throw Error("TERMINAL_BINDING_EXPIRED: 请重新检查并绑定");
  try{
    const {view}=await measureTerminal(cmd,tab,b);
    if(terminalBindings.get(tab.id)!==b || Date.now()>=b.expiresAt)throw Error("TERMINAL_BINDING_EXPIRED");
    return {binding:b,view};
  }catch(err){
    if(terminalBindings.get(tab.id)===b)dropTerminalBinding(tab.id);
    throw err;
  }
}
