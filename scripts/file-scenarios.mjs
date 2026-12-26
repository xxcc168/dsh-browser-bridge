import assert from "node:assert/strict";
import {writeFileSync,readFileSync,mkdirSync,existsSync} from "node:fs";
import {join,resolve} from "node:path";

// Local-only change handler models a site that immediately processes a file. No bytes leave the browser.
export const fileHtml=`<label for="upload">本地文件</label><input id="upload" type="file" accept=".txt">
<a id="save" download="dsh-download.txt" href="/local-download?key=QUERY_PRIVATE">保存</a>
<a id="pair" download="paired.txt" href="/paired-download?same">同名下载</a>
<script>
window.selectedFiles=[];
document.querySelector("#upload").addEventListener("change",async event=>{
  const file=event.target.files[0];if(file)window.selectedFiles.push(await file.text());
});
</script>`;
export const downloaded="local-download-fixture\n";
export async function verifyFiles({temporary,connection,popup,tabId,call,workerEval,until,api,fixture}) {
  const read=expression=>workerEval(`chrome.scripting.executeScript({target:{tabId:${tabId}},world:"MAIN",func:()=>${expression}}).then(r=>r[0].result)`);
  const path=join(temporary,"selected.txt"),contents="local test fixture\n";
  writeFileSync(path,contents);
  const dir=join(temporary,"downloads");mkdirSync(dir,{recursive:true});
  await connection.send("Browser.setDownloadBehavior",{behavior:"allow",downloadPath:dir,eventsEnabled:true});
  await workerEval("chrome.tabs.update("+tabId+",{active:true}).then(()=>true)");
  await popup(({grant})=>grant(tabId,"standard",["files","downloads","input"]));
  const choose=async expectedNames=>call("file",{operation:"request",selector:"#upload",expectedNames});
  const {fileId:canceled}=await choose(["selected.txt"]);
  assert.equal((await call("file",{operation:"apply",fileId:canceled},false)).code,"FILE_CONFIRMATION_REQUIRED");
  assert.equal(await read("window.selectedFiles.length"),0);
  assert.equal((await call("file",{operation:"cancel",fileId:canceled})).count,0);
  const {fileId}=await choose(["selected.txt"]);
  await popup(async({send,evaluate,clickElement,selectTab})=>{
    await selectTab(tabId);
    await until(()=>evaluate('!$("file-panel").hidden && !$("selected-files").disabled'),"confirmation dialog");
    const {root}=await send("DOM.getDocument",{depth:0});
    const {nodeId}=await send("DOM.querySelector",{nodeId:root.nodeId,selector:"#selected-files"});
    // The only test file is deliberately selected into the extension popup, never into the page directly.
    await send("DOM.setFileInputFiles",{nodeId,files:[path]});
    await until(()=>evaluate('$("selected-files").files.length===1'),"one local sample");
    await clickElement('$("confirm-files")');await clickElement('$("approve-files")');
    const feedback=await until(()=>evaluate('$("file-feedback").textContent'),"popup approval");
    assert.match(feedback,/已确认/);
  });
  assert.equal(await read("window.selectedFiles.length"),0);
  const selected=await call("file",{operation:"apply",fileId});
  assert.equal(selected.selected,true);assert.equal(selected.uploaded,"unknown");
  await until(()=>read("window.selectedFiles.length===1"),"one file change");
  assert.equal(await read("window.selectedFiles[0]"),contents);
  assert.equal((await call("file",{operation:"apply",fileId},false)).code,"FILE_ALREADY_USED");
  assert.equal((await call("file",{operation:"clear",fileId})).count,0);
  assert.equal(await read("document.querySelector('#upload').files.length"),0);
  console.log("PASS real files: popup-only selection, immediate change, no placement before confirmation, one use and clear");
  const started=await call("download",{operation:"start",path:"/local-download"});
  const standard=!!process.env.DSH_TEST_DOWNLOAD_RECORDS;
  assert.equal(started.standard,standard,JSON.stringify(started));
  const {downloadId}=started;
  await call("click",{selector:"#save",mode:"trusted",downloadId});
  const expected=join(dir,"dsh-download.txt");
  let last;
  try {
    await until(async()=>{
      last=await call("download",{operation:"status",downloadId});
      return last.pageState==="completed" && (!standard || last.diskVerified) && existsSync(expected);
    },"page and file completion",7000);
  }catch(error){throw Error(error.message+" "+JSON.stringify(last));}
  assert.equal(readFileSync(expected,"utf8"),downloaded);assert.doesNotMatch(JSON.stringify(last),/QUERY_PRIVATE/);
  if(standard)assert.equal(resolve(last.path),resolve(expected));
  else {assert.equal(last.path,undefined);assert.equal(last.diskVerified,false);}
  await call("download",{operation:"stop",downloadId});
  if(standard) {
    // Different tabs issue overlapping, identical downloads. No standard entry can uniquely prove its tab.
    const second=(await api("/api/tabs",{url:fixture+"/?second",active:false})).data.id;
    try {
      await until(async()=> (await api("/api/tabs")).data.some(t=>t.id===second && t.status==="complete"),"second download tab");
      const pair=await call("download",{operation:"start",path:"/paired-download"});
      const first=call("click",{selector:"#pair",mode:"trusted",downloadId:pair.downloadId});
      await first;
      const next=await api("/api/tabs/"+second+"/click",{selector:"#pair"});
      assert.equal(next.status,200,JSON.stringify(next.data));
      const result=await until(async()=>{
        const status=await call("download",{operation:"status",downloadId:pair.downloadId});
        assert.equal(status.path,undefined);return status.association==="ambiguous" && status;
      },"same-name overlap",6000);
      assert.equal(result.diskVerified,false);await call("download",{operation:"stop",downloadId:pair.downloadId});
      console.log("PASS real downloads: two same-name simultaneous records do not disclose a path");
    }finally{await workerEval("chrome.tabs.remove("+second+").then(()=>true)").catch(()=>{});}
  }
  console.log("PASS real downloads: file bytes verified in temporary directory, standard permission="+standard+", path disclosed="+!!last.path);
}
