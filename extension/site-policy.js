// Popup decisions are isolated from both page scripts and the bridge protocol.
// Legacy sites keep their existing DOM access. Enhanced access always requires a positive decision.
const siteRules=new Map(),leaseRules=new Map(),trackedOrigins=new Map(),featureGroups=new Map();
const enhancedActions=new Map(),cleanupHooks=new Set();
const siteReady=chrome.storage.local.get({dshSiteRules:[]}).then(saved=>{
  for(const [origin,rule] of saved.dshSiteRules || [])siteRules.set(origin,rule);
});
const basicReads=new Set(["readPage","extract","frames","wait","dialog"]);
function siteOrigin(url) {
  try {const parsed=new URL(url);return /^https?:$/.test(parsed.protocol)?parsed.origin:"";}catch{return "";}
}
function ruleFor(tabId,url) {
  const origin=siteOrigin(url),temporary=leaseRules.get(tabId);
  const lease=tabControls.get(tabId);
  if(temporary && lease && temporary.leaseId===lease.id && temporary.origin===origin && lease.state==="active")return temporary;
  return siteRules.get(origin) || {mode:"standard",scope:"site",allow:[]};
}
function checkSite(tabId,url,read=true,group) {
  const rule=ruleFor(tabId,url);
  if(rule.mode==="deny")throw new Error("SITE_DENIED: 此站点已被用户拒绝");
  if(rule.mode==="readonly" && !read)throw new Error("SITE_READ_ONLY: 本站只允许读取与已授权观测");
  if(group && (!siteOrigin(url) || !rule.allow.includes(group)))throw new Error("SITE_PERMISSION_REQUIRED: 请在扩展弹窗为本站授权 "+group);
  return rule;
}
function siteSnapshot(tab) {
  const origin=siteOrigin(tab.url),rule=ruleFor(tab.id,tab.url),features={};
  const debug=typeof debuggerStatus==="function"?debuggerStatus(tab.id):{};
  const lease=tabControls.get(tab.id);
  for(const [group,info] of featureGroups) {
    const allowed=!!origin && rule.mode!=="deny" && (rule.mode!=="readonly" || info.read) && rule.allow.includes(group);
    const reason=!allowed?"SITE_PERMISSION_REQUIRED":!lease || !activeControl(tab.id,lease.owner,lease.id)?"CONTROL_REQUIRED":
      info.debug!==false?debug.reason:null;
    features[group]={supported:true,allowed,available:!reason,reason};
  }
  return {origin,mode:rule.mode,scope:rule.scope,allow:rule.allow,features,debugger:debug,viewport:viewportStatus(tab.id)};
}
function protectTabInfo(tab) {
  return ruleFor(tab.id,tab.url).mode==="deny"?{id:tab.id,windowId:tab.windowId,restricted:true,url:"",title:""}:null;
}
// Synchronously invalidate all old handles before awaiting cleanup of any attached feature.
function invalidateTab(tabId,reason) {
  if(tabGenerations.has(tabId))tabGenerations.set(tabId,crypto.randomUUID());
  if(["release","removed","disconnect","moved","navigation"].includes(reason))leaseRules.delete(tabId);
  if(reason==="removed" || reason==="release")trackedOrigins.delete(tabId);
  const waits=[];
  for(const cleanup of cleanupHooks)try{waits.push(cleanup(tabId,reason));}catch(error){console.warn("DSH cleanup",reason,error.message);}
  return Promise.allSettled(waits);
}
// Capture includes child pixels even though ordinary DOM reads are frame-scoped. Inspect origins
// only when a denial exists, before focus/capture and again before delivering any image bytes.
async function checkCaptureOrigins(tabId) {
  if(![...siteRules.values()].some(rule=>rule.mode==="deny"))return;
  assertNativeDialogClear(tabId);
  const frames=await chrome.scripting.executeScript({target:{tabId,allFrames:true},
    func:()=>({url:location.origin,children:window.frames.length})}).catch(()=>[]);
  for(const frame of frames)if(siteRules.get(siteOrigin(frame.result?.url))?.mode==="deny")
    throw new Error("SITE_DENIED: 页面含已拒绝的嵌入站点，不提供截图");
  if(!frames.some(f=>f.frameId===0) || frames.some(f=>!Number.isInteger(f.result?.children)) ||
     frames.reduce((total,f)=>total+f.result.children,1)!==frames.length)
    throw new Error("FRAME_UNAVAILABLE: 无法完整核验截图内的嵌入站点");
}
function trackSite(tab) {
  const origin=siteOrigin(tab.url);
  // Never reuse a prior allow decision while a redirect to a denied origin is pending.
  if(tab.pendingUrl)checkSite(tab.id,tab.pendingUrl);
  if(trackedOrigins.has(tab.id) && trackedOrigins.get(tab.id)!==origin)void invalidateTab(tab.id,"navigation");
  trackedOrigins.set(tab.id,origin);
  return checkSite(tab.id,tab.url);
}
async function sitePopup(msg) {
  await Promise.all([controlReady,siteReady,debugReady,viewportReady]);
  const tab=await chrome.tabs.get(msg.tabId),origin=siteOrigin(tab.url),lease=tabControls.get(tab.id);
  if(!origin || (msg.origin!==undefined && msg.origin!==origin))throw new Error("SITE_CHANGED: 请在当前 HTTP(S) 站点重新打开扩展");
  if(msg.type==="dsb-resume-debugger") {
    if(msg.origin!==origin)throw new Error("SITE_CHANGED");
    checkSite(tab.id,tab.url);
    debugBlocked.delete(tab.id);await saveDebugStops();
    if(lease)await ensureNativeDialogObserver(tab.id);
  }
  if(msg.type==="dsb-set-site") {
    if(msg.origin!==origin || !["standard","deny","readonly"].includes(msg.mode) || !["lease","site"].includes(msg.scope) ||
       !Array.isArray(msg.allow) || !msg.allow.every(key=>featureGroups.has(key)))throw new Error("INVALID_SITE_RULE");
    const rule={mode:msg.mode,scope:msg.scope,allow:[...new Set(msg.allow)].filter(key=>
      msg.mode!=="deny" && (msg.mode!=="readonly" || featureGroups.get(key).read))};
    const targets=new Set([tab.id]);
    if(rule.scope==="lease") {
      if(rule.mode==="deny" || !lease || !activeControl(tab.id,lease.owner,lease.id) || msg.leaseId!==lease.id)
        throw new Error("CONTROL_REQUIRED: 临时授权需要当前任务，请刷新后选择");
      leaseRules.set(tab.id,{...rule,leaseId:lease.id,origin});
    } else {
      for(const [id,known] of trackedOrigins)if(known===origin)targets.add(id);
      for(const id of targets)leaseRules.delete(id);
      if(rule.mode==="standard" && !rule.allow.length)siteRules.delete(origin);else siteRules.set(origin,rule);
    }
    const jobs=[];
    for(const id of targets) {
      jobs.push(invalidateTab(id,"policy"));
      if(rule.mode==="deny" && tabControls.has(id))jobs.push(revokeLocal(id,"site_denied"));
    }
    if(rule.scope==="site")await chrome.storage.local.set({dshSiteRules:[...siteRules]});
    await Promise.all(jobs);
  }
  return {ok:true,site:siteSnapshot(tab),leaseId:lease?.state==="active"?lease.id:null,
    groups:[...featureGroups].map(([id,{label,read}])=>({id,label,read:!!read}))};
}
