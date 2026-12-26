"use strict";
const {spawn}=require("node:child_process");
const {join}=require("node:path");

// The helper is shipped with the bridge. There is no package install, network fallback or temporary image file.
function recognizeLocally(dataUrl,ctx){
  const unavailable=reason=>({state:"unavailable",reason,lines:[]});
  if(process.platform!=="win32")return Promise.resolve(unavailable("platform"));
  const base64=dataUrl?.split(",")[1];
  if(!base64?.startsWith("iVBORw0KGgo") || base64.length>6990508)return Promise.resolve(unavailable("image"));
  const header=Buffer.from(base64.slice(0,32),"base64");
  if(header.length!==24 || header.readUInt32BE(16)*header.readUInt32BE(20)>3200000)
    return Promise.resolve(unavailable("dimensions"));
  const timeout=Math.min(12000,ctx.deadline-Date.now());
  if(ctx.signal.aborted || timeout<=0)return Promise.resolve(unavailable("cancelled"));
  return new Promise(resolve=>{
    const exe=join(process.env.SystemRoot || "C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
    const child=spawn(exe,["-NoProfile","-NonInteractive","-File",join(__dirname,"terminal-ocr.ps1")],
      {windowsHide:true,stdio:["pipe","pipe","ignore"],shell:false});
    let content="",settled=false;
    const finish=result=>{
      if(settled)return;
      settled=true;clearTimeout(timer);ctx.signal.removeEventListener("abort",cancel);
      if(child.exitCode===null)child.kill();
      resolve(result);
    };
    const cancel=()=>finish(unavailable("cancelled"));
    const timer=setTimeout(()=>finish(unavailable("timeout")),timeout);
    ctx.signal.addEventListener("abort",cancel,{once:true});
    child.on("error",()=>finish(unavailable("engine")));
    child.stdin.on("error",()=>finish(unavailable("engine")));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data",chunk=>{content+=chunk;if(content.length>64000)finish(unavailable("output_limit"));});
    child.once("close",code=>{
      try{
        if(code)throw Error();
        const data=JSON.parse(content);
        if(!Array.isArray(data.lines) || !data.lines.every(t=>typeof t==="string"))throw Error();
        finish({state:data.lines.length?"recognized":"empty",language:data.language,lines:data.lines,truncated:!!data.truncated});
      }catch{finish(unavailable("engine"));}
    });
    child.stdin.end(base64);
  });
}
module.exports={recognizeLocally};
