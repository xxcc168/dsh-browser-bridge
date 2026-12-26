// No arbitrary paths cross the bridge. User-selected bytes exist only in the popup, worker memory
// and the single authorized file element. A change handler may upload as soon as files are assigned.
const pendingFiles=new Map();
const fileLimits={count:4,bytes:8*1024*1024,lifetime:120000};
featureGroups.set("files",{label:"选择文件（需确认）",capability:"files-v1",debug:false});
enhancedActions.set("file",{group:"files",read:false,run:fileAction});
cleanupHooks.add(id=>dropFile(id));
function dropFile(id) {
  const current=pendingFiles.get(id);
  if(current){current.files=null;clearTimeout(current.timer);pendingFiles.delete(id);}
}
function requiredFile(id,fileId) {
  const record=pendingFiles.get(id),lease=tabControls.get(id);
  if(!record || record.fileId!==fileId || record.expiresAt<=Date.now() || record.epoch!==tabGeneration(id) ||
     !lease || !activeControl(id,lease.owner,record.leaseId))throw new Error("FILE_STALE: 文件请求已失效");
  if(record.bindingId && terminalBindings.get(id)?.id!==record.bindingId)throw Error("FILE_STALE");
  return record;
}
function publicFile(record) {
  const {fileId,status,expiresAt,multiple,label,expectedNames,accept}=record;
  return {fileId,status,expiresAt,multiple,label,expectedNames,accept,limits:fileLimits};
}
function safeFilename(value) {
  return typeof value==="string" && value.length>0 && value.length<=240 && value!=="." && value!==".." &&
    !/[\\/:*?"<>|\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value);
}
function validateSelection(files,record) {
  if(!Array.isArray(files) || !files.length || files.length>(record.multiple?fileLimits.count:1))throw new Error("FILE_COUNT: 核对文件数量");
  const expected=record.expectedNames;
  if(expected && (expected.length!==files.length || files.some((f,i)=>f.name!==expected[i])))throw new Error("FILE_NAME_MISMATCH: 与请求的文件名不符");
  let total=0;
  for(const f of files) {
    if(!safeFilename(f?.name) || typeof f.type!=="string" || f.type.length>160 || !Number.isInteger(f.size) || f.size<0 ||
       f.path!==undefined || f.webkitRelativePath || typeof f.data!=="string")throw new Error("FILE_INVALID: 请逐个选择普通文件");
    if((total+=f.size)>fileLimits.bytes || f.data.length>4*Math.ceil(f.size/3) || atob(f.data).length!==f.size)
      throw new Error("FILE_SIZE: 文件大小不符或超过 8 MiB");
    const accept=record.accept?.split(",").map(p=>p.trim().toLowerCase()).filter(Boolean);
    if(accept?.length && !accept.some(p=>p==="*/*" || (p.startsWith(".")?f.name.toLowerCase().endsWith(p):
       p.endsWith("/*")?f.type.startsWith(p.slice(0,-1)):p===f.type)))throw new Error("FILE_TYPE: 不符合控件要求");
  }
  const retained=[...pendingFiles.values()].reduce((n,r)=>n+(r.files?r.bytes:0),0);
  if(retained+total>2*fileLimits.bytes)throw new Error("FILE_MEMORY_LIMIT: 另有文件等待使用");
  return total;
}
async function filePopup(msg) {
  const tab=await chrome.tabs.get(msg.tabId);
  if(!msg.origin || siteOrigin(tab.url)!==msg.origin)throw new Error("SITE_CHANGED");
  checkSite(tab.id,tab.url,false,"files");
  if(msg.type==="dsb-pending-file" && !pendingFiles.has(tab.id))return {ok:true,pending:null};
  const record=requiredFile(tab.id,msg.fileId || pendingFiles.get(tab.id)?.fileId);
  if(msg.leaseId!==record.leaseId || msg.origin!==record.origin)throw new Error("FILE_STALE");
  if(msg.type==="dsb-cancel-file") {
    if(!msg.fileId || !["pending","approved"].includes(record.status))throw new Error("FILE_ALREADY_USED");
    dropFile(tab.id);return {ok:true,pending:null};
  }
  if(msg.type==="dsb-approve-file") {
    if(!msg.fileId || msg.confirmed!==true || record.status!=="pending")throw new Error("FILE_CONFIRMATION_REQUIRED");
    record.bytes=validateSelection(msg.files,record);record.files=msg.files;record.status="approved";
  }
  return {ok:true,pending:publicFile(record),agentName:tabControls.get(tab.id)?.agentName || "Agent"};
}
// Isolated world retains identity, never an agent-provided OS path. File object equality fences user replacements.
function fileControl({operation,selector,fileId,files}) {
  let matches;try{matches=document.querySelectorAll(selector);}catch{return {error:"INVALID_SELECTOR"};}
  if(matches.length!==1)return {error:matches.length?"AMBIGUOUS_TARGET":"ELEMENT_NOT_FOUND"};
  const el=matches[0];
  if(!el.matches("input[type=file]") || el.disabled || el.webkitdirectory || el.closest("[data-dsh-control-ui]"))
    return {error:"FILE_TARGET_UNSUPPORTED"};
  if(el.form && new URL(el.form.action,location.href).origin!==location.origin)return {error:"FILE_TARGET_CROSS_ORIGIN"};
  if(operation==="request") {
    if(el.files.length)return {error:"FILE_INPUT_OCCUPIED"};
    if(el.accept.length>512)return {error:"FILE_TYPE_UNSUPPORTED"};
    globalThis.__dshFileControl={id:fileId,element:new WeakRef(el),multiple:el.multiple,accept:el.accept,action:el.form?.action};
    return {multiple:el.multiple,accept:String(el.accept || "").slice(0,512),
      label:String(el.labels?.[0]?.innerText || el.getAttribute("aria-label") || el.name || el.id || "文件控件").slice(0,100)};
  }
  const handle=globalThis.__dshFileControl;
  if(!handle || handle.id!==fileId || handle.element.deref()!==el || handle.multiple!==el.multiple || handle.accept!==el.accept || handle.action!==el.form?.action)return {error:"FILE_TARGET_CHANGED"};
  if(operation==="cancel"){
    delete globalThis.__dshFileControl;return {count:el.files.length,verified:el.files.length===0};
  }
  if(operation==="apply") {
    if(el.files.length || (!el.multiple && files.length>1))return {error:"FILE_INPUT_OCCUPIED"};
    const transfer=new DataTransfer();
    for(const file of files) {
      const raw=atob(file.data),bytes=new Uint8Array(raw.length);
      for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
      transfer.items.add(new File([bytes],file.name,{type:file.type}));
    }
    el.files=transfer.files;
    const selected=[...el.files];
    if(selected.length!==files.length || selected.some((f,i)=>f.name!==files[i].name || f.size!==files[i].size))return {error:"FILE_PLACEMENT_UNCONFIRMED"};
    handle.selected=selected.map(file=>new WeakRef(file));
    el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}));
    return {count:el.files.length,verified:el.files.length===selected.length && selected.every((f,i)=>el.files[i]===f)};
  }
  if(operation==="clear") {
    if(el.files.length && (el.files.length!==handle.selected?.length ||
      [...el.files].some((file,i)=>handle.selected[i].deref()!==file)))return {error:"FILE_TARGET_CHANGED"};
    el.value="";delete globalThis.__dshFileControl;
    el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}));
    return {count:el.files.length,verified:el.files.length===0};
  }
  return {error:"INVALID_ARGUMENT"};
}
async function fileAction(ctx) {
  const {id,cmd}=ctx,{operation}=cmd;
  if(["path","paths","data","files","content","url"].some(key=>Object.hasOwn(cmd,key)))throw new Error("FILE_PATH_FORBIDDEN");
  if(operation==="request") {
    if(typeof cmd.selector!=="string" || !cmd.selector || cmd.selector.length>512 ||
       (cmd.expectedNames!==undefined && (!Array.isArray(cmd.expectedNames) || !cmd.expectedNames.length ||
        cmd.expectedNames.length>fileLimits.count || !cmd.expectedNames.every(safeFilename))))throw new Error("INVALID_ARGUMENT: 文件控件或文件名");
    if(pendingFiles.has(id))throw new Error("FILE_BUSY: 先取消或清空上一文件请求");
    const fileId=crypto.randomUUID();
    const result=await ctx.inject(fileControl,[{operation,selector:cmd.selector,fileId}]);
    if(!result || result.error)throw new Error(result?.error || "FILE_TARGET_UNSUPPORTED");
    const record={...result,...(ctx.fileTarget?{label:ctx.fileTarget,bindingId:ctx.bindingId}:{}),fileId,selector:cmd.selector,origin:ctx.origin,documentId:ctx.documentId,leaseId:cmd.leaseId,
      expectedNames:cmd.expectedNames,status:"pending",epoch:ctx.epoch,expiresAt:Date.now()+fileLimits.lifetime};
    record.timer=setTimeout(()=>{if(pendingFiles.get(id)===record)dropFile(id);},fileLimits.lifetime);
    pendingFiles.set(id,record);return {...publicFile(record),requiresPopup:true};
  }
  const record=requiredFile(id,cmd.fileId);
  if(record.bindingId!==ctx.bindingId || record.documentId!==ctx.documentId || record.origin!==ctx.origin)throw new Error("FILE_STALE");
  if(operation==="status")return publicFile(record);
  if(!["apply","clear","cancel"].includes(operation))throw new Error("INVALID_ARGUMENT: 文件操作");
  if(operation==="apply" && record.status==="pending")throw new Error("FILE_CONFIRMATION_REQUIRED: 请在扩展弹窗选定并确认，目标网站可能自动上传");
  if(operation==="apply" && record.status!=="approved" || operation==="cancel" && record.status==="used")throw new Error("FILE_ALREADY_USED");
  if(operation==="clear" && record.status!=="used")throw new Error("FILE_NOT_PLACED");
  const args={operation,selector:record.selector,fileId:record.fileId};
  if(operation==="apply"){
    // Consume before dispatch, including errors or an automatic upload that clears the input.
    args.files=record.files;record.files=null;record.status="used";
  }
  if(operation==="cancel")dropFile(id);
  let result;
  try{result=await ctx.inject(fileControl,[args]);}
  catch(error){if(operation==="apply")throw new Error("FILE_PLACEMENT_UNCONFIRMED: 选择可能已触发上传，请核验");throw error;}
  finally{delete args.files;}
  if(!result || result.error)throw new Error(result?.error || "FILE_PLACEMENT_UNCONFIRMED");
  if(operation==="clear" && result.verified)dropFile(id);
  if(!result.verified)throw new Error(operation==="apply"?"FILE_PLACEMENT_UNCONFIRMED: 站点可能已自动处理":"FILE_NOT_EMPTY: 未能确认控件为空");
  return {operation,selected:operation==="apply",count:result.count,verified:true,uploaded:"unknown",business:"unknown"};
}
