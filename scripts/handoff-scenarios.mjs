import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {randomUUID} from "node:crypto";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";
import {readFileSync} from "node:fs";
import {apply} from "../lib/index.js";
import {manifest} from "../lib/runtime.js";

const run=promisify(execFile);
// Exercise the installed DSH adapter and a fresh CLI process per call against the same isolated service.
export async function verifyHandoff({base,workerEval,popup,until,temporary}) {
  const original=await workerEval("chrome.tabs.create({url:'"+base+"/test?existing',active:true}).then(t=>t.id)");
  await until(()=>workerEval("chrome.tabs.get("+original+").then(t=>t.status==='complete')"),"existing tab");
  await popup(({grant})=>grant(original,"standard",["temporary","snapshot","input","capture","viewport","observe"]));
  const registered=new Map(),dispose=[],agent={},agentId="fixture-"+randomUUID();
  const saved={...process.env};
  const env={...saved,DSH_BRIDGE_URL:base,DSH_BRIDGE_TOKEN:"",DSH_BRIDGE_AUTOSTART:"false",DSH_AGENT_ID:agentId,
    DSH_BRIDGE_ARTIFACT_DIR:temporary};
  const connected=async(id)=>workerEval("chrome.tabs.get("+id+").then(()=>true,()=>false)");
  try {
    Object.assign(process.env,env);
    apply({tools:{register:t=>registered.set(t.name,t)},on:(_name,fn)=>dispose.push(fn)},
      {port:Number(new URL(base).port),autoStart:false,requestTimeoutMs:45000});
    assert.equal(registered.size,manifest.tools.length);
    const dsh=async(name,args={})=>JSON.parse((await registered.get("browser_"+name).execute(args,{agent})).content);
    const cli=async(name,args={})=>{
      const file=fileURLToPath(new URL("../examples/cli.mjs",import.meta.url));
      const {stdout}=await run(process.execPath,[file,"call",name,JSON.stringify({...args,agentId})],{env,windowsHide:true,timeout:50000});
      return JSON.parse(stdout);
    };
    const opened=[];
    const create=async(label,temporary=true)=>{
      const tab=await dsh("open",{url:base+"/test?handoff="+label,active:false,temporary});
      opened.push(tab.id);await dsh("wait",{tabId:tab.id,selector:"#box",timeout:5000});return tab;
    };
    const status=await dsh("status");assert.ok(status.negotiatedCapabilities.includes("handoff-v1"));
    await dsh("ensure_session",{tabId:original});
    const safe=await create("clean"),normal=await create("ordinary",false),active=await create("activated"),
      keep=await create("delivered"),protectedId=await create("keep-list"),draft=await create("edited"),nested=await create("nested");
    const safeState=await dsh("session_status",{tabId:safe.id});
    assert.ok(safeState.page?.documentVerified,JSON.stringify(safeState.page));
    await workerEval("chrome.tabs.update("+active.id+",{active:true}).then(()=>chrome.tabs.update("+original+",{active:true})).then(()=>true)");
    await dsh("type",{tabId:draft.id,selector:"#box",text:"keep this draft"});
    // A child document may hold an unsaved form even if the top-level document looks pristine.
    await workerEval("chrome.scripting.executeScript({target:{tabId:"+nested.id+"},func:()=>{const frame=document.createElement('iframe');frame.srcdoc='<textarea>draft</textarea>';document.body.append(frame);return true;}}).then(()=>true)");
    await dsh("session",{action:"keep",tabId:keep.id,sessionId:keep.control.sessionId});
    const requestId="end-"+randomUUID();
    const finish={action:"finish",closeTemporary:true,keepTabIds:[protectedId.id],requestId};
    const result=await dsh("session",finish);
    assert.equal(result.closed,1,JSON.stringify(result));assert.equal(await connected(safe.id),false);
    for(const id of [original,normal.id,active.id,keep.id,protectedId.id,draft.id,nested.id])assert.ok(await connected(id));
    assert.equal(result.pages.find(p=>p.tabId===keep.id).reason,"delivered");
    assert.equal(result.pages.find(p=>p.tabId===draft.id).reason,"user_or_form_activity");
    const later=await create("after-finish");
    assert.deepEqual(await dsh("session",finish),result);
    assert.equal(await connected(later.id),true);
    const final=await dsh("session",{action:"finish"});assert.equal(final.closed,0);
    console.log("PASS real handoff: DSH clean temporary only, retained user, adopted, draft, nested and delivery tabs; replay fenced");

    await until(async()=>!(await dsh("session_status",{tabId:later.id})).currentOwner,"DSH release");
    const lease=await cli("ensure_session",{tabId:later.id});
    assert.equal(lease.canRead,true);
    const snapshot=await cli("snapshot",{tabId:later.id,root:"#btn"});
    assert.equal(snapshot.nodes[0].role,"button");
    const screenshot=await cli("screenshot",{tabId:later.id,mode:"clip",x:0,y:0,width:96,height:60});
    assert.equal(readFileSync(screenshot.imagePath).subarray(0,8).toString("hex"),"89504e470d0a1a0a");
    assert.equal(screenshot.width,96);
    const done=await cli("session",{action:"finish",closeTemporary:true});
    assert.equal(done.closed,0);assert.equal(await connected(later.id),true);
    console.log("PASS real handoff: CLI stable identity across invocations, actual PNG and no inherited temporary ownership");
    for(const id of [original,...opened])if(await connected(id))await workerEval("chrome.tabs.remove("+id+").then(()=>true)");
  }finally{
    for(const fn of dispose)await fn();
    for(const key of Object.keys(env))if(!(key in saved))delete process.env[key];
    Object.assign(process.env,saved);
  }
}
