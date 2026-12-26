"use strict";
// Shared by the HTTP service and all adapters. A version number alone never grants access.
const capabilities=["atomic-session-v1","native-dialog-v1","task-window-v1","site-policy-v1","shared-debugger-v1","observation-v1"];
function requiredCapability(action,params={}) {
  if(action==="dialog" || action==="dialoghandle")return "native-dialog-v1";
  if(action==="observe" || action==="events" || params.observationId!==undefined)return "observation-v1";
  return null;
}
function requirements(action,params={}) {
  const steps=action==="batch" && Array.isArray(params.steps)?params.steps:[{...params,action}];
  return [...new Set(steps.map(step=>step && requiredCapability(step.action,step)).filter(Boolean))];
}
module.exports={capabilities,requirements};
