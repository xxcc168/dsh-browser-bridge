#!/usr/bin/env node
"use strict";
const http = require("node:http");
const {randomUUID,createHash} = require("node:crypto");
const {WebSocketServer} = require("ws");
const {ControlManager}=require("./control-manager.cjs");
const {acceptImagePart,finishImage}=require("./image-transfer.cjs");
const {WriteQueue}=require("./write-queue.cjs");
const {recognizeLocally}=require("./terminal-ocr.cjs");
const {quickPrefill,notifyReview,disconnectReviews}=require("./terminal-quick.cjs");
const {extensionCode,codedError}=require("./errors.cjs");
const {capabilities,requirements}=require("./features.cjs");
const {controlPolicy}=require("../tools.manifest.json");
const PORT = Number(process.env.DSH_BRIDGE_PORT || 8765);
const HOST = "127.0.0.1";
const VERSION = require("../package.json").version;
const EXTENSION_VERSION = require("../extension/manifest.json").version;
const WAIT_CONNECT_MS = Number(process.env.DSH_BRIDGE_WAIT || 12000);
const COMMAND_TIMEOUT_MS = Number(process.env.DSH_BRIDGE_TIMEOUT || 30000);
const TOKEN = process.env.DSH_BRIDGE_TOKEN || "";
const startedAt=Date.now(), instanceId=randomUUID();
const pending=new Map(), records=new Map(), controlRequests=new Map(),finishingOwners=new Set(),pendingClaims=new Map();
// Keep a second copy of confirmed window restrictions only for the lifetime of this service.
// A full extension reload can clear storage.session even though the original windows are still open.
const boundWindows=new Map();
const controls=new ControlManager({sync:syncControl,onRevoke:(l,{closed=false}={})=>{
  for(const r of records.values())if(r.leaseId===l.id && ["queued","dispatched"].includes(r.state) && !(closed && r.action==="close"))r.controller?.abort();
}});
const WRITE_ACTIONS=new Set(["open","close","navigate","activate","click","type","key","scroll","check","select","hover","screenshot","evaluate","batch","dialoghandle","observe","drag","viewport","file","download","finish","terminal"]);
const ACTIONS=new Set([...WRITE_ACTIONS,"readPage","extract","wait","frames","listTabs","getActive","ping","dialog","events","snapshot"]);
let extSocket=null,extInfo=null,lastPongAt=0,reconnects=0,nextScreenshotAt=0,connectionGeneration=0;
const writeQueue=new WriteQueue(100);
const log=(...args)=>console.log(new Date().toISOString(),"[bridge]",...args);
const error=(code,message,statusCode=400,definitive=true)=>codedError(code,message,{statusCode,definitive});
const disconnected=()=>error("EXTENSION_DISCONNECTED","扩展断开；已发送动作结果未知",503,false);
function healthy() {return !!(extSocket?.readyState===1 && Date.now()-lastPongAt<45000);}
function cleanup() {
  const now=Date.now();
  for(const [id,r] of records) if(!["queued","dispatched"].includes(r.state) && now-r.updatedAt>300000) records.delete(id);
  controls.sweep();
}
function checkContext(ctx) {
  if(ctx.signal.aborted) throw error("CANCELLED","请求已取消",499,!ctx.dispatched);
  if(Date.now()>=ctx.deadline) throw error("DEADLINE_EXCEEDED","请求总时限已到",408,!ctx.dispatched);
  if(ctx.tabId!==undefined)controls.check(ctx.lease,ctx.owner);
}
function syncControl(lease,action) {
  if(!healthy() || extInfo?.protocolVersion!==3)return Promise.reject(error("EXTENSION_UNAVAILABLE","需要在线的协议 3 扩展",503));
  // A partial upgrade can still release old work, but must not grant an unscoped lease.
  if(["grant","renew"].includes(action) && !extInfo.capabilities?.includes("task-window-v1"))return Promise.reject(error("UPGRADE_REQUIRED","请重载支持任务窗口绑定的扩展",409));
  const id=randomUUID(),socket=extSocket;
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{controlRequests.delete(id);reject(error("CONTROL_SYNC_TIMEOUT","控制状态同步未确认",504,false));},5000);
    controlRequests.set(id,{socket,resolve,reject,timer,generation:connectionGeneration});
    socket.send(JSON.stringify({type:"control",id,action,instanceId,boundWindowId:boundWindows.get(lease.owner),
      lease:{...controls.public(lease),id:lease.id,owner:lease.owner}}));
  }).then(reply=>{
    const windowId=reply.snapshot?.boundWindowId;
    if(["grant","renew"].includes(action) && Number.isInteger(windowId) && windowId>=0) {
      if(boundWindows.has(lease.owner) && boundWindows.get(lease.owner)!==windowId)
        throw error("WINDOW_SCOPE_MISMATCH","扩展与服务的窗口绑定不一致，请核验原页面",409,false);
      boundWindows.set(lease.owner,windowId);
    }
    return reply;
  });
}
function enqueueWrite(task,ctx) {
  // Remove cancelled waits immediately without allowing writes to overtake the active FIFO head.
  return writeQueue.enqueue(()=>{checkContext(ctx);return task();},ctx.signal);
}
function rejectPendingForSocket(sock) {
  disconnectReviews(sock);
  for(const request of pending.values()) if(request.socket===sock) request.finish(disconnected());
}
const wss=new WebSocketServer({noServer:true,maxPayload:4*1024*1024});
wss.on("connection",sock=>{
  if(extSocket) {rejectPendingForSocket(extSocket);extSocket.close(1000,"Replaced by new connection");reconnects++;}
  extSocket=sock;extInfo=null;lastPongAt=Date.now();connectionGeneration++;
  sock.on("message",raw=>{
    let msg;try{msg=JSON.parse(raw);}catch{return;}
    if(msg.type==="controlAck") {
      const p=controlRequests.get(msg.id);if(!p || p.socket!==sock)return;
      controlRequests.delete(msg.id);clearTimeout(p.timer);
      if(sock!==extSocket)return p.reject(disconnected());
      const code=extensionCode(msg.error,"CONTROL_SYNC_FAILED");
      msg.ok===false?p.reject(error(code,msg.error || "扩展拒绝控制同步",409)):p.resolve({...msg,connectionGeneration:p.generation});
    } else if(sock===extSocket && msg.type==="terminalDecision") {
      notifyReview(sock,msg);
    } else if(sock===extSocket && msg.type==="controlDrained") {
      controls.drained(msg.tabId,msg.leaseId);
    } else if(sock===extSocket && msg.type==="userStop") {
      const l=controls.leases.get(msg.tabId);
      if(l?.id===msg.leaseId)void controls.revoke(l,"user_stopped",true);
    } else if(sock===extSocket && msg.type==="userAllow") {
      controls.blocked.delete(msg.tabId);
    } else if(sock===extSocket && msg.type==="tabClosed") {
      controls.closeTab(msg.tabId);
    } else if(msg.type==="imagePart" && sock===extSocket) {
      const request=pending.get(msg.id);
      if(!request || request.socket!==sock)return;
      try{acceptImagePart(request,msg);}catch(err){request.finish(err);}
    } else if(msg.type==="response") {
      const request=pending.get(msg.id);
      if(!request || request.socket!==sock) return;
      if(msg.ok) {
        try {
          const data=(request.action==="screenshot" || request.vision) && (request.image || msg.data?.transferId)?finishImage(request,msg.data):msg.data;
          request.finish(null,data);
        }catch(error){request.finish(error);}
      }
      else {
        const code=extensionCode(msg.error,"EXTENSION_ERROR");
        // A tab may already exist when its window save or provisional lease fails; do not replay its creation.
        const uncertain=WRITE_ACTIONS.has(request.action) && !request.terminalCheck && (["STALE_DOCUMENT","TERMINAL_DELIVERY_UNKNOWN","ACTION_UNCONFIRMED","FILE_PLACEMENT_UNCONFIRMED","INPUT_INTERRUPTED","EDITOR_WRITE_UNCONFIRMED","EDITOR_CHANGED","WINDOW_SCOPE_STORAGE_FAILED"].includes(code) ||
          (request.action==="open" && code==="CONTROL_REVOKED") || /Frame with ID|frame.*removed|context.*invalidated|tab.*closed/i.test(msg.error || ""));
        request.finish(error(code,msg.error || "扩展执行失败",code.startsWith("WINDOW_SCOPE_")?409:502,!uncertain));
      }
    } else if(sock===extSocket && msg.type==="hello") {
      extInfo=msg.info || {};lastPongAt=Date.now();log("扩展已连接",extInfo.version || "?");
      if(extInfo.protocolVersion===3) {
        for(const item of msg.blocked || [])controls.blocked.set(item.tabId,new Set(item.owners));
        for(const old of msg.controls || [])if(!controls.leases.has(old.tabId)) {
          const l={...old,id:old.sessionId || old.id,owner:old.owner || "orphaned-control",name:old.agentName || "旧任务",state:"active",lastActivity:0,pending:0};
          controls.leases.set(l.tabId,l);void controls.revoke(l,"service_restarted");
        }
        for(const l of controls.leases.values()) {
          if(controls.blocked.get(l.tabId)?.has(l.owner)){void controls.revoke(l,"user_stopped",true);continue;}
          if(l.state==="stopping") {void syncControl(l,"revoke").then(r=>{if(r.drained)controls.drained(l.tabId,l.id);}).catch(()=>{});}
          // Missing worker state is not proof that an old positive lease may be installed again.
          else if(extInfo.capabilities?.includes("handoff-v1") &&
            !(msg.controls || []).some(item=>item.tabId===l.tabId && item.owner===l.owner &&
              (item.sessionId || item.id)===l.id && item.state==="active"))
            void controls.revoke(l,"worker_restarted");
          else void syncControl(l,"grant").catch(()=>controls.revoke(l,"reconnect_failed"));
        }
      }
    } else if(sock===extSocket && msg.type==="ping") {
      lastPongAt=Date.now();sock.send(JSON.stringify({type:"pong",t:msg.t}));
    } else if(sock===extSocket && msg.type==="pong") lastPongAt=Date.now();
  });
  sock.on("close",()=>{
    rejectPendingForSocket(sock);
    for(const [id,p] of controlRequests)if(p.socket===sock){clearTimeout(p.timer);controlRequests.delete(id);p.reject(disconnected());}
    if(extSocket===sock){extSocket=null;extInfo=null;}
  });
  sock.on("error",()=>rejectPendingForSocket(sock));
});
const heartbeat=setInterval(()=>{
  cleanup();
  if(extSocket && Date.now()-lastPongAt>=45000) {const sock=extSocket;extSocket=null;extInfo=null;rejectPendingForSocket(sock);sock.terminate();}
  // Old extensions initiate their own ping; protocol 2 also responds to server ping.
  else if(extSocket?.readyState===1 && extInfo?.protocolVersion>=2) extSocket.send(JSON.stringify({type:"ping",t:Date.now()}));
},15000);
heartbeat.unref();
const leaseSweep=setInterval(()=>controls.sweep(),1000);leaseSweep.unref();
async function waitForExtension(ctx) {
  const until=Math.min(ctx.deadline,Date.now()+WAIT_CONNECT_MS);
  while(!healthy()) {
    checkContext(ctx);
    if(Date.now()>=until) throw error("EXTENSION_UNAVAILABLE","Chrome 扩展未连接",503);
    await new Promise(r=>setTimeout(r,100));
  }
  checkContext(ctx);
  return extSocket;
}
// Validate at admission and again after queueing in case a different extension connected.
function requireCapabilities(action,params) {
  for(const flag of requirements(action,params))if(!extInfo?.capabilities?.includes(flag))
    throw error("UPGRADE_REQUIRED","请重载支持 "+flag+" 的扩展",409);
}
async function sendCommand(action,params,ctx) {
  if(!ACTIONS.has(action)) throw error("INVALID_ACTION",action);
  const sock=await waitForExtension(ctx);
  if(sock.readyState!==1) throw disconnected();
  if(action!=="ping" && !extInfo?.capabilities?.includes("task-window-v1"))throw error("UPGRADE_REQUIRED","旧扩展不能限制任务窗口，请重载扩展",409);
  if(ctx.tabId!==undefined && extInfo?.protocolVersion!==3)
    throw error("EXTENSION_UPGRADE_REQUIRED","请重载 Chrome 扩展以启用独占控制",409);
  const vision=action==="terminal" && params.operation==="vision";
  if(action==="screenshot" || vision) {
    const delay=nextScreenshotAt-Date.now();
    if(delay>0) await new Promise(r=>setTimeout(r,delay));
    checkContext(ctx);nextScreenshotAt=Date.now()+600;
  }
  // Queue waits and a previously returned status are not permission to write.
  // Confirm the current lease with the extension immediately before dispatch.
  if(ctx.lease)await controls.confirm(ctx.lease,ctx.owner);
  checkContext(ctx);
  if(sock!==extSocket || (ctx.reviewSocket && ctx.reviewSocket!==sock))throw disconnected();
  requireCapabilities(action,params);
  const id=ctx.record.id+":"+(ctx.commandIndex=(ctx.commandIndex || 0)+1);
  return new Promise((resolve,reject)=>{
    const timeout=Math.min(ctx.deadline-Date.now(),Math.max(COMMAND_TIMEOUT_MS,action==="wait"?(params.timeout || 10000)+500:0));
    let timer;
    const abort=()=>finish(error("CANCELLED","已发送命令的结果未知",499,false));
    const finish=(err,data)=>{
      if(!pending.has(id)) return;
      pending.delete(id);clearTimeout(timer);ctx.signal.removeEventListener("abort",abort);
      err?reject(err):resolve(data);
    };
    const transferId=(action==="screenshot" || vision) && extInfo?.capabilities?.includes("capture-v1")?randomUUID():undefined;
    // Structural checks are serialized with input, but an outdated frame cannot have sent an input event here.
    const terminalCheck=action==="terminal" && ["inspect","bind","status","read","prepare","vision","visionResult"].includes(params.operation);
    pending.set(id,{socket:sock,finish,action,terminalCheck,vision,leaseId:ctx.lease?.id,tabId:ctx.tabId,transferId});
    timer=setTimeout(()=>finish(error("COMMAND_TIMEOUT","已发送命令的结果未知",504,false)),Math.max(1,timeout));
    ctx.signal.addEventListener("abort",abort,{once:true});
    if(ctx.signal.aborted) return abort();
    try {
      ctx.dispatched=true;if(ctx.record){ctx.record.state="dispatched";ctx.record.dispatchedAt ??= Date.now();ctx.record.updatedAt=Date.now();}
      sock.send(JSON.stringify({type:"command",id,deadline:ctx.deadline,instanceId,transferId,boundWindowId:boundWindows.get(ctx.owner),
        leaseId:ctx.lease?.id,owner:ctx.owner,
        command:{...params,action,...(action==="open"?{provisionalId:ctx.openLeaseId ||= randomUUID(),agentName:ctx.ownerName,
          leaseExpiresAt:Date.now()+controls.leaseMs}:{})}}),err=>{if(err)finish(disconnected());});
    } catch {finish(disconnected());}
  });
}
function validateActionResult(action,data) {
  // A recovery response without an explicit acknowledgement must not pretend it closed a modal.
  if(action==="dialoghandle" && data?.handled!==true)throw error("DIALOG_HANDLE_FAILED","扩展未确认弹窗处理结果",502,false);
  if(action==="wait" && data?.found!==true) throw error("WAIT_TIMEOUT","元素条件未满足",408);
  if(action==="type" && data?.typed!==true) throw error("INPUT_FAILED","输入未生效",422);
  if(action==="evaluate" && data?.ok===false) throw error("EVALUATE_FAILED",data.error || "JS 执行失败",422);
  return data;
}
// Only the bridge can choose the current task's leases. Never accept a list of close targets from callers.
async function endTask(body,ctx) {
  // Close admission before taking the lease snapshot. An earlier ensure may still be awaiting
  // a revoke ACK and may not even have installed its replacement lease yet.
  await Promise.allSettled([...(pendingClaims.get(ctx.owner) || [])]);
  const own=()=>[...controls.leases.values()].filter(l=>l.owner===ctx.owner);
  await Promise.allSettled(own().filter(l=>l.state==="acquiring").map(l=>l.ready));
  checkContext(ctx);
  const leases=own().filter(l=>l.state==="active");
  const draining=own().filter(l=>l.state==="stopping").map(l=>({tabId:l.tabId,sessionId:l.id,
    disposition:"kept",reason:"operation_draining",released:false}));
  const targets=leases.map(l=>({tabId:l.tabId,leaseId:l.id}));
  try {
    const result=targets.length?
      await sendCommand("finish",{targets,closeTemporary:body.closeTemporary===true,keepTabIds:body.keepTabIds || []},ctx):
      {pages:[],closed:0,state:"finished"};
    // Echo only this owner's targeted generation. A cached receipt is never a release of a later lease.
    if(!Array.isArray(result?.pages) || result.pages.length!==targets.length ||
       result.pages.some((p,i)=>p?.tabId!==targets[i].tabId || !["kept","closed","skipped","unknown"].includes(p.disposition)))
      throw error("HANDOFF_UNCONFIRMED","交接回执不完整，请核验任务页面，勿再次关页",502,false);
    const pages=result.pages.map((p,i)=>({...p,sessionId:targets[i].leaseId})).concat(draining);
    const state=pages.some(p=>p.disposition==="unknown")?"unknown":pages.some(p=>!p.released)?"stopping":"finished";
    return {pages,closed:pages.filter(p=>p.disposition==="closed").length,state};
  }finally{
    // A lost acknowledgement cannot trigger another attempt to close tabs. Quarantine remaining leases.
    if(ctx.dispatched)for(const lease of leases)if(controls.leases.get(lease.tabId)===lease)void controls.revoke(lease,"task_finished");
  }
}
async function perform(action,body,ctx) {
  checkContext(ctx);
  if(action==="finish")return endTask(body,ctx);
  if(action==="terminal" && body.operation==="visionResult")throw error("INVALID_ARGUMENT","内部回执不可直接调用");
  const result=validateActionResult(action,await sendCommand(action,body,ctx));
  if(action==="terminal" && body.operation==="vision"){
    const {dataUrl,ticket,...metadata}=result;
    if(!ticket || !dataUrl?.startsWith("data:image/png;base64,"))throw error("INVALID_IMAGE","未获得终端区域",502);
    const recognition=body.recognize===false?{state:"disabled",lines:[]}:await recognizeLocally(dataUrl,ctx);
    // A grant may change while Windows is recognizing the image. Only the extension can revalidate it.
    checkContext(ctx);
    const final=await sendCommand("terminal",{tabId:ctx.tabId,bindingId:body.bindingId,
      operation:"visionResult",ticket,recognition},ctx);
    return {...metadata,...final,...(body.includeImage===true && final.imageAllowed?{dataUrl}:{})};
  }
  if(action==="listTabs")return result.map(t=>({...t,control:controls.public(controls.leases.get(t.id))}));
  if(action==="close")controls.closeTab(ctx.tabId);
  if(action==="open") {
    try {
      const l=controls.admit(result.id,ctx.owner,ctx.ownerName,undefined,{provisionalId:ctx.openLeaseId});
      await l.ready;return {...result,control:controls.public(l)};
    }catch(err){
      // Creation was acknowledged; a lost or refused final grant cannot turn it into a safe-to-repeat failure.
      throw error(err.code || "CONTROL_SYNC_FAILED",`标签 ${result.id} 已创建但控制未确认：${err.message}；勿重放开页`,err.statusCode || 409,false);
    }
  }
  return result;
}
const BATCH_ACTIONS=new Set(["click","type","key","scroll","check","select","hover","wait","readPage","extract","navigate"]);
async function batch(body,ctx) {
  if(!Array.isArray(body.steps) || !body.steps.length || body.steps.length>20) throw error("INVALID_ARGUMENT","steps 必须有 1–20 步");
  for(const step of body.steps) if(!step || !BATCH_ACTIONS.has(step.action)) throw error("INVALID_ACTION","不支持的批量步骤");
  const steps=[];
  const outputBudget=bounded(body.maxOutput,16000,4096,50000);
  let outputChars=1024,outputTruncated=false;
  for(let i=0;i<body.steps.length;i++) {
    const step=body.steps[i];
    try {
      const result=await perform(step.action,{...step,tabId:ctx.tabId,maxText:step.maxText ?? 4000,max:step.max ?? 4000},ctx);
      const size=JSON.stringify(result).length;
      const retained=outputChars+size<outputBudget-128?result:{omitted:true,reason:"OUTPUT_BUDGET"};
      if(retained!==result)outputTruncated=true;
      outputChars+=JSON.stringify(retained).length+100;
      steps.push({index:i,action:step.action,ok:true,result:retained});
    } catch(err) {
      return {ok:false,tabId:ctx.tabId,failedStep:i,state:err.definitive?"failed":"unknown",
        error:err.message,code:err.code,completedSteps:steps,requestId:ctx.record.id,outputTruncated};
    }
  }
  return {ok:true,tabId:ctx.tabId,steps,outputTruncated};
}
function statusJson() {
  return {ok:true,version:VERSION,protocolVersion:3,instanceId,connected:healthy(),extension:extInfo,
    capabilities,connectionGeneration,expectedExtensionVersion:EXTENSION_VERSION,
    lastHeartbeatAt:lastPongAt || null,heartbeatAgeMs:lastPongAt?Date.now()-lastPongAt:null,reconnects,
    uptimeSec:Math.round((Date.now()-startedAt)/1000),port:PORT,pending:pending.size,queuedWrites:writeQueue.size,controlledTabs:controls.leases.size,
    controlPolicy:{...controlPolicy,leaseMs:controls.leaseMs,idleMs:controls.idleMs}};
}
function supportsSessions() {return healthy() && extInfo?.protocolVersion===3 && extInfo?.capabilities?.includes("atomic-session-v1") && extInfo.capabilities.includes("task-window-v1");}
function sessionView(tabId,owner,sessionId,confirmation) {
  const now=Date.now(),l=controls.leases.get(tabId),snapshot=confirmation?.snapshot;
  const verified=!!(supportsSessions() && snapshot && confirmation.connectionGeneration===connectionGeneration);
  const remote=verified?snapshot.control:null;
  const blocked=!!(controls.blocked.get(tabId)?.has(owner) || (verified && snapshot.blocked));
  const matches=!!(l && remote && l.id===remote.id && l.owner===remote.owner);
  let site=verified?snapshot.site:undefined;
  const denied=site?.mode==="deny";
  const valid=!!(!denied && verified && snapshot.tab && matches && !blocked && l.owner===owner && l.state==="active" &&
    remote.state==="active" && now<Math.min(l.expiresAt,remote.expiresAt) && (!sessionId || sessionId===l.id));
  // A competing task must not inherit the current holder's lease-scoped permission or recovery path.
  if(site?.features && !valid) {
    const temporary=site.scope==="lease";
    site={...site,...(temporary?{allow:[]}:{}),features:Object.fromEntries(Object.entries(site.features).map(([group,value])=>
      [group,{...value,allowed:!temporary && value.allowed,available:false,reason:"CONTROL_REQUIRED"}]))};
  }
  const current=remote || l;
  const currentOwner=current?.owner;
  const occupied=!!(currentOwner && currentOwner!==owner);
  const draining=l?.state==="stopping" || remote?.state==="stopping" || (!remote && verified && snapshot.running>0);
  const reacquireAllowed=!!(!denied && verified && snapshot.tab && !blocked && !occupied && !draining);
  let reason=valid?null:denied?"SITE_DENIED":!healthy()?"EXTENSION_DISCONNECTED":!supportsSessions()?"UPGRADE_REQUIRED":blocked?"CONTROL_STOPPED":
    verified && !snapshot.tab?"TAB_NOT_FOUND":occupied?"TAB_OCCUPIED":draining?"CONTROL_STOPPING":
    sessionId && sessionId!==l?.id?"SESSION_EXPIRED":"CONTROL_REVOKED";
  const action=valid?"use_session":denied?"user_allow_site":!healthy()?"reconnect_extension":!supportsSessions()?"reload_extension":blocked?"user_allow_control":
    reason==="TAB_NOT_FOUND"?"list_tabs":occupied?"wait_for_owner":draining?"wait_for_drain":"ensure_session";
  const expiresAt=valid?Math.min(l.expiresAt,remote.expiresAt):current?.expiresAt || null;
  // A stopped/competing task may see blocker metadata, never native prompt/message contents.
  const canHandle=valid && site?.mode!=="readonly";
  const native=verified?snapshot.dialog:null;
  const dialog=native && !valid && native.active?{...native,active:{id:native.active.id,type:native.active.type,
    blank:native.active.blank,openedAt:native.active.openedAt}}:native;
  return {tabId,connected:healthy(),verified,observedAt:now,instanceId,connectionGeneration,
    versions:{bridge:VERSION,extension:extInfo?.version || null,expectedExtension:EXTENSION_VERSION,
      extensionMatches:extInfo?.version===EXTENSION_VERSION},
    tab:verified?snapshot.tab:null,boundWindowId:verified?snapshot.boundWindowId ?? null:null,tabGeneration:verified?snapshot.tab?.generation || null:null,
    controlGeneration:current?.id || null,
    currentOwner:currentOwner?{id:createHash("sha256").update(currentOwner).digest("hex").slice(0,16),
      agentName:current.agentName || current.name,isCurrentTask:currentOwner===owner}:null,
    sessionId:l?.owner===owner?l.id:null,state:valid?"active":reason,reason,
    expiresAt,remainingLeaseMs:expiresAt?Math.max(0,expiresAt-now):0,idleExpiresAt:l?l.lastActivity+controls.idleMs:null,
    canRead:valid,canWrite:valid && site?.mode!=="readonly",site,page:verified?snapshot.page:undefined,capabilityScope:"tab_control",reacquireAllowed,dialog,pageBlocked:!!(dialog?.active || dialog?.blocked),
    recovery:{action:dialog?.active?(canHandle && dialog.known?"handle_native_dialog":"user_handle_native_dialog"):dialog?.blocked?"user_check_page_blocker":action,
      tool:dialog?.active && canHandle && dialog.known?"browser_handle_dialog":dialog?.blocked?null:action==="ensure_session"?"browser_ensure_session":action==="list_tabs"?"browser_tabs":null,
      automaticRetryAllowed:false}};
}
function recoveryDetails(code,tabId,owner,state,requestId,confirmation) {
  // These are definitive scope refusals, not failures which a new tab lease could fix.
  if(state!=="unknown" && (code==="WINDOW_SCOPE_MISMATCH" || code==="WINDOW_SCOPE_CLOSED"))return {recovery:{
    action:code==="WINDOW_SCOPE_CLOSED"?"ask_user":"use_bound_window",automaticRetryAllowed:false}};
  const control=Number.isInteger(tabId) && owner?sessionView(tabId,owner,undefined,confirmation):null;
  return {...(control?{session:control}:{}),recovery:state==="unknown"?
    {action:"inspect_request_and_page",tool:"browser_request_status",requestId,automaticRetryAllowed:false,
      message:"先查询此请求并核验页面结果；未找到记录也不能认定未执行，勿换 requestId 重放写操作。"}:
    control?.recovery || {action:"check_status",tool:"browser_status",automaticRetryAllowed:false}};
}
async function describeFailure(code,tabId,owner,state,requestId) {
  let confirmation;
  if(Number.isInteger(tabId) && owner && supportsSessions() &&
    (/^(CONTROL_|SESSION_|TAB_OCCUPIED|TAB_NOT_FOUND|SITE_|DEBUGGER_|VIEWPORT_|NATIVE_DIALOG_|DIALOG_|PAGE_SCRIPT_)/.test(code || "") || state==="unknown")) {
    try {confirmation=await syncControl({tabId,owner},"inspect");}catch{/* Unverified state stays explicitly non-writable. */}
  }
  return recoveryDetails(code,tabId,owner,state,requestId,confirmation);
}
function timing(r) {
  const at=["queued","dispatched"].includes(r.state)?Date.now():r.updatedAt;
  return {stage:r.dispatchedAt?"extension":r.admittedAt?"queue":"control",
    elapsedMs:at-r.createdAt,queueMs:r.admittedAt?(r.dispatchedAt || at)-r.admittedAt:null,
    executionMs:r.dispatchedAt?at-r.dispatchedAt:null};
}
function publicRecord(r) {
  // Action outcome and elapsed stages remain queryable without replaying the original browser operation.
  const result=r.result?.dataUrl?{tabId:r.result.tabId,imageAvailable:true}:r.result;
  const serialized=result===undefined?"":JSON.stringify(result);
  return {requestId:r.id,state:r.state,timing:timing(r),createdAt:r.createdAt,updatedAt:r.updatedAt,deadline:r.deadline,
    ...(r.state==="unknown"?recoveryDetails(r.code,r.tabId,r.owner,r.state,r.id):{}),
    ...(r.error?{error:r.error,code:r.code}:{}),
    ...(r.textDispatched?{textDispatched:true,automaticRetryAllowed:false}:{}),
    ...(serialized.length>16000?{resultPreview:serialized.slice(0,16000),truncated:true}:{result})};
}
// Track explicit claims and delivery marks until acknowledged. Status and emergency release stay available.
async function session(body,owner,name) {
  controls.assertOwner(owner);
  if(!["ensure","acquire","keep"].includes(body.action))return handleSession(body,owner,name);
  if(finishingOwners.has(owner))throw error("TASK_FINISHING","本任务正在交还控制",409);
  const set=pendingClaims.get(owner) || new Set(),operation=handleSession(body,owner,name);
  pendingClaims.set(owner,set);set.add(operation);
  try{return await operation;}
  finally{set.delete(operation);if(!set.size)pendingClaims.delete(owner);}
}
async function handleSession(body,owner,name) {
  if(body.action==="keep") {
    requireCapabilities("keep",body);
    const l=controls.leases.get(body.tabId);
    if(!body.sessionId || l?.id!==body.sessionId || l.owner!==owner)throw error("SESSION_EXPIRED","请提供当前租约",409);
    controls.check(l,owner);
    const result=await syncControl(l,"keep");
    if(!result.kept)throw error("KEEP_UNCONFIRMED","交付标记未确认",409);
    return {kept:true,tabId:body.tabId};
  }
  if(["status","ensure"].includes(body.action)) {
    if(!Number.isInteger(body.tabId) || body.tabId<0)throw error("INVALID_ARGUMENT","tabId 必填");
    if(!supportsSessions())return sessionView(body.tabId,owner,body.sessionId);
    if(body.action==="status") {
      controls.sweep();
      const reply=await syncControl({tabId:body.tabId,owner,name},"inspect");
      return sessionView(body.tabId,owner,body.sessionId,reply);
    }
    const l=await controls.ensure(body.tabId,owner,name);
    return sessionView(body.tabId,owner,undefined,l.confirmation);
  }
  if(body.action==="acquire") {
    if(!Number.isInteger(body.tabId) || body.tabId<0)throw error("INVALID_ARGUMENT","tabId 必填");
    const l=controls.admit(body.tabId,owner,name,body.sessionId);
    await controls.confirm(l,owner);return controls.public(l);
  }
  if(body.action==="renew")return {renewed:await controls.renew(owner,body.sessionIds || [body.sessionId])};
  if(body.action==="release")return controls.release(owner,body.sessionId);
  throw error("INVALID_ARGUMENT","未知控制会话操作");
}
function bounded(value,fallback,min,max) {
  if(value===undefined || value===null || value==="") return fallback;
  const n=Number(value);
  if(!Number.isInteger(n) || n<min || n>max) throw error("INVALID_ARGUMENT","数值范围 "+min+".."+max);
  return n;
}
function readBody(req) {
  return new Promise((resolve,reject)=>{
    const chunks=[];let size=0;
    req.on("data",chunk=>{size+=chunk.length;if(size>2*1024*1024){reject(error("BODY_TOO_LARGE","请求体过大",413));req.destroy();}else chunks.push(chunk);});
    req.on("end",()=>{try{resolve(chunks.length?JSON.parse(Buffer.concat(chunks).toString("utf8")):{});}catch{reject(error("INVALID_JSON","请求体不是 JSON"));}});
    req.on("error",reject);req.on("aborted",()=>reject(error("CANCELLED","请求中断",499)));
  });
}
function sendJson(res,status,obj) {
  if(res.destroyed || res.writableEnded) return;
  const text=JSON.stringify(obj);res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Content-Length":Buffer.byteLength(text)});res.end(text);
}
const TEST_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>DSH Bridge 测试页</title>
<style>
body{font-family:system-ui,"Microsoft YaHei",sans-serif;max-width:560px;margin:60px auto;padding:0 16px;color:#1f2937}
h1{font-size:20px}
input,button{font-size:15px;padding:8px 10px;border-radius:8px;border:1px solid #d1d5db}
button{margin-left:8px;background:#0d6efd;color:#fff;border:none;cursor:pointer}
#result{margin-top:16px;font-size:15px;color:#059669;font-weight:600}
.spacer{height:900px}
</style>
</head>
<body>
<h1>DSH Bridge 测试页</h1>
<p>此页面由桥接服务内置，用于验证“读取 / 点击 / 输入 / 按键 / 等待 / 截图 / 滚动”能力。</p>
<input id="box" placeholder="在这里输入文字">
<button id="btn">GO</button>
<div id="result">（尚未点击）</div>
<!-- Isolated native-modal fixtures never contact or modify any business system. -->
<p><button id="blank-alert">空白 alert</button><button id="native-confirm">confirm</button><button id="native-prompt">prompt</button></p>
<div id="native-result">（尚未触发原生弹窗）</div>
<script>
// Native fixtures preserve real Chrome blocking semantics, not simulated DOM modals.
document.getElementById("blank-alert").onclick = function () {
  alert("");document.getElementById("native-result").textContent = "alert closed";
};
document.getElementById("native-confirm").onclick = function () {
  const answer = confirm("确认继续隔离测试？");
  document.getElementById("native-result").textContent = answer ? "confirmed" : "cancelled";
};
document.getElementById("native-prompt").onclick = function () {
  const answer = prompt("隔离测试回复", "");
  document.getElementById("native-result").textContent = answer === null ? "cancelled" : "reply: " + answer;
};
document.getElementById("btn").onclick = function () {
  var v = document.getElementById("box").value;
  document.getElementById("result").textContent = v ? ("clicked: " + v) : "clicked: (空输入)";
};
document.getElementById("box").onkeydown = function (e) {
  if (e.key === "Enter") document.getElementById("result").textContent = "enter: " + this.value;
};
</script>
<div class="spacer"></div>
</body>
</html>`;
const server=http.createServer(async(req,res)=>{
  let requestOwner,requestTab;
  try {
    if(TOKEN && req.headers.authorization!=="Bearer "+TOKEN) throw error("UNAUTHORIZED","访问令牌无效",401);
    const url=new URL(req.url,"http://127.0.0.1");
    if(req.method==="GET" && url.pathname==="/test") {res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});res.end(TEST_HTML);return;}
    if(req.method==="GET" && (url.pathname==="/" || url.pathname==="/api/status")) return sendJson(res,200,statusJson());
    const owner=req.headers["x-dsh-owner"];
    requestOwner=owner;
    let ownerName;try{ownerName=decodeURIComponent(req.headers["x-dsh-agent-name"] || "Agent");}catch{throw error("INVALID_ARGUMENT","agent name 编码错误");}
    if(req.method==="GET" && url.pathname.startsWith("/api/requests/")) {
      cleanup();const r=records.get(decodeURIComponent(url.pathname.slice(14)));
      if(!r) throw error("REQUEST_NOT_FOUND","请求记录不存在或已过期；服务重启会清空记录，不能据此认定未执行",404);
      if(r.owner && r.owner!==owner)throw error("OWNER_MISMATCH","请求记录不属于当前任务",403);
      return sendJson(res,200,publicRecord(r));
    }
    const body=await readBody(req);
    requestTab=body?.tabId;
    const finish=req.method==="POST" && url.pathname==="/api/sessions" && body?.action==="finish";
    if(req.method==="POST" && url.pathname==="/api/sessions" && !finish)return sendJson(res,200,await session(body,owner,ownerName));
    let action,tabId;
    if(finish)action="finish";
    else if(url.pathname==="/api/tabs") action=req.method==="GET"?"listTabs":req.method==="POST"?"open":null;
    else if(url.pathname==="/api/tabs/active" && req.method==="GET") action="getActive";
    else {
      const m=/^\/api\/tabs\/(\d+)(?:\/([a-z]+))?$/.exec(url.pathname);
      if(m) {
        tabId=Number(m[1]);
        action=!m[2]&&req.method==="DELETE"?"close":({content:"readPage"})[m[2]] || m[2];
        const getActions=["readPage","extract","screenshot","frames","dialog"];
        if(action!=="close" && !(action==="screenshot" && req.method==="POST") && req.method!==(getActions.includes(action)?"GET":"POST")) action=null;
      }
    }
    if(!ACTIONS.has(action) || (action==="finish" && !finish))throw error("NOT_FOUND","未知接口",404);
    if(finish && (url.search || Object.keys(body).some(k=>!["action","keepTabIds","closeTemporary"].includes(k)) ||
       (body.closeTemporary!==undefined && typeof body.closeTemporary!=="boolean") ||
       (body.keepTabIds!==undefined && (!Array.isArray(body.keepTabIds) || body.keepTabIds.length>100 ||
         body.keepTabIds.some(id=>!Number.isInteger(id) || id<0)))))throw error("INVALID_ARGUMENT","finish 只能指定保留列表及是否回收临时页");
    requestTab=tabId;
    if(!body || typeof body!=="object" || Array.isArray(body)) throw error("INVALID_ARGUMENT","body 必须是对象");
    const params={...body,...Object.fromEntries(url.searchParams),...(tabId!==undefined?{tabId}:{})};
    delete params.action;
    // Only the bridge can link a waiting prefill with a later, specifically approved Enter.
    const quick=action==="terminal" && params.waitForApprovalMs!==undefined;
    if(action==="terminal" && ("reviewKey" in params || (quick && (params.operation!=="prefill" ||
       !Number.isInteger(params.waitForApprovalMs) || params.waitForApprovalMs<1000 || params.waitForApprovalMs>55000))))
      throw error("INVALID_ARGUMENT","快捷等待仅适用于 prefill，范围 1000 至 55000 毫秒");
    // Native recovery is narrow and explicit; no generic CDP command is exposed.
    if(action==="dialoghandle" && (typeof params.accept!=="boolean" || typeof params.dialogId!=="string" || !params.dialogId || params.dialogId.length>128 ||
      (params.promptText!==undefined && (typeof params.promptText!=="string" || params.promptText.length>2000))))
      throw error("INVALID_ARGUMENT","dialogId、accept 必填；promptText 最多 2000 字符");
    requireCapabilities(action,params);
    if(action==="screenshot" && req.method==="POST" && !["background","clip","full"].includes(params.mode))
      throw error("INVALID_CAPTURE_MODE","POST 截图需明确指定增强模式");
    for(const key of ["frameId","offset","limit","max","maxText","maxHtml","timeout","index","windowId"])
      if(params[key]!==undefined) params[key]=bounded(params[key],undefined,0,key==="windowId"||key==="frameId"?2147483647:10000000);
    const deadline=bounded(req.headers["x-dsh-deadline"],Date.now()+60000,1,Number.MAX_SAFE_INTEGER);
    const effectiveDeadline=Math.min(deadline,Date.now()+120000);
    const requestId=req.headers["x-dsh-request-id"] || randomUUID();
    if(typeof requestId!=="string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(requestId)) throw error("INVALID_REQUEST_ID","非法 request id");
    const sessionId=req.headers["x-dsh-session"] || "";
    const signature=createHash("sha256").update(JSON.stringify([req.method,url.pathname,params,sessionId,owner])).digest("hex");
    cleanup();
    // Even inventory needs the task identity to select the correct window; status stays public.
    if(action!=="ping")controls.assertOwner(owner);
    if((action==="open" || tabId!==undefined) && extInfo?.protocolVersion!==3)throw error("EXTENSION_UPGRADE_REQUIRED","需要协议 3 扩展，请在 Chrome 中重载",409);
    let record=records.get(requestId);
    if(record) {
      if(record.signature!==signature) throw error("REQUEST_ID_CONFLICT","同一请求 id 对应不同操作",409);
      await record.promise;
      if(record.transient)throw error("RESULT_NOT_RETAINED","仅保留元数据，原操作不得重放",409);
    } else {
      if(records.size>=1000) {
        const terminal=[...records].find(([,v])=>!["queued","dispatched"].includes(v.state));
        if(terminal) records.delete(terminal[0]);else throw error("QUEUE_FULL","请求记录已满",429);
      }
      // Acquire/check before enqueue. A competing request is rejected here and
      // cannot wait for release and unexpectedly execute later.
      if(finishingOwners.has(owner))throw error("TASK_FINISHING","本任务正在交还控制",409);
      if(finish)finishingOwners.add(owner);
      const lease=tabId===undefined?null:controls.admit(tabId,owner,ownerName,sessionId);
      if(lease)lease.pending++;
      const controller=new AbortController();
      const ctx={deadline:effectiveDeadline,signal:controller.signal,dispatched:false,tabId,sessionId,owner,ownerName,lease};
      record={id:requestId,signature,action,tabId,owner,leaseId:lease?.id,controller,createdAt:Date.now(),updatedAt:Date.now(),deadline:effectiveDeadline,state:"queued"};
      records.set(requestId,record);ctx.record=record;
      // Response close means the caller no longer wants a queued operation.
      res.on("close",()=>{if(!res.writableEnded) controller.abort();});
      const timeout=setTimeout(()=>controller.abort(),Math.max(1,effectiveDeadline-Date.now()));
      const statusOnly=["file","download"].includes(action) && params.operation==="status";
      const task=()=>action==="batch"?batch(params,ctx):perform(action,params,ctx);
      // A modal can suspend the FIFO head. Only its lease-bound, ID-checked explicit recovery bypasses it.
      record.promise=Promise.resolve(lease?.ready).then(()=>{
        record.admittedAt=Date.now();
        if(quick)return quickPrefill(params,ctx,extSocket,enqueueWrite,perform,checkContext);
        return WRITE_ACTIONS.has(action) && !statusOnly && action!=="dialoghandle"?enqueueWrite(task,ctx):task();
      })
        .then(result=>{
          record.result=result;
          record.state=result?.ok===false?(result.state || "failed"):finish && result?.state==="unknown"?"unknown":"succeeded";
          record.httpStatus=result?.ok===false?422:200;
        },err=>{
          record.error=err.message;record.code=err.code || "BRIDGE_ERROR";
          record.state=!err.definitive&&ctx.dispatched?"unknown":err.code==="CANCELLED"?"cancelled":"failed";
          record.httpStatus=err.statusCode || 502;
        }).finally(()=>{
          if(finish)finishingOwners.delete(owner);
          clearTimeout(timeout);record.updatedAt=Date.now();
          if(lease){lease.pending--;lease.lastActivity=Date.now();}
          if(record.state==="unknown" && lease)void controls.revoke(lease,"unknown_result");
        });
      await record.promise;
    }
    const data=record.error?{error:record.error,code:record.code,state:record.state,requestId,timing:timing(record),
      ...(record.textDispatched?{textDispatched:true,automaticRetryAllowed:false}:{}),
      ...await describeFailure(record.code,tabId,owner,record.state,requestId)}:
      Array.isArray(record.result)?record.result:{...record.result,requestId};
    if(data?.ok===false)Object.assign(data,await describeFailure(data.code,tabId,owner,data.state,requestId));
    res.setHeader("X-DSH-Request-Id",requestId);
    // A journal is available only through an active same-document lease in the worker.
    if(["events","snapshot","screenshot","download","terminal"].includes(action) && !record.error) {
      record.transient=true;record.result={retained:false,cursor:data.cursor,
        // Keep only dispatch metadata. No command, output, identifiers, image or approval is replayable.
        ...(action==="terminal" && typeof data.dispatched==="boolean"?{dispatched:data.dispatched,
          submitted:typeof data.submitted==="boolean"?data.submitted:undefined,
          reviewState:data.quick===true?data.reviewState:undefined,
          cleanupWarning:data.cleanupWarning==="DEBUGGER_CLEANUP_FAILED"?data.cleanupWarning:undefined}:{}),
        ...(action==="screenshot"?{tabId,imageAvailable:false,width:data.width,height:data.height,bytes:data.bytes,parts:data.parts}:{} )};
    }
    sendJson(res,record.httpStatus || 200,data);
  } catch(err) {sendJson(res,err.statusCode || 500,{error:err.message,code:err.code || "BRIDGE_ERROR",
    ...await describeFailure(err.code,requestTab,requestOwner)});}
});
server.on("upgrade",(req,socket,head)=>{
  const url=new URL(req.url,"http://127.0.0.1");
  if(url.pathname!=="/ws" || (TOKEN && url.searchParams.get("token")!==TOKEN)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");socket.destroy();return;
  }
  wss.handleUpgrade(req,socket,head,sock=>wss.emit("connection",sock,req));
});
server.on("error",err=>{log("启动失败",err.message);process.exitCode=1;});
server.listen(PORT,HOST,()=>log("ready","http://"+HOST+":"+PORT,"version",VERSION));
