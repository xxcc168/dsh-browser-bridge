// Page notifications identify the initiating tab. Optional download records alone have no reliable tab id.
const downloadWatches=new Map();
let listeningDownloads=false;
featureGroups.set("downloads",{label:"下载观测",read:true,capability:"downloads-v1"});
enhancedActions.set("download",{group:"downloads",read:true,run:downloadAction});
cleanupHooks.add(id=>stopDownload(id));
function stopDownload(id) {
  const state=downloadWatches.get(id);if(!state)return;
  downloadWatches.delete(id);clearTimeout(state.timer);state.pages.clear();state.records.clear();
  if(!downloadWatches.size && listeningDownloads){
    chrome.downloads?.onCreated?.removeListener?.(onBrowserDownload);listeningDownloads=false;
  }
  return releaseDebugger(state.token);
}
function downloadsGranted() {
  return chrome.permissions.contains({permissions:["downloads"]}).catch(()=>false);
}
chrome.permissions?.onRemoved?.addListener(revoked=>{
  if(!revoked.permissions?.includes("downloads"))return;
  for(const watch of downloadWatches.values()){watch.records.clear();watch.standard=false;}
  chrome.downloads?.onCreated?.removeListener?.(onBrowserDownload);listeningDownloads=false;
});
function checkDownload(ctx,id=ctx.cmd.downloadId) {
  ctx.check();
  const state=downloadWatches.get(ctx.id);
  if(!state || state.bindingId!==ctx.bindingId || state.downloadId!==id || state.expiresAt<=Date.now() || state.epoch!==ctx.epoch ||
     state.leaseId!==ctx.cmd.leaseId || state.documentId!==ctx.documentId)throw new Error("DOWNLOAD_STALE: 下载观测已失效");
  checkDebugger(state.token);return state;
}
function matchesDownload(s,url) {
  if(!s.marker || s.expiresAt<=Date.now() || Date.now()-s.marker.at>30000)return false;
  try {
    const parsed=new URL(url);
    return parsed.origin===s.origin && parsed.pathname===s.path && !parsed.username && !parsed.password;
  }catch{return false;}
}
// Match exact query-bearing URLs transiently, without retaining their query strings or logging them.
async function downloadKey(url) {
  const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(url));
  return Array.from(new Uint8Array(hash)).join(".");
}
function onBrowserDownload(item) {
  for(const s of downloadWatches.values()) {
    if(!s.standard || !matchesDownload(s,item.url) || item.byExtensionId || !Number.isInteger(item.id))continue;
    if(item.referrer && siteOrigin(item.referrer)!==s.origin)continue;
    const at=Date.parse(item.startTime);
    if(!Number.isFinite(at) || at<s.marker.at-200 || Math.abs(Date.now()-at)>5000)continue;
    if(s.records.size>=2){s.ambiguous=true;continue;}
    s.records.set(item.id,{id:item.id,at,key:downloadKey(item.url)});s.lastCandidate=Date.now();
  }
}
debugEventSinks.add((id,method,p)=>{
  const watch=downloadWatches.get(id);
  if(!watch?.marker || watch.epoch!==tabGeneration(id) || !activeControl(id,watch.owner,watch.leaseId))return;
  if(method==="Page.downloadWillBegin" && p.frameId===watch.frameId && matchesDownload(watch,p.url)) {
    if(watch.pages.size>=2){watch.ambiguous=true;return;}
    watch.pages.set(p.guid,{key:downloadKey(p.url),at:Date.now(),state:"started",
      name:safeFilename(p.suggestedFilename)?p.suggestedFilename:undefined});
    watch.lastCandidate=Date.now();
  }
  if(method==="Page.downloadProgress") {
    const page=watch.pages.get(p.guid);if(!page)return;
    if(["completed","canceled","inProgress"].includes(p.state))page.state=p.state;
    page.bytes=Number.isFinite(p.receivedBytes)?p.receivedBytes:null;
  }
});
async function markDownload(ctx,run) {
  const s=checkDownload(ctx);
  if(s.marker)throw new Error("DOWNLOAD_ALREADY_TRIGGERED: 先核验原下载，不要重复触发");
  s.marker={actionId:ctx.cmd.commandId,at:Date.now(),acknowledged:false};
  const result=await run();s.marker.acknowledged=true;
  return {...result,download:{downloadId:s.downloadId,actionId:s.marker.actionId}};
}
async function downloadStatus(ctx,s) {
  const standard=s.standard && await downloadsGranted();
  checkDownload(ctx);
  const result={downloadId:s.downloadId,actionId:s.marker?.actionId,standard,expiresAt:s.expiresAt,
    association:"unconfirmed",pageState:s.marker?"waiting":"armed",diskVerified:false};
  const ambiguous=()=>s.ambiguous || s.pages.size>1 || (standard && s.records.size>1);
  if(ambiguous())return {...result,association:"ambiguous"};
  const [page]=s.pages.values();
  if(!page || !s.marker?.acknowledged)return result;
  Object.assign(result,{name:page.name,pageState:page.state,bytes:page.bytes,association:"page_event"});
  if(!standard || page.state!=="completed" || !page.name || Date.now()-s.lastCandidate<750)return result;
  const [item]=s.records.values();
  if(!item || Math.abs(item.at-page.at)>5000 || await page.key!==await item.key)return result;
  // Narrow lookup only: no history scan, opening files, browser-wide most-recent fallback or filesystem access.
  const rows=await chrome.downloads.search({id:item.id});
  const row=rows.length===1?rows[0]:null;
  // A stream can omit Content-Length. A completed byte counter must still corroborate the page event.
  const bytes=[row?.totalBytes,row?.bytesReceived].filter(n=>Number.isSafeInteger(n) && n>=0);
  if(!row || row.id!==item.id || row.state!=="complete" || row.exists!==true ||
     (row.danger && !["safe","accepted","allowlistedByPolicy"].includes(row.danger)) ||
     typeof row.filename!=="string" || !/^(?:[a-z]:[\\/]|\/)/i.test(row.filename) ||
     row.filename.split(/[\\/]/).pop()!==page.name || !bytes.length || !bytes.every(n=>n===page.bytes) ||
     await downloadKey(row.url)!==await item.key || (row.finalUrl && siteOrigin(row.finalUrl)!==s.origin))return result;
  await ctx.guard();checkDownload(ctx);
  if(!s.standard || !await downloadsGranted())return {...result,standard:false};
  checkDownload(ctx);
  if(ambiguous())return {...result,association:"ambiguous"};
  return {...result,association:"unique_record",diskVerified:true,path:row.filename};
}
async function downloadAction(ctx) {
  const {cmd,id}=ctx;
  if(cmd.operation==="status")return downloadStatus(ctx,checkDownload(ctx));
  if(cmd.operation==="stop"){checkDownload(ctx);await stopDownload(id);return {stopped:true};}
  if(cmd.operation!=="start" || typeof cmd.path!=="string" || !/^\/[a-zA-Z0-9_.~%/-]{0,255}$/.test(cmd.path) || cmd.path.startsWith("//"))
    throw new Error("INVALID_ARGUMENT: 请提供同站下载路径，不含查询串");
  if(downloadWatches.has(id))throw new Error("DOWNLOAD_BUSY: 先停止旧观测");
  const token=await ctx.acquire("downloads");
  try {
    const tree=(await ctx.send(token,"Page.getFrameTree")).frameTree;
    let frame=tree?.frame;
    if(ctx.downloadFramePath){
      const children=(tree?.childFrames || []).map(item=>item.frame).filter(child=>
        siteOrigin(child.url)===ctx.origin && new URL(child.url).pathname===ctx.downloadFramePath);
      if(children.length!==1)throw Error("FRAME_UNAVAILABLE");
      frame=children[0];
    }
    if(!frame?.id || siteOrigin(frame.url)!==ctx.origin)throw new Error("FRAME_UNAVAILABLE");
    await ctx.send(token,"Page.enable");
    const standard=!!(await downloadsGranted() && chrome.downloads?.onCreated);
    ctx.check();checkDebugger(token);
    const state={downloadId:crypto.randomUUID(),bindingId:ctx.bindingId,epoch:ctx.epoch,origin:ctx.origin,leaseId:cmd.leaseId,owner:cmd.owner,
      frameId:frame.id,documentId:ctx.documentId,path:cmd.path,token,expiresAt:Date.now()+180000,
      standard,pages:new Map(),records:new Map()};
    if(standard && !listeningDownloads){chrome.downloads.onCreated.addListener(onBrowserDownload);listeningDownloads=true;}
    downloadWatches.set(id,state);
    state.timer=setTimeout(()=>{if(downloadWatches.get(id)===state)void stopDownload(id);},180000);
    return {downloadId:state.downloadId,standard,expiresAt:state.expiresAt,requiresMarkedClick:true};
  }catch(error){await releaseDebugger(token);throw error;}
}
