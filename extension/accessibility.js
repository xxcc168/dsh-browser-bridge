// Materialize only a bounded page of candidate elements. Do not request the full AX tree of a large table.
const snapshotSlots=new Map(),coordinateBases=new Map();
featureGroups.set("snapshot",{label:"可访问性快照",read:true,capability:"snapshot-v1"});
enhancedActions.set("snapshot",{group:"snapshot",read:true,run:takeSnapshot});
cleanupHooks.add(id=>{coordinateBases.delete(id);return forgetSnapshot(id);});
function forgetSnapshot(id) {
  const slot=snapshotSlots.get(id);if(!slot)return;
  snapshotSlots.delete(id);clearTimeout(slot.timer);return releaseDebugger(slot.token);
}
// This function is serialized into Chrome's isolated execution world.
function snapshotCandidates(options) {
  let root=document.body;
  if(options.root) {
    let matches;try{matches=document.querySelectorAll(options.root);}catch{return {error:"INVALID_SELECTOR"};}
    if(matches.length!==1)return {error:matches.length?"AMBIGUOUS_TARGET":"ELEMENT_NOT_FOUND"};
    root=matches[0];
  }
  if(!root || root.closest("[data-dsh-control-ui],iframe,script,style,template"))return {error:"INVALID_ROOT"};
  const basis={width:innerWidth,height:innerHeight,dpr:devicePixelRatio,scrollX,scrollY,
    scale:visualViewport?.scale || 1,offsetX:visualViewport?.offsetLeft || 0,offsetY:visualViewport?.offsetTop || 0};
  const path=el=>{
    if(el.id && document.querySelectorAll("#"+CSS.escape(el.id)).length===1)return "#"+CSS.escape(el.id);
    const parts=[];
    while(el?.parentElement){parts.unshift(":nth-child("+([...el.parentElement.children].indexOf(el)+1)+")");el=el.parentElement;}
    return "html>"+parts.join(">");
  };
  const candidates=[];let total=0,visited=0,partial=false;
  const walk=(el,depth,parent)=>{
    if(visited++>=10000 || total>=options.offset+options.limit+1){partial=true;return;}
    if(el.matches("[data-dsh-control-ui],script,style,noscript,template,iframe,object,embed,input[type=hidden],input[type=password],[autocomplete*=password],[autocomplete=one-time-code],[autocomplete^=cc-],[aria-hidden=true]"))return;
    const style=getComputedStyle(el);
    const visible=!!(el.getClientRects().length && style.visibility!=="hidden" && style.display!=="none" && style.opacity!=="0");
    if(options.visibleOnly && style.display==="none")return;
    const semantic=el.matches("a[href],button,input,textarea,select,option,label,[role],[aria-label],[aria-labelledby],[contenteditable],[tabindex],summary,details,dialog,table,th,td,tr,header,nav,main,aside,article,section,form,h1,h2,h3,h4,h5,h6,img[alt],progress,meter,output");
    if(semantic && (visible || !options.visibleOnly)){
      const index=total++;
      if(index>=options.offset && candidates.length<options.limit) {
        const selector=path(el);
        candidates.push({index,depth,parent,visible,selector,tag:el.localName,
          sensitive:el.matches("input,textarea,[contenteditable],.ace_editor,.monaco-editor")});
        parent=index;
      }
    }
    if(depth>=options.depth || el.matches("[contenteditable],textarea,.ace_editor,.monaco-editor"))return;
    for(const child of el.children){walk(child,depth+1,parent);if(partial)break;}
  };
  walk(root,0,null);
  return {candidates,basis,total,partial};
}
function storeBasis(ctx,metrics,image=null) {
  const basis={id:crypto.randomUUID(),...metrics,documentId:ctx.documentId,expiresAt:Date.now()+60000,...(image?{image}:{})};
  coordinateBases.set(ctx.id,{basis,epoch:ctx.epoch,leaseId:ctx.cmd.leaseId});return basis;
}
async function axNode(ctx,token,documentNode,selector) {
  const {nodeId}=await ctx.send(token,"DOM.querySelector",{nodeId:documentNode,selector});
  if(!nodeId)return null;
  const {nodes}=await ctx.send(token,"Accessibility.getPartialAXTree",{nodeId,fetchRelatives:false});
  const node=nodes[0];if(!node?.backendDOMNodeId || node.ignored)return null;
  // Keep the backend identity internal. AX values may contain passwords or entire documents.
  return {backend:node.backendDOMNodeId,role:String(node.role?.value || "").slice(0,80),name:String(node.name?.value || "").slice(0,200)};
}
async function scopedAX(ctx,token,options) {
  if(options.root!==undefined && (typeof options.root!=="string" || !options.root || options.root.length>512))throw new Error("INVALID_ROOT");
  const offset=options.offset ?? 0,limit=options.limit ?? 48,depth=options.depth ?? 12;
  if(!Number.isInteger(limit) || limit<1 || limit>96 || !Number.isInteger(offset) || offset<0 || offset>9900 ||
    !Number.isInteger(depth) || depth<0 || depth>32)throw new Error("INVALID_ARGUMENT: 快照分页或深度");
  const found=await ctx.inject(snapshotCandidates,[{offset,limit,depth,root:options.root,visibleOnly:options.visibleOnly!==false}]);
  if(found?.error || !found?.candidates)throw new Error(found?.error || "SNAPSHOT_UNAVAILABLE");
  const documentNode=(await ctx.send(token,"DOM.getDocument",{depth:0,pierce:false})).root.nodeId;
  const entries=[];let cursor=0;
  // Four requests at most in flight. Use the same selector and backend id again before acting.
  const read=async()=>{
    while(cursor<found.candidates.length) {
      const item=found.candidates[cursor++];
      const ax=await axNode(ctx,token,documentNode,item.selector);
      if(!ax || (options.role!==undefined && options.role!==ax.role) || (options.name!==undefined && options.name!==ax.name))continue;
      entries.push({...item,...ax});
    }
  };
  await Promise.all(Array.from({length:Math.min(4,found.candidates.length)},read));
  return {entries:entries.sort((a,b)=>a.index-b.index),basis:found.basis,
    truncated:found.partial || found.total>offset+limit,nextOffset:offset+limit};
}
async function takeSnapshot(ctx) {
  const token=await ctx.acquire("snapshot");let retained=false;
  try {
    const result=await scopedAX(ctx,token,ctx.cmd);
    await forgetSnapshot(ctx.id);ctx.check();checkDebugger(token);
    const slot={refs:new Map(),token,epoch:ctx.epoch,documentId:ctx.documentId,leaseId:ctx.cmd.leaseId,expiresAt:Date.now()+60000};
    const nodes=result.entries.map(item=>{
      const ref=crypto.randomUUID();slot.refs.set(ref,item);
      return {ref,index:item.index,depth:item.depth,parent:item.parent,tag:item.tag,role:item.role,name:item.name,visible:item.visible};
    });
    snapshotSlots.set(ctx.id,slot);retained=true;
    slot.timer=setTimeout(()=>{if(snapshotSlots.get(ctx.id)===slot)void forgetSnapshot(ctx.id);},60000);
    return {documentId:ctx.documentId,nodes,basis:storeBasis(ctx,result.basis),expiresAt:slot.expiresAt,
      scope:"semantic_top_document",truncated:!!result.truncated,nextOffset:result.truncated?result.nextOffset:null};
  }finally{if(!retained)await releaseDebugger(token);}
}
async function resolveAX(ctx,token) {
  const {cmd}=ctx;
  if(!cmd.ref && cmd.role===undefined && cmd.name===undefined)return null;
  checkSite(ctx.id,ctx.url,true,"snapshot");
  if(cmd.ref) {
    const s=snapshotSlots.get(ctx.id),item=s?.refs.get(cmd.ref);
    if(!item || s.epoch!==ctx.epoch || s.documentId!==ctx.documentId || s.leaseId!==cmd.leaseId ||
       s.expiresAt<=Date.now() || s.token.generation!==token.generation)throw new Error("STALE_REFERENCE: 请重新获取控件快照");
    await confirmAX(ctx,token,item);return item;
  }
  const result=await scopedAX(ctx,token,{...cmd,visibleOnly:true,depth:32,limit:96,offset:0});
  if(result.truncated)throw new Error("SCOPE_TOO_LARGE: 请缩小根节点后再做唯一定位");
  if(result.entries.length!==1)throw new Error(result.entries.length?"AMBIGUOUS_TARGET":"ELEMENT_NOT_FOUND");
  return result.entries[0];
}
async function confirmAX(ctx,token,item) {
  const root=(await ctx.send(token,"DOM.getDocument",{depth:0,pierce:false})).root;
  const current=await axNode(ctx,token,root.nodeId,item.selector);
  if(!current || current.backend!==item.backend || current.name!==item.name || current.role!==item.role)
    throw new Error("STALE_REFERENCE: 控件已替换或语义发生变化");
}
