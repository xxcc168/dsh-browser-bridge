// A site grant, a pending review and a real button gesture are independently required.
(()=>{
  const panel=$("terminal-panel"),consent=$("terminal-consent"),echo=$("terminal-echo");
  const yes=$("terminal-accept"),no=$("terminal-decline"),feedback=$("terminal-feedback");
  // Only the real action view may close itself. A standalone settings tab stays open.
  const nativePopup=chrome.extension?.getViews?.({type:"popup"}).includes(window)===true;
  let current,expiry,version=0;
  const reset=()=>{
    version++;clearTimeout(expiry);current=null;panel.hidden=true;consent.checked=false;echo.value="";echo.disabled=false;
    feedback.textContent="";delete feedback.dataset.done;yes.disabled=true;no.disabled=true;
    $("terminal-guard").hidden=true;$("terminal-guard").textContent="";
    $("terminal-content").textContent="";$("terminal-target").textContent="";
  };
  function enabled(){
    yes.disabled=!current || current.approved || (!current.prefilled && !consent.checked) ||
      (current.manual && !echo.value) || current.expiresAt<=Date.now();
  }
  $("site-tab").addEventListener("change",reset);
  // An operator must transcribe the visible echo. Never accept a pasted request as proof.
  for(const type of ["paste","drop"])echo.addEventListener(type,event=>event.preventDefault());
  echo.addEventListener("beforeinput",event=>{
    if(["insertFromPaste","insertFromDrop","insertFromYank"].includes(event.inputType))event.preventDefault();
  });
  consent.onchange=enabled;echo.oninput=enabled;
  document.addEventListener("site-loaded",async({detail})=>{
    reset();const ticket=version;
    if(!detail.leaseId || !detail.site.features.terminalInput?.allowed)return;
    const scope={tabId:detail.tabId,origin:detail.site.origin,leaseId:detail.leaseId};
    const result=await chrome.runtime.sendMessage({...scope,type:"dsb-terminal-pending"});
    if(ticket!==version || !result?.ok || !result.pending)return;
    const r=result.pending,manual=r.kind==="echo",approved=r.state==="approved";
    const prefilled=r.prefilled===true && r.kind==="enter";
    current={...scope,approvalId:r.id,manual,prefilled,approved,expiresAt:r.expiresAt};
    panel.hidden=false;panel.dataset.kind=r.kind;
    $("terminal-title").textContent=({text:"确认发送文字",echo:"画布回显需人工核对",enter:"单独确认回车",key:"确认终端按键",wheel:"确认终端滚轮",download:"确认下载当前终端的文件"})[r.kind];
    // Page and caller labels cannot add lines or override the visual direction of the approval.
    const label=value=>String(value??"").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu," ").trim().slice(0,128);
    $("terminal-target").textContent=scope.origin+"\n标签 #"+scope.tabId+" · "+label(r.agent||"当前任务")+
      "\n资产 "+label(r.asset)+" · 账号 "+label(r.account)+(r.label?" · "+label(r.label):"");
    $("terminal-content").textContent=manual?"请看终端画面，逐字录入回显。粘贴和拖放已禁用。":r.text;
    $("terminal-warning").textContent=manual?"不一致时请拒绝。核对后仍需单独批准回车。":
      r.kind==="download"?"仅触发此终端中唯一可见的同站下载链接。":r.kind==="key"?"按键可能中断当前程序或改变输入内容。":r.kind==="wheel"?"滚轮事件可能由远端程序直接处理。":
      r.kind==="enter"?"回车可能立即执行上面的内容。确认前请查看完整命令行。":"只发送文字。某些程序收到单个字符就会立即执行。";
    $("terminal-manual").hidden=!manual;
    yes.textContent=manual?"核对回显":r.kind==="enter"?"批准单次回车":"批准本次操作";
    // In prefill mode the user compares the displayed line with the terminal, then clicks once.
    consent.closest("label").hidden=prefilled;
    panel.dataset.prefilled=String(prefilled);
    if(prefilled){
      $("terminal-title").textContent="核对终端输入";
      // Even a visual match cannot confirm command text or replace the operator's approval.
      const guard=$("terminal-guard");
      guard.hidden=false;guard.dataset.mode=r.screenGuard || "manual";
      guard.textContent=r.screenGuard==="local"?"本机画面比对已开启 · 请逐字核对":
        r.screenGuard==="text"?"文字回显已匹配 · 请核对整行":"仅人工核对 · 未启用画面比对";
      // The popup itself restores focus. Clicking the terminal to dismiss it invalidates the line.
      $("terminal-warning").textContent=(r.quick?"快捷模式，批准后立即复核并发送回车。":"批准后由当前任务复核并发送回车。")+
        "核对整行和目标，确保广播关闭且没有密码提示。不要点击终端、按键或滚动。拒绝后文字会保留。";
      yes.textContent="核对无误，批准回车";
    }
    no.disabled=false;consent.disabled=approved;enabled();
    if(approved)feedback.textContent="已批准，尚未派发。";
    else feedback.textContent="有效至 "+new Date(r.expiresAt).toLocaleTimeString();
    // The worker independently enforces the deadline even if this popup is suspended.
    expiry=setTimeout(()=>{
      if(version!==ticket || !current)return;
      current=null;yes.disabled=no.disabled=echo.disabled=consent.disabled=true;
      echo.value="";$("terminal-content").textContent="";
      feedback.textContent="本次确认已过期。请先人工检查当前终端。";
    },Math.max(0,r.expiresAt-Date.now()));
  });
  async function decide(event,accept){
    if(!event.isTrusted || !current || current.expiresAt<=Date.now() ||
       (accept && (yes.disabled || (!current.prefilled && !consent.checked))))return;
    const item=current,revision=version;
    yes.disabled=no.disabled=true;
    const reply=await chrome.runtime.sendMessage({type:accept?"dsb-terminal-approve":"dsb-terminal-cancel",
      tabId:item.tabId,origin:item.origin,leaseId:item.leaseId,approvalId:item.approvalId,confirmed:accept,
      ...(item.manual && accept?{echo:echo.value}:{}),...(item.prefilled && accept?{lineChecked:true}:{})});
    if(revision!==version || item!==current)return;
    if(reply?.ok){
      clearTimeout(expiry);current=null;consent.disabled=echo.disabled=true;echo.value="";feedback.dataset.done="true";
      feedback.textContent=accept?(item.manual?"已核对回显，尚未批准回车。":"已确认本次操作，等待任务派发。"):"已拒绝。";
      // Closing the extension's own popup restores browser focus without a pointer or key in the terminal.
      if(nativePopup && (accept || item.prefilled))window.close();
    }else{
      feedback.textContent=reply?.error || "确认失败";
      if(reply?.error==="TERMINAL_ECHO_MISMATCH"){
        feedback.textContent+=" · 回显不一致，请查看画面，无法确认时请拒绝。";
        echo.value="";consent.checked=false;no.disabled=false;enabled();
      }else{
        clearTimeout(expiry);current=null;echo.value="";echo.disabled=consent.disabled=true;
      }
    }
  }
  yes.onclick=event=>decide(event,true);no.onclick=event=>decide(event,false);
})();
