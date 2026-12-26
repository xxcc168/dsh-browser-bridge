// A site grant, a pending review and a real button gesture are independently required.
(()=>{
  const panel=$("terminal-panel"),consent=$("terminal-consent"),echo=$("terminal-echo");
  const yes=$("terminal-accept"),no=$("terminal-decline"),feedback=$("terminal-feedback");
  let current,version=0;
  const reset=()=>{
    version++;current=null;panel.hidden=true;consent.checked=false;echo.value="";
    feedback.textContent="";delete feedback.dataset.done;yes.disabled=true;no.disabled=true;
    $("terminal-content").textContent="";$("terminal-target").textContent="";
  };
  function enabled(){
    yes.disabled=!current || !consent.checked || (current.manual && !echo.value) || current.expiresAt<=Date.now();
  }
  $("site-tab").addEventListener("change",reset);
  consent.onchange=enabled;echo.oninput=enabled;
  document.addEventListener("site-loaded",async({detail})=>{
    reset();const ticket=version;
    if(!detail.leaseId || !detail.site.features.terminalInput?.allowed)return;
    const scope={tabId:detail.tabId,origin:detail.site.origin,leaseId:detail.leaseId};
    const result=await chrome.runtime.sendMessage({...scope,type:"dsb-terminal-pending"});
    if(ticket!==version || !result?.ok || !result.pending)return;
    const r=result.pending,manual=r.kind==="echo",approved=r.state==="approved";
    current={...scope,approvalId:r.id,manual,expiresAt:r.expiresAt};
    panel.hidden=false;panel.dataset.kind=r.kind;
    $("terminal-title").textContent=({text:"确认发送文字",echo:"画布回显需人工核对",enter:"单独确认回车",key:"确认终端按键",wheel:"确认终端滚轮",download:"确认下载当前终端的文件"})[r.kind];
    $("terminal-target").textContent=scope.origin+" · 标签 #"+scope.tabId+" · "+(r.agent||"当前任务")+
      "\n资产 "+r.asset+" · 账号 "+r.account+" · "+r.label;
    $("terminal-content").textContent=manual?"请直接核对当前终端画面，不要复制请求内容。":r.text;
    $("terminal-warning").textContent=manual?"不一致时请拒绝。核对后仍需单独批准回车。":
      r.kind==="download"?"仅触发此终端中唯一可见的同站下载链接。":r.kind==="key"?"按键可能中断当前程序或改变输入内容。":r.kind==="wheel"?"滚轮事件可能由远端程序直接处理。":
      r.kind==="enter"?"回车可能立即执行上面的内容。确认前请查看完整命令行。":"只发送文字。某些程序收到单个字符就会立即执行。";
    $("terminal-manual").hidden=!manual;
    yes.textContent=manual?"核对回显":r.kind==="enter"?"批准单次回车":"批准本次操作";
    no.disabled=false;consent.disabled=approved;
    if(approved)feedback.textContent="已批准，尚未派发。";
    else feedback.textContent="有效至 "+new Date(r.expiresAt).toLocaleTimeString();
  });
  async function decide(event,accept){
    if(!event.isTrusted || !current || (accept && (yes.disabled || !consent.checked)))return;
    const item=current,revision=version;
    yes.disabled=no.disabled=true;
    const reply=await chrome.runtime.sendMessage({type:accept?"dsb-terminal-approve":"dsb-terminal-cancel",
      tabId:item.tabId,origin:item.origin,leaseId:item.leaseId,approvalId:item.approvalId,confirmed:accept,
      ...(item.manual && accept?{echo:echo.value}:{})});
    if(revision!==version)return;
    if(reply?.ok){
      current=null;consent.disabled=true;echo.value="";feedback.dataset.done="true";
      feedback.textContent=accept?(item.manual?"已核对回显，尚未批准回车。":"已确认本次操作，等待任务派发。"):"已拒绝。";
    }else{feedback.textContent=reply?.error || "确认失败";no.disabled=false;enabled();}
  }
  yes.onclick=event=>decide(event,true);no.onclick=event=>decide(event,false);
})();
