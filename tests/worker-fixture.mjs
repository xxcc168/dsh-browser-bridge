import {readFileSync} from "node:fs";
import vm from "node:vm";
import {webcrypto} from "node:crypto";

// Use only the worker's public message and control interfaces. The fixture implements Chrome's API boundary.
export async function worker(local,session,debuggerOverrides={}){
  const events={},on=name=>({addListener:fn=>(events[name]??=[]).push(fn)});
  const settings={},messages=[],tab={id:5,windowId:7,url:"https://test.example/app?id=1",title:"Private title"};
  const store=()=>{const data={};return {get:async d=>({...d,...data}),set:async d=>Object.assign(data,d)};};
  class Socket {static OPEN=1;static CONNECTING=0;constructor(){this.readyState=1;}send(s){messages.push(JSON.parse(s));}}
  const chrome={runtime:{id:"fixture",getURL:p=>"chrome-extension://fixture/"+p,getManifest:()=>({name:"fixture",version:"1"}),onMessage:on("ui")},
    storage:{local:local || store(),session:session || store()},permissions:{contains:async()=>true},
    tabs:{get:async()=>({...tab}),query:async()=>[{...tab}],onUpdated:on("update"),onActivated:on("activate"),onMoved:on("reorder"),onAttached:on("move"),onRemoved:on("remove")},
    scripting:{executeScript:async()=>[{frameId:0,documentId:"document-A",result:{url:tab.url}}]},
    action:{setBadgeText:async()=>{},setBadgeBackgroundColor:async()=>{},setTitle:async()=>{}},
    alarms:{create(){},onAlarm:on("alarm")},debugger:{onDetach:on("detach"),onEvent:on("debug"),attach:async()=>{},detach:async()=>{},sendCommand:async()=>({}),...debuggerOverrides}};
  const ctx=vm.createContext({chrome,WebSocket:Socket,crypto:webcrypto,console,URL,atob,btoa,setTimeout:(fn,ms)=>setTimeout(fn,ms).unref(),clearTimeout,setInterval:()=>0,clearInterval(){},TextEncoder,TextDecoder,structuredClone});
  ctx.importScripts=(...names)=>names.forEach(f=>vm.runInContext(readFileSync(new URL("../extension/"+f,import.meta.url),"utf8"),ctx,{filename:f}));
  ctx.importScripts("background.js");await new Promise(r=>setImmediate(r));
  const popup=(msg,source="popup.html")=>new Promise(resolve=>{
    const sender={id:"fixture",url:chrome.runtime.getURL(source),...(source!=="popup.html"?{tab,frameId:0}:{})};
    if(!events.ui[0](msg,sender,resolve))resolve(null);
  });
  const lease={id:"lease-1",tabId:tab.id,owner:"owner-test",state:"active",expiresAt:Date.now()+240000};
  const control=async(action="grant",l=lease)=>{await ctx.handleControl(new Socket(),{id:"rpc",lease:l,action,instanceId:"test"});return messages.findLast(x=>x.id==="rpc");};
  const command=(action,params={})=>ctx.runCommand({tabId:tab.id,action,leaseId:lease.id,owner:lease.owner,...params});
  const policy=(mode,allow=[],scope="site")=>popup({type:"dsb-set-site",tabId:tab.id,origin:new URL(tab.url).origin,mode,allow,scope});
  return {events,tab,chrome,command,policy,control,popup,lease,settings,ctx};
}
