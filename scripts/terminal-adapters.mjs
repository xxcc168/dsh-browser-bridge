import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {randomUUID} from "node:crypto";
import {dirname,join} from "node:path";
import {readFileSync} from "node:fs";
import {promisify} from "node:util";
import {apply} from "../lib/index.js";
import {manifest} from "../lib/runtime.js";

const exec=promisify(execFile);
// Exercise the actual public API. An isolated fixture never reuses an ambient bridge URL or task.
export async function verifyTerminalAdapters({base,origin,root,env,until,popup,temporary,workerEval}){
  for(const url of [base,origin]){
    assert.equal(new URL(url).hostname,"127.0.0.1");
    assert.ok(new URL(url).port && new URL(url).port!=="8765");
  }
  const registry=new Map(),dispose=[],agent={};
  const saved={DSH_BRIDGE_URL:process.env.DSH_BRIDGE_URL,DSH_BRIDGE_TOKEN:process.env.DSH_BRIDGE_TOKEN};
  try{
    // BridgeClient resolves both values synchronously when the DSH host registers the tools.
    process.env.DSH_BRIDGE_URL=base;process.env.DSH_BRIDGE_TOKEN="";
    apply({tools:{register:t=>registry.set(t.name,t)},on:(name,fn)=>{if(name==="dispose")dispose.push(fn);}},
      {autoStart:false,port:Number(new URL(base).port),requestTimeoutMs:15000,bridgeDir:""});
  }finally{
    for(const [k,v] of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v;
  }
  const dsh=async(tool,args={})=>JSON.parse((await registry.get("browser_"+tool).execute(args,{agent})).content);
  // Both adapters must write a requested PNG into the disposable output directory only.
  const directory=join(temporary,"adapter-images");
  const cliEnv={...env,DSH_AGENT_ID:randomUUID(),DSH_BRIDGE_ARTIFACT_DIR:directory};
  const cli=async(tool,args={})=>{
    const {stdout}=await exec(process.execPath,[join(root,"examples","cli.mjs"),"call",tool,JSON.stringify(args)],
      {env:cliEnv,cwd:root,windowsHide:true,timeout:20000});
    return JSON.parse(stdout);
  };
  const originalDirectory=process.env.DSH_BRIDGE_ARTIFACT_DIR;
  try{
    process.env.DSH_BRIDGE_ARTIFACT_DIR=directory;
    assert.equal(registry.size,35);
    for(const [name,call] of [["DSH",dsh],["CLI",cli]]){
      const status=await call("status");
      // Exercise both diagnostic formats before attempting an isolated terminal operation.
      assert.equal(status.adapterVersion,manifest.version);assert.equal(status.versionsMatch,true);
      assert.equal(status.capabilities,undefined);
      const full=await call("status",{full:true});
      assert.ok(full.capabilities.length && full.extension.capabilities.length);
      assert.deepEqual(status.negotiatedCapabilities,full.negotiatedCapabilities);
      for(const flag of ["terminal-v1","terminal-prefill-v1","terminal-quick-v1","terminal-screen-guard-v1"])
        assert.ok(status.negotiatedCapabilities.includes(flag));
      const {id:tabId}=await call("open",{url:origin+"/luna/?login_to=PRIVATE_HOST&login_account=PRIVATE_ACCOUNT",active:true});
      try{
        const step=(operation,args={})=>call("terminal",{operation,tabId,...args});
        await call("wait",{tabId,selector:"iframe",state:"visible",timeout:5000});
        const inspect=await until(async()=>{const s=await step("inspect");return s.terminals.length===1&&s;},name+" inspect");
        assert.equal(inspect.kind,"jumpserver-luna");assert.equal(inspect.contentRead,false);
        const {frameId,documentId}=inspect.terminals[0];
        const bind=await step("bind",{frameId,documentId,topDocumentId:inspect.documentId});
        const state=await step("status",{bindingId:bind.bindingId});
        assert.equal(state.valid,true);assert.equal(state.identityConfirmed,true);
        assert.doesNotMatch(JSON.stringify([inspect,bind,state]),/PRIVATE|login_to|login_account|token=/);
        await assert.rejects(step("read",{bindingId:bind.bindingId}),/SITE_PERMISSION_REQUIRED/);
        await popup(({grant})=>grant(tabId,"standard",["terminalRead","terminalVision","capture"],"lease"));
        await call("activate",{tabId});
        const {bindingId}=await step("bind",{frameId,documentId,topDocumentId:inspect.documentId});
        assert.equal((await step("read",{bindingId})).state,"unavailable");
        const image=await step("vision",{bindingId,includeImage:true,recognize:false,region:{x:1,y:1,width:120,height:60}});
        assert.equal(dirname(image.imagePath),directory);
        const bytes=readFileSync(image.imagePath);
        assert.equal(bytes.subarray(0,8).toString("hex"),"89504e470d0a1a0a");
        assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)],[120,60]);
        assert.doesNotMatch(JSON.stringify(image),/iVBOR|data:image|PRIVATE/);
        await assert.rejects(step("prepare",{bindingId,intent:"text",text:"no grant"}),/SITE_PERMISSION_REQUIRED/);
        // Negotiated support in both the DSH host and CLI cannot replace a grant made in the popup.
        await assert.rejects(step("prefill",{bindingId,text:"no grant"}),/SITE_PERMISSION_REQUIRED/);
        await assert.rejects(step("prefill",{bindingId,text:"no grant",waitForApprovalMs:9000}),/SITE_PERMISSION_REQUIRED/);
        // Only the disposable same-origin terminal receives input. The DSH and CLI calls must each
        // complete after one native approval, with no follow-up send from this harness.
        const fixture=fn=>workerEval(`chrome.scripting.executeScript({target:{tabId:${tabId}},func:${fn.toString()}}).then(([r])=>r.result)`);
        await popup(({grant})=>grant(tabId,"standard",["terminalRead","terminalInput","terminalPrefill","capture","terminalVision"],"lease"));
        await call("activate",{tabId});
        await fixture(()=>{
          const frame=document.querySelector("iframe").contentDocument,input=frame.querySelector("textarea");
          window.delivered=window.entered=0;
          input.oninput=e=>{
            if(!e.isTrusted)return;
            const pen=frame.querySelector("canvas").getContext("2d");
            pen.fillStyle="white";pen.font="22px monospace";pen.fillText(input.value,24,40);input.value="";
            window.delivered++;
          };
          input.onkeydown=e=>{if(e.isTrusted && e.key==="Enter"){e.preventDefault();window.entered++;}};
          input.focus();
        });
        const bound=await step("bind",{frameId,documentId,topDocumentId:inspect.documentId});
        assert.equal(bound.focused,true);
        const text="echo LOCAL_ADAPTER",counts=()=>fixture(()=>[window.delivered,window.entered]);
        const task=step("prefill",{bindingId:bound.bindingId,text,waitForApprovalMs:9000});
        let clicked;
        const review=popup(async({clickElement,evaluate})=>{
          await until(()=>evaluate('!$("terminal-panel").hidden'),"quick adapter confirmation");
          assert.equal(await evaluate('$("terminal-content").textContent'),text);
          assert.match(await evaluate('$("terminal-guard").textContent'),/本机画面比对/);
          assert.deepEqual(await counts(),[1,0]);
          clicked=performance.now();await clickElement('$("terminal-accept")');
        },{native:true});
        const [result]=await Promise.all([task,review]);
        const elapsed=Math.round(performance.now()-clicked);
        assert.deepEqual(await counts(),[1,1]);assert.equal(result.quick,true);
        assert.equal(result.screenGuard,"local");assert.equal(result.submitted,true);
        assert.equal(result.automaticRetryAllowed,false);assert.equal(result.execution,"unknown");
        assert.doesNotMatch(JSON.stringify(result),/LOCAL_ADAPTER|data:image|reviewKey|approvalId/);
        console.log("PASS H6 · "+name+" guarded quick approval received 1 text and 1 Enter, confirmation to receipt "+elapsed+" ms");
      }finally{await call("close",{tabId});}
      console.log("PASS G8 · "+name+" "+manifest.version+", both status formats, inspect, bind, input and prefill denied without grants, PNG verified and close");
    }
  }finally{
    if(originalDirectory===undefined)delete process.env.DSH_BRIDGE_ARTIFACT_DIR;
    else process.env.DSH_BRIDGE_ARTIFACT_DIR=originalDirectory;
    for(const close of dispose)await close();
  }
}

// Time the end-to-end call on a warm local connection, excluding human review and browser startup.
export async function sampleLatency(count,probe){
  const samples=[];
  for(let i=0;i<count;i++){
    const before=performance.now();
    await probe();
    samples.push(performance.now()-before);
  }
  samples.sort((a,b)=>a-b);
  const quantile=q=>Number(samples[Math.ceil(q*count)-1].toFixed(1));
  return {n:count,medianMs:quantile(.5),p95Ms:quantile(.95)};
}
