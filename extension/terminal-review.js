// Review and dispatch are separate operations. Browser input alone never grants remote terminal access.
featureGroups.set("terminalInput",{label:"终端输入与回车确认",capability:"terminal-input-v1"});
// Older site rules must never silently enable direct text entry.
featureGroups.set("terminalPrefill",{label:"终端单行预填（文字立即发送）",capability:"terminal-prefill-v1"});
function terminalWriteAccess(tab){
  checkSite(tab.id,tab.url,false,"terminalInput");
  checkSite(tab.id,tab.url,true,"terminalRead");
}
function validateTerminalText(text){
  // Forbid pasted submissions, escape sequences, bidi overrides and credential assignments.
  if(typeof text!=="string" || !text.trim() || text.length>512 || text!==text.trimEnd() ||
     /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text) || screenText({lines:[text]}).redacted ||
     /(?:--password\b|-----BEGIN .*PRIVATE KEY-----)/i.test(text))
    throw Error("TERMINAL_TEXT_REJECTED: 请输入单行可打印文本，不含凭据、控制字符或行尾空白");
}
// This wakes only the pending call. The worker still requires a trusted popup decision,
// the original review key, delivery, target, edit guard and restored focus at dispatch.
function notifyTerminalDecision(b,decision){
  const r=b.review;
  if(!r?.reviewKey)return;
  send(ws,{type:"terminalDecision",reviewKey:r.reviewKey,decision,tabId:b.tabId,
    leaseId:b.leaseId,approvalId:r.id,deliveryId:r.deliveryId});
}
function abandonTerminalReview(b,decision="declined"){
  const r=b.review;
  notifyTerminalDecision(b,decision);
  delete b.review;
  // A prefilled line may still be on screen. Do not clear it, repeat it or grant a new Enter on this binding.
  if(r?.kind==="echo" || r?.prefill){delete b.delivery;b.uncertain=true;}
}
function expireTerminalReview(b){
  if(b.review?.expiresAt<=Date.now())abandonTerminalReview(b,"expired");
  if(b.delivery?.expiresAt<=Date.now()){
    delete b.delivery;b.uncertain=true;
  }
}
function terminalReviewStatus(b,view){
  expireTerminalReview(b);
  // Placement of the cursor is independent of whether the reviewed line is still the same.
  // Do not advertise a stale approval between a trusted edit and the final dispatch check.
  const ticket=b.review?.editTicket ?? b.delivery?.editTicket;
  if(ticket && !b.sending)terminalEditIntact(b,view,ticket);
  const r=b.review,d=b.delivery;
  return {blocked:!!b.uncertain,blockedReason:b.blockedReason,approval:r?{approvalId:r.id,state:r.state,intent:r.kind,prefilled:!!r.prefill,quick:!!r.reviewKey,expiresAt:r.expiresAt}:null,
    // Public status contains the comparison mode only, never pixel signatures or crop coordinates.
    delivery:d?{deliveryId:d.id,echo:d.echo,screenGuard:d.screenGuard,expiresAt:d.expiresAt}:null};
}
function requireTerminalFocus(view){
  if(!view.geometry)throw Error("FRAME_GEOMETRY_UNSUPPORTED");
  if(!view.focused || !view.input || !view.clear)throw Error("TERMINAL_FOCUS_REQUIRED: 请确认唯一可见的终端已聚焦且未被遮挡");
}
// Canvas exposes no row data. A trusted edit between review and dispatch invalidates the ticket.
// No key, clipboard content, coordinates or typed value is read. A guard expires with its one operation.
function armTerminalEditGuard(id,expiresAt){
  globalThis.__dshTerminalGuard?.stop();
  const controller=new AbortController();
  const stop=()=>{
    controller.abort();clearTimeout(timer);
    if(globalThis.__dshTerminalGuard?.id===id)delete globalThis.__dshTerminalGuard;
  };
  const timer=setTimeout(stop,Math.max(0,expiresAt-Date.now()));
  globalThis.__dshTerminalGuard={id,stop};
  const invalidate=event=>{if(event.isTrusted)stop();};
  for(const type of ["keydown","beforeinput","input","compositionstart","paste","cut","drop","pointerdown","wheel"])
    document.addEventListener(type,invalidate,{capture:true,passive:true,signal:controller.signal});
  return {armed:true};
}
function terminalEditIntact(b,view,ticket){
  if(ticket && view.editTicket===ticket)return true;
  notifyTerminalDecision(b,"edited");
  delete b.review;delete b.delivery;b.uncertain=true;b.blockedReason="TERMINAL_INPUT_CHANGED";
  return false;
}
function checkTerminalEdit(b,view,ticket){
  if(!terminalEditIntact(b,view,ticket))
    throw Error("TERMINAL_INPUT_CHANGED: 确认期间终端发生了其他输入，请人工检查当前行");
}
async function terminalProof(cmd,tab,b){
  const snap=await terminalScreen(cmd,tab,b,true);
  if(snap.sensitive)throw Error("TERMINAL_SENSITIVE: 敏感输入提示已暂停");
  if(snap.truncated || (!snap.lines.length && snap.source!=="canvas"))
    throw Error("TERMINAL_OUTPUT_UNCERTAIN: 当前回显不足以核验");
  const stamp=await digestText(JSON.stringify([snap.source,snap.lines]));
  return {stamp,snap};
}
// Fixed page-level keys only. Enter has a different receipt and approval path. Clipboard paste stays unavailable.
function terminalKey(name){
  if(name==="Ctrl+C")return {key:"c",code:"KeyC",windowsVirtualKeyCode:67,modifiers:2};
  if(!/^(?:Ctrl\+Arrow(?:Left|Right)|Arrow(?:Up|Down|Right|Left)|PageUp|PageDown|Backspace|Delete|Home|End|Tab|Escape)$/.test(name))
    throw Error("KEY_UNSUPPORTED");
  return trustedKey({key:name.replace(/^Ctrl\+/,""),modifiers:name.startsWith("Ctrl+")?["Control"]:[]});
}
// Prefill is a separate, explicitly negotiated write. A legacy prepare never transmits text.
async function prefillTerminal(cmd,tab){
  terminalWriteAccess(tab);checkSite(tab.id,tab.url,false,"terminalPrefill");
  if(cmd.waitForApprovalMs!==undefined && (!cmd.reviewKey || !Number.isInteger(cmd.waitForApprovalMs) ||
     cmd.waitForApprovalMs<1000 || cmd.waitForApprovalMs>55000))throw Error("INVALID_ARGUMENT");
  if(["intent","approvalId","deliveryId","key","dy","phase","fileId","downloadId"].some(k=>cmd[k]!==undefined))
    throw Error("INVALID_ARGUMENT: 预填只允许单行文字");
  const result=await prepareTerminal({...cmd,intent:"text"},tab,true);
  // Open only in the already active browser window, after the one text dispatch has settled.
  const b=terminalBindings.get(tab.id);
  let reviewUi="manual";
  if(b?.id===cmd.bindingId && b.review?.id===result.approvalId && chrome.action?.openPopup){
    try{
      const active=await chrome.tabs.get(tab.id),win=await chrome.windows.get(tab.windowId);
      if(active.active && active.windowId===tab.windowId && win.focused && active.url===tab.url &&
        terminalBindings.get(tab.id)===b && b.review?.id===result.approvalId && b.review.expiresAt>Date.now() &&
        activeControl(tab.id,b.owner,b.leaseId)){
        await chrome.action.openPopup({windowId:tab.windowId});
        reviewUi="popup";
      }
    }catch{/* Older Chromium versions and busy toolbars require manual opening. Never repeat the text. */}
  }
  return {...result,reviewUi};
}
async function prepareTerminal(cmd,tab,prefill=false){
  terminalWriteAccess(tab);
  let label;
  if(cmd.intent==="text")validateTerminalText(cmd.text);
  else if(cmd.text!==undefined)throw Error("INVALID_ARGUMENT");
  else if(cmd.intent==="key"){
    terminalKey(cmd.key);label=cmd.key;
  }else if(cmd.intent==="wheel"){
    if(!Number.isInteger(cmd.dy) || !cmd.dy || Math.abs(cmd.dy)>1200)throw Error("INVALID_ARGUMENT");
    label=(cmd.dy>0?"向下 ":"向上 ")+Math.abs(cmd.dy)+" px";
  }else if(cmd.intent==="download")checkSite(tab.id,tab.url,true,"downloads");
  else if(cmd.intent!=="enter")throw Error("INVALID_ARGUMENT");
  const {binding:b,view}=await checkedTerminal(cmd,tab);
  requireTerminalFocus(view);expireTerminalReview(b);
  // Do not start a quick review that is about to lose its binding or transport deadline.
  if(prefill && cmd.reviewKey && Math.min(b.expiresAt,cmd.deadline-1500)<Date.now()+cmd.waitForApprovalMs)
    throw Error("TERMINAL_REVIEW_TIME_REQUIRED: 请重新绑定或缩短等待时间");
  if(b.review || b.sending)throw Error("TERMINAL_REVIEW_PENDING");
  if(b.uncertain)throw Error("TERMINAL_OUTPUT_UNCERTAIN");
  if(cmd.intent!=="enter" && b.delivery)throw Error("TERMINAL_REVIEW_PENDING");
  if(cmd.intent==="enter" && (!b.delivery || !["matched","operator_confirmed"].includes(b.delivery.echo) ||
     b.delivery.id!==cmd.deliveryId))throw Error("TERMINAL_ECHO_REQUIRED: 需先独立核验本次回显");
  const {stamp,snap}=await terminalProof(cmd,tab,b);
  if(cmd.intent==="enter" && b.delivery?.stamp!==stamp)throw Error("TERMINAL_OUTPUT_CHANGED");
  const review={id:crypto.randomUUID(),kind:cmd.intent,key:cmd.key,dy:cmd.dy,text:label??cmd.text??b.delivery?.text,hints:view.hints,stamp,
    deliveryId:b.delivery?.id,canvas:snap.source==="canvas",
    expiresAt:Math.min(b.expiresAt,b.delivery?.expiresAt??Infinity,Date.now()+60000),state:"pending"};
  if(review.kind==="download"){
    review.link=await terminalInject(b,terminalDownloadLink,[review.id,false]);
    if(!safeFilename(review.link.name))throw Error("DOWNLOAD_TARGET_UNSUPPORTED");
    review.text=review.link.name;
    await checkedTerminal(cmd,tab);
  }
  // An Enter reuses the original post-input guard. Creating a new approval cannot erase an intervening edit.
  review.editTicket=b.delivery?.editTicket ?? review.id;
  if(b.delivery)checkTerminalEdit(b,view,review.editTicket);
  else await terminalInject(b,armTerminalEditGuard,[review.editTicket,review.expiresAt]);
  if(terminalBindings.get(tab.id)!==b)throw Error("TERMINAL_BINDING_EXPIRED");
  // Only prefill can deliver an unsubmitted line under the separate site grant.
  if(prefill)return dispatchTerminalReview(cmd,tab,b,{...review,prefill:true});
  b.review=review;
  return {approvalId:review.id,expiresAt:review.expiresAt,state:"pending",dispatched:false};
}

