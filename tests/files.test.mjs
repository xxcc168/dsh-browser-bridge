import {test} from "node:test";
import assert from "node:assert/strict";
import {worker} from "./worker-fixture.mjs";

// These are generated test bytes, never paths to files on the host.
const selected={name:"example.txt",type:"text/plain",data:"aGVsbG8=",size:5};
async function upload() {
  const w=await worker(),seen=[];
  w.chrome.scripting.executeScript=async({func,args})=>{
    let result={url:w.tab.url};
    if(func.name==="fileControl"){
      const data=args[0];seen.push(data.operation);
      result=data.operation==="request"?{multiple:false,accept:".txt",count:0,label:"Test file"}:
        {count:data.operation==="apply"?1:0,verified:true};
    }
    return [{frameId:0,documentId:"document-A",result}];
  };
  await w.control();
  const request=()=>w.command("file",{operation:"request",selector:"#file",expectedNames:["example.txt"]});
  const approve=(fileId,files=[selected],source="popup.html")=>w.popup({type:"dsb-approve-file",tabId:5,origin:"https://test.example",
    fileId,leaseId:w.lease.id,confirmed:true,files},source);
  const act=(fileId,operation="apply")=>w.command("file",{fileId,operation});
  return {...w,request,approve,act,seen};
}
test("file approval is popup-only, name checked, one-use, and cannot infer a server upload",async()=>{
  const w=await upload();await assert.rejects(w.request(),/SITE_PERMISSION_REQUIRED/);
  await w.policy("standard",["files"]);
  const {fileId}=await w.request();assert.ok(fileId);
  await assert.rejects(w.act(fileId),/FILE_CONFIRMATION_REQUIRED/);
  assert.equal(await w.approve(fileId,[selected],"page.html"),null);
  for(const name of ["../example.txt","different.txt","C:\\temp\\example.txt"])assert.equal((await w.approve(fileId,[{...selected,name}])).ok,false);
  assert.deepEqual(w.seen,["request"]);
  assert.equal((await w.approve(fileId)).ok,true);
  const result=await w.act(fileId);assert.equal(result.selected,true);
  assert.equal(result.uploaded,"unknown");assert.equal(result.business,"unknown");
  assert.doesNotMatch(JSON.stringify(result),/aGVsbG8=/);
  await assert.rejects(w.act(fileId),/FILE_ALREADY_USED/);
  assert.equal((await w.act(fileId,"clear")).count,0);
  assert.deepEqual(w.seen,["request","apply","clear"]);
});
test("cancellation, repeated document URL and user stop remove a file approval before placement",async()=>{
  for(const scenario of ["cancel","navigation","revoke"]) {
    const w=await upload();await w.policy("standard",["files"]);
    const {fileId}=await w.request();await w.approve(fileId);
    if(scenario==="cancel")assert.equal((await w.act(fileId,"cancel")).count,0);
    if(scenario==="navigation")w.events.update[0](5,{status:"loading"});
    if(scenario==="revoke")await w.control("revoke");
    await assert.rejects(w.act(fileId),/FILE_STALE|CONTROL_REVOKED/);
    assert.ok(!w.seen.includes("apply"));
  }
});

async function download(enabled) {
  const w=await worker(),created=[],searched=[],records=new Map();
  w.chrome.permissions.contains=async p=>!p.permissions.includes("downloads") || enabled;
  w.chrome.downloads={onCreated:{addListener:cb=>created.push(cb)},search:async({id})=>{searched.push(id);return [records.get(id)];}};
  w.chrome.debugger.sendCommand=async(t,m)=>m==="Page.getFrameTree"?{frameTree:{frame:{id:"top",url:w.tab.url}}}:{};
  await w.control();await w.policy("standard",["downloads"]);
  const {downloadId}=await w.command("download",{operation:"start",path:"/export"});
  assert.ok(downloadId);
  const click=await w.command("click",{selector:"#save",downloadId,commandId:"save:1"});
  assert.equal(click.download.actionId,"save:1");
  const status=()=>w.command("download",{operation:"status",downloadId});
  const emit=(name,p)=>w.events.debug.forEach(fn=>fn({tabId:5},name,p));
  function item(id,guid,frameId="top",url="https://test.example/export?private=secret"){
    const record={id,url,filename:"C:\\Private\\result.txt",state:"complete",exists:true,
      startTime:new Date().toISOString(),totalBytes:12,referrer:w.tab.url};
    records.set(id,record);created.forEach(fn=>fn(record));
    emit("Page.downloadWillBegin",{guid,url,suggestedFilename:"result.txt",frameId});
    emit("Page.downloadProgress",{guid,state:"completed",totalBytes:12,receivedBytes:12});
  }
  return {...w,status,item,searched,records};
}
test("basic page download events never imply a filesystem path",async()=>{
  const w=await download(false);w.item(5,"file-a");
  const result=await w.status();assert.equal(result.pageState,"completed");
  assert.equal(result.diskVerified,false);assert.equal(result.path,undefined);
  assert.doesNotMatch(JSON.stringify(result),/secret|Private/);assert.deepEqual(w.searched,[]);
});
test("only the unique, authorized, completed download yields an absolute path",async()=>{
  const w=await download(true);w.item(94,"other","child","https://other.example/export");
  w.item(73,"match");
  assert.equal((await w.status()).path,undefined);
  await new Promise(r=>setTimeout(r,850));
  const result=await w.status();assert.equal(result.diskVerified,true);
  assert.equal(result.path,"C:\\Private\\result.txt");assert.deepEqual(w.searched,[73]);
  assert.doesNotMatch(JSON.stringify(result),/secret/);
  // A browser record without size evidence cannot verify the page's completed transfer.
  const row=w.records.get(73);row.totalBytes=-1;
  assert.equal((await w.status()).path,undefined);
  row.bytesReceived=11;assert.equal((await w.status()).path,undefined);
  row.bytesReceived=12;assert.equal((await w.status()).path,result.path);
  w.chrome.permissions.contains=async()=>false;
  const revoked=await w.status();
  assert.equal(revoked.path,undefined);assert.equal(revoked.standard,false);
  assert.equal(revoked.diskVerified,false);
});
test("two same-name concurrent downloads are ambiguous even when both complete",async()=>{
  const w=await download(true);w.item(1,"a");w.item(2,"b");
  const result=await w.status();assert.equal(result.association,"ambiguous");
  assert.equal(result.path,undefined);assert.deepEqual(w.searched,[]);
});

test("raw paths, unconfirmed messages, directory selections and tampered byte counts never reach the file element",async()=>{
  const w=await upload();await w.policy("standard",["files"]);
  await assert.rejects(w.command("file",{operation:"request",selector:"#f",path:"C:\\private.txt"}),/FILE_PATH_FORBIDDEN/);
  const {fileId}=await w.request();
  assert.equal((await w.popup({type:"dsb-approve-file",tabId:5,origin:"https://test.example",fileId,leaseId:w.lease.id,files:[selected]})).ok,false);
  for(const params of [{size:99},{webkitRelativePath:"folder/example.txt"},{path:"absolute"},{size:9000000}])
    assert.equal((await w.approve(fileId,[{...selected,...params}])).ok,false);
  assert.deepEqual(w.seen,["request"]);
});
