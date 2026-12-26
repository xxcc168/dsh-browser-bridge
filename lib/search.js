import {setTimeout as pause} from "node:timers/promises";
import {codedError as failure} from "../bridge/errors.cjs";

// Keep the supported engines and all read-only recovery in the shared adapter. No verification page is operated.
const engines={
  bing:{url:"https://www.bing.com/search?q=",title:"li.b_algo h2 a",snippet:"li.b_algo p",hosts:["bing.com"],path:"/search",keys:["q"]},
  baidu:{url:"https://www.baidu.com/s?wd=",title:"#content_left h3 a",hosts:["baidu.com"],path:"/s",keys:["wd","word"]},
  google:{url:"https://www.google.com/search?q=",title:"div#search a h3",pool:"div#search a",hosts:["google.com","google.com.hk"],path:"/search",keys:["q"]},
};
const hostIs=(host,suffix)=>host===suffix || host.endsWith("."+suffix);
function verificationLocation(tab){
  // Do not match the keyword in a results URL or a search result's title/snippet.
  const title=(tab.title || "").trim();
  if(/^(?:(?:百度|谷歌|必应|Google|Bing)\s*[-·|]?\s*)?(?:安全验证|访问验证|人机验证|请完成安全验证|验证您是人类|Verify you are human|Security check|Just a moment)[.。…! ]*$/i.test(title))return true;
  let url;try{url=new URL(tab.url);}catch{return false;}
  const {hostname:host,pathname:path}=url;
  if(engines.google.hosts.some(h=>hostIs(host,h)) && /^\/sorry(?:\/|$)/i.test(path))return true;
  if(host==="bioc-static.cdn.bcebos.com" || host==="verify.baidu.com")return true;
  return (hostIs(host,"baidu.com") || hostIs(host,"bing.com")) &&
    /^\/(?:static\/)?(?:captcha|vcode|verify|challenge|sorry)(?:[./]|$)/i.test(path);
}
function matchesQuery(spec,query,url){
  const parsed=new URL(url);
  return parsed.protocol==="https:" && spec.hosts.some(h=>hostIs(parsed.hostname,h)) &&
    parsed.pathname===spec.path && spec.keys.some(key=>parsed.searchParams.get(key)===query);
}
function readResults(spec,titles,snippets,pool,limit){
  const results=[];
  for(const [i,t] of titles.entries()){
    const title=t.text?.trim();
    if(!title)continue;
    let url=t.href || pool.find(p=>p.text?.trim()===title)?.href;
    try{
      const u=new URL(url);
      if(!["http:","https:"].includes(u.protocol))continue;
      const raw=u.searchParams.get("u");
      if(spec===engines.bing && hostIs(u.hostname,"bing.com") && u.pathname.startsWith("/ck/a") && raw?.startsWith("a1")){
        const decoded=Buffer.from(raw.slice(2),"base64url").toString("utf8");
        if(/^https?:\/\//i.test(decoded))url=decoded;
      }
    }catch{continue;}
    results.push({title:title.slice(0,200),url,snippet:(snippets[i]?.text || "").slice(0,300)});
    if(results.length===limit)break;
  }
  return results;
}

export async function searchBrowser(client,args,context){
  const engine=args.engine || "bing",spec=engines[engine],resume=args.resumeTabId!==undefined;
  if(!Object.hasOwn(engines,engine))throw failure("INVALID_ENGINE","未知搜索引擎");
  const base={...context,requestId:undefined,sessionId:undefined};
  // Never include open, navigation, verification or closing in the document-read loop.
  const opened=resume?null:await client.request("POST","/api/tabs",{url:spec.url+encodeURIComponent(args.query),active:false},base);
  const tabId=resume?args.resumeTabId:opened.id,key=context.owner+":"+tabId,path="/api/tabs/"+tabId;
  let sessionId=opened?.control?.sessionId,lease;
  const probe=context.searchProbe!==false;
  const verify=()=>failure("SEARCH_VERIFICATION_REQUIRED","请在保留的标签 "+tabId+" 中手动完成访问验证，再用原关键词、引擎和 resumeTabId 续读");
  const deadline=Math.min(context.deadline ?? Infinity,Date.now()+15000);
  const inspect=async()=>{
    // 'status' never acquires a lease. Check both ownership and native dialogs before touching a new document.
    const s=await client.sessionState("status",tabId,{...base,sessionId});
    if(!s.canRead)throw failure(s.reason || "CONTROL_REVOKED","搜索标签的控制权已变化");
    if(s.dialog?.active)throw failure(s.dialog.known?"NATIVE_DIALOG_OPEN":"DIALOG_UNOBSERVED","搜索页有原生弹窗，请人工核验");
    if(!s.sessionId || (sessionId && s.sessionId!==sessionId))throw failure("SESSION_EXPIRED","搜索会话已变化");
    if(!s.tab)throw failure("TAB_NOT_FOUND","原搜索标签已关闭");
    if(verificationLocation(s.tab))throw verify();
    return s;
  };
  const state=async()=>{
    // Initial navigation can outlast the observer's harmless probe. Wait for its late receipt;
    // an actual modal, a stop or a replaced lease still fails immediately on every status check.
    for(;;){
      if(context.signal?.aborted)throw failure("CANCELLED","搜索已取消");
      const s=await inspect();
      if(!s.pageBlocked)return s;
      if(Date.now()>=deadline)throw failure("PAGE_SCRIPT_BLOCKED","页面脚本仍未响应，请核验原标签");
      await pause(Math.min(150,deadline-Date.now()));
    }
  };
  try{
    const control=resume?await state():opened.control;
    sessionId=control.sessionId;
    lease=client.claims.get(key);
    if(!lease || lease.sessionId!==sessionId){
      lease={ownerName:context.ownerName,owner:context.owner,sessionId,tabId,activity:Date.now(),running:0};
      client.claims.set(key,lease);
    }
    lease.running=(lease.running || 0)+1;
    const read=(method,route,body)=>client.request(method,path+route,body,{...base,sessionId});
    let changes=0;
    for(;;){
      if(context.signal?.aborted)throw failure("CANCELLED","搜索已取消");
      const {tab}=await state();
      if(Date.now()>=deadline)throw failure("SEARCH_NAVIGATION_TIMEOUT","搜索页未稳定，请核验保留的标签");
      if(!/^https?:\/\//i.test(tab.url)){
        await pause(Math.min(150,deadline-Date.now()));continue;
      }
      if(resume && !matchesQuery(spec,args.query,tab.url))
        throw failure("SEARCH_CONTEXT_CHANGED","标签页不是该引擎及关键词的结果页，未重新搜索");
      try{
        // Bind every fragment to one document. If it changes midway, discard all earlier fragments.
        let documentId;
        try{
          const ready=await read("POST","/wait",{selector:spec.title,expectedUrl:tab.url,...(probe?{searchProbe:true}:{}),
            timeout:Math.max(1,deadline-Date.now())});
          documentId=ready.documentId;
        }catch(err){
          if(err.code!=="WAIT_TIMEOUT")throw err;
          const now=await state();
          if(now.tab.url!==tab.url || now.tab.generation!==tab.generation)throw failure("STALE_DOCUMENT","等待期间页面已更换");
          if(now.tab.status==="loading")throw failure("SEARCH_NAVIGATION_TIMEOUT","搜索页仍在加载，请核验原标签");
          throw failure("SEARCH_EMPTY","未解析到搜索结果，请核验原标签");
        }
        const extract=async selector=>{
          if(!selector)return [];
          const heading=probe && selector===spec.title && !!spec.pool;
          const query=new URLSearchParams({selector,max:"16000",limit:"20",expectedUrl:tab.url,
            ...(heading?{searchProbe:"heading"}:{}),...(documentId?{documentId}:{})});
          const part=await read("GET","/extract?"+query);
          if(documentId && part.documentId!==documentId)throw failure("STALE_DOCUMENT","搜索结果已换页");
          documentId=part.documentId;
          return part.items;
        };
        // Legacy extensions rely on exact text matching. New peers resolve the anchor in the same DOM read.
        const titles=await extract(spec.title),snippets=await extract(spec.snippet),pool=probe?[]:await extract(spec.pool);
        const current=await state();
        if(current.tab.url!==tab.url || current.tab.generation!==tab.generation)throw failure("STALE_DOCUMENT","读取期间搜索页已切换");
        const results=readResults(spec,titles,snippets,pool,args.maxResults ?? 8);
        if(!results.length)throw failure("SEARCH_EMPTY","未解析到有效的搜索结果链接，请核验原标签");
        // Only a successful, newly opened search may be closed, once. Report a missed cleanup without
        // repeating DELETE or claiming that an unacknowledged close succeeded.
        const data={results};
        if(resume || current.canWrite===false){
          Object.assign(data,{tabId,preserved:true,...(resume?{resumed:true}:{})});
        }else{
          const guard={expectedUrl:tab.url,...(probe?{expectedGeneration:tab.generation}:{})};
          const closed=await client.request("DELETE",path,guard,{...base,sessionId,deadline:Math.min(context.deadline ?? Infinity,Date.now()+3000)})
            .catch(err=>({reason:err.code || "CLOSE_UNCONFIRMED"}));
          if(closed?.closed===tabId){
            if(client.claims.get(key)===lease)client.claims.delete(key);
          }else Object.assign(data,{tabId,cleanup:closed?.reason || "CLOSE_UNCONFIRMED"});
        }
        return {content:JSON.stringify(data),data};
      }catch(err){
        if(err.code==="SEARCH_VERIFICATION_REQUIRED")throw verify();
        if(!["STALE_DOCUMENT","STALE_PAGE","FRAME_UNAVAILABLE","ACTION_UNCONFIRMED"].includes(err.code))throw err;
        // A lost read receipt is not evidence of navigation. Retry that case only when the tab actually changed.
        const next=await state();
        if(err.code==="ACTION_UNCONFIRMED" && next.tab.generation===tab.generation && next.tab.url===tab.url)throw err;
        if(++changes>3 || Date.now()>=deadline)throw failure("SEARCH_NAVIGATION_TIMEOUT","搜索页面连续切换，请在原标签核验");
        await pause(Math.min(120,deadline-Date.now()));
      }
    }
  }catch(err){
    // Never include challenge text, a redirect URL, tokens or the user's query in error details.
    const needsUser=err.code==="SEARCH_VERIFICATION_REQUIRED";
    err.details={tabId,engine,preserved:err.code!=="TAB_NOT_FOUND",...(needsUser?{requiresUserAction:true,
      recovery:{action:"manual_verification",resumeTabId:tabId,automaticRetryAllowed:false}}:{})};
    throw err;
  }finally{
    if(lease){lease.running--;lease.activity=Date.now();}
  }
}
