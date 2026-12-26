// Trusted input is explicitly requested. A failure never dispatches the legacy DOM action.
featureGroups.set("input",{label:"浏览器输入与拖动",capability:"input-v1"});
for(const action of ["click","type","key","hover","drag"])
  enhancedActions.set(action,{group:"input",read:false,match:cmd=>(cmd.mode!==undefined && cmd.mode!=="dom") || cmd.editor || cmd.root ||
    cmd.ref || cmd.role!==undefined || cmd.name!==undefined || cmd.basisId || cmd.action==="drag",run:trustedInput});
async function trustedInput(ctx) {
  if(viewportWarnings.has(ctx.id) || viewportClosing.has(ctx.id))throw new Error("VIEWPORT_UNCONFIRMED: 请先恢复并核对视口");
  if((ctx.cmd.ref && (ctx.cmd.name!==undefined || ctx.cmd.role!==undefined || ctx.cmd.root)) ||
     (ctx.cmd.basisId && ctx.cmd.root) || (ctx.cmd.mode!==undefined && ctx.cmd.mode!=="trusted"))
    throw new Error("AMBIGUOUS_LOCATOR: 只能选择一种定位方式");
  const token=await ctx.acquire("input");
  try {
    const ax=await resolveAX(ctx,token);
    return await dispatchTrusted(ctx,token,ax);
  }finally{await releaseDebugger(token);}
}

