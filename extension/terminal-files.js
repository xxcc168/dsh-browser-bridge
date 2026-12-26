// Reuse the ordinary file grant and picker, but pin the actual control to this exact terminal binding.
// No selector, arbitrary file bytes or local path is accepted from the terminal caller.
async function terminalFile(cmd,tab){
  terminalWriteAccess(tab);checkSite(tab.id,tab.url,false,"files");
  const {binding:b,view}=await checkedTerminal(cmd,tab);
  if(b.review || b.delivery || b.uncertain)throw Error("TERMINAL_REVIEW_PENDING");
  // A parent overlay can cover the whole child while the nested input is still in the DOM.
  if(!view.clear && !["cancel","status"].includes(cmd.phase))throw Error("TERMINAL_REGION_OBSCURED");
  if(!["request","status","cancel","apply","clear"].includes(cmd.phase))throw Error("INVALID_ARGUMENT");
  const ctx={id:tab.id,epoch:b.epoch,origin:b.origin,documentId:b.documentId,bindingId:b.id,
    fileTarget:"终端 · 资产 "+view.hints.asset+" · 账号 "+view.hints.account,
    cmd:{...cmd,operation:cmd.phase,selector:'input[type="file"]'},
    inject:async(func,args)=>{
      if(!(await checkedTerminal(cmd,tab)).view.clear)throw Error("TERMINAL_REGION_OBSCURED");
      terminalWriteAccess(tab);checkSite(tab.id,tab.url,false,"files");
      const result=await terminalInject(b,func,args);
      await checkedTerminal(cmd,tab);
      return result;
    }};
  const result=await fileAction(ctx);
  return {...result,remote:"unknown"};
}

// Only an existing, unique, visible same-origin download link is eligible. The caller cannot supply a URL.
function terminalDownloadLink(id,activate){
  const links=[...document.querySelectorAll("a[download][href]")].filter(el=>
    el.getClientRects().length && getComputedStyle(el).visibility==="visible" && !el.closest('[inert],[aria-disabled="true"]'));
  if(links.length!==1)return {error:"DOWNLOAD_TARGET_AMBIGUOUS"};
  const el=links[0],url=new URL(el.href),rect=el.getBoundingClientRect();
  if(url.origin!==location.origin || url.username || url.password || el.target && el.target!=="_self" ||
     !el.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)))return {error:"DOWNLOAD_TARGET_UNSUPPORTED"};
  if(!activate){
    globalThis.__dshTerminalLink={id,el:new WeakRef(el),href:el.href,name:el.download};
    return {path:url.pathname,framePath:location.pathname,name:el.download};
  }
  const previous=globalThis.__dshTerminalLink;
  if(previous?.id!==id || previous.el.deref()!==el || previous.href!==el.href || previous.name!==el.download)
    return {error:"DOWNLOAD_TARGET_CHANGED"};
  delete globalThis.__dshTerminalLink;
  el.click();return {clicked:true};
}

async function terminalDownload(cmd,tab,review,beforeClick){
  checkSite(tab.id,tab.url,true,"downloads");
  const {binding:b}=await checkedTerminal(cmd,tab);
  if(!review && (!["status","stop"].includes(cmd.phase) || !cmd.downloadId))throw Error("INVALID_ARGUMENT");
  // Use the existing download correlation logic, but select the verified subframe rather than the top frame.
  const inner={...cmd,frameId:0,documentId:b.topDocumentId,operation:review?"start":cmd.phase,path:review?.link.path};
  return executeEnhanced(inner,tab,{group:"downloads",read:true,run:async ctx=>{
    ctx.bindingId=b.id;
    if(!review){
      const value=await downloadAction(ctx);
      await checkedTerminal(cmd,tab);
      return value;
    }
    if(b.frameId)ctx.downloadFramePath=review.link.framePath;
    const start=await downloadAction(ctx);
    ctx.cmd.downloadId=start.downloadId;
    try{
      const ack=await markDownload(ctx,async()=>{
        const {view}=await checkedTerminal(cmd,tab);
        requireTerminalFocus(view);terminalWriteAccess(tab);checkTerminalEdit(b,view,review.editTicket);
        if(Date.now()>=review.expiresAt)throw Error("TERMINAL_APPROVAL_EXPIRED");
        beforeClick();
        return terminalInject(b,terminalDownloadLink,[review.id,true]);
      });
      return {downloadId:start.downloadId,standard:start.standard,dispatched:ack.clicked,diskVerified:false};
    }catch(err){await stopDownload(tab.id);throw err;}
  }});
}
