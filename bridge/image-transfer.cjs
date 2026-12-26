"use strict";
const {createHash}=require("node:crypto");
const partChars=512*1024,maxChars=16*1024*1024;
function invalid() {
  throw Object.assign(new Error("IMAGE_TRANSFER_INVALID: 截图分段不完整、校验失败或控制已变化"),{code:"IMAGE_TRANSFER_INVALID",statusCode:502,definitive:true});
}
// The service never opens a transfer on its own. It belongs to an existing socket and pending command.
function acceptImagePart(request,part) {
  if((request.action!=="screenshot" && !request.vision) || !request.transferId || request.transferId!==part.transferId ||
    request.leaseId!==part.leaseId || request.tabId!==part.tabId ||
    !Number.isInteger(part.chars) || part.chars<32 || part.chars>maxChars || part.chars%4 ||
    !Number.isInteger(part.index) || part.index<0 || part.index>=part.total ||
    part.total!==Math.ceil(part.chars/partChars) || !/^[0-9a-f]{64}$/.test(part.digest) ||
    typeof part.payload!=="string" || part.payload.length!==Math.min(partChars,part.chars-partChars*part.index) ||
    !/^[a-zA-Z0-9+/]+={0,2}$/.test(part.payload) || (part.index!==part.total-1 && part.payload.includes("=")))invalid();
  const image=request.image ??= {chars:part.chars,digest:part.digest,pieces:[],hash:createHash("sha256")};
  if(image.chars!==part.chars || image.digest!==part.digest || part.index!==image.pieces.length)invalid();
  image.hash.update(part.payload);image.pieces.push(part.payload);
}
function finishImage(request,metadata) {
  const image=request.image;
  if(!image || !request.transferId || metadata?.transferId!==request.transferId || metadata?.dataUrl!==undefined ||
     image.pieces.length!==Math.ceil(image.chars/partChars) || image.hash.digest("hex")!==image.digest)invalid();
  const base64=image.pieces.join("");
  if(base64.length!==image.chars || !base64.startsWith("iVBORw0KGgo"))invalid();
  const {transferId,...data}=metadata;
  delete request.image;
  return {...data,parts:image.pieces.length,dataUrl:"data:image/png;base64,"+base64};
}
module.exports={acceptImagePart,finishImage};
