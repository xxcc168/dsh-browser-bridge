"use strict";

// Chrome sends prose as well as protocol errors. Accept a complete identifier only, including digits.
function extensionCode(message,fallback){
  if(typeof message!=="string")return fallback;
  const explicit=/^([A-Z][A-Z0-9_]{1,63})(?=[:：]|$)/.exec(message);
  if(explicit)return explicit[1];
  if(/^No document with id\b|^(?:Frame with ID \d+|The frame) (?:was |has been )?removed\b/i.test(message))return "STALE_DOCUMENT";
  return fallback;
}

// A worker error can already include its own prefix. Keep it exactly once across WebSocket, HTTP and MCP.
function codedError(code,message,extra={}){
  const text=String(message);
  const prefixed=text===code || text.startsWith(code+":") || text.startsWith(code+"：");
  return Object.assign(new Error(prefixed?text:code+": "+text),{code,...extra});
}
module.exports={extensionCode,codedError};
