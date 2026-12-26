// Terminal discovery never reads text, form values, query strings or remote connection state.
// This function is serialized by chrome.scripting and runs in each document's isolated world.
function terminalStructure(origin) {
  if(location.origin!==origin)return {foreign:true};
  try{if(top.location.origin!==location.origin)return {foreign:true};}catch{return {foreign:true};}
  const count=css=>document.querySelectorAll(css).length;
  const visible=el=>!!el?.getClientRects().length && getComputedStyle(el).visibility!=="hidden";
  const pane=document.querySelector(".xterm"),input=pane?.querySelector("textarea.xterm-helper-textarea");
  const path=location.pathname;
  const role=/\/luna(?:\/|$)/i.test(path)?"jumpserver-luna":/\/koko(?:\/|$)/i.test(path)?"koko":
    /\/ui(?:\/|$)/i.test(path) && /^#\/workbench(?:\/|$)/i.test(location.hash)?"jumpserver-workbench":"web";
  const roots=count(".xterm");
  if(!roots)return {role,roots};
  return {role,roots,component:role==="koko"?"koko-xterm":"xterm",
    visible:visible(pane?.querySelector(".xterm-screen")),inputPresent:!!input,
    focused:!!input && document.activeElement===input && document.hasFocus(),
    canvasLayers:count(".xterm-screen canvas"),viewport:!!count(".xterm-viewport"),
    textRows:!!count(".xterm-rows > div,.xterm-accessibility-tree [role=listitem]"),
    fileControl:!!count('input[type="file"]')};
}

// Keep owner, site, navigation and document checks independent of the component's CSS claims.
function terminalGuard(cmd,tab) {
  const epoch=tabGeneration(tab.id);
  return async()=>{
    const now=await chrome.tabs.get(tab.id);
    ownsCommand({command:cmd,leaseId:cmd.leaseId,owner:cmd.owner});
    if(cmd.deadline && Date.now()>=cmd.deadline)throw Error("DEADLINE_EXCEEDED");
    if(epoch!==tabGeneration(tab.id) || now.url!==tab.url || now.windowId!==tab.windowId ||
       (now.pendingUrl && now.pendingUrl!==tab.url))throw Error("STALE_PAGE: 运维页面已变化");
    assertNativeDialogClear(tab.id);checkSite(tab.id,now.url,true);
    return now;
  };
}
async function inspectTerminal(cmd,tab) {
  const guard=terminalGuard(cmd,tab),origin=siteOrigin(tab.url);
  if(!origin)throw Error("UNSUPPORTED_PAGE");
  await guard();
  const frames=await chrome.scripting.executeScript({target:{tabId:tab.id,allFrames:true},func:terminalStructure,args:[origin]});
  await guard();
  const main=frames.find(f=>f.frameId===0);
  if(!main?.documentId || !main.result?.role)throw Error("STALE_DOCUMENT");
  const terminals=[];
  for(const {frameId,documentId,result} of frames){
    if(!documentId || !result?.roots)continue;
    terminals.push({frameId,documentId,...result});
  }
  const kind=main.result.role==="web" && terminals.length?"web-terminal":main.result.role;
  return {kind,tabId:tab.id,documentId:main.documentId,terminals,
    foreignFrames:frames.filter(item=>item.result?.foreign).length,
    ambiguous:terminals.length>1 || terminals.some(item=>item.roots!==1),contentRead:false};
}
async function runTerminal(cmd,tab){
  if(cmd.operation==="inspect")return inspectTerminal(cmd,tab);
  throw Error("INVALID_ARGUMENT: 未知终端操作");
}
