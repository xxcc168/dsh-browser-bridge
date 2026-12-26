import assert from "node:assert/strict";
import {createServer} from "node:http";
import {once} from "node:events";
import {BridgeClient} from "../lib/runtime.js";

// The caller owns a disposable browser, both windows and the random-port bridge. No personal tabs or external searches.
export async function verifySearchAndMovedTabs({base,api,workerEval,tabId,windowA,windowB}) {
  const movable=await api("/api/tabs",{url:base+"/test?drag"});assert.equal(movable.status,200);
  const movedId=movable.data.id;
  await workerEval(`chrome.tabs.move(${movedId},{windowId:${windowB},index:-1})`);
  assert.equal((await api(`/api/tabs/${movedId}/navigate`,{url:"about:blank"})).data.code,"WINDOW_SCOPE_MISMATCH");
  assert.equal(await workerEval(`chrome.tabs.get(${movedId}).then(t=>t.windowId)`),windowB);
  console.log("PASS real user tab move: the task does not follow its tab to B");

  // Substitute only the search engine destination at the HTTP boundary; the adapter, browser tab,
  // DOM extraction and successful-search cleanup are real. No search terms are sent to the public internet.
  let screen="search",created=0;
  const engine=createServer((req,res)=>{
    // Use explicit HTML for every fixture. Chromium may otherwise treat a bare <li> response as plain text.
    res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});
    // Exercise a replacement during the actual page waiter and a challenge rendered after initial load.
    if(req.url==="/switch")return res.end('<script>setTimeout(()=>location.replace("/results"),240)</script>');
    if(req.url==="/challenge"){
      return res.end('<body><script>setTimeout(()=>document.body.innerText="请完成安全验证 · PRIVATE_MARKER",160)</script></body>');
    }
    if(req.url==="/results")return res.end('<li class="b_algo"><h2><a href="/ok">New document</a></h2></li>');
    if(req.url!=="/search")return res.end("");
    // A slow navigation must not be mistaken for a native modal before the first document commits.
    setTimeout(()=>{
      res.end('<li class="b_algo"><h2><a href="/result">Local fixture</a></h2><p>Local result</p></li>');},1900);
  });
  engine.listen(0,"127.0.0.1");await once(engine,"listening");
  const client=new BridgeClient({url:base,autoStart:false}),originalFetch=globalThis.fetch;
  const run=(name,args,agentId="independent-window-B")=>client.run(name,{...args,agentId});
  const search=(name,args)=>run(name,args,"search-window-A");let searchTab;
  try {
    // An unsuccessful first claim must not pin this second task to A. Its first successful open chooses B.
    await assert.rejects(run("browser_read",{tabId}),e=>e.code==="TAB_OCCUPIED");
    const unbound=await run("browser_tabs",{});assert.ok(unbound.content.includes("窗口:"+windowA) && unbound.content.includes("窗口:"+windowB));
    const anchor=(await run("browser_open",{windowId:windowB,url:base+"/test?anchor"})).data;
    assert.equal(anchor.windowId,windowB);await run("browser_close",{tabId:anchor.id});
    const first=(await search("browser_open",{windowId:windowA,url:base+"/test?search-anchor"})).data;
    await search("browser_close",{tabId:first.id});
    assert.equal(await workerEval("chrome.windows.getLastFocused().then(w=>w.id)"),windowB);
    globalThis.fetch=async (url,options)=>{
      if(String(url)===base+"/api/tabs" && options?.method==="POST") {
        const body=JSON.parse(options.body);
        if(body.url.startsWith("https://www.bing.com/search?")) {
          created++;
          const response=await originalFetch(url,{...options,body:JSON.stringify({...body,url:"http://127.0.0.1:"+engine.address().port+"/"+screen})});
          searchTab=await response.clone().json();return response;
        }
      }
      return originalFetch(url,options);
    };
    const results=await search("browser_search",{engine:"bing",query:"local fixture"});
    assert.equal(results.data.results[0].title,"Local fixture");assert.equal(searchTab.windowId,windowA);
    assert.ok(await workerEval(`chrome.tabs.query({windowId:${windowA}}).then(ts=>ts.every(t=>t.id!==${searchTab.id}))`));
    assert.equal(await workerEval("chrome.windows.getLastFocused().then(w=>w.id)"),windowB);
    const listed=await run("browser_tabs",{});assert.ok(listed.content.includes("窗口:"+windowB) && !listed.content.includes("窗口:"+windowA));
    console.log("PASS real search: A survives its last lease, local result extracted, search tab closed, B remains foreground for the user");

    screen="switch";
    const replaced=await search("browser_search",{engine:"bing",query:"local fixture"});
    assert.equal(replaced.data.results[0].title,"New document");assert.equal(created,2);
    screen="challenge";
    await assert.rejects(search("browser_search",{engine:"bing",query:"local fixture"}),err=>{
      assert.equal(err.code,"SEARCH_VERIFICATION_REQUIRED");assert.equal(err.details.tabId,searchTab.id);
      assert.ok(err.details.preserved&&err.details.requiresUserAction);
      assert.doesNotMatch(JSON.stringify(err.details),/PRIVATE_MARKER/);return true;
    });
    const retained=await search("browser_session_status",{tabId:searchTab.id});
    assert.ok(retained.data.canRead);assert.equal(created,3);
    await search("browser_close",{tabId:searchTab.id});
    console.log("PASS real search: replaced document, no duplicate search, delayed verification retained with private text excluded");

    // A headless browser has no visible desktop; verify the actual PNG and selected tab, not OS foreground ownership.
    const shot=await api(`/api/tabs/${tabId}/screenshot`);
    assert.equal(shot.status,200);assert.match(shot.data.dataUrl,/^data:image\/png;base64,/);
    assert.ok(await workerEval(`chrome.tabs.query({windowId:${windowA},active:true}).then(([t])=>t.id===${tabId})`));

    const countA=()=>workerEval(`chrome.tabs.query({windowId:${windowA}}).then(ts=>ts.length)`),before=await countA();
    await workerEval(`chrome.windows.remove(${windowB})`);
    await assert.rejects(run("browser_open",{url:base+"/test?never"}),e=>e.code==="WINDOW_SCOPE_CLOSED");
    assert.equal(await countA(),before);console.log("PASS real closed window: no fallback tab created in the remaining window");
  }finally{globalThis.fetch=originalFetch;client.close();await new Promise(resolve=>engine.close(resolve));}
}