// Consent can only be supplied by the extension popup. The caller receives a reference, not an approval primitive.
async function terminalPopup(msg){
  const tab=await chrome.tabs.get(msg.tabId),b=terminalBindings.get(tab.id);
  if(!b || b.origin!==msg.origin || siteOrigin(tab.url)!==b.origin || b.leaseId!==msg.leaseId ||
     b.epoch!==tabGeneration(tab.id) || b.expiresAt<=Date.now() || !activeControl(tab.id,b.owner,b.leaseId))
    throw Error("TERMINAL_BINDING_EXPIRED");
  terminalWriteAccess(tab);expireTerminalReview(b);
  const review=b.review;
  // A stale window may poll an empty queue. Its old accept/reject button cannot acknowledge a consumed ticket.
  if(!review || b.sending){
    if(msg.type==="dsb-terminal-pending")return {ok:true};
    throw Error("TERMINAL_APPROVAL_EXPIRED");
  }
  if(review.prefill)checkSite(tab.id,tab.url,false,"terminalPrefill");
  if(msg.type==="dsb-terminal-pending"){
    return {ok:true,pending:{id:review.id,kind:review.kind,state:review.state,prefilled:!!review.prefill,quick:!!review.reviewKey,
      screenGuard:b.delivery?.screenGuard,text:review.kind==="echo"?undefined:review.text,
      agent:tabControls.get(tab.id)?.agentName,expiresAt:review.expiresAt,canvas:review.canvas,...review.hints}};
  }
  if(msg.approvalId!==review.id)throw Error("TERMINAL_APPROVAL_EXPIRED");
  if(msg.type==="dsb-terminal-cancel"){
    abandonTerminalReview(b);
    return {ok:true};
  }
  if(msg.type!=="dsb-terminal-approve" || msg.confirmed!==true || review.state!=="pending")
    throw Error("TERMINAL_APPROVAL_REQUIRED");
  // Revalidate even with the popup in the foreground. Active focus is checked again on actual dispatch.
  let view;
  try{
    view=await terminalInject(b,terminalIdentity,[b.origin]);
    const fingerprint=await digestText(JSON.stringify(view.identity));
    if(!view.clear || fingerprint!==b.fingerprint)throw Error("TERMINAL_TARGET_CHANGED");
  }catch(error){
    // A switch observed by the review UI also invalidates the original binding after switching back.
    if(terminalBindings.get(tab.id)===b)dropTerminalBinding(tab.id);
    throw error;
  }
  if(terminalBindings.get(tab.id)!==b || b.review!==review || review.state!=="pending" ||
     !activeControl(tab.id,b.owner,b.leaseId) || Date.now()>=review.expiresAt)throw Error("TERMINAL_APPROVAL_EXPIRED");
  checkTerminalEdit(b,view,review.editTicket);
  if(review.prefill){
    // The one trusted button explicitly acknowledges the visible line AND authorizes this one Enter.
    if(review.kind!=="enter" || msg.lineChecked!==true || review.deliveryId!==b.delivery?.id ||
       !b.delivery?.prefill || b.delivery.text!==review.text)throw Error("TERMINAL_ECHO_REQUIRED");
    b.delivery.echo="operator_confirmed";
  }
  if(review.kind==="echo"){
    if(msg.echo!==review.text || review.deliveryId!==b.delivery?.id)throw Error("TERMINAL_ECHO_MISMATCH");
    b.delivery.echo="operator_confirmed";delete b.review;
  }else{
    // A congested queue must not execute a quick approval seconds later on a different screen.
    review.expiresAt=Math.min(review.expiresAt,Date.now()+(review.reviewKey?2500:30000));review.state="approved";
    notifyTerminalDecision(b,"approved");
  }
  return {ok:true};
}

