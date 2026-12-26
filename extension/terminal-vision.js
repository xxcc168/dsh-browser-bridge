// Separate opt-in, including in read-only mode. A crop always refers to the terminal, never the entire tab.
featureGroups.set("terminalVision",{label:"终端局部画面和本机 OCR",read:true,capability:"terminal-vision-v1"});
function terminalRegion(region){
  const screen=document.querySelector(".xterm-screen"),frame=window.frameElement;
  if(!screen || !screen.querySelector("canvas") || (window!==top && window.parent!==top))
    return {error:"TERMINAL_CANVAS_UNAVAILABLE"};
  const box=screen.getBoundingClientRect(),outer=frame?.getBoundingClientRect();
  const css=frame && top.getComputedStyle(frame);
  const offsetX=frame?outer.left+frame.clientLeft+parseFloat(css.paddingLeft):0;
  const offsetY=frame?outer.top+frame.clientTop+parseFloat(css.paddingTop):0;
  if(visualViewport?.scale!==1 || top.visualViewport?.scale!==1 ||
    (frame && (Math.abs(frame.offsetWidth-outer.width)>.5 || Math.abs(frame.offsetHeight-outer.height)>.5)))
    return {error:"FRAME_GEOMETRY_UNSUPPORTED"};
  for(const start of [screen,frame]){
    for(let el=start;el;el=el.parentElement){
      const s=el.ownerDocument.defaultView.getComputedStyle(el);
      if(s.transform!=="none" || s.rotate!=="none" || s.scale!=="none" || s.visibility!=="visible" ||
        Number(s.opacity)!==1 || parseFloat(s.zoom)!==1)return {error:"FRAME_GEOMETRY_UNSUPPORTED"};
    }
  }
  const left=Math.ceil(box.left),upper=Math.ceil(box.top);
  const {x,y,width,height}=region??{x:0,y:0,width:Math.floor(box.right)-left,height:Math.floor(box.bottom)-upper};
  if(![x,y,width,height].every(Number.isInteger) || x<0 || y<0 || width<1 || height<1 || width>1920 || height>1080 ||
     left+x+width>box.right || upper+y+height>box.bottom)return {error:"INVALID_TERMINAL_REGION"};
  // Test corners, center and a bounded grid in both documents. Fail closed on overlays, scroll or clipping.
  const nx=Math.ceil(width/48),ny=Math.ceil(height/48);
  for(let i=0;i<=nx;i++)for(let j=0;j<=ny;j++){
    const px=left+x+.5+i*(width-1)/nx,py=upper+y+.5+j*(height-1)/ny;
    if(!screen.contains(document.elementFromPoint(px,py)) ||
       (frame && top.document.elementFromPoint(px+offsetX,py+offsetY)!==frame))
      return {error:"TERMINAL_REGION_OBSCURED"};
  }
  return {x:top.scrollX+offsetX+left+x,y:top.scrollY+offsetY+upper+y,width,height,
    scrollX:top.scrollX,scrollY:top.scrollY,dpr:top.devicePixelRatio};
}
async function terminalClip(cmd,tab,b,region){
  checkSite(tab.id,tab.url,true,"terminalVision");
  checkSite(tab.id,tab.url,true,"capture");
  await checkCaptureOrigins(tab.id);
  const snapshot=await terminalScreen(cmd,tab,b);
  if(snapshot.sensitive || snapshot.redacted)throw Error("TERMINAL_SENSITIVE: 已暂停画面读取");
  const clip=await terminalInject(b,terminalRegion,[region??null]);
  await checkedTerminal(cmd,tab);
  return clip;
}
// Use the existing bounded terminal crop for both paths. The guard consumes the image locally,
// without going through the bridge's image transfer or OCR operations.
async function captureTerminalClip(cmd,tab,b,region){
  const clip=await terminalClip(cmd,tab,b,region);
  const capture={...cmd,frameId:0,documentId:b.topDocumentId,mode:"clip",...clip,maxPixels:3200000,maxBytes:5242880};
  const shot=await executeEnhanced(capture,tab,{read:true,group:"capture",run:capturePageImage});
  const again=await terminalClip(cmd,tab,b,region);
  if(JSON.stringify(clip)!==JSON.stringify(again))throw Error("STALE_COORDINATES");
  return {shot,clip};
}
async function terminalVision(cmd,tab){
  const {binding:b}=await checkedTerminal(cmd,tab);
  const {shot,clip}=await captureTerminalClip(cmd,tab,b,cmd.region);
  const hash=await digestText(shot.dataUrl);
  const key=JSON.stringify(clip),changed=b.lastPicture?.key===key?b.lastPicture.hash!==hash:null;
  const ticket=crypto.randomUUID();
  b.pendingImage={ticket,key,hash,region:cmd.region,expiresAt:Date.now()+16000};
  // Never export the generic screenshot's coordinate basis or a replayable interaction handle.
  return {tabId:tab.id,mode:"terminal",source:"terminal-region",ticket,width:shot.width,height:shot.height,
    bytes:shot.bytes,dataUrl:shot.dataUrl,changed,execution:"unknown",verified:false};
}
async function confirmTerminalVision(cmd,tab){
  const {binding:b}=await checkedTerminal(cmd,tab);
  const pending=b.pendingImage;
  if(!pending || pending.ticket!==cmd.ticket || pending.expiresAt<=Date.now())throw Error("TERMINAL_IMAGE_STALE");
  delete b.pendingImage;
  const now=await terminalClip(cmd,tab,b,pending.region);
  if(JSON.stringify(now)!==pending.key)throw Error("STALE_COORDINATES");
  b.lastPicture={hash:pending.hash,key:pending.key};
  const result=cmd.recognition,clean=screenText(result);
  // Windows OCR does not report per-line confidence. A visual change is not proof of remote execution.
  const content=clean.lines.join("\n"),sensitive=clean.redacted || clean.sensitive;
  return {imageAllowed:!sensitive,ocr:{state:sensitive?"sensitive":result.state,language:result.language,
    reason:result.reason,confidence:"unknown",needsHumanCheck:true,
    text:sensitive?"":content.slice(-8192),truncated:clean.truncated || content.length>8192}};
}
