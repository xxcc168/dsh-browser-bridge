import assert from "node:assert/strict";
import http from "node:http";
import {fileHtml,downloaded,verifyFiles} from "./file-scenarios.mjs";
import {captureHtml,verifyCapture} from "./capture-scenarios.mjs";
import {inputHtml,verifyInputs} from "./input-scenarios.mjs";
import {once} from "node:events";

// A disposable, same-origin fixture. All requests and test data stay on loopback.
const queryHtml=`<!doctype html><meta charset=utf-8><title>DSH observation</title>
<style>body{margin:70px 12px}button{padding:8px}</style>
<button id="run">执行查询</button><div id="data" data-version="0">same</div>
<p id="success">已成功</p><p hidden id="empty">空集</p><p hidden id="error">拒绝</p>
<script>
let count=0;
document.querySelector("#run").onclick=async()=>{
  const which=++count;
  console.warn("CONSOLE_PRIVATE");
  const fetchData=()=>fetch("/api/query?private=QUERY_PRIVATE",{method:"POST",body:"BODY_PRIVATE"});
  const reply=await (which===6?Promise.all([fetchData(),fetchData()]).then(r=>r[0]):fetchData());
  const data=document.querySelector("#data");
  if(!reply.ok || which===3)return;
  document.querySelector("#success").hidden=which===2;
  document.querySelector("#error").hidden=which!==2;
  if(which===2)return;
  data.dataset.version=String(which);document.querySelector("#empty").hidden=which!==5;
  data.textContent=which===5?"":"same";
};
</script>`;
async function verifyQueries(env) {
  const {popup,tabId,call}=env;
  assert.equal((await call("observe",{operation:"start"},false)).code,"SITE_PERMISSION_REQUIRED");
  await popup(({grant})=>grant(tabId,"standard",["observe"],"lease"));
  const {observationId}=await call("observe",{operation:"start",method:"POST",path:"/api/query",resultSelector:"#data",
    versionAttribute:"data-version",errorSelector:"#error",successSelector:"#success",emptySelector:"#empty"});
  for(const [index,expected] of ["http_error","rejected","unknown","success","empty","ambiguous"].entries()) {
    const clicked=await call("click",{selector:"#run",observationId});
    const result=await call("events",{observationId,...clicked.observation,timeout:expected==="unknown"?400:2000});
    const v=result.verdict;
    const record=(await env.api("/api/requests/"+result.requestId)).data;
    assert.equal(record.result.retained,false);assert.ok(!record.result.events);
    assert.equal(v.requestId,clicked.requestId);
    assert.equal(result.gap,false);assert.doesNotMatch(JSON.stringify(result),/_PRIVATE/);
    assert.ok(result.events.some(e=>e.kind==="console"),JSON.stringify(result));
    if(index===0)assert.equal(v.network,expected);
    if(index===1 || index===2 || index===3)assert.equal(v.business,expected,JSON.stringify(result));
    if(index===2)assert.equal(result.timedOut,true);
    if(index===4)assert.equal(v.display,expected,JSON.stringify(result));
    if(index===5)assert.equal(v.association,expected);
    assert.equal(v.verified,[3,4].includes(index),JSON.stringify(result));
  }
  await call("observe",{operation:"stop",observationId});
  assert.equal((await call("events",{observationId},false)).code,"OBSERVATION_STALE");
  console.log("PASS real network: 503, business rejection, stale/equal/empty results, concurrency, console redaction and stop");
}
export async function verifyEnhancements(env) {
  let count=0;
  const server=http.createServer((req,res)=>{
    if(req.url.startsWith("/paired-download?")){
      // Force two requests to overlap without mixing unrelated browser traffic into the test.
      setTimeout(()=>{
        res.writeHead(200,{"Content-Type":"text/plain","Content-Disposition":'attachment; filename="paired.txt"',
          "Content-Length":Buffer.byteLength(downloaded)});
        res.end(downloaded);
      },400);return;
    }
    if(req.url.startsWith("/local-download?")){
      res.writeHead(200,{"Content-Type":"text/plain","Content-Disposition":'attachment; filename="dsh-download.txt"',
        "Content-Length":Buffer.byteLength(downloaded)});
      res.end(downloaded);return;
    }
    if(req.url.startsWith("/api/query?")){res.writeHead(++count===1?503:200);res.end("RESPONSE_PRIVATE");return;}
    res.writeHead(200,{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"});res.end(queryHtml+inputHtml+captureHtml+fileHtml);
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const fixture="http://127.0.0.1:"+server.address().port;
  const {api,until}=env;
  let tabId;
  try {
    const opened=await api("/api/tabs",{url:fixture,active:true});
    assert.equal(opened.status,200,JSON.stringify(opened.data));tabId=opened.data.id;
    await until(async()=> (await api("/api/tabs")).data.some(t=>t.id===tabId && t.status==="complete" && t.url===fixture+"/"),"isolated scenario ready");
    const call=async(action,body,expectOK=true)=>{
      const response=await api("/api/tabs/"+tabId+"/"+action,body);
      if(expectOK)assert.equal(response.status,200,JSON.stringify(response.data).slice(0,900));
      return response.data;
    };
    const context={...env,fixture,tabId,call};
    if(!process.env.DSH_TEST_DOWNLOAD_RECORDS) {
      await verifyQueries(context);
      await verifyInputs(context);
      await verifyCapture({...context,homeTab:env.tabId});
    }
    await verifyFiles(context);
  } finally {
    if(tabId)await env.workerEval("chrome.tabs.remove("+tabId+").then(()=>true)").catch(()=>{});
    server.closeAllConnections();server.close();
  }
}
