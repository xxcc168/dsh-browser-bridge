// Project successful replies only after transport, capability and ownership checks have finished.
// Keep the original data for library consumers. HTTP, lease renewal and error payloads stay unchanged.
function wantsFull(full){
  return full ?? (process.env.DSH_BRIDGE_FULL_STATUS==="1");
}

export function statusOutput(data,full) {
  if(wantsFull(full) || !data.taskWindowAvailable || !data.versionsMatch)
    return {content:JSON.stringify(data),data};
  // The negotiated set is the only list that signals what all three peers can actually use.
  const {capabilities,extension,instanceId,lastHeartbeatAt,expectedExtensionVersion,...brief}=data;
  brief.extension={version:extension.version,protocolVersion:extension.protocolVersion};
  return {content:JSON.stringify(brief),data};
}

// Only a verified, matching claim has an ordinary summary. Keep failure and recovery diagnostics intact.
export function sessionOutput(data,full){
  if(wantsFull(full) || !data.verified || data.state!=="active" || !data.versions?.bridgeMatches ||
     data.versions.extensionMatches===false || data.pageBlocked)
    return {content:JSON.stringify(data),data};
  const {instanceId,capabilityScope,...brief}=data;
  if(data.tab && data.tab.generation===data.tabGeneration){
    brief.tab={...data.tab};
    delete brief.tab.generation;
  }
  if(data.controlGeneration===data.sessionId)delete brief.controlGeneration;
  if(data.site?.features){
    const {features,...site}=data.site;
    // Missing grants are already represented by allow. Keep explicit reasons for unusable grants.
    site.available=Object.keys(features).filter(k=>features[k].allowed && features[k].available);
    site.unavailable=Object.fromEntries(Object.entries(features)
      .filter(([k,v])=>!site.available.includes(k) && (v.allowed || site.allow?.includes(k)))
      .map(([k,v])=>[k,v.reason || "UNKNOWN"]));
    if(site.debugger){
      site.debugger={...site.debugger};
      delete site.debugger.generation;
    }
    brief.site=site;
  }
  return {content:JSON.stringify(brief),data};
}
