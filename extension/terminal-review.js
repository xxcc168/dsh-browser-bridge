// Review and dispatch are separate operations. Browser input alone never grants remote terminal access.
featureGroups.set("terminalInput",{label:"终端输入（每次在弹窗确认）",capability:"terminal-input-v1"});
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
function expireTerminalReview(b){
  if(b.review?.expiresAt<=Date.now())delete b.review;
  if(b.delivery?.expiresAt<=Date.now()){
    delete b.delivery;b.uncertain=true;
  }
}
function terminalReviewStatus(b){
  expireTerminalReview(b);
  const r=b.review,d=b.delivery;
  return {blocked:!!b.uncertain,approval:r?{approvalId:r.id,state:r.state,intent:r.kind,expiresAt:r.expiresAt}:null,
    delivery:d?{deliveryId:d.id,echo:d.echo,expiresAt:d.expiresAt}:null};
}
function requireTerminalFocus(view){
  if(!view.focused || !view.input || !view.clear)throw Error("TERMINAL_FOCUS_REQUIRED: 请确认唯一可见的终端已聚焦且未被遮挡");
}
async function terminalProof(cmd,tab,b){
  const snap=await terminalScreen(cmd,tab,b);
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
async function prepareTerminal(cmd,tab){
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
  if(!review || b.sending)return {ok:true};
  if(msg.type==="dsb-terminal-pending"){
    return {ok:true,pending:{id:review.id,kind:review.kind,state:review.state,text:review.text,
      agent:tabControls.get(tab.id)?.agentName,expiresAt:review.expiresAt,canvas:review.canvas,...review.hints}};
  }
  if(msg.approvalId!==review.id)throw Error("TERMINAL_APPROVAL_EXPIRED");
  if(msg.type==="dsb-terminal-cancel"){
    delete b.review;
    if(review.kind==="echo"){delete b.delivery;b.uncertain=true;}
    return {ok:true};
  }
  if(msg.type!=="dsb-terminal-approve" || msg.confirmed!==true || review.state!=="pending")
    throw Error("TERMINAL_APPROVAL_REQUIRED");
  // Revalidate even with the popup in the foreground. Active focus is checked again on actual dispatch.
  const view=await terminalInject(b,terminalIdentity,[b.origin]);
  const fingerprint=await digestText(JSON.stringify(view.identity));
  if(!view.clear || fingerprint!==b.fingerprint || terminalBindings.get(tab.id)!==b || b.review!==review ||
     !activeControl(tab.id,b.owner,b.leaseId) || Date.now()>=review.expiresAt)throw Error("TERMINAL_TARGET_CHANGED");
  if(review.kind==="echo"){
    if(msg.echo!==review.text || review.deliveryId!==b.delivery?.id)throw Error("TERMINAL_ECHO_MISMATCH");
    b.delivery.echo="operator_confirmed";delete b.review;
  }else{
    review.expiresAt=Math.min(review.expiresAt,Date.now()+30000);review.state="approved";
  }
  return {ok:true};
}

// An echo must be a newly appended copy, not an earlier matching fragment on the screen.
async function confirmTerminalEcho(cmd,tab,b,before,review){
  const expected=review.text,limit=Math.min(cmd.deadline??Infinity,Date.now()+1300);
  do{
    await inputPause(90);
    const {stamp,snap}=await terminalProof(cmd,tab,b);
    if(snap.source!==before.source)break;
    const canvas=snap.source==="canvas",prior=before.lines.join("\n"),after=snap.lines.join("\n");
    if(!canvas && after!==prior+expected && after!==prior+"\n"+expected)continue;
    const delivery={id:crypto.randomUUID(),text:expected,stamp,echo:canvas?"manual_required":"matched",
      expiresAt:Math.min(b.expiresAt,Date.now()+60000)};
    b.delivery=delivery;
    if(canvas)b.review={...review,id:crypto.randomUUID(),deliveryId:delivery.id,kind:"echo",expiresAt:delivery.expiresAt,state:"pending"};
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
  const r=b.review;
  if(!r || r.id!==cmd.approvalId || b.sending)throw Error("TERMINAL_APPROVAL_EXPIRED");
  if(r.state!=="approved" || r.kind==="echo")throw Error("TERMINAL_APPROVAL_REQUIRED");
  // Consume first. Failure or cancellation cannot turn this ticket into another dispatch.
  delete b.review;b.sending=true;
  let token,dispatched=false;
  try{
    token=await acquireDebugger(tab.id,"terminalInput");
    const {stamp,snap}=await terminalProof(cmd,tab,b);
    if(stamp!==r.stamp)throw Error("TERMINAL_OUTPUT_CHANGED");
    const {view}=await checkedTerminal(cmd,tab);
    requireTerminalFocus(view);terminalWriteAccess(tab);checkDebugger(token);
    if(r.expiresAt<=Date.now() || (r.kind==="enter" && r.deliveryId!==b.delivery?.id))throw Error("TERMINAL_APPROVAL_EXPIRED");
    if(r.kind==="text"){
      dispatched=true;await debugCommand(token,"Input.insertText",{text:r.text});
      return await confirmTerminalEcho(cmd,tab,b,snap,r);
    }
    if(r.kind==="download")return await terminalDownload(cmd,tab,r,()=>{dispatched=true;});
    if(r.kind==="key" || r.kind==="wheel"){
      if(r.kind==="key" && r.key==="Ctrl+C" && view.selected)throw Error("TERMINAL_SELECTION_ACTIVE");
      dispatched=true;
      if(r.kind==="key")await dispatchTerminalKey(token,terminalKey(r.key));
      else await debugCommand(token,"Input.dispatchMouseEvent",{type:"mouseWheel",...view.point,deltaX:0,deltaY:r.dy});
      await checkedTerminal(cmd,tab);
      return {dispatched:true,submitted:false,execution:"unknown",verified:false,automaticRetryAllowed:false};
    }
    if(r.kind!=="enter")throw Error("INVALID_ARGUMENT");
    dispatched=true;delete b.delivery;
    await dispatchTerminalKey(token,trustedKey({key:"Enter"}));
    await checkedTerminal(cmd,tab);
    return {dispatched:true,submitted:true,execution:"unknown",verified:false,automaticRetryAllowed:false};
  }catch(err){
    if(!dispatched)throw err;
    b.uncertain=true;
    throw Error("TERMINAL_DELIVERY_UNKNOWN: 终端可能已收到，请人工核验，禁止自动补发");
  }finally{b.sending=false;await releaseDebugger(token);}
}
