import assert from "node:assert/strict";
import {verifyTerminalAdapters,sampleLatency} from "./terminal-adapters.mjs";
import {verifyPrefill} from "./terminal-prefill.mjs";
import {createServer} from "node:http";
import {writeFileSync,mkdirSync,existsSync,readFileSync} from "node:fs";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

// A visual terminal simulation only. No real account, credential, shell or remote connection.
const parent=`<!doctype html><meta charset="utf-8"><title>PRIVATE_TITLE</title>
<style>body{margin:0;font:16px system-ui;background:#e7eef5}header{padding:12px}iframe{border:0;width:90vw;height:340px;margin:6px 24px;background:white}</style>
<header data-broadcast="off" data-asset-id="PRIVATE_HOST" data-account-id="PRIVATE_ACCOUNT">DSH · 本机终端样本　<input placeholder="普通查询框"></header>
<iframe title="演示会话" src="/koko/connect/?token=PRIVATE_TOKEN"></iframe>`;
const inner=`<!doctype html><meta charset="utf-8"><title>PRIVATE_CHILD</title>
<style>body{margin:8px;font:16px system-ui}.xterm{position:relative}.xterm-screen{width:560px;height:170px;background:#102835}
canvas{position:absolute;top:0;left:0}.xterm-helper-textarea{opacity:0;position:absolute;width:1px;height:1px;pointer-events:none}</style>
<div class="xterm"><div class="xterm-screen"><canvas width="560" height="170"></canvas><canvas width="560" height="170"></canvas></div>
<div class="xterm-viewport"></div><textarea class="xterm-helper-textarea" aria-label="Terminal input"></textarea></div><input type="file" id="local-file"><a download="receipt.txt" href="/receipt?token=PRIVATE_TOKEN">下载本地样本</a>`;
// A same-origin ordinary form is permitted under site policy. A different origin is not.
const forms=`<!doctype html><style>iframe{margin:48px;border:4px solid #abc;width:500px;height:180px}</style>
<iframe src="/child"></iframe><iframe id="foreign"></iframe>
<script>document.querySelector('#foreign').src=location.origin.replace("127.0.0.1","localhost")+"/child"</script>`;
const child=`<!doctype html><input id="field"><button id="save">Save</button><output id="result"></output>
<script>
let n=0,keys=0;
document.querySelector("#field").onkeydown=e=>{if(e.isTrusted && e.key==="ArrowLeft")keys++;};
document.querySelector("#save").onclick=e=>{if(e.isTrusted)document.querySelector("#result").textContent=
 document.querySelector("#field").value+" "+(++n)+" "+keys;};
</script>`;
async function checkForm({call,origin,popup,until}){
  const {id:tabId}=await call("open",{url:origin+"/forms",active:true});
  try{
    await popup(({grant})=>grant(tabId,"standard",["input"]));
    const on=(tool,args={},code)=>call(tool,{tabId,...args},code);
    await on("activate");
    const child=await until(async()=>(await on("frames")).frames.find(f=>f.url===origin+"/child"),"ordinary frame");
    const target={mode:"trusted",frameId:child.frameId,documentId:child.documentId};
    const field={...target,selector:"#field"};
    assert.ok((await on("type",{...field,text:"DSH-2"})).verified);
    await on("key",{...field,key:"ArrowLeft"});
    await on("click",{...target,selector:"#save"});
    await on("wait",{frameId:child.frameId,selector:"#result",contains:"DSH-2 1 1",timeout:2000});
    // Assert against the public browser surface, including a completely different origin on the loopback host.
    const foreign=await until(async()=>(await on("frames")).frames.find(f=>f.url?.startsWith("http://localhost:")),"foreign child");
    await on("type",{...field,text:"BAD",documentId:foreign.documentId,frameId:foreign.frameId},"FRAME_UNSUPPORTED");
    await on("type",{...field,text:"BAD",documentId:"stale"},"STALE_DOCUMENT");
    await on("type",{...field,text:"BAD",documentId:undefined},"FRAME_DOCUMENT_REQUIRED");
    await on("eval",{expression:'document.querySelector("iframe").style.transform="scale(0.8)"'});
    await on("click",{...target,selector:"#save"},"FRAME_GEOMETRY_UNSUPPORTED");
    await on("eval",{expression:'(()=>{document.querySelector("iframe").style.transform="none"; document.body.insertAdjacentHTML("beforeend",\'<div style="position:fixed;inset:0;z-index:9"></div>\');return true})()'});
    await on("click",{...target,selector:"#save"},"TARGET_OCCLUDED");
    const proof=await on("extract",{frameId:child.frameId,selector:"#result"});
    assert.equal(proof.items[0].text,"DSH-2 1 1");
    console.log("PASS G2 · foreign origin, missing/wrong document, transformed and covered frame refused");
    console.log("PASS G2 · same-origin focused text, trusted key and translated pointer with 1 receipt");
  }finally{await call("close",{tabId});}
}
export async function verifyTerminals({base,root,popup,workerEval,until,connection,temporary,heapUsage}){
  const server=createServer((req,res)=>{
    if(req.url.startsWith("/receipt?")){
      res.writeHead(200,{"Content-Disposition":"attachment; filename=receipt.txt","Content-Type":"text/plain"});
      return res.end("local receipt");
    }
    res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"});
    res.end(req.url==="/forms"?forms:req.url==="/child"?child:req.url.startsWith("/luna/")?parent:req.url.startsWith("/koko/connect/")?inner:"");
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const origin="http://127.0.0.1:"+server.address().port,agentId=randomUUID();
  const env={...process.env,DSH_BRIDGE_URL:base,DSH_BRIDGE_AUTOSTART:"false",DSH_BRIDGE_TOKEN:""};
  const client=new Client({name:"dsh-terminal-acceptance",version:"1"});
  const call=async (tool,args={},code)=>{
    const result=await client.callTool({name:"browser_"+tool,arguments:tool==="status"?{}:{agentId,...args}});
    const text=result.content[0].text;let data;
    try{data=JSON.parse(text);}catch{data=text;}
    if(code)assert.ok(result.isError&&data.code===code,"expected "+code+" got "+text.slice(0,180));
    else assert.ok(!result.isError,text.slice(0,300));
    return data;
  };
  let tabId;
  try{
    await client.connect(new StdioClientTransport({command:process.execPath,args:[join(root,"examples","mcp-server.mjs")],env,stderr:"pipe"}));
    await until(async()=>(await call("status")).connected,"isolated terminal browser");
    const metrics={browser:(await connection.send("Browser.getVersion")).product,workerInitialBytes:await heapUsage()};
    assert.equal((await client.listTools()).tools.length,35);
    await verifyPrefill({origin,call,popup,workerEval,until,connection});
    if(process.argv.includes("--prefill-only"))return;
    await verifyTerminalAdapters({base,origin,root,env,until,popup,temporary,workerEval});
    await checkForm({call,origin,popup,until});
    tabId=(await call("open",{url:origin+"/luna/?login_to=PRIVATE_HOST&login_account=PRIVATE_ACCOUNT",active:true})).id;
    const terminal=(operation,params={},code)=>call("terminal",{tabId,operation,...params},code);
    await call("wait",{tabId,selector:"iframe",state:"visible",timeout:5000});
    const inspect=await until(async()=>{const s=await terminal("inspect");return s.terminals.length===1&&s;},"nested terminal");
    assert.equal(inspect.kind,"jumpserver-luna");assert.equal(inspect.terminals[0].component,"koko-xterm");
    assert.equal(inspect.terminals[0].canvasLayers,2);assert.equal(inspect.terminals[0].textRows,false);
    // A terminal must not be treated as an ordinary same-origin form.
    const gate=inspect.terminals[0];
    metrics.inspect=await sampleLatency(20,async()=>assert.equal((await terminal("inspect")).terminals.length,1));
    await call("type",{tabId,frameId:gate.frameId,documentId:gate.documentId,mode:"trusted",
      selector:"textarea",text:"blocked"},"TERMINAL_REVIEW_REQUIRED");
    const frames=await call("frames",{tabId}),status=await call("session_status",{tabId});
    assert.doesNotMatch(JSON.stringify([inspect,frames,status.tab,await call("tabs")]),/PRIVATE|login_to|login_account|token=/);
    const receipt=await call("request_status",{requestId:inspect.requestId});
    assert.equal(receipt.result.retained,false);
    console.log("PASS G1 · same-origin KoKo iframe, xterm canvas, no connection identifiers or cached results");
    // An independent simulated user changes a label without moving the address or replacing the document.
    const fixture=fn=>workerEval(`chrome.scripting.executeScript({target:{tabId:${tabId},frameIds:[0]},func:${fn.toString()}}).then(([r])=>r.result)`);
    const target={frameId:gate.frameId,documentId:gate.documentId,topDocumentId:inspect.documentId};
    const bind=()=>terminal("bind",target);
    // A second visible terminal in the same frame must not silently select the first one.
    await fixture(()=>{const doc=document.querySelector("iframe").contentDocument;
      doc.body.append(doc.querySelector(".xterm").cloneNode(true));});
    assert.equal((await terminal("inspect")).ambiguous,true);
    await terminal("bind",target,"TERMINAL_AMBIGUOUS");
    await fixture(()=>document.querySelector("iframe").contentDocument.querySelectorAll(".xterm")[1].remove());
    const first=await bind(),proof={bindingId:first.bindingId};
    assert.ok(proof.bindingId && first.identityConfirmed);assert.doesNotMatch(JSON.stringify(first),/PRIVATE|login_to/);
    assert.equal((await terminal("status",proof)).valid,true);
    await fixture(()=>{document.querySelector("header").dataset.assetId="CHANGED";});
    await terminal("status",proof,"TERMINAL_TARGET_CHANGED");
    await terminal("bind",target,"TERMINAL_TARGET_CHANGED");
    await fixture(()=>{document.querySelector("header").dataset.assetId="PRIVATE_HOST";});
    await terminal("status",proof,"TERMINAL_BINDING_EXPIRED");
    const second=await bind();
    await fixture(()=>{document.querySelector("header").dataset.broadcast="on";});
    await terminal("status",{bindingId:second.bindingId},"TERMINAL_BROADCAST");
    await fixture(()=>{document.querySelector("header").dataset.broadcast="off";});
    const account=await bind();
    await fixture(()=>{document.querySelector("header").dataset.accountId="OTHER";});
    await terminal("status",{bindingId:account.bindingId},"TERMINAL_TARGET_CHANGED");
    await fixture(()=>{document.querySelector("header").dataset.accountId="PRIVATE_ACCOUNT";});
    const detached=await bind();
    await fixture(()=>{document.querySelector("iframe").contentDocument.querySelector(".xterm").replaceWith(
      document.querySelector("iframe").contentDocument.querySelector(".xterm").cloneNode(true));});
    await terminal("status",{bindingId:detached.bindingId},"TERMINAL_TARGET_CHANGED");
    const stale=await terminal("bind",{...target,documentId:"expired"},"STALE_DOCUMENT");
    assert.equal(stale.state,"failed");assert.equal((await call("session_status",{tabId})).sessionId,status.sessionId);
    const old=await bind();
    await call("session",{action:"release",sessionId:status.sessionId});
    await terminal("status",{bindingId:old.bindingId},"TERMINAL_BINDING_EXPIRED");
    console.log("PASS G3 · account conflict, replaced DOM, expired document and released lease refused");
    console.log("PASS G3 · target binding, same-document host switch, stale token, broadcast stop");
    const ungranted=await bind();
    await terminal("read",{bindingId:ungranted.bindingId},"SITE_PERMISSION_REQUIRED");
    await popup(({grant})=>grant(tabId,"readonly",["terminalRead"]));
    await call("activate",{tabId},"SITE_READ_ONLY");
    const reading=await bind(),access={bindingId:reading.bindingId};
    await terminal("vision",access,"SITE_PERMISSION_REQUIRED");
    const canvas=await terminal("read",access);
    assert.equal(canvas.state,"unavailable");assert.equal(canvas.source,"canvas");assert.equal(canvas.verified,false);
    await fixture(()=>{
      const doc=document.querySelector("iframe").contentDocument;
      doc.querySelector(".xterm-screen").insertAdjacentHTML("beforeend",
        '<div class="xterm-rows" style="color:white"><div>starting</div><div>token=PRIVATE_VALUE</div><div>ready</div></div>');
    });
    // A top-level sign-in overlay hides the child even when the child reports visible rows.
    await fixture(()=>document.body.insertAdjacentHTML("beforeend",'<div id="cover" style="position:fixed;inset:0;background:white;z-index:999"></div>'));
    await terminal("read",access,"TERMINAL_REGION_OBSCURED");
    await fixture(()=>document.querySelector("#cover").remove());
    const baseText=await terminal("read",access);
    assert.equal(baseText.state,"snapshot");assert.match(baseText.text,/starting/);assert.doesNotMatch(JSON.stringify(baseText),/PRIVATE/);
    const once=await terminal("read",{...access,cursor:baseText.cursor});
    assert.equal(once.state,"unchanged");assert.equal(once.text,"");
    await fixture(()=>document.querySelector("iframe").contentDocument.querySelector(".xterm-rows")
      .insertAdjacentHTML("beforeend","<div>new line</div>"));
    const next=await terminal("read",{...access,cursor:once.cursor,expect:"new line"});
    assert.equal(next.text,"new line");assert.equal(next.state,"appended");
    assert.equal(next.markerSeen,true);assert.equal(next.verified,false);
    await terminal("read",{...access,cursor:baseText.cursor},"TERMINAL_CURSOR_EXPIRED");
    metrics.read=await sampleLatency(20,async()=>assert.equal((await terminal("read",access)).redacted,true));
    const saved=await call("request_status",{requestId:next.requestId});
    assert.equal(saved.result.retained,false);assert.doesNotMatch(JSON.stringify(saved),/new line/);
    await fixture(()=>{document.querySelector("iframe").contentDocument.querySelector(".xterm-rows").innerHTML="<div>Password:</div>";});
    const locked=await terminal("read",access);
    assert.equal(locked.state,"sensitive");assert.ok(!locked.text);
    await fixture(()=>{document.querySelector("iframe").contentDocument.querySelector(".xterm-rows").innerHTML="<div>ready</div>";});
    // Generic content endpoints must not bypass the terminal's output protection.
    await call("read",{tabId,frameId:gate.frameId},"TERMINAL_READ_REQUIRED");
    await call("extract",{tabId,frameId:gate.frameId,selector:".xterm-rows"},"TERMINAL_READ_REQUIRED");
    console.log("PASS G4 · read-only consent, canvas unknown, de-identified text, new output cursor, secret prompt");
    const permissions=["terminalRead","terminalInput","files","downloads","capture","terminalVision"];
    await popup(({grant})=>grant(tabId,"standard",permissions));
    // Only a simulated terminal in a disposable profile. Count trusted events, never run text.
    const focus=()=>fixture(()=>document.querySelector("iframe").contentDocument.querySelector("textarea").focus());
    await fixture(()=>{
      const doc=document.querySelector("iframe").contentDocument,box=doc.querySelector("textarea");
      window.audit={text:0,enter:0,keys:[]};
      box.oninput=e=>{
        if(!e.isTrusted)return;
        ++audit.text;
        const line=doc.querySelector(".xterm-rows")?.lastElementChild;
        if(line && !window.suppressEcho)line.textContent+=box.value;
        // Display the synthetic echo in Canvas too, without attaching a terminal backend.
        if(!line){
          const ctx=doc.querySelector("canvas").getContext("2d");
          ctx.clearRect(0,0,560,170);ctx.font="bold 32px monospace";
          ctx.fillStyle="#efffff";ctx.fillText(box.value,24,65);
        }
        box.value="";
      };
      box.onkeydown=e=>{
        if(!e.isTrusted)return;
        e.preventDefault();audit.keys.push(e.key);if(e.key==="Enter")++audit.enter;
      };
    });
    await focus();
    let {bindingId}=await bind();
    const prepare=(intent,extra={},code)=>terminal("prepare",{bindingId,intent,...extra},code);
    const send=(record,code,extra={})=>terminal("send",{bindingId,approvalId:record.approvalId,...extra},code);
    // Only the disposable mock page and its confirmation panel can be exported as acceptance evidence.
    const report=process.env.DSH_TERMINAL_REPORT,shown=new Set();
    if(report)mkdirSync(report,{recursive:true});
    const approve=async(kind,echo,expectedError=false)=>{
      await popup(async({selectTab,clickElement,evaluate,send:cdp})=>{
        await selectTab(tabId);
        await until(()=>evaluate('!$("terminal-panel").hidden'),"terminal review");
        assert.equal(await evaluate('$("terminal-panel").dataset.kind'),kind);
        const forReport=!["text","enter"].includes(kind) || (await evaluate('$("terminal-content").textContent'))==="DSH-CANVAS";
        if(report && forReport && !shown.has(kind) && !expectedError){
          const clip=await evaluate('(()=>{const r=$("terminal-panel").getBoundingClientRect();return {x:0,y:Math.max(0,Math.floor(scrollY+r.y)-8),width:418,height:Math.ceil(r.height)+16,scale:1}})()');
          const snap=await cdp("Page.captureScreenshot",{format:"png",clip,captureBeyondViewport:true});
          writeFileSync(join(report,"popup-"+kind+".png"),Buffer.from(snap.data,"base64"));
          shown.add(kind);
        }
        // A DOM click from a script cannot consent on the user's behalf.
        await evaluate('$("terminal-accept").click()');
        assert.equal(await evaluate('$("terminal-accept").disabled'),true);
        if(echo!==undefined){
          // Manual transcription must not accept a pasted request or a pre-filled answer.
          assert.equal(await evaluate('$("terminal-echo").value'),"");
          assert.equal(await evaluate('$("terminal-echo").dispatchEvent(new Event("paste",{cancelable:true}))'),false);
          assert.equal(await evaluate('$("terminal-echo").dispatchEvent(new Event("drop",{cancelable:true}))'),false);
          await clickElement('$("terminal-echo")');await cdp("Input.insertText",{text:echo});
        }
        await clickElement('$("terminal-consent")');
        await clickElement('$("terminal-accept")');
        if(expectedError)await until(()=>evaluate('$("terminal-feedback").textContent.includes("ECHO_MISMATCH")'),"wrong manual echo rejected");
        else await until(()=>evaluate('$("terminal-feedback").dataset.done==="true"'),"terminal approved",3500);
      });
      await focus();
    };
    // A stale popup must not signal a successful approval after another popup has declined.
    const declined=await prepare("text",{text:"do not type"});
    await popup(async({selectTab,clickElement,evaluate})=>{
      await selectTab(tabId);
      await until(()=>evaluate('!$("terminal-panel").hidden'),"terminal decline");
      await clickElement('$("terminal-decline")');
      await until(()=>evaluate('$("terminal-feedback").textContent.includes("已拒绝")'),"declined");
      const stale=await evaluate(`(async()=>{
        const {site,leaseId}=await chrome.runtime.sendMessage({type:"dsb-get-site",tabId:${tabId}});
        return chrome.runtime.sendMessage({type:"dsb-terminal-approve",origin:site.origin,leaseId,tabId:${tabId},
          confirmed:true,approvalId:${JSON.stringify(declined.approvalId)}});
      })()`);
      assert.equal(stale.ok,false,"an expired approval must not report success");
      assert.match(stale.error,/TERMINAL_APPROVAL_EXPIRED/);
    });
    await focus();await send(declined,"TERMINAL_APPROVAL_EXPIRED");
    assert.deepEqual(await fixture(()=>[audit.text,audit.enter]),[0,0]);
    console.log("PASS G8 · rejection invalidates both existing and stale popup approvals");
    // Reject and forget an approval as soon as its target changes, even if the host switches back later.
    const changedTarget=await prepare("text",{text:"cancel on switch"});
    await fixture(()=>{document.querySelector("header").dataset.accountId="CHANGED";});
    await popup(async({selectTab,clickElement,evaluate})=>{
      await selectTab(tabId);
      await until(()=>evaluate('!$("terminal-panel").hidden'),"changed host review");
      await clickElement('$("terminal-consent")');await clickElement('$("terminal-accept")');
      await until(()=>evaluate('$("terminal-feedback").textContent.includes("TERMINAL_TARGET_CHANGED")'),"changed account refused");
    });
    await fixture(()=>{document.querySelector("header").dataset.accountId="PRIVATE_ACCOUNT";});
    await focus();await send(changedTarget,"TERMINAL_BINDING_EXPIRED");
    ({bindingId}=await bind());
    const revoked=await prepare("text",{text:"cancel on revoke"});
    await approve("text");
    await popup(({grant})=>grant(tabId,"readonly",["terminalRead"]));
    await focus();await send(revoked,"SITE_READ_ONLY");
    await popup(({grant})=>grant(tabId,"standard",permissions));
    await focus();await send(revoked,"TERMINAL_BINDING_EXPIRED");
    assert.deepEqual(await fixture(()=>[audit.text,audit.enter]),[0,0]);
    ({bindingId}=await bind());
    console.log("PASS G8 · multiple terminals, account switch during review, revoked and restored input refused");
    // Use the same popup buttons the operator sees. Re-allowing a task must not restore its old authority.
    const halted=await prepare("text",{text:"cancel on stop"});
    await approve("text");
    const controlButton=`[...document.querySelectorAll("#tab-list .tabid")].find(x=>x.textContent==="#${tabId}")?.closest("li")?.querySelector(":scope > button.control-button")`;
    const control=async label=>popup(async({evaluate,clickElement})=>{
      await until(()=>evaluate(`(${controlButton})?.textContent===${JSON.stringify(label)}`),"popup "+label);
      await clickElement(controlButton);
      await until(()=>evaluate(`(${controlButton})?.textContent!==${JSON.stringify(label)}`),"control transition");
    });
    await control("停止控制");
    await until(async()=>(await call("session_status",{tabId})).reason==="CONTROL_STOPPED","user stop");
    await send(halted,"CONTROL_STOPPED");
    await control("允许旧任务");
    await focus();await send(halted,"TERMINAL_BINDING_EXPIRED");
    assert.deepEqual(await fixture(()=>[audit.text,audit.enter]),[0,0]);
    ({bindingId}=await bind());
    console.log("PASS G8 · user stop blocks approved input, operator re-allow does not restore its ticket");
    const sample="DSH 样本 05";
    const request=await prepare("text",{text:sample});
    await send(request,"TERMINAL_APPROVAL_REQUIRED");
    await approve("text");
    const printed=await send(request);
    assert.equal(printed.echo,"matched");assert.equal(printed.submitted,false);assert.ok(printed.deliveryId);
    await send(request,"TERMINAL_APPROVAL_EXPIRED");
    await send(request,"RESULT_NOT_RETAINED",{requestId:printed.requestId});
    assert.deepEqual(await fixture(()=>[audit.text,audit.enter]),[1,0]);
    await prepare("enter",{deliveryId:"wrong"},"TERMINAL_ECHO_REQUIRED");
    const enter=await prepare("enter",{deliveryId:printed.deliveryId});
    await send(enter,"TERMINAL_APPROVAL_REQUIRED");
    await approve("enter");
    const submitted=await send(enter);
    assert.equal(submitted.execution,"unknown");assert.equal(submitted.submitted,true);
    await send(enter,"TERMINAL_APPROVAL_EXPIRED");
    assert.deepEqual(await fixture(()=>[audit.text,audit.enter]),[1,1]);
    console.log("PASS G5 · two user reviews, exactly one text and one separately approved Enter, no replay");
    // A canvas has no text rows. Only the operator can compare what was displayed.
    await fixture(()=>document.querySelector("iframe").contentDocument.querySelector(".xterm-rows").remove());
    const canvasRequest=await prepare("text",{text:"DSH-CANVAS"});
    await approve("text");
    const manual=await send(canvasRequest);
    assert.equal(manual.echo,"manual_required");
    await prepare("enter",{deliveryId:manual.deliveryId},"TERMINAL_REVIEW_PENDING");
    await approve("echo","WRONG",true);
    assert.equal((await terminal("status",{bindingId})).delivery.echo,"manual_required");
    await approve("echo","DSH-CANVAS");
    assert.deepEqual(await fixture(()=>[audit.text,audit.enter]),[2,1]);
    const separate=await prepare("enter",{deliveryId:manual.deliveryId});
    await approve("enter");await send(separate);
    assert.deepEqual(await fixture(()=>[audit.text,audit.enter]),[2,2]);
    console.log("PASS G5 · canvas manual comparison, mismatch blocked, explicit second review for Enter");
    const moved=await prepare("text",{text:"never dispatched"});
    await approve("text");
    await fixture(()=>document.querySelector("input").focus());
    await send(moved,"TERMINAL_FOCUS_REQUIRED");
    await focus();await send(moved,"TERMINAL_APPROVAL_EXPIRED");
    await call("key",{tabId,key:"Enter"},"TERMINAL_REVIEW_REQUIRED");
    await call("eval",{tabId,expression:"1"},"TERMINAL_REVIEW_REQUIRED");
    assert.deepEqual(await fixture(()=>[audit.text,audit.enter]),[2,2]);
    console.log("PASS G5 · lost focus consumes grant, generic key and script cannot bypass approval");
    // Keys and wheels each have a distinct user-approved request. Enter is never a general shortcut.
    await fixture(()=>{
      const doc=document.querySelector("iframe").contentDocument;
      audit.wheels=[];doc.addEventListener("wheel",e=>{if(e.isTrusted)audit.wheels.push(e.deltaY);});
      doc.addEventListener("keydown",e=>{if(e.isTrusted && e.ctrlKey && e.key==="c")audit.interrupted=true;});
    });
    for(const key of ["Enter","Ctrl+V","F5","Ctrl+Alt+Delete"])
      await prepare("key",{key},"KEY_UNSUPPORTED");
    // A rotated frame has the same outside dimensions, yet translating its center is unsafe.
    await fixture(()=>{document.querySelector("iframe").style.transform="rotate(180deg)";});
    await prepare("wheel",{dy:80},"FRAME_GEOMETRY_UNSUPPORTED");
    await fixture(()=>{document.querySelector("iframe").style.transform="none";});
    const shortcut=await prepare("key",{key:"Ctrl+C"});
    await approve("key");await send(shortcut);
    assert.equal(await fixture(()=>audit.interrupted),true);
    await assert.rejects(prepare("wheel",{dy:9000}),/1200/);
    await prepare("wheel",{dy:0},"INVALID_ARGUMENT");
    const scroll=await prepare("wheel",{dy:80});
    await approve("wheel");await send(scroll);
    await until(()=>fixture(()=>audit.wheels.length===1),"one physical wheel event");
    assert.deepEqual(await fixture(()=>[audit.keys.length,audit.enter,Math.round(audit.wheels[0])]),[3,2,80]);
    console.log("PASS G6 · approved interrupt shortcut and precisely one terminal wheel, forbidden keys rejected");
    // Exercise the real extension file picker with a disposable file, separately from destination receipt.
    const localFile=join(temporary,"sample.txt");
    writeFileSync(localFile,"DSH sample file");
    const file=(phase,params={},code)=>terminal("file",{bindingId,phase,...params},code);
    const selected=await file("request",{expectedNames:["sample.txt"]}),pick={fileId:selected.fileId};
    await file("apply",pick,"FILE_CONFIRMATION_REQUIRED");
    await popup(async({send:cdp,selectTab,evaluate,clickElement})=>{
      await selectTab(tabId);
      await until(()=>evaluate('!$("file-panel").hidden'),"file popup");
      assert.match(await evaluate('$("file-target").textContent'),/终端/);
      const {root}=await cdp("DOM.getDocument",{depth:0});
      const {nodeId}=await cdp("DOM.querySelector",{nodeId:root.nodeId,selector:"#selected-files"});
      await cdp("DOM.setFileInputFiles",{nodeId,files:[localFile]});
      await clickElement('$("confirm-files")');await clickElement('$("approve-files")');
      await until(()=>evaluate('$("file-feedback").textContent.includes("已确认")'),"approved terminal file");
    });
    await focus();
    const placed=await file("apply",pick);
    assert.ok(placed.selected && placed.uploaded==="unknown" && placed.remote==="unknown");
    assert.equal(await fixture(()=>document.querySelector("iframe").contentDocument.querySelector("#local-file").files[0].text()),"DSH sample file");
    await file("apply",pick,"FILE_ALREADY_USED");
    assert.equal((await file("clear",pick)).count,0);
    console.log("PASS G6 · same-document file consent, content match, no duplicate placement or claim of upload");
    const dir=join(temporary,"terminal-download");mkdirSync(dir);
    await connection.send("Browser.setDownloadBehavior",{behavior:"allow",downloadPath:dir,eventsEnabled:true});
    const approvedDownload=await prepare("download");
    await approve("download");
    const savedFile=await send(approvedDownload),downloadId=savedFile.downloadId;
    assert.ok(downloadId);await send(approvedDownload,"TERMINAL_APPROVAL_EXPIRED");
    const download=phase=>terminal("download",{bindingId,phase,downloadId});
    const expectedFile=join(dir,"receipt.txt");
    const page=await until(async()=>{
      const s=await download("status");
      return s.pageState==="completed" && existsSync(expectedFile) && (!process.env.DSH_TEST_DOWNLOAD_RECORDS||s.diskVerified) && s;
    },"bound child download",7000);
    assert.doesNotMatch(JSON.stringify(page),/PRIVATE_TOKEN/);
    if(process.env.DSH_TEST_DOWNLOAD_RECORDS)assert.equal(page.path,expectedFile);
    else assert.equal(page.path,undefined);
    assert.equal(readFileSync(expectedFile,"utf8"),"local receipt");
    await download("stop");
    console.log("PASS G6 · popup-approved same-frame download, one receipt, file bytes, path disclosed="+!!page.path);
    // Read a single bounded region, never the host page or complete desktop.
    await fixture(()=>{
      const screen=document.querySelector("iframe").contentDocument.querySelector(".xterm-screen");
      const ctx=screen.querySelector("canvas").getContext("2d");
      ctx.fillStyle="#fff";ctx.fillRect(0,0,560,170);ctx.font="bold 44px Arial";ctx.fillStyle="#111";
      ctx.fillText("DSH 7429",24,65);ctx.fillText("OUTSIDE",24,150);
    });
    const vision=(extra={},code)=>terminal("vision",{bindingId,region:{x:4,y:4,width:480,height:90},...extra},code);
    await vision({region:{x:0,y:0,width:900,height:280}},"INVALID_TERMINAL_REGION");
    const result=await vision();
    assert.equal(result.source,"terminal-region");assert.equal(result.verified,false);
    assert.equal(result.execution,"unknown");assert.equal(result.dataUrl,undefined);
    if(process.platform==="win32"){
      assert.equal(result.ocr.state,"recognized",JSON.stringify(result));
      assert.match(result.ocr.text.replace(/\s/g,""),/7429/);
      assert.doesNotMatch(result.ocr.text,/OUTSIDE/);
    }
    assert.equal((await call("request_status",{requestId:result.requestId})).result.retained,false);
    metrics.vision=await sampleLatency(10,async()=>assert.equal((await vision({recognize:false})).changed,false));
    metrics.ocr=await sampleLatency(5,async()=>assert.equal((await vision()).ocr.state,result.ocr.state));
    const repeated=await vision({recognize:false});
    assert.equal(repeated.changed,false);
    await fixture(()=>document.querySelector("iframe").contentDocument.querySelector("canvas")
      .getContext("2d").fillRect(300,40,40,24));
    const changed=await vision({recognize:false});
    assert.equal(changed.changed,true);assert.equal(changed.verified,false);
    // Only an explicit image request returns a native MCP image; the metadata never contains a PNG string.
    const imageReply=await client.callTool({name:"browser_terminal",arguments:{agentId,tabId,operation:"vision",bindingId,
      includeImage:true,recognize:false,region:{x:4,y:4,width:480,height:90}}});
    const png=imageReply.content.find(c=>c.type==="image"),meta=JSON.parse(imageReply.content.find(c=>c.type==="text").text);
    assert.equal(png?.mimeType,"image/png");assert.equal(meta.width,480);assert.equal(meta.height,90);
    assert.equal(meta.ocr.state,"disabled");assert.equal(meta.dataUrl,undefined);
    if(report)writeFileSync(join(report,"bounded-region.png"),Buffer.from(png.data,"base64"));
    assert.doesNotMatch(JSON.stringify(await call("request_status",{requestId:meta.requestId})),/iVBOR|7429/);
    await fixture(()=>{const child=document.querySelector("iframe").contentDocument;
      child.body.insertAdjacentHTML("beforeend",'<div id="blocker" style="position:fixed;inset:0;background:white;z-index:10"></div>');});
    await vision({recognize:false},"TERMINAL_REGION_OBSCURED");
    await fixture(()=>document.querySelector("iframe").contentDocument.querySelector("#blocker").remove());
    console.log("PASS G7 · native PNG on request only, bounded pixels, occlusion refused, no cached image");
    console.log("PASS G7 · isolated clip, OCR marker, outside text excluded, frame change never implies execution");
    // If a human edits the live line after checking the canvas, the old Enter approval is invalid.
    const interrupted=await prepare("text",{text:"LOCAL-SAMPLE"});
    await approve("text");
    const receipt2=await send(interrupted);
    await approve("echo","LOCAL-SAMPLE");
    const oldEnter=await prepare("enter",{deliveryId:receipt2.deliveryId});
    await approve("enter");
    const {targetInfos}=await connection.send("Target.getTargets");
    const [testPage]=targetInfos.filter(t=>t.type==="page" && t.url.startsWith(origin+"/luna/"));
    assert.ok(testPage);
    const {sessionId}=await connection.send("Target.attachToTarget",{targetId:testPage.targetId,flatten:true});
    try{await connection.send("Input.insertText",{text:"+"},sessionId);}
    finally{await connection.send("Target.detachFromTarget",{sessionId});}
    assert.deepEqual(await fixture(()=>[audit.text,audit.enter]),[4,2]);
    await send(oldEnter,"TERMINAL_INPUT_CHANGED");
    assert.deepEqual(await fixture(()=>[audit.text,audit.enter]),[4,2]);
    await prepare("enter",{deliveryId:receipt2.deliveryId},"TERMINAL_OUTPUT_UNCERTAIN");
    console.log("PASS G8 · intervening trusted edit cancels a previously approved manual Enter");
    // The simulated user explicitly abandons this session before testing absent output.
    const previous=await call("session_status",{tabId});
    await call("session",{action:"release",sessionId:previous.sessionId});
    await focus();({bindingId}=await bind());

    // A missing receipt is not a reason to press Enter or submit another copy.
    await fixture(()=>{
      window.suppressEcho=true;
      document.querySelector("iframe").contentDocument.querySelector(".xterm-screen")
        .insertAdjacentHTML("beforeend",'<div class="xterm-rows"><div>ready</div></div>');
    });
    const missing=await prepare("text",{text:"not echoed"});
    await approve("text");
    const failed=await send(missing,"TERMINAL_DELIVERY_UNKNOWN");
    assert.equal(failed.state,"unknown");assert.deepEqual(await fixture(()=>[audit.text,audit.enter]),[5,2]);
    assert.equal((await call("request_status",{requestId:failed.requestId})).state,"unknown");
    await until(async()=>!(await call("session_status",{tabId})).currentOwner,"uncertain delivery lease drain");
    console.log("PASS G5 · missing echo quarantined, status unknown, no repeated text or Enter");
    await call("close",{tabId});tabId=undefined;
    const end=await call("status");
    assert.deepEqual([end.pending,end.controlledTabs,end.queuedWrites],[0,0,0]);
    console.log("PASS G8 · MCP 35 tools, no remaining commands, leases or queued writes");
    metrics.workerFinalBytes=await heapUsage();
    assert.ok(metrics.workerInitialBytes>0 && metrics.workerFinalBytes>0);
    console.log("G8_METRICS "+JSON.stringify(metrics));
  }finally{
    if(tabId!==undefined)await call("close",{tabId}).catch(()=>{});
    await client.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  }
}
