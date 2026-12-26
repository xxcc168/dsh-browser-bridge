// Use the xterm cursor's own vertical position, never a caller-supplied crop. Without a usable
// anchor the fallback is the visible xterm screen itself, subject to terminalVision's size limit.
function terminalInputStrip(){
  const box=document.querySelector(".xterm-screen")?.getBoundingClientRect();
  const caret=document.querySelector(".xterm-cursor") || document.querySelector("textarea.xterm-helper-textarea");
  const anchor=caret?.getBoundingClientRect();
  if(!box)return {error:"TERMINAL_CANVAS_UNAVAILABLE"};
  // Keep the CSS border outside the crop. Fractional frame edges can share a pixel with the
  // surrounding toolbar. The normal cross-frame overlay checks still apply to every sample.
  const total=Math.floor(box.bottom)-Math.ceil(box.top)-2;
  const width=Math.floor(box.right)-Math.ceil(box.left)-2;
  if(width<16 || total<12)return {error:"INVALID_TERMINAL_REGION"};
  const anchored=anchor && anchor.top>=box.top && anchor.top<box.bottom &&
    anchor.left>=box.left && anchor.left<box.right;
  const height=anchored?Math.min(128,total):total;
  const y=anchored?Math.max(0,Math.min(total-height,Math.round(anchor.top-box.top)-48)):0;
  return {region:{x:1,y:y+1,width,height}};
}
function enableTerminalScreenGuard(tab){
  const rule=ruleFor(tab.id,tab.url);
  return rule.mode==="standard" && rule.allow.includes("terminalVision") && rule.allow.includes("capture");
}
// Bounded row/column checksums only determine whether a short wait for a cursor blink is useful.
// They never authorize a dispatch. Only the exact original image digest can do that.
async function terminalScreenAxes(shot){
  const raw=atob(shot.dataUrl.slice(shot.dataUrl.indexOf(",")+1)),bytes=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
  const image=await createImageBitmap(new Blob([bytes],{type:"image/png"}));
  try{
    const {width,height}=image,canvas=new OffscreenCanvas(width,height);
    const ctx=canvas.getContext("2d",{willReadFrequently:true});
    ctx.drawImage(image,0,0);
    const pixels=new Uint32Array(ctx.getImageData(0,0,width,height).data.buffer);
    const cols=new Uint32Array(width),rows=new Uint32Array(height);
    for(let y=0,i=0;y<height;y++)for(let x=0;x<width;x++,i++){
      cols[x]=Math.imul(cols[x]^pixels[i],16777619);
      rows[y]=Math.imul(rows[y]^pixels[i],16777619);
    }
    return {cols,rows};
  }finally{image.close();}
}
function changedSpan(a,b){
  if(a.length!==b.length)return Infinity;
  let first=0,last=a.length-1;
  while(first<=last && a[first]===b[first])first++;
  while(last>=first && a[last]===b[last])last--;
  return last-first+1;
}
function cursorSizedChange(before,after){
  const w=changedSpan(before.axes.cols,after.axes.cols),h=changedSpan(before.axes.rows,after.axes.rows);
  return w<=24*before.dpr && h<=36*before.dpr;
}
async function terminalGuardSample(cmd,tab,b,region){
  // Never keep image data across user review. Bind the local digest to the same screen geometry.
  const {shot,clip}=await captureTerminalClip(cmd,tab,b,region);
  const axes=await terminalScreenAxes(shot);
  return {region,geometry:JSON.stringify(clip),hash:await digestText(shot.dataUrl),axes,dpr:clip.dpr};
}
async function startTerminalScreenGuard(cmd,tab,b){
  if(!enableTerminalScreenGuard(tab))return null;
  const {region}=await terminalInject(b,terminalInputStrip);
  return terminalGuardSample(cmd,tab,b,region);
}
async function checkTerminalScreenGuard(cmd,tab,b,baseline){
  if(!baseline)return;
  const until=Math.min(Date.now()+850,cmd.deadline??Infinity,b.delivery.expiresAt);
  do{
    const sample=await terminalGuardSample(cmd,tab,b,baseline.region);
    if(sample.geometry!==baseline.geometry)break;
    if(sample.hash===baseline.hash)return;
    if(!cursorSizedChange(baseline,sample))break;
    await inputPause(75);
  }while(Date.now()<until);
  throw Error("TERMINAL_SCREEN_CHANGED: 终端输入区域已变化，未发送回车，请核对当前行");
}
