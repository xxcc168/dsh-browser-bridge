// One-way, fixed-size replay signatures avoid retaining original typed or evaluated text.
async function digestText(value) {
  const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,"0")).join("");
}
// Keep each frame below the bridge's existing four MiB message limit.
// SHA-256 covers the exact canonical base64 sequence and needs no extra browser permission.
async function sendImage(sock,msg,result,captureEpoch) {
  const {dataUrl,...metadata}=result,prefix="data:image/png;base64,",size=512*1024;
  if(!dataUrl?.startsWith(prefix))throw new Error("INVALID_IMAGE");
  const data=dataUrl.slice(prefix.length),chars=data.length;
  if(chars>16*1024*1024)throw new Error("IMAGE_TOO_LARGE: 单次 PNG 最多 12 MiB，请降低分辨率或分区截图");
  const valid=()=>{
    if(sock!==ws || sock.readyState!==WebSocket.OPEN)throw new Error("CONNECTION_CHANGED");
    if(msg.deadline && Date.now()>=msg.deadline)throw new Error("DEADLINE_EXCEEDED: 图片传输超时");
    if(tabGeneration(msg.command.tabId)!==captureEpoch)throw new Error("STALE_PAGE: 截图后文档或授权发生变化");
    ownsCommand(msg);
  };
  valid();await checkCaptureOrigins(msg.command.tabId);valid();
  if(chars<=size || !msg.transferId) {
    if(chars>3*1024*1024)throw new Error("UPGRADE_REQUIRED: 请使用支持图片分块的桥接服务");
    return send(sock,{type:"response",id:msg.id,ok:true,data:result});
  }
  const digest=await digestText(data);
  const total=Math.ceil(chars/size);
  for(let index=0;index<total;index++) {
    while(sock.bufferedAmount>2*1024*1024){valid();await new Promise(resolve=>setTimeout(resolve,8));}
    valid();
    send(sock,{type:"imagePart",id:msg.id,leaseId:msg.leaseId,tabId:msg.command.tabId,
      transferId:msg.transferId,index,total,digest,chars,payload:data.slice(index*size,(index+1)*size)});
  }
  valid();send(sock,{type:"response",id:msg.id,ok:true,data:{...metadata,transferId:msg.transferId}});
}
