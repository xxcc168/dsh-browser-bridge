// Keep the chosen origin stable while editing. The worker rechecks the real tab before saving.
(()=>{
  let state=null,revision=0;
  const tabs=$("site-tab"),mode=$("site-mode"),scope=$("site-scope"),feedback=$("site-feedback");
  const groups=$("site-groups"),selectAll=$("site-select-all");
  const message=(text,error=false)=>{feedback.textContent=text;feedback.dataset.error=String(error);};
  // Display what the worker actually granted, including after reopening the popup.
  const summary=site=>site.allow.length+" 项增强权限 · "+(site.scope==="lease"?"仅本次控制":"本站持续有效");
  // Count and save the same enabled choices, even when switching modes with a draft open.
  const selected=()=>[...groups.querySelectorAll("input:checked:enabled")].map(input=>input.value);
  function syncSelection(){
    const total=groups.querySelectorAll("input:enabled").length,count=selected().length;
    $("site-selection").textContent=total?"已选 "+count+" / "+total+" 项":"无可选项";
    selectAll.disabled=count===total;
    return count;
  }
  function filter() {
    const deny=mode.value==="deny";
    $("prefill-only").disabled=mode.value!=="standard" || !state.site.features.terminalPrefill;
    $("prefill-guarded").disabled=$("prefill-only").disabled ||
      !state.site.features.terminalVision || !state.site.features.capture;
    scope.options[1].disabled=deny || !state.leaseId;
    if(scope.options[1].disabled)scope.value="site";
    for(const input of groups.querySelectorAll("input"))
      input.disabled=deny || (mode.value==="readonly" && input.dataset.read!=="true");
    syncSelection();
  }
  function render(data) {
    state=data;mode.value=data.site.mode;scope.value=data.site.scope;
    groups.replaceChildren();
    for(const group of data.groups) {
      const label=document.createElement("label"),input=document.createElement("input");
      input.type="checkbox";input.value=group.id;input.dataset.read=String(group.read);
      input.checked=data.site.allow.includes(group.id);label.append(input,group.label);groups.append(label);
    }
    filter();$("site-controls").hidden=false;
    $("site-summary").textContent="当前生效 · "+summary(data.site);
    $("resume-debugger").hidden=!data.site.debugger.blocked;
    const debug=data.site.debugger;
    message(debug.blocked?"调试已由用户停止":debug.attached?"调试已连接 · "+debug.purposes.join(" / "):"本页未连接调试");
    document.dispatchEvent(new CustomEvent("site-loaded",{detail:{tabId:Number(tabs.value),...data}}));
  }
  async function send(type,params={}) {
    const current=++revision;
    try {
      const result=await chrome.runtime.sendMessage({type,tabId:Number(tabs.value),...params});
      if(current!==revision)return;
      if(!result?.ok)throw new Error(result?.error || "无法获取权限");
      render(result);
      if(type==="dsb-set-site")message("已保存 · "+summary(state.site)+" · "+state.site.origin);
    } catch(error){if(current===revision)message(error.message,true);}
  }
  tabs.onchange=()=>{state=null;$("site-controls").hidden=true;void send("dsb-get-site");};
  mode.onchange=filter;
  // Clear the saved message as soon as the operator starts another edit.
  function showDraft(){
    message("已选择 "+syncSelection()+" 项，尚未保存。请核对生效范围。");
  }
  $("site-controls").addEventListener("change",showDraft);
  // Only a user gesture can fill the draft. Never change mode, scope or unrelated confirmations.
  selectAll.onclick=event=>{
    if(!event.isTrusted || !state || selectAll.disabled)return;
    for(const input of groups.querySelectorAll("input:enabled"))input.checked=true;
    showDraft();
  };
  // Preserve the operator's mode and scope. A preset never sends a grant or enables unrelated capabilities.
  function selectPrefill(event,guarded){
    if(!event.isTrusted || !state || mode.value!=="standard" || event.currentTarget.disabled)return;
    const required=new Set(["terminalRead","terminalInput","terminalPrefill"]);
    if(guarded){required.add("terminalVision");required.add("capture");}
    for(const input of groups.querySelectorAll("input"))input.checked=required.has(input.value);
    showDraft();
  }
  $("prefill-only").onclick=event=>selectPrefill(event,false);
  $("prefill-guarded").onclick=event=>selectPrefill(event,true);
  $("save-site").onclick=async event=>{
    if(!event.isTrusted || !state)return;
    const allow=selected();
    await send("dsb-set-site",{origin:state.site.origin,mode:mode.value,scope:scope.value,leaseId:state.leaseId,allow});
  };
  $("resume-debugger").onclick=event=>{
    if(event.isTrusted && state)void send("dsb-resume-debugger",{origin:state.site.origin});
  };
  void (async()=>{
    const [active]=await chrome.tabs.query({active:true,currentWindow:true});
    for(const tab of await chrome.tabs.query({})) {
      if(!/^https?:\/\//.test(tab.url))continue;
      const option=document.createElement("option");option.value=String(tab.id);
      option.textContent="#"+tab.id+" · "+new URL(tab.url).origin;option.selected=tab.id===active?.id;tabs.append(option);
    }
    if(!tabs.options.length){message("请先打开 HTTP 或 HTTPS 网页");return;}
    tabs.onchange();
  })().catch(error=>message(error.message,true));
})();
