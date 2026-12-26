import assert from "node:assert/strict";
import {writeFileSync,mkdirSync} from "node:fs";
import {join} from "node:path";

// All events go to a disposable loopback canvas. No application, shell or user profile is connected.
export async function verifyPrefill({origin,call,popup,workerEval,until,connection}){
  assert.equal(new URL(origin).hostname,"127.0.0.1");
  const {id:tabId}=await call("open",{url:origin+"/luna/?login_to=PRIVATE_HOST&login_account=PRIVATE_ACCOUNT",active:true});
  const fixture=(fn,...args)=>workerEval(`chrome.scripting.executeScript({target:{tabId:${tabId},frameIds:[0]},func:${fn.toString()},args:${JSON.stringify(args)}}).then(([r])=>r.result)`);
  const focus=()=>fixture(()=>document.querySelector("iframe").contentDocument.querySelector("textarea").focus());
  const counts=()=>fixture(()=>[window.received,window.submitted]);
  const operation=(operation,extra={},code)=>call("terminal",{tabId,operation,...extra},code);
  try{
    await call("wait",{tabId,selector:"iframe",state:"visible",timeout:5000});
    const state=await until(async()=>{const s=await operation("inspect");return s.terminals.length===1&&s;},"prefill target");
    const {frameId,documentId}=state.terminals[0];
    const bind=()=>operation("bind",{frameId,documentId,topDocumentId:state.documentId});
    await fixture(()=>{
      const doc=document.querySelector("iframe").contentDocument,input=doc.querySelector("textarea");
      window.received=window.submitted=0;
      input.addEventListener("input",e=>{
        if(!e.isTrusted)return;
        window.received++;
        const pen=doc.querySelector("canvas").getContext("2d");
        pen.clearRect(0,0,560,170);pen.fillStyle="#fff";pen.font="24px monospace";
        pen.fillText(input.value,14,45);input.value="";
      });
      input.addEventListener("keydown",e=>{if(e.isTrusted && e.key==="Enter"){e.preventDefault();++window.submitted;}});
    });
    const text="echo DSH_OK_7429";
    await operation("prefill",{bindingId:(await bind()).bindingId,text},"SITE_PERMISSION_REQUIRED");
    assert.deepEqual(await counts(),[0,0]);
    const permissions=["terminalInput","terminalRead","terminalPrefill"];
    // A local selection shortcut never persists a permission before the existing trusted Save gesture.
    await popup(async({selectTab,clickElement,evaluate})=>{
      await selectTab(tabId);
      assert.equal(await evaluate('!!$("prefill-only")'),true);
      assert.equal(await evaluate('!!$("prefill-guarded")'),true);
      await evaluate('$("site-mode").value="readonly";$("site-mode").onchange()');
      assert.equal(await evaluate('$("prefill-only").disabled'),true);
      assert.equal(await evaluate('$("prefill-guarded").disabled'),true);
      await evaluate('(()=>{$("site-mode").value="standard";$("site-mode").onchange();$("site-scope").value="lease";for(const f of $("site-groups").querySelectorAll("input"))f.checked=true;})()');
      // Both presets only select checkboxes. Neither can grant or promote a temporary permission.
      await clickElement('$("prefill-guarded")');
      assert.deepEqual(await evaluate('[...$("site-groups").querySelectorAll("input:checked")].map(f=>f.value).sort()'),
        [...permissions,"capture","terminalVision"].sort());
      assert.equal(await evaluate('$("site-scope").value'),"lease");
      // Inspect the full permission matrix before saving, independent of the default summary.
      assert.equal((await call("session_status",{tabId,full:true})).site.features.terminalPrefill.allowed,false);
      await clickElement('$("prefill-only")');
      assert.deepEqual(await evaluate('[...$("site-groups").querySelectorAll("input:checked")].map(f=>f.value).sort()'),[...permissions].sort());
      assert.equal((await call("session_status",{tabId,full:true})).site.features.terminalPrefill.allowed,false);
      await clickElement('$("save-site")');
      await until(()=>evaluate('$("site-feedback").textContent.startsWith("已保存")'),"saved prefill only");
      // Reflect the actual worker receipt, not just the operator's pre-save selection.
      assert.match(await evaluate('$("site-feedback").textContent'),/3 项.*仅本次控制/);
    });
    const site=(await call("session_status",{tabId})).site;
    assert.equal(site.scope,"lease");assert.deepEqual(site.allow.sort(),[...permissions].sort());
    console.log("PASS prefill · selecting the three opt-ins changes nothing until Save, read-only stays read-only");
    await call("activate",{tabId});await focus();
    let {bindingId}=await bind();
    const status=()=>operation("status",{bindingId});
    const draft=()=>operation("prefill",{bindingId,text});
    const submit=(approvalId,code)=>operation("send",{bindingId,approvalId},code);
    const record=await draft();
    assert.deepEqual(await counts(),[1,0]);
    // Optional wall-clock test. Leaving the popup unanswered is never a click or an implicit retry.
    if(process.argv.includes("--prefill-timeout")){
      assert.ok(record.expiresAt>Date.now()+45000);
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,record.expiresAt-Date.now()+300)));
      const stale=await status();
      assert.equal(stale.blocked,true);assert.equal(stale.approval,null);assert.equal(stale.delivery,null);
      await submit(record.approvalId,"TERMINAL_APPROVAL_EXPIRED");
      assert.deepEqual(await counts(),[1,0]);
      console.log("PASS prefill · actual unanswered timeout, one text and zero Enter");
      return;
    }
    assert.equal(record.submitted,false);assert.equal(record.dispatched,true);
    assert.ok(record.approvalId,"prefill must return its own Enter ticket");
    assert.equal(record.echo,"manual_required");assert.equal(record.reviewUi,"popup");
    assert.doesNotMatch(JSON.stringify(record),/PRIVATE|7429/);
    await submit(record.approvalId,"TERMINAL_APPROVAL_REQUIRED");
    const evidence=new Set();
    const oneClick=async(accept=true,quickMode=false,guardMode)=>{
      await popup(async({evaluate,clickElement,send})=>{
        await until(()=>evaluate('!$("terminal-panel").hidden'),"review of displayed text");
        assert.equal(await evaluate('$("terminal-content").textContent'),text);
        assert.equal(await evaluate('$("terminal-echo").getClientRects().length'),0);
        assert.equal(await evaluate('$("terminal-consent").getClientRects().length'),0);
        assert.equal(await evaluate('$("terminal-accept").disabled'),false);
        const warning=await evaluate('$("terminal-warning").textContent');
        assert.match(warning,/不要点击终端、按键或滚动/);
        assert.equal(warning.includes("快捷模式"),quickMode);
        if(guardMode)assert.match(await evaluate('$("terminal-guard").textContent'),
          guardMode==="local"?/本机画面比对/:/仅人工核对/);
        // Only the isolated, synthetic approval may be saved as test evidence.
        const picture=quickMode && guardMode==="local"?"quick-local.png":"prefill.png";
        if(process.env.DSH_TERMINAL_REPORT && !evidence.has(picture)){
          const clip=await evaluate('(()=>{const r=$("terminal-panel").getBoundingClientRect();return {x:0,y:Math.max(0,Math.floor(scrollY+r.y)-6),width:418,height:Math.ceil(r.height)+12,scale:1}})()');
          const image=await send("Page.captureScreenshot",{format:"png",clip,captureBeyondViewport:true});
          mkdirSync(process.env.DSH_TERMINAL_REPORT,{recursive:true});
          writeFileSync(join(process.env.DSH_TERMINAL_REPORT,picture),Buffer.from(image.data,"base64"));
          evidence.add(picture);
        }
        await evaluate('$("terminal-accept").click()');
        assert.equal((await status()).approval?.state,"pending");
        await clickElement(accept?'$("terminal-accept")':'$("terminal-decline")');
      },{native:true});
    };
    await oneClick();
    // No test-side activation or DOM focus after approval. Only the browser may restore it on close.
    const reviewed=await until(async()=>{const s=await status();return s.focused&&s;},"focus restored by toolbar",3000);
    assert.equal(reviewed.approval.state,"approved");assert.equal(reviewed.delivery.echo,"operator_confirmed");
    assert.deepEqual(await counts(),[1,0]);
    const entered=await submit(record.approvalId);
    assert.equal(entered.submitted,true);assert.equal(entered.execution,"unknown");
    await submit(record.approvalId,"TERMINAL_APPROVAL_EXPIRED");
    assert.deepEqual(await counts(),[1,1]);
    console.log("PASS prefill · toolbar opened and restored focus, one trusted approval, one Enter, no replay");
    // Human action is still required when the terminal exposes an exact DOM echo.
    await fixture(()=>{
      const doc=document.querySelector("iframe").contentDocument;
      doc.querySelector(".xterm-screen").insertAdjacentHTML("beforeend",'<div class="xterm-rows"><div>ready&gt;</div></div>');
      doc.querySelector("textarea").addEventListener("input",e=>{
        const line=doc.querySelector(".xterm-rows div,.xterm-accessibility-tree div");
        if(line)line.textContent+=e.target.value;
      },true);
    });
    const visible=await draft();
    assert.equal(visible.echo,"matched");assert.deepEqual(await counts(),[2,1]);
    await operation("prefill",{bindingId,text,requestId:visible.requestId},"RESULT_NOT_RETAINED");
    assert.equal((await call("request_status",{requestId:visible.requestId})).result.retained,false);
    await submit(visible.approvalId,"TERMINAL_APPROVAL_REQUIRED");
    await oneClick();
    await until(async()=>(await status()).focused,"focus after DOM approval");
    await fixture(()=>{document.querySelector("iframe").contentDocument.querySelector(".xterm-rows div").textContent="changed";});
    await submit(visible.approvalId,"TERMINAL_OUTPUT_CHANGED");
    assert.deepEqual(await counts(),[2,1]);
    console.log("PASS prefill · exact text still needs approval, replay and changed DOM are blocked");
    // Only the simulated operator clears the sample between independent cases and starts a new lease.
    const reset=async(allow=permissions)=>{
      await fixture(()=>{
        const doc=document.querySelector("iframe").contentDocument;
        doc.querySelector(".xterm-rows,.xterm-accessibility-tree")?.remove();
        doc.querySelector("canvas").getContext("2d").clearRect(0,0,560,170);
        window.received=window.submitted=0;
      });
      const prev=await call("session_status",{tabId});
      // An uncertain delivery already relinquished the previous test lease.
      if(prev.sessionId)await call("session",{action:"release",sessionId:prev.sessionId});
      await call("activate",{tabId});
      await popup(({grant})=>grant(tabId,"standard",allow,"lease"));
      await call("activate",{tabId});await focus();({bindingId}=await bind());
    };
    await reset();
    const edited=await draft();await oneClick();
    await until(async()=>(await status()).focused,"focus before human edit");
    const {targetInfos}=await connection.send("Target.getTargets");
    const local=targetInfos.find(t=>t.type==="page" && t.url.startsWith(origin+"/luna/"));
    const {sessionId}=await connection.send("Target.attachToTarget",{targetId:local.targetId,flatten:true});
    try{await connection.send("Input.insertText",{text:"+"},sessionId);}
    finally{await connection.send("Target.detachFromTarget",{sessionId});}
    // The task must see that the approval is already stale before it asks for Enter.
    const changed=await status();
    assert.equal(changed.blocked,true);assert.equal(changed.blockedReason,"TERMINAL_INPUT_CHANGED");
    assert.equal(changed.approval,null);assert.equal(changed.delivery,null);
    await submit(edited.approvalId,"TERMINAL_INPUT_CHANGED");
    assert.deepEqual(await counts(),[2,0]);
    await reset();
    const revoked=await draft();await oneClick();
    await popup(({grant})=>grant(tabId,"readonly",["terminalRead"],"lease"));
    await submit(revoked.approvalId,"SITE_READ_ONLY");
    assert.deepEqual(await counts(),[1,0]);
    console.log("PASS prefill · external edit or permission revocation consumes approval without Enter");
    await reset();
    // Denial leaves the line untouched and must not allow another approval against the same lease.
    const rejected=await draft();
    await oneClick(false);
    assert.equal((await status()).blocked,true);
    await submit(rejected.approvalId,"TERMINAL_APPROVAL_EXPIRED");
    await operation("prefill",{bindingId,text},"TERMINAL_OUTPUT_UNCERTAIN");
    await operation("bind",{frameId,documentId,topDocumentId:state.documentId},"TERMINAL_OUTPUT_UNCERTAIN");
    assert.deepEqual(await counts(),[1,0]);
    console.log("PASS prefill · rejection sends no Enter, no erasure and no rebinding over an unresolved line");
    // Saving the same permissions drops the component binding, but not the line that reached the terminal.
    const held=(await call("session_status",{tabId})).sessionId;
    await popup(({grant})=>grant(tabId,"standard",permissions,"lease"));
    await call("activate",{tabId});await focus();
    assert.equal((await call("session_status",{tabId})).sessionId,held);
    await operation("bind",{frameId,documentId,topDocumentId:state.documentId},"TERMINAL_OUTPUT_UNCERTAIN");
    assert.deepEqual(await counts(),[1,0]);
    await reset();
    assert.equal((await status()).blocked,false);
    assert.notEqual((await call("session_status",{tabId})).sessionId,held);
    console.log("PASS H1 · unresolved input survives policy save, cleared only with operator reset and a new lease");
    // The visible separator between the prompt and typed text must survive the echo comparison.
    for(const kind of ["dom","aria"])for(const space of [""," ","\u00a0"]){
      await reset();
      await fixture((type,separator)=>{
        const doc=document.querySelector("iframe").contentDocument;
        const block=doc.createElement("div"),line=doc.createElement("div");
        block.className=type==="dom"?"xterm-rows":"xterm-accessibility-tree";
        if(type==="aria")line.setAttribute("role","listitem");
        line.style.whiteSpace="pre";line.textContent="ready>"+separator;block.append(line);
        doc.querySelector(".xterm-screen").append(block);
      },kind,space);
      const displayed=await draft();
      assert.equal(displayed.echo,"matched");assert.equal(displayed.submitted,false);
      assert.deepEqual(await counts(),[1,0]);
      await oneClick(false);
    }
    console.log("PASS H3 · DOM and ARIA echoes preserve no space, ordinary space and nonbreaking space");
    // Fixed-width renderers overwrite blank cells. Replacing any nonblank prefix is not an echo.
    for(const rewrite of [false,true]){
      await reset();
      await fixture((different,expected)=>{
        const doc=document.querySelector("iframe").contentDocument;
        const block=doc.createElement("div"),line=doc.createElement("div");
        block.className="xterm-rows";line.style.whiteSpace="pre";line.textContent="ready>".padEnd(48);
        block.append(line);doc.querySelector(".xterm-screen").append(block);
        doc.querySelector("textarea").addEventListener("input",()=>{
          line.textContent=((different?"other> ":"ready> ")+expected).padEnd(48);
        },{capture:true,once:true});
      },rewrite,text);
      if(!rewrite){
        assert.equal((await draft()).echo,"matched");await oneClick(false);
      }else{
        const mismatch=await operation("prefill",{bindingId,text},"TERMINAL_DELIVERY_UNKNOWN");
        assert.equal(mismatch.state,"unknown");
        await until(async()=>!(await call("session_status",{tabId})).currentOwner,"mismatched prompt released");
      }
      assert.deepEqual(await counts(),[1,0]);
    }
    console.log("PASS H3 · fixed-width echo accepted only when the nonblank prefix is unchanged");
    await reset();
    // Only fault the disposable browser's session-storage boundary after the debugger detached.
    const failCleanup=()=>workerEval(`(${(()=>{
      const storage=chrome.storage.session,original=storage.set;
      storage.set=async function(data){
        if(data.dshDebugAttached?.length===0){
          storage.set=original;
          throw Error("QA_STORAGE_FAILURE: synthetic cleanup failure");
        }
        return original.call(storage,data);
      };
    }).toString()})()`);
    const cleanup=await draft();await oneClick();
    await until(async()=>(await status()).focused,"focus before cleanup fault");
    await failCleanup();
    const sent=await submit(cleanup.approvalId);
    assert.deepEqual(await counts(),[1,1]);
    assert.equal(sent.submitted,true);assert.equal(sent.automaticRetryAllowed,false);
    assert.equal(sent.cleanupWarning,"DEBUGGER_CLEANUP_FAILED");
    const receipt=await call("request_status",{requestId:sent.requestId});
    assert.equal(receipt.state,"succeeded");
    assert.deepEqual(receipt.result,{retained:false,dispatched:true,submitted:true,cleanupWarning:"DEBUGGER_CLEANUP_FAILED"});
    await submit(cleanup.approvalId,"TERMINAL_APPROVAL_EXPIRED");
    assert.deepEqual(await counts(),[1,1]);
    console.log("PASS H2 · a cleanup failure preserves the actual Enter receipt, warning and replay fence");
    // Lose the browser acknowledgement after one real keydown on the loopback fixture. A simultaneous
    // cleanup error must not make this request look safe to repeat.
    await reset();
    const lost=await draft();await oneClick();
    await until(async()=>(await status()).focused,"focus before lost acknowledgement");
    await failCleanup();
    await workerEval(`(${(()=>{
      const api=chrome.debugger,original=api.sendCommand;
      api.sendCommand=async function(target,method,params){
        const data=await original.call(api,target,method,params);
        if(method==="Input.dispatchKeyEvent" && params.type==="keyDown" && params.key==="Enter"){
          api.sendCommand=original;throw Error("Synthetic key receipt loss");
        }
        return data;
      };
    }).toString()})()`);
    const unknown=await submit(lost.approvalId,"TERMINAL_DELIVERY_UNKNOWN");
    const saved=await call("request_status",{requestId:unknown.requestId});
    assert.equal(unknown.state,"unknown");assert.equal(saved.state,"unknown");
    assert.equal(saved.recovery.automaticRetryAllowed,false);
    await until(async()=>!(await call("session_status",{tabId})).currentOwner,"unknown Enter relinquishes control");
    assert.deepEqual(await counts(),[1,1]);
    console.log("PASS H2 · lost key acknowledgement and failed cleanup remain unknown, no duplicate Enter");
    // The waiting tool must release the shared write queue while the operator reviews the line.
    await reset();
    const quick=async(waitForApprovalMs=10000)=>{
      let error,settled=false;
      const result=operation("prefill",{bindingId,text,waitForApprovalMs}).catch(e=>{error=e;}).finally(()=>{settled=true;});
      const pending=await until(async()=>{
        if(error)throw error;
        const s=await status();
        return s.approval?.state==="pending" && s;
      },"quick review without blocking other commands",3000);
      assert.equal(settled,false);assert.equal(pending.approval.quick,true);
      assert.deepEqual(await counts(),[1,0]);
      return {pending,result:async()=>{const output=await result;if(error)throw error;return output;}};
    };
    const fast=await quick();
    await oneClick(true,true);
    const completed=await fast.result();
    assert.equal(completed.submitted,true);assert.equal(completed.quick,true);
    assert.equal(completed.automaticRetryAllowed,false);
    assert.equal(completed.execution,"unknown");assert.equal(completed.verified,false);
    assert.doesNotMatch(JSON.stringify(completed),/7429|approvalId|deliveryId|reviewKey/);
    assert.deepEqual(await counts(),[1,1]);
    await submit(fast.pending.approval.approvalId,"TERMINAL_APPROVAL_EXPIRED");
    assert.deepEqual(await counts(),[1,1]);
    console.log("PASS H4 · one quick call yields the queue, waits for a trusted click and sends one Enter");
    await reset();
    const declined=await quick();
    await submit(declined.pending.approval.approvalId,"TERMINAL_QUICK_IN_PROGRESS");
    await oneClick(false,true);
    const denied=await declined.result();
    assert.equal(denied.reviewState,"declined");assert.equal(denied.submitted,false);
    assert.equal(denied.automaticRetryAllowed,false);
    assert.deepEqual(await counts(),[1,0]);assert.equal((await status()).blocked,true);
    const declinedReceipt=await call("request_status",{requestId:denied.requestId});
    assert.equal(declinedReceipt.result.reviewState,"declined");
    await reset();
    const slow=await quick(1500);
    const timed=await slow.result();
    assert.equal(timed.reviewState,"expired");assert.equal(timed.submitted,false);
    assert.equal((await status()).blocked,true);assert.deepEqual(await counts(),[1,0]);
    await popup(async({evaluate})=>{
      await until(()=>evaluate('$("terminal-accept").disabled'),"expired button disabled");
      await evaluate("setTimeout(()=>window.close(),20);true");
    },{native:true});
    console.log("PASS H4 · external send, decline and timeout cannot trigger a quick Enter");
    // Simulate a terminal that loses its own input focus while the popup is open.
    await reset();
    await fixture(()=>document.querySelector("iframe").contentDocument.querySelector("textarea").blur());
    const idle=await status();
    assert.equal(idle.focused,false);assert.equal(idle.focusState,"input");
    await focus();
    const blurred=await quick();
    await fixture(()=>document.querySelector("iframe").contentDocument.querySelector("textarea").blur());
    await oneClick(true,true);
    await assert.rejects(blurred.result(),/TERMINAL_FOCUS_REQUIRED/);
    assert.equal((await status()).blocked,true);assert.deepEqual(await counts(),[1,0]);
    console.log("PASS H4 · lost input focus stops quick dispatch without injecting a click");
    // A remote program can redraw a canvas without an input event or a changed DOM row.
    // The extra site grants permit an in-browser comparison, never an image in an MCP response.
    const withVision=[...permissions,"terminalVision","capture"];
    await reset(withVision);
    const changedScreen=await draft();
    await oneClick();
    await until(async()=>(await status()).focused,"focused before synthetic asynchronous redraw");
    await fixture(()=>{
      const ctx=document.querySelector("iframe").contentDocument.querySelector("canvas").getContext("2d");
      ctx.clearRect(0,0,560,170);ctx.fillText("different screen",14,45);
    });
    await submit(changedScreen.approvalId,"TERMINAL_SCREEN_CHANGED");
    assert.deepEqual(await counts(),[1,0]);assert.equal((await status()).blocked,true);
    assert.equal(changedScreen.screenGuard,"local");
    assert.doesNotMatch(JSON.stringify(changedScreen),/dataUrl|image\/png|ocr|pixels|hash|digest/);
    console.log("PASS H5 · local Canvas change after approval stops Enter and no screen data leaves the browser");
    // A cursor can briefly blink in the composited canvas. Wait for the identical original frame,
    // but never mask a persistent change, even if it is only the size of one character.
    for(const blink of [true,false]){
      await reset(withVision);
      const sample=await draft();await oneClick();
      await until(async()=>(await status()).focused,"focused before cursor blink");
      await fixture(transient=>{
        const pen=document.querySelector("iframe").contentDocument.querySelectorAll("canvas")[1].getContext("2d");
        pen.fillStyle="white";pen.fillRect(260,27,8,18);
        if(transient)setTimeout(()=>pen.clearRect(260,27,8,18),360);
      },blink);
      if(blink)assert.equal((await submit(sample.approvalId)).submitted,true);
      else await submit(sample.approvalId,"TERMINAL_SCREEN_CHANGED");
      assert.deepEqual(await counts(),[1,blink?1:0]);
      await fixture(()=>document.querySelector("iframe").contentDocument.querySelectorAll("canvas")[1]
        .getContext("2d").clearRect(0,0,560,170));
    }
    console.log("PASS H5 · brief cursor blink requires exact recovery, a persistent single-cell change is blocked");
    // Count only calls to the browser screenshot boundary, never their data.
    await workerEval(`(${(()=>{
      const api=chrome.debugger,original=api.sendCommand;
      globalThis.syntheticCaptureCount=0;
      api.sendCommand=function(target,method,params){
        if(method==="Page.captureScreenshot")globalThis.syntheticCaptureCount++;
        return original.call(api,target,method,params);
      };
      globalThis.stopSyntheticCount=()=>{api.sendCommand=original;};
    }).toString()})()`);
    try{
      for(const extra of [[],["capture"],["terminalVision"]]){
        await reset([...permissions,...extra]);
        const manual=await quick();
        assert.equal(manual.pending.delivery.screenGuard,"manual");
        await oneClick(true,true,"manual");
        assert.equal((await manual.result()).screenGuard,"manual");
        assert.deepEqual(await counts(),[1,1]);
      }
      assert.equal(await workerEval("syntheticCaptureCount"),0);
      await reset(withVision);
      const guarded=await quick();
      assert.equal(guarded.pending.delivery.screenGuard,"local");
      await oneClick(true,true,"local");
      const receipt=await guarded.result();
      assert.equal(receipt.screenGuard,"local");assert.equal(receipt.submitted,true);
      assert.deepEqual(await counts(),[1,1]);
      assert.ok(await workerEval("syntheticCaptureCount")>=3);
      assert.doesNotMatch(JSON.stringify([receipt,guarded.pending]),/dataUrl|image\/png|ocr|pixels|hash|axes|geometry|reviewKey/);
      console.log("PASS H5 · partial grants use zero screenshots, quick review reports manual or local verification");
    }finally{await workerEval("stopSyntheticCount()");}
    // A visible control overlapping part of the comparison strip must block before typing.
    await reset(withVision);
    await fixture(()=>{
      const doc=document.querySelector("iframe").contentDocument;
      const mask=doc.createElement("div");mask.id="test-mask";
      mask.style.cssText="position:fixed;z-index:1000;left:50px;top:32px;width:86px;height:86px;background:white";
      doc.body.append(mask);
    });
    await operation("prefill",{bindingId,text},"TERMINAL_REGION_OBSCURED");
    assert.deepEqual(await counts(),[0,0]);
    await fixture(()=>document.querySelector("iframe").contentDocument.getElementById("test-mask").remove());
    await reset(withVision);
    // If a long line has no visible echo, a cursor flash by itself cannot establish its baseline.
    await fixture(()=>{
      const doc=document.querySelector("iframe").contentDocument;
      doc.querySelector("textarea").addEventListener("input",()=>{
        const p=doc.querySelector("canvas").getContext("2d");
        p.clearRect(0,0,560,170);p.fillRect(18,25,8,18);
      },{once:true});
    });
    const invisible=await operation("prefill",{bindingId,text},"TERMINAL_DELIVERY_UNKNOWN");
    assert.equal(invisible.state,"unknown");assert.deepEqual(await counts(),[1,0]);
    await until(async()=>!(await call("session_status",{tabId})).currentOwner,"unknown screen relinquishes control");
    console.log("PASS H5 · obscured region blocked before prefill, cursor-only change not mistaken for long echo");
  }finally{
    await call("close",{tabId});
    const end=await call("status");
    assert.deepEqual([end.pending,end.controlledTabs,end.queuedWrites],[0,0,0]);
  }
}
