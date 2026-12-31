import assert from "node:assert/strict";

// Chromium accepts length-independent, NUL-delimited CDP envelopes on the child process pipes.
export function privatePipe(child) {
  const input=child.stdio[3],output=child.stdio[4],pending=new Map();
  let sequence=0,buffer="";
  const stop=()=>{for(const request of pending.values()){clearTimeout(request.timer);request.reject(Error("private pipe closed"));}pending.clear();};
  input.on("error",stop);output.on("error",stop);output.on("end",stop);
  output.setEncoding("utf8");
  output.on("data",part=>{
    buffer+=part;let i;
    while((i=buffer.indexOf("\0"))>=0) {
      const packet=buffer.slice(0,i);buffer=buffer.slice(i+1);if(!packet)continue;
      const message=JSON.parse(packet),request=pending.get(message.id);
      if(!request)continue;
      clearTimeout(request.timer);pending.delete(message.id);
      if(message.error)request.reject(Error(message.error.message));else request.resolve(message.result);
    }
  });
  const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{
    const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(Error("private pipe timeout "+method));},15000);
    pending.set(id,{resolve,reject,timer});input.write(JSON.stringify({id,method,params,sessionId})+"\0");
  });
  return {send,socket:{close:()=>{input.destroy();output.destroy();stop();}}};
}
// A real extension-owned popup tab in the disposable profile, including trusted button clicks.
export async function withPopup({connection,worker,until},scenario,{native=false}={}) {
  const url=worker.url.replace(/background\.js$/,"popup.html");
  // For focus tests observe the action popup opened by the extension itself. Never create a stand-in tab.
  const getPopup=async()=>(await connection.send("Target.getTargets")).targetInfos.find(t=>t.url===url);
  const {targetId}=native?await until(getPopup,"automatic toolbar review",3000):
    await connection.send("Target.createTarget",{url});
  try {
    const {sessionId}=await connection.send("Target.attachToTarget",{targetId,flatten:true});
    const send=(m,p)=>connection.send(m,p,sessionId);
    const evaluate=async expression=>{
      const response=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});
      if(response.exceptionDetails)throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
      return response.result.value;
    };
    const clickElement=async code=>{
      const point=await until(()=>evaluate(`(()=>{const el=${code};if(!el || el.disabled)return false;
        el.scrollIntoView({block:"center"});const bounds=el.getBoundingClientRect();
        return bounds.height>0 && {x:bounds.x+bounds.width/2,y:bounds.y+bounds.height/2};})()`),"enabled popup control "+code);
      for(const type of ["mousePressed","mouseReleased"])await send("Input.dispatchMouseEvent",{type,...point,button:"left",clickCount:1});
    };
    await until(()=>evaluate("document.readyState==='complete' && typeof $==='function'"),"popup DOM");
    const selectTab=async tabId=>{
      await until(()=>evaluate(`!!document.querySelector('#site-tab option[value="${tabId}"]')`),"permission tab");
      await evaluate(`(()=>{$("site-settings").open=true;$("site-tab").value="${tabId}";$("site-tab").onchange();})()`);
      await until(()=>evaluate('!$("site-controls").hidden'),"site access rules");
    };
    const grant=async(tabId,mode,allow=[],scope="site")=>{
      await selectTab(tabId);
      await evaluate(`(()=>{$("site-mode").value="${mode}";$("site-mode").onchange();$("site-scope").value="${scope}";
        for(const input of $("site-groups").querySelectorAll("input"))input.checked=${JSON.stringify(allow)}.includes(input.value);})()`);
      await clickElement('$("save-site")');
      await until(()=>evaluate('$("site-feedback").textContent.startsWith("已保存")'),"site permissions saved");
    };
    if(native)assert.equal(await evaluate('chrome.extension.getViews({type:"popup"}).includes(window)'),true);
    const result=await scenario({send,evaluate,clickElement,selectTab,grant});
    if(native)await until(async()=>!(await getPopup()),"native popup closed itself",3000);
    return result;
  }finally{if(!native)await connection.send("Target.closeTarget",{targetId});}
}
export async function verifySitePolicy({popup,tabId,api,until}) {
  await popup(async({grant,clickElement,evaluate})=>{
    await grant(tabId,"readonly");
    const view=(await api("/api/sessions",{action:"status",tabId})).data;
    assert.equal(view.canRead,true);assert.equal(view.canWrite,false);
    assert.equal(view.site.mode,"readonly");
    assert.equal((await api("/api/tabs/"+tabId+"/content")).status,200);
    assert.equal((await api("/api/tabs/"+tabId+"/click",{selector:"#blank-alert"})).data.code,"SITE_READ_ONLY");
    // Read-only selection cannot check a write permission. Deny has no eligible choices.
    const site=async()=>(await api("/api/sessions",{action:"status",tabId})).data.site;
    const selected=()=>evaluate('[...$("site-groups").querySelectorAll("input:checked")].map(i=>i.value).sort()');
    const downloads=()=>evaluate('chrome.permissions.contains({permissions:["downloads"]})');
    const hadDownloads=await downloads(),all=Object.keys(view.site.features).sort();
    assert.equal(await evaluate('$("site-select-all")?.textContent'),"一键全选");
    await clickElement('$("site-select-all")');
    assert.deepEqual(await selected(),["capture","downloads","observe","snapshot","terminalRead","terminalVision"]);
    assert.deepEqual(await evaluate('[$("site-mode").value,$("site-scope").value]'),["readonly","site"]);
    await evaluate('$("site-mode").value="deny";$("site-mode").onchange()');
    assert.equal(await evaluate('$("site-select-all").disabled'),true);
    assert.deepEqual((await site()).allow,[]);

    // Select all edits the current site's draft, not its active grant or the browser's optional permissions.
    await grant(tabId,"standard");
    await evaluate('$("site-scope").value="lease";$("site-select-all").click()');
    assert.deepEqual(await selected(),[]);
    await clickElement('$("prefill-only")');
    assert.equal(await evaluate('$("site-selection").textContent'),"已选 3 / "+all.length+" 项");
    await clickElement('$("site-select-all")');
    assert.deepEqual(await selected(),all);
    assert.equal(await evaluate('$("site-select-all").disabled'),true);
    await clickElement('$("site-groups").querySelector("input")');
    await clickElement('$("site-select-all")');
    assert.equal(await evaluate('$("site-scope").value'),"lease");
    assert.equal(await evaluate('$("terminal-consent").checked || $("confirm-files").checked'),false);
    assert.match(await evaluate('$("site-feedback").textContent'),/尚未保存/);
    assert.deepEqual((await site()).allow,[]);
    await clickElement('$("save-site")');
    await until(()=>evaluate('$("site-feedback").textContent.startsWith("已保存")'),"save all site permissions");
    const saved=await site();
    assert.equal(saved.scope,"lease");assert.deepEqual(saved.allow.sort(),all);
    assert.equal(await downloads(),hadDownloads);
    await grant(tabId,"standard");
  });
  assert.equal((await api("/api/sessions",{action:"status",tabId})).data.canWrite,true);
  console.log("PASS real site permission: select eligible only, explicit save, unchanged scope, read-only, deny and restore");
}
