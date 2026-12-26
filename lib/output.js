import {createHash} from "node:crypto";

// Project successful replies only after transport, capability and ownership checks have finished.
// Keep the original data for library consumers. HTTP, lease renewal and error payloads stay unchanged.
function wantsFull(full){
  return full ?? (process.env.DSH_BRIDGE_FULL_STATUS==="1");
}

export function statusOutput(data,full) {
  if(wantsFull(full) || !data.taskWindowAvailable || !data.versionsMatch)
    return {content:JSON.stringify(data),data};
  // The negotiated set is the only list that signals what all three peers can actually use.
  const {capabilities,extension,instanceId,lastHeartbeatAt,expectedExtensionVersion,...brief}=data;
  brief.extension={version:extension.version,protocolVersion:extension.protocolVersion};
  return {content:JSON.stringify(brief),data};
}

// Only a verified, matching claim has an ordinary summary. Keep failure and recovery diagnostics intact.
export function sessionOutput(data,full){
  if(wantsFull(full) || !data.verified || data.state!=="active" || !data.versions?.bridgeMatches ||
     data.versions.extensionMatches===false || data.pageBlocked)
    return {content:JSON.stringify(data),data};
  const {instanceId,capabilityScope,...brief}=data;
  if(data.tab && data.tab.generation===data.tabGeneration){
    brief.tab={...data.tab};
    delete brief.tab.generation;
  }
  if(data.controlGeneration===data.sessionId)delete brief.controlGeneration;
  if(data.site?.features){
    const {features,...site}=data.site;
    // Missing grants are already represented by allow. Keep explicit reasons for unusable grants.
    site.available=Object.keys(features).filter(k=>features[k].allowed && features[k].available);
    site.unavailable=Object.fromEntries(Object.entries(features)
      .filter(([k,v])=>!site.available.includes(k) && (v.allowed || site.allow?.includes(k)))
      .map(([k,v])=>[k,v.reason || "UNKNOWN"]));
    if(site.debugger){
      site.debugger={...site.debugger};
      delete site.debugger.generation;
    }
    brief.site=site;
  }
  return {content:JSON.stringify(brief),data};
}

// Column order is explicit and row order is stable. Only the bridge's scalar DOM items can be
// packed. A missing optional field uses null, distinct from false, 0 and the empty string.
function compactExtract(data){
  const items=data?.items;
  if(!Array.isArray(items) || items.length<2 || data.table!==undefined)return data;
  const keys=new Set();
  for(const item of items){
    if(!item || typeof item!=="object" || Array.isArray(item))return data;
    for(const [key,value] of Object.entries(item)){
      if(!["string","number","boolean"].includes(typeof value))return data;
      keys.add(key);
    }
  }
  const constant=[...keys].filter(k=>items.every(row=>Object.hasOwn(row,k) && row[k]===items[0][k]));
  const common=Object.fromEntries(constant.map(k=>[k,items[0][k]]));
  const columns=[...keys].filter(k=>!Object.hasOwn(common,k));
  const rows=items.map(item=>columns.map(k=>Object.hasOwn(item,k)?item[k]:null));
  const table={common,columns,rows};
  // Preserve the original form when packing would inflate a short or irregular page.
  if(JSON.stringify(table).length>=JSON.stringify(items).length)return data;
  const {items:original,...metadata}=data;
  return {...metadata,table};
}

// A batch may already contain a deliberate OUTPUT_BUDGET omission. Do not fetch those
// results again or change the outcome of an earlier write just to format a later read.
export function tableOutput(data,action){
  const view=action==="batch" && Array.isArray(data.steps)
    ? {...data,steps:data.steps.map(step=>step.ok && step.action==="extract" && !step.result?.omitted
        ? {...step,result:compactExtract(step.result)}:step)}
    : compactExtract(data);
  return {content:JSON.stringify(view),data};
}

// A cursor is a comparison hint, never a handle to read old data. Keep no page text in the
// adapter. Re-check the exact prefix after a fresh authorized read, including for stateless CLI calls.
function readStamp(scope,text){
  const digest=createHash("sha256").update(JSON.stringify([scope,text])).digest("base64url");
  return "r1."+text.length+"."+digest;
}

export function readOutput(data,args,lease){
  const {title,url,documentId,offset,totalChars,truncated,nextOffset}=data;
  const header={title,url,documentId,offset,totalChars,truncated,nextOffset};
  let text=data.text;
  if(args.delta || args.cursor!==undefined){
    // A partial slice says nothing about the unseen prefix or tail. Never suppress such a result.
    if(!documentId || !lease?.sessionId || offset!==0 || truncated!==false || nextOffset!==null ||
       typeof text!=="string" || text.length!==totalChars){
      header.change="partial";header.cursor=null;
    }else{
      const scope=[lease.owner,lease.sessionId,lease.tabGeneration,args.tabId,args.frameId??0,documentId,
        url,title,args.selector??null,args.maxText??8000];
      header.cursor=readStamp(scope,text);
      if(args.cursor===undefined)header.change="snapshot";
      else if(args.cursor===header.cursor){
        header.change="unchanged";text="";
      }else{
        const prior=Number(args.cursor.split(".")[1]);
        if(prior<text.length && readStamp(scope,text.slice(0,prior))===args.cursor){
          header.change="appended";text=text.slice(prior);
        }else header.change="replaced";
      }
    }
  }
  return {content:JSON.stringify(header)+"\n"+text,data};
}