// Kept self-contained for chrome.scripting. A valid selector must still be on top and stable at dispatch.
function inspectInput(request) {
  const {selector,root,phase,action,point}=request;
  const failure=error=>({error});
  const find=(scope,css)=>{
    const items=scope.querySelectorAll(css);
    if(items.length!==1)throw Error(items.length?"AMBIGUOUS_TARGET":"ELEMENT_NOT_FOUND");
    return items[0];
  };
  const host=globalThis.__dshControlBannerV3?.host;
  const protectedNode=node=>node && (node===host || node.closest?.("[data-dsh-control-ui]"));
  const unsafe=node=>node?.closest?.("iframe,object,embed,input[type=file],input[type=password],input[autocomplete*=password]") ||
    node?.closest?.("label")?.control?.type==="file";
  const touchesBanner=({x,y})=>{
    if(!host?.isConnected)return false;
    const r=host.getBoundingClientRect();
    return x>=r.left && x<=r.right && y>=r.top && y<=r.bottom;
  };
  const valid=({x,y})=>Number.isFinite(x) && Number.isFinite(y) && x>=0 && x<innerWidth && y>=0 && y<innerHeight;
  const basis=()=>({width:innerWidth,height:innerHeight,scrollX,scrollY,dpr:devicePixelRatio,scale:visualViewport?.scale || 1,
    offsetX:visualViewport?.offsetLeft || 0,offsetY:visualViewport?.offsetTop || 0});
  try {
    if(request.child && (location.origin!==request.origin || document.querySelector(".xterm")))
      return failure("FRAME_UNSUPPORTED");
    if(protectedNode(document.activeElement))return failure("CONTROL_UI_PROTECTED");
    if(point && !valid(point))return failure("COORDINATE_OUT_OF_BOUNDS");
    if(point && touchesBanner(point))return failure("CONTROL_UI_PROTECTED");
    if(phase==="path"){
      const under=document.elementFromPoint(point.x,point.y);
      if(protectedNode(under) || unsafe(under))return failure("PROTECTED_TARGET");
      return {basis:basis()};
    }
    if(phase==="verifyDrag") {
      if(!request.verifySelector)return {verified:false};
      const el=find(document,request.verifySelector),attr=request.verifyAttribute;
      if(protectedNode(el) || unsafe(el))return failure("PROTECTED_TARGET");
      const value=attr?el.getAttribute(attr):el.value;
      return {verified:value!=null && String(value)===request.expectedValue};
    }
    const parent=root?find(document,root):document;
    const el=selector?find(parent,selector):point?document.elementFromPoint(point.x,point.y):action==="key"?document.activeElement:null;
    if(!el || !el.isConnected)return failure("ELEMENT_NOT_FOUND");
    if(protectedNode(el))return failure("CONTROL_UI_PROTECTED");
    if(unsafe(el))return failure("PROTECTED_TARGET");
    if(el.matches(":disabled,[aria-disabled=true]") || el.closest("[inert]"))return failure("TARGET_DISABLED");
    if(action==="type" && !request.editor && el.closest(".ace_editor,.monaco-editor,.ace_text-input"))
      return failure("EDITOR_MODEL_REQUIRED");
    const style=getComputedStyle(el);
    if(!el.getClientRects().length || style.visibility!=="visible" || style.display==="none" ||
      style.opacity==="0" || style.pointerEvents==="none")return failure("TARGET_NOT_VISIBLE");
    if(phase==="scroll" && !point) {
      const box=el.getBoundingClientRect();
      if(box.top<0 || box.bottom>innerHeight || box.left<0 || box.right>innerWidth)
        el.scrollIntoView({block:"center",inline:"center",behavior:"instant"});
    }
    const rect=el.getBoundingClientRect();
    const x=point?.x ?? (Math.max(0,rect.left)+Math.min(innerWidth,rect.right))/2;
    const y=point?.y ?? (Math.max(0,rect.top)+Math.min(innerHeight,rect.bottom))/2;
    if(!valid({x,y}))return failure("TARGET_OUT_OF_VIEW");
    const hit=document.elementFromPoint(x,y);
    if(touchesBanner({x,y}) || protectedNode(hit))return failure("CONTROL_UI_PROTECTED");
    if(!hit || !(el===hit || el.contains(hit)) || unsafe(hit))return failure("TARGET_OCCLUDED");
    // CDP uses the top viewport. Recompute every ancestor hit and offset on each inspection.
    // Never send a pointer through an overlay, a scaled frame or a cross-origin ancestor.
    let tx=x,ty=y;
    if(request.child){
      let w=window;
      for(let depth=0;w!==w.top;depth++){
        const frame=w.frameElement;
        if(!frame || depth>=8 || w.parent.location.origin!==request.origin)return failure("FRAME_UNSUPPORTED");
        const box=frame.getBoundingClientRect(),parentWindow=w.parent,css=parentWindow.getComputedStyle(frame);
        if(Math.abs(box.width-frame.offsetWidth)>0.5 || Math.abs(box.height-frame.offsetHeight)>0.5 ||
           w.visualViewport?.scale!==1)return failure("FRAME_GEOMETRY_UNSUPPORTED");
        for(let node=frame;node;node=node.parentElement){
          const s=parentWindow.getComputedStyle(node);
          if(s.transform!=="none" || s.perspective!=="none" || s.rotate!=="none" || s.scale!=="none" ||
             s.opacity==="0" || parseFloat(s.zoom)!==1)return failure("FRAME_GEOMETRY_UNSUPPORTED");
        }
        tx+=box.left+frame.clientLeft+parseFloat(css.paddingLeft);
        ty+=box.top+frame.clientTop+parseFloat(css.paddingTop);
        if(parentWindow.document.elementFromPoint(tx,ty)!==frame)return failure("TARGET_OCCLUDED");
        w=parentWindow;
      }
    }
    if(phase==="prepare") {
      if(action==="type") {
        if(el.readOnly || !el.matches("textarea,input[type=text],input:not([type]),input[type=search],input[type=tel],input[type=url]"))
          return failure("UNSUPPORTED_ELEMENT");
        el.focus({preventScroll:true});
        if(request.clear)el.select();else el.setSelectionRange(el.value.length,el.value.length);
      }else el.focus({preventScroll:true});
    }
    // Keep identity local to this document. A selector matching a replacement node is not the same target.
    const ids=globalThis.__dshInputIdsV3 ??= {map:new WeakMap(),next:0};
    if(!ids.map.has(el))ids.map.set(el,++ids.next);
    const result={x:tx,y:ty,width:rect.width,height:rect.height,tag:el.tagName,nodeId:ids.map.get(el),basis:basis(),
      focused:document.activeElement===el && (!request.child || document.hasFocus())};
    if(phase==="prepare" && action==="type" && !request.clear)result.prefix=String(el.value);
    if(phase==="verifyType"){
      const actual=String(el.value);result.length=actual.length;result.verified=actual===request.expectedValue;
    }
    return result;
  }catch(error){return failure(["AMBIGUOUS_TARGET","ELEMENT_NOT_FOUND"].includes(error.message)?error.message:"INVALID_SELECTOR");}
}
function inputPause(ms){return new Promise(resolve=>setTimeout(resolve,ms));}
function sameBasis(a,b) {
  return ["width","height","scrollX","scrollY","dpr","scale","offsetX","offsetY"].every(k=>Math.abs((a[k] ?? 0)-(b[k] ?? 0))<0.01);
}
function inputPoint(ctx,x,y) {
  const stored=coordinateBases.get(ctx.id);
  if(!stored || stored.basis.id!==ctx.cmd.basisId || stored.epoch!==ctx.epoch || stored.leaseId!==ctx.cmd.leaseId ||
     stored.basis.documentId!==ctx.documentId || stored.basis.expiresAt<=Date.now())throw new Error("STALE_COORDINATES: 请重新获取截图或快照");
  if(!Number.isFinite(x) || !Number.isFinite(y))throw new Error("INVALID_COORDINATES");
  const b=stored.basis,image=b.image;
  if(image) {
    if(x<0 || y<0 || x>=image.width || y>=image.height)throw new Error("COORDINATE_OUT_OF_BOUNDS");
    x=image.left+x*image.cssWidth/image.width-b.scrollX;y=image.top+y*image.cssHeight/image.height-b.scrollY;
  }
  return {point:{x,y},basis:b};
}
async function inspect(ctx,args) {
  const result=await ctx.inject(inspectInput,[ctx.frameId?{...args,child:true,origin:ctx.origin}:args]);
  if(!result || result.error)throw new Error(result?.error || "INSPECTION_FAILED");
  if(args.expectedBasis && !sameBasis(args.expectedBasis,result.basis))throw new Error("STALE_COORDINATES: 视口、缩放或滚动已变化");
  return result;
}
function stable(a,b) {
  if(a.nodeId!==b.nodeId)throw new Error("STALE_REFERENCE: 输入目标已被替换");
  if(!sameBasis(a.basis,b.basis) || ["x","y","width","height"].some(k=>Math.abs(a[k]-b[k])>0.5))
    throw new Error("TARGET_MOVED: 目标位置未稳定");
}
async function dispatchTrusted(ctx,token,ax) {
  const {cmd}=ctx;
  if((cmd.x!==undefined || cmd.y!==undefined) && !cmd.basisId)throw new Error("STALE_COORDINATES: 缺少截图或快照基准");
  if(cmd.index!==undefined || (ax && cmd.selector) || (cmd.basisId && (ax || cmd.selector)) ||
     (cmd.mode && cmd.mode!=="trusted"))throw new Error("AMBIGUOUS_LOCATOR: 增强输入只接受一个定位条件");
  const coords=cmd.basisId?inputPoint(ctx,cmd.x,cmd.y):null;
  if(!ax && !coords && !cmd.selector && cmd.action!=="key")throw new Error("MISSING_LOCATOR");
  if(cmd.selector && (typeof cmd.selector!=="string" || cmd.selector.length>512))throw new Error("INVALID_SELECTOR");
  const options={action:cmd.action,selector:ax?.selector || cmd.selector,root:ax?undefined:cmd.root,
    point:coords?.point,expectedBasis:coords?.basis,editor:cmd.editor};
  // Only wait before any input. A debugger infobar may animate the viewport height; do not relax
  // coordinates, scroll, target identity or the final stability checks after the first mouse event.
  let first=await inspect(ctx,{...options,phase:"scroll"}),current;
  const settleUntil=Date.now()+650;
  const attachedUntil=ctx.tab.active && !coords?Math.min(settleUntil,(token.attachedAt || 0)+240):0;
  for(;;){
    await inputPause(55);current=await inspect(ctx,options);
    const resized=!coords && first.nodeId===current.nodeId && first.basis.height!==current.basis.height &&
      sameBasis({...first.basis,height:current.basis.height},current.basis);
    if(!resized || Date.now()>=settleUntil)stable(first,current);
    if(!resized && Date.now()>=attachedUntil)break;
    first=current;
  }
  if(ax)await confirmAX(ctx,token,ax);
  const again=async()=>{
    const last=await inspect(ctx,options);stable(current,last);
    if(ax)await confirmAX(ctx,token,ax);
    return last;
  };
  // Recheck the actual child after the last asynchronous tab lookup, just before dispatch to the tab.
  if(ctx.frameId)ctx.confirmChild=async()=>{
    const last=await again();
    if(["type","key"].includes(cmd.action) && !last.focused)throw Error("FOCUS_CHANGED");
  };
  if(cmd.action==="type" && cmd.editor)return writeEditor(ctx,options);
  if(cmd.action==="key" || cmd.action==="type")return sendTextOrKey(ctx,token,options,again);
  return sendPointer(ctx,token,current,again);
}
// Only a release is allowed while unwinding an interrupted gesture. Never send a second press.
async function emergencyRelease(ctx,token,method,params) {
  try {
    const now=await chrome.tabs.get(ctx.id);
    if(now.windowId!==ctx.tab.windowId || now.url!==ctx.url)return false;
    await debugCommand(token,method,params);return true;
  }catch{return false;}
}
async function sendPointer(ctx,token,position,again) {
  const {cmd}=ctx,method="Input.dispatchMouseEvent",start={x:position.x,y:position.y};
  let end=start,steps=0;
  if(cmd.action==="drag") {
    steps=cmd.steps ?? 6;
    if(!Number.isInteger(steps) || steps<1 || steps>24)throw new Error("INVALID_ARGUMENT: 拖动步数 1～24");
    if(cmd.verifySelector && (typeof cmd.expectedValue!=="string" || (cmd.verifyAttribute && !/^(data-[\w-]+|aria-valuenow)$/.test(cmd.verifyAttribute))))
      throw new Error("INVALID_ARGUMENT: 拖动核验条件");
    if(cmd.toSelector) {
      const target=await inspect(ctx,{action:"drag",selector:cmd.toSelector});
      end={x:target.x,y:target.y};
    } else if(cmd.basisId && cmd.toX!==undefined)end=inputPoint(ctx,cmd.toX,cmd.toY).point;
    else {
      if(!Number.isFinite(cmd.dx ?? 0) || !Number.isFinite(cmd.dy ?? 0) || !(cmd.dx || cmd.dy))throw new Error("MISSING_DESTINATION");
      end={x:start.x+(cmd.dx || 0),y:start.y+(cmd.dy || 0)};
    }
    await inspect(ctx,{phase:"path",point:end,expectedBasis:position.basis});
  }
  await ctx.send(token,method,{type:"mouseMoved",...start,buttons:0});
  await again();
  if(cmd.action==="hover")return {hovered:true,mode:"trusted",...start};
  const down={type:"mousePressed",...start,button:"left",buttons:1,clickCount:1};
  const up={type:"mouseReleased",...end,button:"left",buttons:0,clickCount:1};
  const moves=[];let pressed=false,releasing=false;
  try {
    await ctx.guard();ctx.check();assertNativeDialogClear(ctx.id);checkDebugger(token);
    if(ctx.confirmChild)await ctx.confirmChild();
    pressed=true;await debugCommand(token,method,down);ctx.check();
    // Pace bounded moves without serializing the renderer's coalesced acknowledgements.
    for(let i=1;i<=steps;i++) {
      await inputPause(45);
      const point={x:start.x+(end.x-start.x)*i/steps,y:start.y+(end.y-start.y)*i/steps};
      await inspect(ctx,{phase:"path",point,expectedBasis:position.basis});
      ctx.check();assertNativeDialogClear(ctx.id);
      moves.push(debugCommand(token,method,{type:"mouseMoved",...point,button:"left",buttons:1}).then(()=>true,()=>false));
    }
    if(!steps)await again();
    else await inspect(ctx,{phase:"path",point:end,expectedBasis:position.basis});
    await ctx.guard();ctx.check();assertNativeDialogClear(ctx.id);checkDebugger(token);
    if(ctx.confirmChild)await ctx.confirmChild();
    releasing=true;await debugCommand(token,method,up);pressed=false;
    if((await Promise.all(moves)).includes(false))throw new Error("MOVE_ACK_MISSING");
  }catch(error) {
    const released=pressed && !releasing && await emergencyRelease(ctx,token,method,{...up,x:-1,y:-1});
    if(pressed || releasing)throw new Error("INPUT_INTERRUPTED: "+error.message+"，释放"+(released?"已确认":"待核验")+"，请勿自动重放");
    throw error;
  }
  if(!steps)return {clicked:true,mode:"trusted",...start,released:true};
  await inputPause(60);
  const check=await inspect(ctx,{phase:"verifyDrag",verifySelector:cmd.verifySelector,verifyAttribute:cmd.verifyAttribute,expectedValue:cmd.expectedValue});
  if(cmd.verifySelector && check.verified!==true)throw new Error("DRAG_MISMATCH: 指针已释放，但终点判据未满足，先核验页面");
  return {dragged:true,start,end,released:true,stepsSent:steps,trajectoryVerified:false,verified:check.verified===true};
}

