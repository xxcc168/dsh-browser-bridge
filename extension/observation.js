// Diagnostics are opt-in, bounded, same-origin and scoped to one top document and debugger generation.
// No request/response bodies, headers, console arguments or raw query strings enter the journal.
const observations=new Map(),observationClosing=new Map();
const observationLimits={events:256,bytes:128*1024,lifetime:300000,requests:128};
featureGroups.set("observe",{label:"网络和日志",read:true,capability:"observation-v1"});
enhancedActions.set("observe",{group:"observe",read:true,run:configureObservation});
enhancedActions.set("events",{group:"observe",read:true,passive:true,run:readObservation});
cleanupHooks.add(id=>stopObservation(id));
function observeNumber(value,fallback,min,max) {
  if(value===undefined)return fallback;
  if(!Number.isInteger(value) || value<min || value>max)throw new Error("INVALID_ARGUMENT: 观测参数超出范围");
  return value;
}
function appendObservation(state,event) {
  const row={seq:++state.seq,at:Date.now(),...event};
  const bytes=JSON.stringify(row).length*2;
  state.bytes+=bytes;state.rows.push({row,bytes});
  while(state.rows.length>observationLimits.events || state.bytes>observationLimits.bytes) {
    const old=state.rows.shift();state.bytes-=old.bytes;state.dropped=old.row.seq;
  }
  return row;
}
function mustObserve(ctx,observationId=ctx.cmd.observationId) {
  const s=observations.get(ctx.id);
  ctx.check();
  if(!s || !s.ready || s.key!==observationId || Date.now()>=s.expiresAt || s.epoch!==ctx.epoch ||
    s.leaseId!==ctx.cmd.leaseId || s.origin!==ctx.origin || (ctx.documentId && ctx.documentId!==s.documentId))
    throw new Error("OBSERVATION_STALE: 观测已过期或文档已变化，请重新开始并核验旧动作");
  checkDebugger(s.token);
  return s;
}
function stopObservation(id) {
  const s=observations.get(id);if(!s)return observationClosing.get(id);
  observations.delete(id);clearTimeout(s.timer);s.ready=false;
  // Erase sensitive state before asynchronous domain cleanup. Do not disable Page used by native dialogs.
  s.rows.length=0;s.requests.clear();s.contexts.clear();s.marker=null;
  const closing=(async()=>{
    for(const domain of s.domains)try{await debugCommand(s.token,domain+".disable");}catch{/* Target detached. */}
    await releaseDebugger(s.token);
  })().finally(()=>{if(observationClosing.get(id)===closing)observationClosing.delete(id);});
  observationClosing.set(id,closing);return closing;
}
async function configureObservation(ctx) {
  const {cmd,id}=ctx;
  if(cmd.operation==="stop"){
    mustObserve(ctx);await stopObservation(id);return {stopped:true};
  }
  if(cmd.operation!=="start")throw new Error("INVALID_ARGUMENT: operation 须为 start 或 stop");
  const categories=cmd.categories ?? ["network","console"];
  if(!Array.isArray(categories) || !categories.length || categories.length>2 || categories.some(x=>!["network","console"].includes(x)))
    throw new Error("INVALID_ARGUMENT: categories");
  if(cmd.path!==undefined && (typeof cmd.path!=="string" || !/^\/[a-zA-Z0-9_.~%/-]{0,255}$/.test(cmd.path) || cmd.path.startsWith("//")))
    throw new Error("INVALID_ARGUMENT: path 必须为同站绝对路径，不含查询串");
  if(cmd.method!==undefined && !/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/.test(cmd.method))throw new Error("INVALID_ARGUMENT: method");
  const evidence={};
  for(const name of ["successSelector","errorSelector","emptySelector","resultSelector","versionAttribute","queryIdAttribute","expectedQueryId"]) {
    if(cmd[name]===undefined)continue;
    if(typeof cmd[name]!=="string" || !cmd[name] || cmd[name].length>300 ||
       (name.endsWith("Attribute") && !/^data-[a-z0-9_-]{1,60}$/i.test(cmd[name])))throw new Error("INVALID_ARGUMENT: "+name);
    evidence[name]=cmd[name];
  }
  if(!!evidence.queryIdAttribute!==!!evidence.expectedQueryId)throw new Error("INVALID_ARGUMENT: 请同时提供结果查询号与属性");
  const ttl=observeNumber(cmd.duration,observationLimits.lifetime,1000,observationLimits.lifetime);
  await stopObservation(id);
  const token=await ctx.acquire("observation");
  const s={key:crypto.randomUUID(),id,token,origin:ctx.origin,documentId:ctx.documentId,epoch:ctx.epoch,leaseId:cmd.leaseId,
    expiresAt:Date.now()+ttl,domains:[],ready:false,rows:[],bytes:0,seq:0,dropped:0,contexts:new Set(),requests:new Map(),
    categories,path:cmd.path,method:cmd.method,evidence};
  observations.set(id,s);
  try {
    const tree=await ctx.send(token,"Page.getFrameTree");
    const root=tree?.frameTree?.frame;
    if(!root?.id || siteOrigin(root.url)!==s.origin)throw new Error("FRAME_UNAVAILABLE: 无法核验当前主框架");
    s.frameId=root.id;
    for(const [category,domain,params] of [["network","Network",{maxPostDataSize:0}],["console","Runtime",{}]]) {
      if(!categories.includes(category))continue;
      if(observations.get(id)!==s)throw new Error("OBSERVATION_STALE");
      s.domains.push(domain);await ctx.send(token,domain+".enable",params);
    }
    if(observations.get(id)!==s)throw new Error("OBSERVATION_STALE");
    s.ready=true;s.timer=setTimeout(()=>{if(observations.get(id)===s)void stopObservation(id);},ttl);
    return {observationId:s.key,documentId:s.documentId,debugGeneration:token.generation,cursor:s.seq,expiresAt:s.expiresAt,
      categories,scope:"same_origin_top_frame",limits:observationLimits};
  }catch(error){if(observations.get(id)===s)await stopObservation(id);throw error;}
}
// Only display an explicitly supplied path. Unknown dynamic segments can contain tokens or business IDs.
function networkEvent(s,method,p) {
  const key=p.requestId;
  if(typeof key!=="string" || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(key))return;
  const previous=s.requests.get(key);
  if(method==="Network.requestWillBeSent") {
    let parsed;try{parsed=new URL(p.request.url);}catch{return;}
    if(previous) {
      appendObservation(s,{kind:"redirect",networkId:key,status:p.redirectResponse?.status || null,leg:previous.leg});
      s.requests.delete(key);
    }
    if(p.frameId!==s.frameId || parsed.origin!==s.origin)return;
    if(!previous && ((s.path && parsed.pathname!==s.path) || (s.method && p.request.method!==s.method)))return;
    const verb=/^(GET|POST|PUT|DELETE|HEAD|PATCH|OPTIONS)$/.test(p.request.method)?p.request.method:"OTHER";
    if(s.requests.size>=observationLimits.requests) {
      s.requests.delete(s.requests.keys().next().value);appendObservation(s,{kind:"gap",reason:"inflight_limit"});
    }
    const leg=(previous?.leg ?? -1)+1;
    const row=appendObservation(s,{kind:"request",networkId:key,method:verb,path:parsed.pathname===s.path?s.path:"/[redacted]",leg});
    s.requests.set(key,{start:row.at,leg});return;
  }
  if(!previous)return;
  const fields={networkId:key,leg:previous.leg,elapsedMs:Math.max(0,Date.now()-previous.start)};
  if(method==="Network.responseReceived") {
    // An HTTP error is conclusive even when Chrome delivers loadingFinished during the next action.
    previous.httpError=Number(p.response.status)>=400;
    appendObservation(s,{kind:"response",...fields,status:Number(p.response.status)});
  }
  if(method==="Network.loadingFinished" || method==="Network.loadingFailed") {
    s.requests.delete(key);
    appendObservation(s,{kind:method==="Network.loadingFinished"?"complete":"failed",...fields});
  }
}
debugEventSinks.add((id,method,p)=>{
  const s=observations.get(id),lease=tabControls.get(id);
  if(!s || !lease || !activeControl(id,lease.owner,s.leaseId) || s.epoch!==tabGeneration(id) || Date.now()>=s.expiresAt)return;
  if(method==="Runtime.executionContextsCleared")s.contexts.clear();
  if(method==="Runtime.executionContextDestroyed")s.contexts.delete(p.executionContextId);
  if(method==="Runtime.executionContextCreated" && p.context?.origin===s.origin &&
    p.context.auxData?.frameId===s.frameId && p.context.auxData.isDefault)s.contexts.add(p.context.id);
  if(!s.ready)return; // Ignore messages replayed on enabling Runtime.
  if(s.categories.includes("network") && method.startsWith("Network."))networkEvent(s,method,p);
  if(!s.categories.includes("console"))return;
  if(method==="Runtime.consoleAPICalled" && s.contexts.has(p.executionContextId))
    appendObservation(s,{kind:"console",level:["error","warning","info","debug","assert"].includes(p.type)?p.type:"log"});
  if(method==="Runtime.exceptionThrown" && s.contexts.has(p.exceptionDetails?.executionContextId))
    appendObservation(s,{kind:"exception",level:"error"});
});
// Execute in the isolated world. Only small comparison signals leave the document. No result text is logged.
function queryEvidence(options) {
  try {
    const find=selector=>{
      if(!selector)return null;
      const candidates=[...document.querySelectorAll(selector)].filter(el=>{
        const style=getComputedStyle(el);
        return el!==globalThis.__dshControlBannerV3?.host && el.getClientRects().length &&
          style.visibility!=="hidden" && style.display!=="none" && style.opacity!=="0";
      });
      if(candidates.length>1)throw Error("ambiguous");
      return candidates[0] || null;
    };
    const target=find(options.resultSelector);
    const signal=value=>{
      if(value==null || value.length>65536)return null;
      let n=0;for(let i=0;i<value.length;i++)n=(Math.imul(n,31)+value.charCodeAt(i))|0;
      return value.length+"."+n;
    };
    const version=options.versionAttribute && target?.getAttribute(options.versionAttribute);
    return {visible:!!target,version:version && version.length<=160?version:null,
      matchesId:options.queryIdAttribute?target?.getAttribute(options.queryIdAttribute)===options.expectedQueryId:null,
      fingerprint:signal(target?.textContent),success:!!find(options.successSelector),
      error:!!find(options.errorSelector),empty:!!find(options.emptySelector)};
  }catch{return {invalid:true};}
}
async function observedAction(ctx,run) {
  const s=mustObserve(ctx),{cmd}=ctx;
  if(cmd.action==="wait") {
    // A wait reports evidence at its end. Long network waits belong in browser_events outside FIFO.
    const result=await run();mustObserve(ctx);
    return {...result,verdict:await observationVerdict(ctx,s,cmd.actionId || s.marker?.actionId)};
  }
  if(!s.path || !s.method || !s.categories.includes("network"))
    throw new Error("OBSERVATION_FILTER_REQUIRED: 关联操作前需指定准确 method 和 path");
  const before=await ctx.inject(queryEvidence,[s.evidence]);
  if(!before || before.invalid)throw new Error("RESULT_SCOPE_INVALID: 请使用有效且唯一的结果选择器");
  mustObserve(ctx);
  const actionId=cmd.commandId;
  if(!actionId)throw new Error("MISSING_ACTION_ID");
  const marker={actionId,requestId:actionId.replace(/:\d+$/,""),cursor:s.seq,at:Date.now(),before,
    state:"dispatched",overlap:[...s.requests.values()].some(request=>!request.httpError)};
  s.marker=marker;
  try {
    const result=await run();marker.state="acknowledged";
    return {...result,observation:{observationId:s.key,actionId,cursor:marker.cursor}};
  } catch(error){marker.state="unknown";throw error;}
}
async function observationVerdict(ctx,s,actionId) {
  const m=s.marker;
  if(!m || actionId!==m.actionId)throw new Error("ACTION_STALE: 未记录该动作，或已被新动作替代");
  const dialog=nativeDialogSnapshot(ctx.id);
  const v={actionId,requestId:m.requestId,action:m.state,network:"unknown",association:"unconfirmed",
    display:"unknown",business:"unknown",verified:false,blocked:!!(dialog.active || dialog.blocked),elapsedMs:Date.now()-m.at};
  // A passive read must remain responsive even when a native dialog has stopped DOM execution.
  let after;
  if(!v.blocked && (s.evidence.resultSelector || s.evidence.errorSelector)) {
    if(ctx.inject)after=await ctx.inject(queryEvidence,[s.evidence]);
    else {
      const target={tabId:ctx.id,documentIds:[s.documentId]};
      const [reply]=await Promise.race([chrome.scripting.executeScript({target,func:queryEvidence,args:[s.evidence]}).catch(()=>[]),
        new Promise(resolve=>setTimeout(()=>resolve([]),350))]);
      if(reply?.frameId===0 && reply.documentId===s.documentId)after=reply.result;
    }
  }
  mustObserve(ctx);
  if(s.marker!==m)throw new Error("ACTION_STALE");
  const events=s.rows.map(item=>item.row).filter(row=>row.seq>m.cursor);
  if(m.cursor<s.dropped || events.some(row=>row.kind==="gap"))return {...v,association:"gap"};
  const candidates=events.filter(e=>e.kind==="request" && !e.leg);
  if(m.overlap || candidates.length>1)return {...v,association:"ambiguous",candidates:candidates.length};
  if(!candidates.length)return v;
  v.networkId=candidates[0].networkId;
  const chain=events.filter(e=>e.networkId===v.networkId);
  const last=chain.at(-1),response=chain.findLast(e=>e.kind==="response" && e.leg===last.leg);
  v.status=response?.status ?? null;v.redirects=chain.filter(e=>e.kind==="redirect").length;
  v.association="unique_in_window";
  v.network=v.status>=400?"http_error":last.kind==="failed"?"failed":last.kind==="complete"?"complete":"pending";
  if(!after || after.invalid)return v;
  const before=m.before;
  const changed=after.visible && (!before.visible || (!!after.version && after.version!==before.version) ||
    (!!after.fingerprint && after.fingerprint!==before.fingerprint) || (after.matchesId && !before.matchesId));
  v.display=changed?(after.empty?"empty":"refreshed"):after.visible?"unchanged":"absent";
  if(v.blocked || v.action!=="acknowledged" || v.network!=="complete" || !(v.status>=200 && v.status<300))return v;
  if(after.error && !before.error){v.business="rejected";return v;}
  if(s.evidence.queryIdAttribute && !after.matchesId)return v;
  if(after.matchesId && !before.matchesId)v.association="query_id";
  if(changed && (after.success || after.empty) && !after.error){v.business="success";v.verified=true;}
  return v;
}
async function readObservation(ctx) {
  const s=mustObserve(ctx),{cmd}=ctx;
  const cursor=observeNumber(cmd.cursor,0,0,s.seq),limit=observeNumber(cmd.limit,50,1,128);
  const timeout=observeNumber(cmd.timeout,0,0,20000),end=Date.now()+timeout;
  let verdict,timedOut=false;
  for(;;) {
    if(cmd.actionId)verdict=await observationVerdict(ctx,s,cmd.actionId);
    const finished=verdict?verdict.verified || verdict.blocked || verdict.business==="rejected" ||
      ["http_error","failed"].includes(verdict.network) || ["ambiguous","gap"].includes(verdict.association):s.seq>cursor;
    if(finished || timeout===0)break;
    if(Date.now()>=end){timedOut=true;break;}
    await new Promise(resolve=>setTimeout(resolve,Math.min(100,end-Date.now())));
    await ctx.guard();mustObserve(ctx);
  }
  const rows=s.rows.map(item=>item.row).filter(row=>row.seq>cursor);
  const events=rows.slice(0,limit);
  return {observationId:s.key,documentId:s.documentId,verdict,timedOut,events,cursor:events.at(-1)?.seq ?? cursor,latest:s.seq,
    gap:cursor<s.dropped || rows.some(row=>row.kind==="gap"),droppedThrough:s.dropped,truncated:events.length<rows.length};
}
