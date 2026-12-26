// The foreground captureVisibleTab path stays unchanged unless the caller explicitly requests another mode.
const viewportSlots=new Map(),viewportWarnings=new Map(),viewportClosing=new Map();
// Persist only the original dimensions until a readback succeeds. Coordinates, CDP tokens,
// screenshot data and positive permissions never cross worker generations.
const viewportRecovery=new Map();
// A full extension reload also clears storage.session. Keep a recovery hint for live tabs only.
const viewportReady=Promise.all([chrome.storage.local.get({dshViewportRecovery:[]}),chrome.storage.session.get({dshViewportRecovery:[]})]).then(async states=>{
  for(const [id,basis] of new Map(states.flatMap(s=>s.dshViewportRecovery || [])))if(await chrome.tabs.get(id).catch(()=>null)){
    viewportRecovery.set(id,basis);viewportWarnings.set(id,basis);
  }
});
function rememberViewport(id,basis) {
  if(basis)viewportRecovery.set(id,{width:basis.width,height:basis.height,dpr:basis.dpr});
  else if(!viewportRecovery.delete(id))return;
  const state={dshViewportRecovery:[...viewportRecovery]};
  return Promise.all([chrome.storage.session.set(state),chrome.storage.local.set(state)]);
}
featureGroups.set("capture",{label:"后台与整页截图",read:true,capability:"capture-v1"});
featureGroups.set("viewport",{label:"临时视口",capability:"viewport-v1"});
enhancedActions.set("screenshot",{group:"capture",read:true,
  match:cmd=>cmd.mode!==undefined && cmd.mode!=="foreground",run:capturePageImage});
