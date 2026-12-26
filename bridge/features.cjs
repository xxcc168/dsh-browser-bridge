"use strict";
// Shared by the HTTP service and all adapters. A version number alone never grants access.
const capabilities=["atomic-session-v1","native-dialog-v1","task-window-v1","site-policy-v1","shared-debugger-v1","observation-v1","snapshot-v1","input-v1","capture-v1","viewport-v1","files-v1","downloads-v1","handoff-v1","search-probe-v1","terminal-v1","frame-input-v1","terminal-read-v1","terminal-input-v1","terminal-vision-v1","terminal-prefill-v1"];
// A waiting task needs cooperation from both peers to avoid stranding the line or duplicating Enter.
capabilities.push("terminal-quick-v1","terminal-screen-guard-v1");
function requiredCapabilities(action,params) {
  const flags=[];
  if(action==="terminal")flags.push("terminal-v1");
  // A peer that only understands manual entry must not accidentally accept a prefill write.
  // The screen guard is optional per site, but the peer must know how to enforce the site's choice.
  if(action==="terminal" && params.operation==="prefill")flags.push("terminal-prefill-v1","terminal-screen-guard-v1");
  if(action==="terminal" && params.waitForApprovalMs!==undefined)flags.push("terminal-quick-v1");
  if(action==="terminal" && ["prepare","prefill","send"].includes(params.operation))flags.push("terminal-input-v1","terminal-read-v1");
  if(action==="terminal" && (params.operation==="download" || params.intent==="download"))flags.push("downloads-v1");
  if(action==="terminal" && ["vision","visionResult"].includes(params.operation))
    flags.push("terminal-vision-v1","capture-v1","terminal-read-v1");
  if(action==="terminal" && params.operation==="file")flags.push("terminal-input-v1","terminal-read-v1","files-v1");
  if(action==="terminal" && params.operation==="read")flags.push("terminal-read-v1");
  if(params.frameId && params.mode==="trusted")flags.push("frame-input-v1");
  // The original search flow remains available while older peers reconnect.
  if((action==="wait" && params.searchProbe===true) || (action==="extract" && params.searchProbe==="heading") ||
    (action==="close" && params.expectedGeneration!==undefined))flags.push("search-probe-v1");
  if(action==="dialog" || action==="dialoghandle")flags.push("native-dialog-v1");
  if(action==="observe" || action==="events" || params.observationId!==undefined)flags.push("observation-v1");
  if(action==="snapshot" || params.strict || params.ref || params.role!==undefined || params.name!==undefined)flags.push("snapshot-v1");
  if(action==="drag" || (["click","type","key","hover"].includes(action) &&
    (params.mode==="trusted" || params.ref || params.role || params.name || params.editor || params.root || params.basisId)))flags.push("input-v1");
  if(action==="screenshot" && params.mode!==undefined && params.mode!=="foreground")flags.push("capture-v1");
  if(action==="viewport")flags.push("viewport-v1");
  if(action==="file")flags.push("files-v1");
  if(action==="download" || params.downloadId!==undefined)flags.push("downloads-v1");
  if(action==="finish" || action==="keep" || (action==="open" && params.temporary===true))flags.push("handoff-v1");
  return flags;
}
function requirements(action,params={}) {
  const steps=action==="batch" && Array.isArray(params.steps)?params.steps:[{...params,action}];
  return [...new Set(steps.flatMap(step=>step?requiredCapabilities(step.action,step):[]))];
}
module.exports={capabilities,requirements};
