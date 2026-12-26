import {test} from "node:test";
import assert from "node:assert/strict";
import {worker} from "./worker-fixture.mjs";

// Only simulated Chrome events cross the worker boundary. The fixture never contacts an external URL.
async function observe(options={}) {
  const w=await worker(),calls=[],data={visible:true,version:"old",success:true,error:false,empty:false,fingerprint:"a"};
  await w.chrome.storage.local.set({dialogObservationEnabled:true});let attaches=0;
  w.chrome.debugger.attach=async()=>{attaches++;};
  w.chrome.debugger.sendCommand=async(target,method)=>{
    calls.push(method);if(method==="Page.getFrameTree")return {frameTree:{frame:{id:"top",url:w.tab.url}}};
    return {};
  };
  w.chrome.scripting.executeScript=async({func})=>[{frameId:0,documentId:"document-A",result:
    func.name==="queryEvidence"?{...data}:func.name==="pageAction"?{clicked:true}:{url:w.tab.url}}];
  await w.control();await w.policy("standard",["observe"]);
  const start=await w.command("observe",{operation:"start",path:"/api/query",method:"POST",resultSelector:"#table",
    successSelector:"#ok",errorSelector:"#error",emptySelector:"#empty",versionAttribute:"data-version",...options});
  const {observationId}=start;
  assert.match(observationId,/^[a-f0-9-]+$/);assert.equal(attaches,1);
  const trigger=async(id="run")=>w.command("click",{selector:"button",observationId,commandId:id+":1"});
  const read=(extra={})=>w.command("events",{observationId,cursor:start.cursor,...extra});
  const emit=(name,params)=>w.events.debug.forEach(fn=>fn({tabId:5},name,params));
  const request=(requestId,status=200,complete=true,frameId="top",path="/api/query")=>{
    emit("Network.requestWillBeSent",{requestId,frameId,request:{method:"POST",url:"https://test.example"+path+"?token=ABC",headers:{Cookie:"secret"},postData:"password"}});
    emit("Network.responseReceived",{requestId,response:{status,headers:{Authorization:"secret"}}});
    if(complete)emit("Network.loadingFinished",{requestId});
  };
  return {...w,emit,trigger,request,read,start,data,calls};
}
test("observation requires a site grant, never exposes bodies, and shares the dialog connection",async()=>{
  const w=await worker();await w.control();
  await assert.rejects(w.command("observe",{operation:"start"}),/SITE_PERMISSION_REQUIRED/);
  const x=await observe();
  x.request("7.2");x.request("7.3",200,true,"child");x.request("7.4",200,true,"top","/other/secret");
  x.emit("Runtime.executionContextCreated",{context:{id:8,origin:"https://test.example",auxData:{frameId:"top",isDefault:true}}});
  x.emit("Runtime.consoleAPICalled",{executionContextId:8,type:"error",args:[{value:"password=secret"}]});
  const result=await x.read();
  assert.equal(result.events.filter(e=>e.kind==="request").length,1);
  assert.equal(result.events.find(e=>e.kind==="console").level,"error");
  assert.doesNotMatch(JSON.stringify(result),/ABC|secret|password|Cookie|Authorization|7\.3|7\.4/);
  assert.equal((await x.read({cursor:result.cursor})).events.length,0);
  await x.command("observe",{operation:"stop",observationId:x.start.observationId});
  assert.ok(x.calls.includes("Network.disable"));assert.ok(x.calls.includes("Runtime.disable"));
  assert.deepEqual([...(await x.control("inspect")).snapshot.site.debugger.purposes],["dialog"]);
  await assert.rejects(x.read(),/OBSERVATION_STALE/);
});

test("result evidence separates HTTP failure, business rejection, unchanged and refreshed equal or empty results",async()=>{
  for(const [status,delta,expected] of [
    [503,{},["http_error","unknown","unchanged"]],
    [200,{error:true,success:false},["complete","rejected","unchanged"]],
    [200,{},["complete","unknown","unchanged"]],
    [200,{version:"next"},["complete","success","refreshed"]],
    [200,{version:"next",empty:true},["complete","success","empty"]],
  ]) {
    const x=await observe(),clicked=await x.trigger();
    assert.equal(clicked.observation.actionId,"run:1");
    x.request("44.2",status,status!==503);Object.assign(x.data,delta);
    const {verdict:v}=await x.read({actionId:"run:1"});
    assert.equal(v.requestId,"run");assert.equal(v.networkId,"44.2");
    assert.deepEqual([v.network,v.business,v.display],expected);
    assert.equal(v.verified,expected[1]==="success");
  }
});
test("concurrent candidates, missing evidence, redirects, late results and ring overflow stay explicit",async()=>{
  const x=await observe();await x.trigger();
  const verdict=async()=> (await x.read({actionId:"run:1"})).verdict;
  assert.equal((await verdict()).association,"unconfirmed");
  x.request("2.3");x.request("2.4");x.data.version="changed";
  assert.equal((await verdict()).association,"ambiguous");
  for(let i=0;i<100;i++)x.request("3."+i);
  const result=await x.read({actionId:"run:1",limit:15});
  assert.ok(result.gap && result.truncated);assert.equal(result.events.length,15);
  assert.equal(result.verdict.association,"gap");assert.equal(result.verdict.verified,false);
  x.events.update[0](5,{status:"loading"});
  await assert.rejects(x.read(),/OBSERVATION_STALE/);
  const y=await observe();await y.trigger();
  y.emit("Network.requestWillBeSent",{requestId:"3.3",frameId:"top",request:{method:"POST",url:y.tab.url.split("/app")[0]+"/api/query"}});
  y.emit("Network.requestWillBeSent",{requestId:"3.3",frameId:"top",redirectResponse:{status:302},request:{method:"GET",url:y.tab.url}});
  y.emit("Network.responseReceived",{requestId:"3.3",response:{status:200}});
  y.emit("Network.loadingFinished",{requestId:"3.3"});
  const single=await y.read({actionId:"run:1"});assert.ok(single.events.some(e=>e.kind==="redirect" && e.status===302));
  assert.equal(single.verdict.networkId,"3.3");assert.equal(single.verdict.verified,false);
});

test("a late completion of a known HTTP error does not contaminate the next query",async()=>{
  const w=await observe();await w.trigger("first");w.request("4.1",503,false);
  assert.equal((await w.read({actionId:"first:1"})).verdict.network,"http_error");
  await w.trigger("second");w.emit("Network.loadingFinished",{requestId:"4.1"});w.request("4.2");
  w.data.error=true;w.data.success=false;
  const v=(await w.read({actionId:"second:1"})).verdict;
  assert.equal(v.networkId,"4.2");assert.equal(v.business,"rejected");
});

test("revocation, disconnection and borrowed action identifiers cannot expose a previous journal",async()=>{
  for(const reason of ["change","disconnect","stop"]){
    const x=await observe();await x.trigger();x.request("5.1");
    await assert.rejects(x.read({actionId:"other:1"}),/ACTION_STALE/);
    if(reason==="change")await x.policy("readonly",[]);
    if(reason==="disconnect")await x.ctx.connect(true);
    if(reason==="stop")await x.popup({type:"dsb-stop-control",tabId:5});
    await assert.rejects(x.read(),/SITE_PERMISSION_REQUIRED|OBSERVATION_STALE|CONTROL_REVOKED/);
  }
});

test("a second unmarked write invalidates the prior action attribution",async()=>{
  const w=await observe();await w.trigger("prior");
  await w.command("click",{selector:"#other"});w.data.version="2";w.request("9.1");
  await assert.rejects(w.read({actionId:"prior:1"}),/ACTION_STALE/);
});
