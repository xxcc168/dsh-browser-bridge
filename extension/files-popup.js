// Confirmation is a separate trusted user gesture after the system picker. No bytes go to the bridge.
(()=>{
  const panel=$("file-panel"),input=$("selected-files"),confirm=$("confirm-files"),feedback=$("file-feedback");
  const approve=$("approve-files"),cancel=$("cancel-files"),toggle=$("toggle-downloads");
  let current,revision=0;
  const reset=()=>{revision++;current=null;panel.hidden=true;input.value="";confirm.checked=false;feedback.textContent="";};
  $("site-tab").addEventListener("change",reset);
  input.onchange=()=>{confirm.checked=false;};
  document.addEventListener("site-loaded",async({detail})=>{
    reset();const version=revision;
    if(!detail.site.features.files?.allowed || !detail.leaseId)return;
    const scope={tabId:detail.tabId,leaseId:detail.leaseId,origin:detail.site.origin};
    const result=await chrome.runtime.sendMessage({...scope,type:"dsb-pending-file"});
    if(version!==revision || !result?.ok || !result.pending)return;
    const item=result.pending;
    current={...scope,fileId:item.fileId,limits:item.limits};
    panel.hidden=false;
    $("file-target").textContent=scope.origin+"  ·  #"+scope.tabId+"\n任务 "+result.agentName+"  ·  控件 "+item.label;
    $("file-names").textContent="请求文件 "+(item.expectedNames?.join("、") || "由你选择")+"，合计最多 8 MiB。有效至 "+new Date(item.expiresAt).toLocaleTimeString();
    input.accept=item.accept || "";input.multiple=!!item.multiple;
    input.disabled=confirm.disabled=approve.disabled=item.status!=="pending";
    cancel.disabled=item.status==="used";
    if(item.status!=="pending")feedback.textContent=item.status==="approved"?"已确认，等待任务选入":"已使用，上传情况请在网页核对";
  });
  const read=file=>new Promise((resolve,reject)=>{
    const reader=new FileReader();reader.onerror=()=>reject(Error("文件读取失败"));
    reader.onload=()=>resolve({name:file.name,type:file.type,size:file.size,data:reader.result.split(",")[1]});
    reader.readAsDataURL(file);
  });
  approve.onclick=async event=>{
    if(!event.isTrusted || !current)return;
    const scoped=current,files=[...input.files];approve.disabled=true;
    try {
      if(!confirm.checked || !files.length)throw Error("请先选择文件，核对目标后勾选同意");
      if(files.length>scoped.limits.count || files.some(f=>f.webkitRelativePath) ||
        files.reduce((sum,f)=>sum+f.size,0)>scoped.limits.bytes)throw Error("仅允许最多 4 个普通文件，合计不超过 8 MiB");
      const selected=await Promise.all(files.map(read));
      if(scoped!==current || !confirm.checked || files.some((f,i)=>input.files[i]!==f))throw Error("选择已变化，请重新确认");
      const result=await chrome.runtime.sendMessage({...scoped,type:"dsb-approve-file",confirmed:true,files:selected});
      if(scoped!==current)return;
      if(!result.ok)throw Error(result.error);
      input.value="";input.disabled=confirm.disabled=true;feedback.textContent="已确认，仅当前任务可选入一次";
    }catch(error){if(scoped===current){feedback.textContent=error.message;approve.disabled=false;}}
  };
  cancel.onclick=async event=>{
    if(!event.isTrusted || !current)return;
    const result=await chrome.runtime.sendMessage({...current,type:"dsb-cancel-file"});
    if(result.ok)reset();else feedback.textContent=result.error;
  };
  const downloads={permissions:["downloads"]};
  let enabled=false;
  const refresh=async()=>{
    enabled=await chrome.permissions.contains(downloads);
    toggle.textContent=enabled?"关闭并移除下载记录权限":"申请下载记录权限";
    toggle.disabled=false;
  };
  toggle.disabled=true;void refresh();
  toggle.onclick=async event=>{
    if(!event.isTrusted)return;
    toggle.disabled=true;
    try {
      // Request directly inside the trusted handler so a page action can never trigger the grant.
      const accepted=await (enabled?chrome.permissions.remove(downloads):chrome.permissions.request(downloads));
      $("download-feedback").textContent=accepted?"已更新，后续新观测生效":"未授予或权限未改变";
    }catch(error){$("download-feedback").textContent=error.message;}
    finally{await refresh();}
  };
})();
