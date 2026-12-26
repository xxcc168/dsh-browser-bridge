import assert from "node:assert/strict";
import {createServer} from "node:http";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

// A visual terminal simulation only. No real account, credential, shell or remote connection.
const parent=`<!doctype html><meta charset="utf-8"><title>PRIVATE_TITLE</title>
<style>body{margin:0;font:16px system-ui;background:#e7eef5}header{padding:12px}iframe{border:0;width:90vw;height:340px;margin:6px 24px;background:white}</style>
<header>DSH · 本机终端样本　<input placeholder="普通查询框"></header>
<iframe title="演示会话" src="/koko/connect/?token=PRIVATE_TOKEN"></iframe>`;
const inner=`<!doctype html><meta charset="utf-8"><title>PRIVATE_CHILD</title>
<style>body{margin:8px;font:16px system-ui}.xterm{position:relative}.xterm-screen{width:560px;height:170px;background:#102835}
canvas{position:absolute;top:0;left:0}.xterm-helper-textarea{opacity:0;position:absolute;width:1px;height:1px;pointer-events:none}</style>
<div class="xterm"><div class="xterm-screen"><canvas width="560" height="170"></canvas><canvas width="560" height="170"></canvas></div>
<div class="xterm-viewport"></div><textarea class="xterm-helper-textarea" aria-label="Terminal input"></textarea></div>`;
export async function verifyTerminals({base,root,popup,workerEval,until,delay,connection,temporary}){
  const server=createServer((req,res)=>{
    res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"});
    res.end(req.url.startsWith("/luna/")?parent:req.url.startsWith("/koko/connect/")?inner:"");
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
    tabId=(await call("open",{url:origin+"/luna/?login_to=PRIVATE_HOST&login_account=PRIVATE_ACCOUNT",active:true})).id;
    const terminal=(operation,params={},code)=>call("terminal",{tabId,operation,...params},code);
    await call("wait",{tabId,selector:"iframe",state:"visible",timeout:5000});
    const inspect=await until(async()=>{const s=await terminal("inspect");return s.terminals.length===1&&s;},"nested terminal");
    assert.equal(inspect.kind,"jumpserver-luna");assert.equal(inspect.terminals[0].component,"koko-xterm");
    assert.equal(inspect.terminals[0].canvasLayers,2);assert.equal(inspect.terminals[0].textRows,false);
    const frames=await call("frames",{tabId}),status=await call("session_status",{tabId});
    assert.doesNotMatch(JSON.stringify([inspect,frames,status.tab,await call("tabs")]),/PRIVATE|login_to|login_account|token=/);
    const receipt=await call("request_status",{requestId:inspect.requestId});
    assert.equal(receipt.result.retained,false);
    console.log("PASS G1 · same-origin KoKo iframe, xterm canvas, no connection identifiers or cached results");
  }finally{
    if(tabId!==undefined)await call("close",{tabId}).catch(()=>{});
    await client.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  }
}
