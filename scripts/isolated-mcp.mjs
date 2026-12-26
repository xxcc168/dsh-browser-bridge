import {createServer} from "node:http";
import {once} from "node:events";
import assert from "node:assert/strict";

// Only the disposable browser harness invokes this wrapper. Route search navigation to loopback
// while preserving the production MCP registration, parsing, lease acquisition and extraction code.
const base=process.env.DSH_BRIDGE_URL;
assert.equal(new URL(base).hostname,"127.0.0.1");
const engine=createServer((_req,res)=>{
  res.writeHead(200,{"Content-Type":"text/html;charset=utf-8"});
  res.end('<ol><li class="b_algo"><h2><a href="/result">DSH local fixture</a></h2><p>Isolated response</p></li></ol>');
});
engine.listen(0,"127.0.0.1");await once(engine,"listening");engine.unref();
const original=globalThis.fetch;
globalThis.fetch=async (url,options)=>{
  if(String(url)===base+"/api/tabs" && options?.method==="POST") {
    const data=JSON.parse(options.body);
    if(data.url?.startsWith("https://www.bing.com/search?")) {
      data.url="http://127.0.0.1:"+engine.address().port+"/search";
      return original(url,{...options,body:JSON.stringify(data)});
    }
    assert.equal(new URL(data.url).hostname,"127.0.0.1","only loopback fixtures are allowed");
  }
  return original(url,options);
};
await import("../examples/mcp-server.mjs");