enhancedActions.set("viewport",{group:"viewport",read:false,run:configureViewport});
cleanupHooks.add((id,reason)=>{
  if(reason==="removed"){viewportWarnings.delete(id);viewportSlots.delete(id);return rememberViewport(id);}
  if(reason==="detach") {
    const slot=viewportSlots.get(id);
    if(slot)viewportWarnings.set(id,slot.original);
    viewportSlots.delete(id);return;
  }
  return restoreViewport(id);
});
function viewportStatus(id) {
  return {overridden:viewportSlots.has(id),restoring:viewportClosing.has(id),recoveryRequired:viewportWarnings.has(id)};
}
function pageMetrics() {
  const html=document.documentElement;
  return {width:innerWidth,height:innerHeight,dpr:devicePixelRatio,scrollX,scrollY,
    scale:visualViewport?.scale || 1,offsetX:visualViewport?.offsetLeft || 0,offsetY:visualViewport?.offsetTop || 0,
    contentWidth:Math.max(innerWidth,html.scrollWidth),contentHeight:Math.max(innerHeight,html.scrollHeight)};
}
function pngDimensions(data) {
  const header=atob(data.slice(0,32));
  if(!data.startsWith("iVBORw0KGgo") || header.length!==24 || header.slice(12,16)!=="IHDR")throw new Error("INVALID_IMAGE");
  const view=new DataView(Uint8Array.from(header,c=>c.charCodeAt(0)).buffer);
  return {width:view.getUint32(16),height:view.getUint32(20),bytes:data.length/4*3-(data.endsWith("==")?2:data.endsWith("=")?1:0)};
}
function captureBounds(cmd,m) {
  let x=0,y=0,width=m.contentWidth,height=m.contentHeight,nextOffset=null;
  if(cmd.mode==="background"){x=m.scrollX;y=m.scrollY;width=m.width;height=m.height;}
  else if(cmd.mode==="clip")({x,y,width,height}=cmd);
  else if(cmd.mode==="full" && cmd.tileHeight!==undefined) {
    if(!Number.isInteger(cmd.tileHeight) || cmd.tileHeight<1)throw new Error("INVALID_CLIP");
    y=cmd.offset ?? 0;height=Math.min(cmd.tileHeight,m.contentHeight-y);
    if(y+height<m.contentHeight)nextOffset=y+height;
  }else if(cmd.mode!=="full")throw new Error("INVALID_CAPTURE_MODE");
  if(![x,y,width,height].every(Number.isFinite) || x<0 || y<0 || width<1 || height<1 ||
     x+width>m.contentWidth+1 || y+height>m.contentHeight+1)throw new Error("INVALID_CLIP: 请按页面 CSS 像素指定区域");
  return {clip:{x,y,width,height,scale:1},nextOffset};
}
// Hidden Chromium targets can otherwise stop painting between consecutive captures.
// The one-pixel frame is never stored, acknowledged as a stream or sent to the bridge.
const captures=new Map();
cleanupHooks.add(id=>captures.get(id)?.cancel());
async function composeImage(ctx,token,clip) {
  const id=ctx.id;
  if(captures.has(id))throw new Error("CAPTURE_BUSY");
  let interrupt,rendering=false,stopping,timer;
  const interrupted=new Promise((_,reject)=>{interrupt=reject;});
  const stop=()=>{
    if(!rendering)return;
    return stopping ??= (async()=>{
      try{await debugCommand(token,"Page.stopScreencast");}
      catch{/* A detached target no longer has a compositor subscriber. */}
    })();
  };
  const session={cancel:()=>{interrupt(new Error("CAPTURE_CANCELLED: 用户停止、导航或连接变化"));return stop();}};
  captures.set(id,session);
  timer=setTimeout(()=>interrupt(new Error("CAPTURE_TIMEOUT: 后台渲染超时，未改变前台标签")),15000);
  try {
    if(ctx.tab.active===false) {
      rendering=true;
      await Promise.race([interrupted,ctx.send(token,"Page.startScreencast",
        {format:"jpeg",quality:1,maxWidth:1,maxHeight:1,everyNthFrame:1})]);
    }
    const response=await Promise.race([interrupted,ctx.send(token,"Page.captureScreenshot",
      {format:"png",fromSurface:true,captureBeyondViewport:true,clip})]);
    return response.data;
  }finally {
    clearTimeout(timer);await stop();
    if(captures.get(id)===session)captures.delete(id);
  }
}
async function capturePageImage(ctx) {
  const {cmd,id}=ctx;
  if(viewportWarnings.has(id) || viewportClosing.has(id))throw new Error("VIEWPORT_UNCONFIRMED: 请先恢复视口");
  const before=await ctx.inject(pageMetrics),{clip,nextOffset}=captureBounds(cmd,before);
  if(before.scale!==1)throw new Error("UNSUPPORTED_ZOOM: 请恢复页面手势缩放以校验坐标");
  const maxPixels=cmd.maxPixels ?? 12000000,maxBytes=cmd.maxBytes ?? 12582912;
  if(!Number.isInteger(maxPixels) || maxPixels<1 || maxPixels>16000000 || !Number.isInteger(maxBytes) ||
     maxBytes<1 || maxBytes>12582912)throw new Error("INVALID_CAPTURE_BUDGET");
  if(Math.ceil(clip.width*before.dpr)*Math.ceil(clip.height*before.dpr)>maxPixels ||
    Math.max(clip.width,clip.height)*before.dpr>16384)
    throw new Error("IMAGE_TOO_LARGE: 请改用 clip 或 full 的 tileHeight 和 offset 分区读取");
  const token=await ctx.acquire("capture");
  try {
    const data=await composeImage(ctx,token,clip);
    const {width,height,bytes}=pngDimensions(data);
    if(bytes>maxBytes || width*height>maxPixels)throw new Error("IMAGE_TOO_LARGE: 请降低尺寸或按区域截图");
    if(Math.abs(width-clip.width*before.dpr)>2 || Math.abs(height-clip.height*before.dpr)>2)
      throw new Error("CAPTURE_SIZE_MISMATCH: 渲染尺寸与请求区域不一致");
    // Chromium may briefly retain its internal clip viewport after the PNG is ready.
    // Re-read layout only. Never repeat the capture, move the tab or accept a changed coordinate basis.
    let after=await ctx.inject(pageMetrics);
    // A file picker or scrollbar may reflow below a fixed clip. Full captures require a stable
    // document extent. For a fixed region, check its containment as well as the entire viewport basis.
    const extentChanged=()=>after.contentHeight!==before.contentHeight || after.contentWidth!==before.contentWidth;
    const stable=()=>sameBasis(before,after) && (cmd.mode!=="full" || !extentChanged()) &&
      clip.x+clip.width<=after.contentWidth+1 && clip.y+clip.height<=after.contentHeight+1;
    for(let poll=0;poll<6 && !stable();poll++){await inputPause(60);after=await ctx.inject(pageMetrics);}
    if(!stable())throw new Error("STALE_COORDINATES: 页面滚动、缩放或内容尺寸已变化 "+JSON.stringify({before,after}));
    if(extentChanged())coordinateBases.delete(id);
    const basis=extentChanged()?null:storeBasis(ctx,after,{width,height,left:clip.x,top:clip.y,cssWidth:clip.width,cssHeight:clip.height});
    return {tabId:id,documentId:ctx.documentId,mode:cmd.mode,focused:false,bytes,width,height,basis,nextOffset,contentSizeChanged:extentChanged(),
      truncated:nextOffset!==null,dataUrl:"data:image/png;base64,"+data};
  }finally{await releaseDebugger(token);}
}
function matchesDimensions(actual,expected) {
  return actual && actual.width===expected.width && actual.height===expected.height && Math.abs(actual.dpr-expected.dpr)<0.01;
}
// Cleanup is allowed to clear this extension's own override after stop. It never navigates or focuses.
async function readDimensions(id) {
  const tab=await chrome.tabs.get(id).catch(()=>null);
  if(!tab || ruleFor(id,tab.url).mode==="deny" || nativeDialogSnapshot(id).active)return null;
  const result=await Promise.race([
    chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},func:pageMetrics}).catch(()=>[]),
    new Promise(resolve=>setTimeout(()=>resolve([]),300))]);
  return result[0]?.result || null;
}
async function waitDimensions(id,token,expected,mayRender) {
  for(let attempt=0;attempt<10;attempt++) {
    const current=await readDimensions(id);
    if(matchesDimensions(current,expected))return current;
    if(!current)return null;
    if(attempt===2 && mayRender) {
      // A background compositor sometimes needs a frame. Discard the result and never bring it forward.
      const l=tabControls.get(id),tab=await chrome.tabs.get(id).catch(()=>null);
      if(tab && l && activeControl(id,l.owner,l.id) && ruleFor(id,tab.url).allow.includes("capture") && current.width*current.height*current.dpr**2<=12000000)
        await debugCommand(token,"Page.captureScreenshot",{format:"png",fromSurface:true,captureBeyondViewport:false}).catch(()=>{});
    }
    await inputPause(75);
  }
  return null;
}
function restoreViewport(id,mayRender=false) {
  if(viewportClosing.has(id))return viewportClosing.get(id);
  const slot=viewportSlots.get(id);if(!slot)return;
  viewportSlots.delete(id);coordinateBases.delete(id);
  const job=(async()=>{
    let actual;
    try {
      await debugCommand(slot.token,"Emulation.clearDeviceMetricsOverride");
      actual=await waitDimensions(id,slot.token,slot.original,mayRender);
    }catch{/* Unknown restoration must continue to block stale coordinate input. */}
    finally{await releaseDebugger(slot.token);}
    if(actual){viewportWarnings.delete(id);await rememberViewport(id);}
    else if(viewportRecovery.has(id))viewportWarnings.set(id,slot.original);
    return {original:slot.original,actual:actual || null,verified:!!actual};
  })().finally(()=>viewportClosing.delete(id));
  viewportClosing.set(id,job);return job;
}
async function configureViewport(ctx) {
  const {cmd,id}=ctx;
  await viewportClosing.get(id);ctx.check();
  const current=await ctx.inject(pageMetrics);
  let slot=viewportSlots.get(id);
  const expected=viewportWarnings.get(id);
  if(expected && matchesDimensions(current,expected)) {
    viewportWarnings.delete(id);await rememberViewport(id);ctx.check();
  }
  if(cmd.operation==="measure")return {actual:current,original:slot?.original || expected || current,...viewportStatus(id)};
  if(cmd.operation==="reset") {
    if(!slot && viewportWarnings.has(id)) {
      slot={token:await ctx.acquire("viewport"),original:expected};viewportSlots.set(id,slot);
    }
    const result=await restoreViewport(id,true) || {original:current,actual:current,verified:true};
    if(!result.verified)throw new Error("VIEWPORT_UNCONFIRMED: 已尝试恢复，尺寸待人工核验");
    return result;
  }
  if(viewportWarnings.has(id))throw new Error("VIEWPORT_UNCONFIRMED: 请先恢复原视口");
  const {width,height}=cmd,dpr=cmd.dpr ?? current.dpr;
  if(cmd.operation!=="set" || ![width,height].every(n=>Number.isInteger(n) && n>=100 && n<=4096) ||
    !Number.isFinite(dpr) || dpr<0.5 || dpr>3 || width*height*dpr*dpr>12000000)throw new Error("INVALID_VIEWPORT");
  if(!slot) {
    const token=await ctx.acquire("viewport");slot={token,original:current};viewportSlots.set(id,slot);
  }
  coordinateBases.delete(id);
  try {
    await rememberViewport(id,slot.original);
    await ctx.send(slot.token,"Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:dpr,mobile:false});
    const actual=await waitDimensions(id,slot.token,{width,height,dpr},true);
    ctx.check();checkDebugger(slot.token);
    if(!actual)throw new Error("VIEWPORT_UNCONFIRMED: 新视口渲染未确认");
    return {original:slot.original,actual,verified:true,temporary:true};
  }catch(error){await restoreViewport(id,true);throw error;}
}
