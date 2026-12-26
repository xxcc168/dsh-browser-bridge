import assert from "node:assert/strict";
import {inflateSync} from "node:zlib";

// Check actual pixels, not just the acknowledgment or browser tab ID. First sample predictors are zero.
function checkPng(result,color) {
  const data=Buffer.from(result.dataUrl.split(",")[1],"base64");
  assert.equal(data.length,result.bytes);assert.equal(data.readUInt32BE(16),result.width);assert.equal(data.readUInt32BE(20),result.height);
  const chunks=[];
  for(let i=8;i<data.length;){
    const length=data.readUInt32BE(i);
    if(data.toString("ascii",i+4,i+8)==="IDAT")chunks.push(data.subarray(i+8,i+8+length));
    i+=12+length;
  }
  const pixels=inflateSync(Buffer.concat(chunks));
  if(color)assert.deepEqual([...pixels.subarray(1,4)],color);
}
export const captureHtml=`<div style="position:absolute;left:0;top:0;width:16px;height:16px;background:#1166cc"></div>
<div style="position:absolute;left:20px;top:650px;width:96px;height:60px;background:#185aa1"></div>
<div style="height:1600px"></div>`;
export async function verifyCapture({call,api,popup,tabId,workerEval,seed,until,homeTab}) {
  await popup(({grant})=>grant(tabId,"standard",["observe","snapshot","input","capture","viewport"]));
  // Earlier window-scope tests intentionally destroyed their second window. Create a fresh B here.
  const other=await workerEval("chrome.windows.create({url:'about:blank',focused:true}).then(w=>({id:w.id}))");
  try{
    const tabInA=()=>workerEval(`chrome.tabs.query({windowId:${seed.windowId},active:true}).then(([t])=>t.id)`);
    const focused=()=>workerEval("chrome.windows.getLastFocused().then(w=>w.id)");
    await workerEval(`chrome.tabs.update(${homeTab},{active:true}).then(()=>chrome.windows.update(${other.id},{focused:true})).then(()=>true)`);
    await until(async()=>await tabInA()===homeTab && await focused()===other.id,"B foreground, fixture background");
    const shot=await call("screenshot",{mode:"background"});
    checkPng(shot,[17,102,204]);
    const clipped=await call("screenshot",{mode:"clip",x:20,y:650,width:96,height:60});
    assert.equal(clipped.width,96);assert.equal(clipped.height,60);checkPng(clipped,[24,90,161]);
    const full=await call("screenshot",{mode:"full"});
    assert.ok(full.height>=1600);checkPng(full,[17,102,204]);
    const first=await call("screenshot",{mode:"full",tileHeight:640,offset:0});
    assert.equal(first.height,640);assert.equal(first.nextOffset,640);
    assert.equal((await call("screenshot",{mode:"full",maxPixels:2000},false)).code,"IMAGE_TOO_LARGE");
    assert.equal(await tabInA(),homeTab);assert.equal(await focused(),other.id);
    console.log("PASS real capture background, crop pixels, full and tiled dimensions, foreground unchanged");
    const base=await call("viewport",{operation:"measure"});
    const narrow=await call("viewport",{operation:"set",width:390,height:844,dpr:2});
    assert.equal(narrow.actual.width,390);assert.equal(narrow.actual.dpr,2);
    const high=await call("screenshot",{mode:"clip",x:20,y:650,width:96,height:60});
    assert.equal(high.width,192);assert.equal(high.height,120);checkPng(high,[24,90,161]);
    const restored=await call("viewport",{operation:"reset"});
    assert.equal(restored.verified,true);assert.equal(restored.actual.width,base.actual.width);assert.equal(restored.actual.height,base.actual.height);
    assert.equal(await tabInA(),homeTab);assert.equal(await focused(),other.id);
    console.log("PASS real viewport 390x844 at 2x, high DPI pixels, restored original dimensions");
    // Create incompressible pixels in this local document only, so the base64 exceeds the 4 MiB WS cap.
    await workerEval(`chrome.scripting.executeScript({target:{tabId:${tabId}},func:()=>{
      const c=document.createElement("canvas");c.width=1440;c.height=1024;
      c.style.cssText="position:absolute;left:0;top:0;width:1440px;height:1024px";
      const context=c.getContext("2d"),img=context.createImageData(c.width,c.height);
      for(let i=0;i<img.data.length;i+=4){
        img.data[i]=Math.random()*256;img.data[i+1]=Math.random()*256;img.data[i+2]=Math.random()*256;img.data[i+3]=255;
      }
      context.putImageData(img,0,0);c.id="noise";document.body.append(c);
    }}).then(()=>true)`);
    const large=await call("screenshot",{mode:"clip",x:0,y:0,width:1440,height:1024});
    checkPng(large);assert.ok(large.dataUrl.length>4*1024*1024);assert.ok(large.parts>1);
    const record=await api("/api/requests/"+large.requestId);
    assert.equal(record.data.result.retained,false);assert.doesNotMatch(JSON.stringify(record.data),/base64/);
    assert.equal((await api("/api/status")).data.connected,true);
    assert.equal(await tabInA(),homeTab);assert.equal(await focused(),other.id);
    console.log("PASS real transfer "+large.bytes+" PNG bytes in "+large.parts+" parts, no cache or focus change");
    await workerEval(`chrome.scripting.executeScript({target:{tabId:${tabId}},func:()=>document.getElementById('noise').remove()}).then(()=>true)`);
  } finally {await workerEval("chrome.windows.remove("+other.id+").then(()=>true)");}
}
