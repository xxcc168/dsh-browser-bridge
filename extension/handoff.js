// Provenance is extension-local and deliberately not restored across restarts or a new lease.
// Neither the URL nor a caller-supplied tab id is permission to close an existing user page.
const taskPages=new Map();
featureGroups.set("temporary",{label:"回收临时页",capability:"handoff-v1",debug:false});
cleanupHooks.add((id,reason)=>{
  if(reason==="release" || reason==="removed")taskPages.delete(id);
  else if(reason==="disconnect" || reason==="detach")protectTaskPage(id,reason);
});
function protectTaskPage(id,reason) {
  const record=taskPages.get(id);
  if(record && !record.protected)record.protected=reason;
}
function pageDisposition(id,owner) {
  const item=taskPages.get(id);
  if(!item || item.owner!==owner)return {source:"existing",temporary:false};
  return {source:"task",temporary:item.temporary,protected:item.protected || null,
    documentVerified:!!item.documentId};
}
function handoffProbe() {
  // Prefer a false negative over discarding a form, media, active user session or editable draft.
  const elements=document.getElementsByTagName("*");
  // Do not traverse frame contents or infer that a shadow component has no draft. Limit the
  // inspection cost for long reports, leaving uncertain pages for the user to close.
  if(elements.length>5000 || document.designMode==="on" ||
     document.querySelector('iframe,frame,object,embed,[contenteditable],.ace_editor,.monaco-editor') ||
     Array.prototype.some.call(elements,el=>!!el.shadowRoot || el.localName?.includes("-")))
    return {url:location.href,adopted:true};
  const edited=[...document.querySelectorAll("input,textarea,select")].some(el=>
    el.files?.length || (el.tagName==="SELECT"?[...el.options].some(o=>o.selected!==o.defaultSelected):
    el.type==="checkbox" || el.type==="radio"?el.checked!==el.defaultChecked:el.value!==el.defaultValue));
  return {url:location.href,adopted:!!(document.hasFocus() || navigator.userActivation?.hasBeenActive || edited ||
    [...document.querySelectorAll("video,audio")].some(media=>!media.paused))};
}
async function verifyTemporaryDocument(id,item) {
  if(!item.temporary || item.protected || taskPages.get(id)!==item)return false;
  let timer;
  try {
    const result=await Promise.race([
      chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},func:handoffProbe}),
      new Promise(resolve=>{timer=setTimeout(()=>resolve([]),800);})]);
    if(taskPages.get(id)!==item)return false;
    const first=result[0];
    if(!first?.documentId || first.frameId!==0 || first.result?.url!==item.url ||
       (item.documentId && item.documentId!==first.documentId))protectTaskPage(id,"document_changed");
    else if(first.result.adopted)protectTaskPage(id,"user_or_form_activity");
    else item.documentId=first.documentId;
    return !item.protected;
  }catch{protectTaskPage(id,"unverified_document");return false;}
  finally{clearTimeout(timer);}
}
function handoffChanged(id,change) {
  const item=taskPages.get(id);if(!item || !item.temporary)return;
  if(change.pinned || change.audible || change.discarded || (change.groupId!==undefined && change.groupId!==-1))
    protectTaskPage(id,"user_adopted");
  if((change.url && change.url!==item.url) || (change.status==="loading" && item.loaded))protectTaskPage(id,"document_changed");
  if(change.status==="complete" && !item.loaded) {
    item.loaded=true;void verifyTemporaryDocument(id,item);
  }
}
async function rememberOpen(tab,cmd,requested) {
  let url;try{url=new URL(requested).href;}catch{url="";}
  const item={owner:cmd.owner,leaseId:cmd.provisionalId,windowId:tab.windowId,temporary:cmd.temporary===true,url};
  taskPages.set(tab.id,item);
  if(!item.temporary)return;
  if(!siteOrigin(url) || tab.active || tab.pinned || cmd.active)protectTaskPage(tab.id,"user_visible");
  if(tab.status==="complete" && !tab.pendingUrl && tab.url===url) {
    item.loaded=true;await verifyTemporaryDocument(tab.id,item);
  }
}
function canRetire(tab,item) {
  if(!tab || tab.windowId!==item.windowId || taskWindows.get(item.owner)!==item.windowId ||
    tab.url!==item.url || tab.pendingUrl || tab.status!=="complete")return "document_changed";
  if(tab.active || tab.pinned || tab.audible || tab.highlighted || tab.discarded ||
     (tab.groupId!==undefined && tab.groupId!==-1))return "user_adopted";
  const policy=ruleFor(tab.id,tab.url);
  if(policy.mode!=="standard" || !policy.allow.includes("temporary"))return "site_not_authorized";
  const dialog=nativeDialogSnapshot(tab.id);
  if(dialog.active || dialog.blocked || viewportWarnings.has(tab.id))return "needs_attention";
  if([...runningControls.values()].some(r=>r.tabId===tab.id))return "operation_running";
  if(taskPages.get(tab.id)!==item || item.protected || !item.documentId || !activeControl(tab.id,item.owner,item.leaseId))
    return item.protected || "ownership_changed";
  return null;
}
async function retirePage(cmd,tabId,leaseId) {
  const item=taskPages.get(tabId);
  if(cmd.keepTabIds?.includes(tabId))return "delivered";
  if(!cmd.closeTemporary)return "preserve_default";
  if(!item?.temporary || item.leaseId!==leaseId || item.owner!==cmd.owner)return "existing_or_not_temporary";
  if(item.protected || !item.documentId)return item.protected || "unverified_document";
  const reason=canRetire(await chrome.tabs.get(tabId),item);if(reason)return reason;
  // Resolve transient debugging features and revalidate the actual document immediately before removal.
  await invalidateTab(tabId,"handoff");
  if(!await verifyTemporaryDocument(tabId,item))return item.protected || "unverified_document";
  const final=canRetire(await chrome.tabs.get(tabId),item);if(final)return final;
  if(cmd.deadline && Date.now()>=cmd.deadline)return "deadline";
  await chrome.tabs.remove(tabId);return "closed";
}
async function finishTask(cmd) {
  const pages=[];
  for(const target of cmd.targets) {
    const {tabId,leaseId}=target,l=tabControls.get(tabId);
    if(!l || l.id!==leaseId || l.owner!==cmd.owner) {
      pages.push({tabId,reason:"ownership_changed",disposition:"skipped"});continue;
    }
    let reason;
    try {reason=await retirePage(cmd,tabId,leaseId);}
    catch{reason="cleanup_unconfirmed";}
    if(activeControl(tabId,cmd.owner,leaseId))await revokeLocal(tabId,"task_finished");
    const stopping=tabControls.get(tabId)?.id===leaseId;
    pages.push({tabId,reason,disposition:reason==="closed"?"closed":reason==="cleanup_unconfirmed"?"unknown":"kept",
      released:!stopping,viewportRecoveryRequired:viewportWarnings.has(tabId)});
  }
  return {pages,closed:pages.filter(p=>p.disposition==="closed").length,
    state:pages.some(p=>p.disposition==="unknown")?"unknown":pages.some(p=>!p.released)?"stopping":"finished"};
}