// This is a page-key subset, not a browser or operating-system hotkey interface.
function trustedKey(cmd) {
  const key=cmd.key,mods=cmd.modifiers || [];
  const codes={Backspace:8,Tab:9,Enter:13,Escape:27," ":32,PageUp:33,PageDown:34,End:35,Home:36,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Delete:46};
  if(!Array.isArray(mods) || mods.some(m=>!["Control","Ctrl","Shift"].includes(m)) ||
     typeof key!=="string" || (!Object.hasOwn(codes,key) && !/^[A-Za-z0-9]$/.test(key)))throw new Error("KEY_UNSUPPORTED");
  const ctrl=mods.includes("Control") || mods.includes("Ctrl"),shift=mods.includes("Shift");
  if(ctrl && !/^(a|z|y|ArrowLeft|ArrowRight|Home|End|Enter)$/i.test(key))throw new Error("KEY_UNSUPPORTED: 不支持此浏览器快捷键");
  const upper=key.toUpperCase(),code=key===" "?"Space":/^[a-z]$/i.test(key)?"Key"+upper:/^\d$/.test(key)?"Digit"+key:key;
  return {key,code,windowsVirtualKeyCode:codes[key] ?? upper.charCodeAt(0),modifiers:(ctrl?2:0)+(shift?8:0)};
}
async function sendTextOrKey(ctx,token,options,again) {
  const {cmd}=ctx,typing=cmd.action==="type",key=typing?null:trustedKey(cmd);
  if(typing && (typeof cmd.text!=="string" || cmd.text.length>200000))throw new Error("INPUT_TOO_LARGE");
  const prepared=await inspect(ctx,{...options,phase:"prepare",clear:cmd.clear!==false});
  if(!prepared.focused || !(await again()).focused)throw new Error("FOCUS_CHANGED: 焦点未落在目标控件");
  if(typing) {
    const expectedValue=(prepared.prefix || "")+cmd.text;
    let readback;
    try {
      await ctx.send(token,"Input.insertText",{text:cmd.text});
      await inputPause(60);
      readback=await inspect(ctx,{...options,phase:"verifyType",expectedValue});
    }catch(error){throw new Error("INPUT_INTERRUPTED: "+error.message+"，输入可能已生效，禁止自动重放");}
    if(!readback.verified)throw new Error("STATE_MISMATCH: 实际输入值与期望全文不一致，勿重试或提交");
    return {typed:true,mode:"trusted",length:readback.length,verified:true,verification:"input_value"};
  }
  const method="Input.dispatchKeyEvent",up={...key,type:"keyUp"};
  const printable=!(key.modifiers&2) && (key.key.length===1 || key.key==="Enter");
  const down={...key,type:printable?"keyDown":"rawKeyDown",...(printable?{text:key.key==="Enter"?"\r":key.key}:{})};
  let releasing=false;
  try {
    await ctx.send(token,method,down);
    await ctx.guard();ctx.check();checkDebugger(token);
    releasing=true;await debugCommand(token,method,up);
  }catch(error) {
    const released=!releasing && await emergencyRelease(ctx,token,method,up);
    throw new Error("INPUT_INTERRUPTED: "+error.message+"，按键释放"+(released?"已确认":"待核验"));
  }
  return {dispatched:true,key:cmd.key,synthetic:false,mode:"trusted",released:true};
}
// Only these predefined editor APIs run in MAIN. Never fall back to a hidden textarea or raw evaluation.
async function editorOperation({root,selector,editor,text}) {
  let mutated=false;
  try {
    const roots=root?document.querySelectorAll(root):[document];
    if(roots.length!==1)return {error:"AMBIGUOUS_TARGET"};
    const matches=roots[0].querySelectorAll(selector);
    if(matches.length!==1 || matches[0].closest("[data-dsh-control-ui]"))return {error:"AMBIGUOUS_TARGET"};
    const target=matches[0],candidates=[];
    if(editor!=="monaco") {
      const elements=[target,...target.querySelectorAll(".ace_editor")];
      for(const el of elements) {
        const instance=el.env?.editor;
        if(instance && instance.container===el && typeof instance.getValue==="function")candidates.push({kind:"ace",instance});
      }
    }
    if(editor!=="ace")for(const instance of globalThis.monaco?.editor?.getEditors?.() || []) {
      const node=instance.getDomNode?.();
      if(node && (node===target || target.contains(node)))candidates.push({kind:"monaco",instance});
    }
    if(candidates.length!==1)return {error:candidates.length?"AMBIGUOUS_EDITOR":"EDITOR_MODEL_UNAVAILABLE"};
    const {kind,instance}=candidates[0];
    let read;
    if(kind==="ace") {
      if(instance.getReadOnly?.())return {error:"EDITOR_READ_ONLY"};
      const session=instance.session;
      if(typeof session?.replace!=="function" || !instance.selectAll || !instance.getSelectionRange)
        return {error:"EDITOR_MODEL_UNAVAILABLE"};
      instance.selectAll();
      const range=instance.getSelectionRange();
      if(!range || instance.session!==session)return {error:"EDITOR_CHANGED"};
      mutated=true;session.replace(range,text);instance.clearSelection?.();
      read=()=>instance.session===session && instance.container?.isConnected && instance.getValue();
    }else{
      const model=instance.getModel?.();
      if(instance.getRawOptions?.().readOnly)return {error:"EDITOR_READ_ONLY"};
      if(!model || !model.getFullModelRange || !model.getValue || !instance.executeEdits)
        return {error:"EDITOR_MODEL_UNAVAILABLE"};
      const range=model.getFullModelRange();instance.pushUndoStop?.();mutated=true;
      if(instance.executeEdits("dsh-browser-bridge",[{range,text,forceMoveMarkers:true}])===false)return {error:"EDITOR_WRITE_REJECTED"};
      instance.pushUndoStop?.();
      read=()=>instance.getModel()===model && instance.getDomNode()?.isConnected && model.getValue();
    }
    // Validate the same model again after change handlers and queued UI work.
    await new Promise(resolve=>setTimeout(resolve,80));
    const value=read();
    if(typeof value!=="string")return {error:"EDITOR_CHANGED"};
    let mismatch=0;
    while(mismatch<Math.min(text.length,value.length) && text[mismatch]===value[mismatch])mismatch++;
    if(value!==text)return {error:"EDITOR_MISMATCH",length:value.length,firstDifference:mismatch};
    return {typed:true,editor:kind,verified:true,verification:"editor_model",length:value.length};
  }catch{return {error:mutated?"EDITOR_WRITE_UNCONFIRMED":"EDITOR_MODEL_UNAVAILABLE"};}
}
async function writeEditor(ctx,options) {
  const {cmd}=ctx;
  if(!["ace","monaco","auto"].includes(cmd.editor) || !options.selector || cmd.clear===false ||
     typeof cmd.text!=="string" || cmd.text.length>200000)throw new Error("EDITOR_ARGUMENT: 仅支持选中编辑器根节点并替换全文");
  let result;
  try{result=await ctx.inject(editorOperation,[{root:options.root,selector:options.selector,editor:cmd.editor,text:cmd.text}],"MAIN");}
  catch{throw new Error("EDITOR_WRITE_UNCONFIRMED: 无法确认写入后的文档身份");}
  if(!result?.verified || result.length!==cmd.text.length)throw new Error((result?.error || "EDITOR_WRITE_UNCONFIRMED")+
    ": 未确认编辑器全文，请勿提交"+(Number.isInteger(result?.firstDifference)?"，首个差异位置 "+result.firstDifference:""));
  return result;
}