// Fixed-width renderers replace blank cells instead of extending the row. Require everything
// before the new text to be identical and every replaced cell to have been an ordinary blank.
function exactTerminalEcho(prior,after,text){
  if(after===prior+text || after===prior+"\n"+text)return true;
  if(prior.length!==after.length)return false;
  const end=after.replace(/ +$/,""),start=end.length-text.length;
  return start>=0 && end.slice(start)===text && /^ +$/.test(prior.slice(start)) &&
    prior.slice(0,start)===end.slice(0,start);
}
// An echo must be a newly appended copy, not an earlier matching fragment on the screen.
async function confirmTerminalEcho(cmd,tab,b,before,review){
  const expected=review.text,limit=Math.min(cmd.deadline??Infinity,Date.now()+1300);
  const editTicket=crypto.randomUUID(),expiresAt=Math.min(b.expiresAt,Date.now()+(cmd.waitForApprovalMs??60000),
    cmd.reviewKey?cmd.deadline-1500:Infinity);
  await terminalInject(b,armTerminalEditGuard,[editTicket,expiresAt]);
  do{
    await inputPause(90);
    const {stamp,snap}=await terminalProof(cmd,tab,b);
    if(snap.source!==before.source)break;
    const canvas=snap.source==="canvas",prior=before.lines.join("\n"),after=snap.lines.join("\n");
    if(!canvas && !exactTerminalEcho(prior,after,expected))continue;
    // A changed drawing is not evidence of the right command. The operator must still
    // verify the whole line. A slow echo permits another sample, never a second input.
    let screen;
    if(canvas && review.initialScreen){
      const original=review.initialScreen;
      screen=await terminalGuardSample(cmd,tab,b,original.region);
      if(original.geometry!==screen.geometry)throw Error("STALE_COORDINATES");
      // A stationary cursor blink is not a sufficient change for a multi-cell command.
      // Short inputs remain subject to the operator's visual check and exact pre-Enter comparison.
      if(original.hash===screen.hash ||
         (Array.from(expected.trim()).length>=5 && cursorSizedChange(original,screen)))continue;
    }
    checkTerminalEdit(b,(await checkedTerminal(cmd,tab)).view,editTicket);
    const delivery={id:crypto.randomUUID(),text:expected,stamp,screen,echo:canvas?"manual_required":"matched",
      editTicket,expiresAt};
    b.delivery=delivery;
    if(review.prefill){
      delivery.prefill=true;
      delivery.screenGuard=screen?"local":canvas?"manual":"text";
      const approvalId=crypto.randomUUID();
      // A DOM match is useful evidence, never consent. Canvas requires the same human check.
      b.review={id:approvalId,kind:"enter",prefill:true,reviewKey:cmd.reviewKey,state:"pending",text:expected,hints:review.hints,
        stamp,canvas,deliveryId:delivery.id,expiresAt,editTicket};
      return {approvalId,deliveryId:delivery.id,echo:delivery.echo,screenGuard:delivery.screenGuard,state:"pending",submitted:false,
        dispatched:true,expiresAt,execution:"unknown",automaticRetryAllowed:false};
    }
    if(canvas)b.review={...review,editTicket,id:crypto.randomUUID(),deliveryId:delivery.id,kind:"echo",expiresAt:delivery.expiresAt,state:"pending"};
    return {deliveryId:delivery.id,echo:delivery.echo,submitted:false,dispatched:true,execution:"unknown",
      automaticRetryAllowed:false};
  }while(Date.now()<limit);
  throw Error("TERMINAL_DELIVERY_UNKNOWN");
}
async function dispatchTerminalKey(token,key){
  const method="Input.dispatchKeyEvent",down={...key,type:key.key==="Enter"?"keyDown":"rawKeyDown",...(key.key==="Enter"?{text:"\r"}:{})};
  // Only release the same key during error recovery. Never synthesize a second press.
  try{await debugCommand(token,method,down);}
  finally{await debugCommand(token,method,{...key,type:"keyUp"});}
}
async function sendTerminal(cmd,tab){
  terminalWriteAccess(tab);
  const {binding:b}=await checkedTerminal(cmd,tab);
  expireTerminalReview(b);
  if(b.blockedReason)throw Error(b.blockedReason+": 原批准已失效，请人工检查当前行");
  const r=b.review;
  if(!r || r.id!==cmd.approvalId || b.sending)throw Error("TERMINAL_APPROVAL_EXPIRED");
  if(r.reviewKey!==cmd.reviewKey || (r.reviewKey && r.deliveryId!==cmd.deliveryId))
    throw Error("TERMINAL_QUICK_IN_PROGRESS: 快捷批准只能由原请求完成");
  if(r.state!=="approved" || r.kind==="echo")throw Error("TERMINAL_APPROVAL_REQUIRED");
  if(r.prefill && (r.kind!=="enter" || !b.delivery?.prefill || b.delivery.echo!=="operator_confirmed" ||
     b.delivery.id!==r.deliveryId))throw Error("TERMINAL_ECHO_REQUIRED");
  // Consume first. Failure or cancellation cannot turn this ticket into another dispatch.
  delete b.review;
  return dispatchTerminalReview(cmd,tab,b,r);
}
async function dispatchTerminalReview(cmd,tab,b,r){
  b.sending=true;
  let token,receipt,dispatched=false;
  try{
    if(r.reviewKey){
      // The popup may still be closing. Wait briefly for focus without clicking or forcing focus.
      const until=Math.min(r.expiresAt,Date.now()+1200);
      while(true){
        const {view}=await checkedTerminal(cmd,tab);
        checkTerminalEdit(b,view,r.editTicket);
        if(view.focused)break;
        if(!view.clear || !view.input || Date.now()>=until)throw Error("TERMINAL_FOCUS_REQUIRED");
        await inputPause(40);
      }
    }
    token=await acquireDebugger(tab.id,"terminalInput");
    const {stamp,snap}=await terminalProof(cmd,tab,b);
    if(stamp!==r.stamp)throw Error("TERMINAL_OUTPUT_CHANGED");
    if(r.prefill && snap.source==="canvas"){
      if(r.kind==="text")r.initialScreen=await startTerminalScreenGuard(cmd,tab,b);
      else if(r.kind==="enter")await checkTerminalScreenGuard(cmd,tab,b,b.delivery?.screen);
    }
    const {view}=await checkedTerminal(cmd,tab);
    requireTerminalFocus(view);terminalWriteAccess(tab);checkDebugger(token);
    if(r.prefill)checkSite(tab.id,tab.url,false,"terminalPrefill");
    checkTerminalEdit(b,view,r.editTicket);
    if(r.expiresAt<=Date.now() || (r.kind==="enter" && r.deliveryId!==b.delivery?.id))throw Error("TERMINAL_APPROVAL_EXPIRED");
    if(r.kind==="text"){
      // A policy refresh can invalidate the binding before the browser acknowledges this input.
      b.textInFlight=true;
      dispatched=true;await debugCommand(token,"Input.insertText",{text:r.text});
      receipt=await confirmTerminalEcho(cmd,tab,b,snap,r);
    }else if(r.kind==="download"){
      receipt=await terminalDownload(cmd,tab,r,()=>{dispatched=true;});
    }else if(r.kind==="key" || r.kind==="wheel"){
      if(r.kind==="key" && r.key==="Ctrl+C" && view.selected)throw Error("TERMINAL_SELECTION_ACTIVE");
      dispatched=true;
      if(r.kind==="key")await dispatchTerminalKey(token,terminalKey(r.key));
      else await debugCommand(token,"Input.dispatchMouseEvent",{type:"mouseWheel",...view.point,deltaX:0,deltaY:r.dy});
      await checkedTerminal(cmd,tab);
      receipt={dispatched:true,submitted:false,execution:"unknown",verified:false,automaticRetryAllowed:false};
    }else{
      if(r.kind!=="enter")throw Error("INVALID_ARGUMENT");
      dispatched=true;delete b.delivery;
      await dispatchTerminalKey(token,trustedKey({key:"Enter"}));
      await checkedTerminal(cmd,tab);
      receipt={dispatched:true,submitted:true,execution:"unknown",verified:false,automaticRetryAllowed:false};
    }
  }catch(err){
    if(!dispatched){
      if(r.prefill && r.kind==="enter"){delete b.delivery;b.uncertain=true;}
      throw err;
    }
    b.uncertain=true;
    throw Error("TERMINAL_DELIVERY_UNKNOWN: 终端可能已收到，请人工核验，禁止自动补发");
  }finally{
    b.textInFlight=false;b.sending=false;
    // Detaching and writing the debugger journal happen AFTER input. Neither a known dispatch nor
    // an unknown delivery may turn into a retryable failure because this separate cleanup failed.
    try{await releaseDebugger(token);}
    catch{
      if(receipt)receipt.cleanupWarning="DEBUGGER_CLEANUP_FAILED";
      else console.warn("DSH terminal: DEBUGGER_CLEANUP_FAILED");
    }
  }
  return receipt;
}
