"use strict";
const {randomUUID}=require("node:crypto");
const {codedError}=require("./errors.cjs");

// Waiting for a person never holds the global write queue. The wakeup contains no line, credentials
// or page output, and cannot dispatch anything on its own. The worker checks the approval again.
const waiters=new Map();
function notifyReview(socket,msg){
  const entry=waiters.get(msg.reviewKey);
  if(!entry || entry.socket!==socket || entry.tabId!==msg.tabId || entry.leaseId!==msg.leaseId)return;
  if(["approved","declined","expired","invalidated","edited"].includes(msg.decision))
    entry.resolve({decision:msg.decision,approvalId:msg.approvalId,deliveryId:msg.deliveryId});
}
function disconnectReviews(socket){
  for(const entry of waiters.values())if(entry.socket===socket)entry.resolve({decision:"disconnected"});
}
async function quickPrefill(params,ctx,socket,enqueue,perform,check){
  const reviewKey=randomUUID();
  let timer,resolve;
  const signal=new Promise(done=>{resolve=done;});
  const abort=()=>resolve({decision:"cancelled"});
  // Register before the popup can open. A very fast response may arrive before the prefill receipt.
  waiters.set(reviewKey,{socket,tabId:ctx.tabId,leaseId:ctx.lease.id,resolve});
  ctx.signal.addEventListener("abort",abort,{once:true});
  ctx.reviewSocket=socket;
  try{
    const draft=await enqueue(()=>perform("terminal",{...params,reviewKey},ctx),ctx);
    if(!draft?.dispatched || draft.submitted!==false || !draft.approvalId || !draft.deliveryId ||
       !Number.isFinite(draft.expiresAt))throw codedError("TERMINAL_DELIVERY_UNKNOWN","未收到有效预填回执，请核对终端",{statusCode:502,definitive:false});
    ctx.record.textDispatched=true;
    const summary={quick:true,dispatched:true,submitted:false,execution:"unknown",verified:false,
      reviewUi:draft.reviewUi,screenGuard:draft.screenGuard,automaticRetryAllowed:false,cleanupWarning:draft.cleanupWarning};
    check(ctx);
    timer=setTimeout(()=>resolve({decision:"expired"}),Math.max(0,draft.expiresAt-Date.now()));
    const event=await signal;
    check(ctx);
    if(event.decision==="disconnected")throw codedError("EXTENSION_DISCONNECTED","预填后断线，请检查输入行",{statusCode:503,definitive:false});
    if(event.decision!=="approved" || Date.now()>=draft.expiresAt){
      return {...summary,reviewState:event.decision==="approved"?"expired":event.decision};
    }
    if(event.approvalId!==draft.approvalId || event.deliveryId!==draft.deliveryId)
      throw codedError("TERMINAL_APPROVAL_EXPIRED","原预填批准不再匹配，请核对终端",{statusCode:409,definitive:true});
    // Enter gets a new FIFO position, but the same request, deadline, owner, lease and socket.
    const sent=await enqueue(()=>perform("terminal",{tabId:ctx.tabId,operation:"send",bindingId:params.bindingId,
      approvalId:draft.approvalId,deliveryId:draft.deliveryId,reviewKey},ctx),ctx);
    if(!sent?.dispatched || sent.submitted!==true)
      throw codedError("TERMINAL_DELIVERY_UNKNOWN","回车派发结果未知，请人工核验",{statusCode:502,definitive:false});
    return {...summary,...sent,reviewState:"approved"};
  }finally{
    clearTimeout(timer);waiters.delete(reviewKey);ctx.signal.removeEventListener("abort",abort);
  }
}
module.exports={quickPrefill,notifyReview,disconnectReviews};