// Strict waits are observational. They never scroll a page, focus a target or generate input.
enhancedActions.set("wait",{group:"snapshot",read:true,match:cmd=>!!(cmd.strict || cmd.root),run:strictWait});
async function strictWait(ctx) {
  const {cmd}=ctx,start=Date.now(),timeout=cmd.timeout ?? 10000;
  if(!cmd.selector || !Number.isInteger(timeout) || timeout<1 || timeout>30000 || cmd.contains!==undefined ||
    (cmd.state && !["attached","visible","enabled"].includes(cmd.state)))throw new Error("INVALID_ARGUMENT: 严格等待需要 CSS 选择器和可见状态");
  const args={selector:cmd.selector,root:cmd.root,action:"wait"};
  let lastError="ELEMENT_NOT_FOUND";
  while(Date.now()-start<timeout) {
    try {
      const first=await inspect(ctx,args);
      await inputPause(55);
      stable(first,await inspect(ctx,args));
      if(Date.now()-start>=timeout)break;
      return {found:true,stable:true,documentId:ctx.documentId,elapsedMs:Date.now()-start};
    }catch(error){
      if(!/^(ELEMENT_NOT_FOUND|TARGET_NOT_VISIBLE|TARGET_DISABLED|TARGET_MOVED|TARGET_OUT_OF_VIEW|TARGET_OCCLUDED)/.test(error.message))throw error;
      lastError=error.message;await inputPause(75);
    }
  }
  throw new Error("WAIT_TIMEOUT: "+lastError);
}
