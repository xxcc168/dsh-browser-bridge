// Only the visible rows of the bound component are candidates. No JS model, history or transport interception.
featureGroups.set("terminalRead",{label:"终端输出（当前可见行）",capability:"terminal-read-v1",read:true,debug:false});
function visibleTerminalRows(preservePrompt=false){
  const root=document.querySelector(".xterm");
  if(!root || document.querySelectorAll(".xterm").length!==1)return {error:"TERMINAL_AMBIGUOUS"};
  const visible=el=>{
    if(!el.getClientRects().length)return false;
    const box=el.getBoundingClientRect(),style=getComputedStyle(el);
    return style.visibility==="visible" && style.opacity!=="0" && box.right>0 && box.left<innerWidth &&
      box.bottom>0 && box.top<innerHeight && !el.closest('[hidden],[aria-hidden="true"]:not(.xterm-rows),[inert]');
  };
  if([...document.querySelectorAll('input[type="password"]')].some(visible))return {source:"protected",sensitive:true};
  let source="dom",nodes=[...root.querySelectorAll(".xterm-rows > div")].filter(visible);
  if(!nodes.length){
    source="aria";nodes=[...root.querySelectorAll(".xterm-accessibility-tree [role=listitem]")].filter(visible);
  }
  if(!nodes.length)return {source:root.querySelector(".xterm-screen canvas")?"canvas":"none",lines:[]};
  let truncated=nodes.length>120;
  const lines=nodes.slice(-120).map(row=>{
    // A trailing prompt space becomes an interior space when the terminal echoes text.
    // Preserve it only for proof. Public reads and their incremental cursors stay normalized.
    const raw=row.innerText.replace(/\u00a0/g," ").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,"");
    const text=preservePrompt?raw:raw.trimEnd();
    if(text.length>1024)truncated=true;
    return text.slice(0,1024);
  });
  while(lines.length && !lines.at(-1).trimEnd())lines.pop();
  return {source,lines,truncated};
}

// Redaction is deliberately conservative. Keep only digests between reads; no scrollback is archived.
function screenText(raw){
  const lines=raw.lines || [];
  if(raw.sensitive || lines.some(s=>/-----BEGIN .*PRIVATE KEY-----/.test(s)) ||
    /(?:password|passphrase|(?:verification|security) code|otp|pin|密码|口令|验证码|动态码|密钥)\s*[:：?]?\s*$/i.test(lines.at(-1) || ""))
    return {source:raw.source,sensitive:true,lines:[],truncated:false};
  const secret=/(?:\b(?:access[ _-]?token|token|secret|password|passwd|authorization|api[ _-]?key|cookie|login_account|login_to|private[ _-]?key)\s*[:=]|\bbearer\s+\S+|(?:密码|令牌|密钥|验证码)\s*[:：=])/i;
  const safe=lines.map(s=>secret.test(s)?"[已隐藏敏感行]":s);
  return {source:raw.source,lines:safe,truncated:!!raw.truncated,redacted:safe.some((s,i)=>s!==lines[i])};
}
async function terminalScreen(cmd,tab,binding,preservePrompt=false){
  checkSite(tab.id,tab.url,true,"terminalRead");
  const snapshot=screenText(await terminalInject(binding,visibleTerminalRows,[preservePrompt]));
  const {view}=await checkedTerminal(cmd,tab);
  if(!view.clear)throw Error("TERMINAL_REGION_OBSCURED");
  checkSite(tab.id,tab.url,true,"terminalRead");
  return snapshot;
}
async function readTerminal(cmd,tab){
  checkSite(tab.id,tab.url,true,"terminalRead");
  const {binding:b,view}=await checkedTerminal(cmd,tab);
  // A visible child may be fully behind a parent dialog. Refuse before obtaining its output.
  if(!view.clear)throw Error("TERMINAL_REGION_OBSCURED");
  const prior=cmd.cursor!==undefined?b.lastRead:null;
  if(cmd.cursor!==undefined && (!prior || prior.cursor!==cmd.cursor))throw Error("TERMINAL_CURSOR_EXPIRED");
  const max=cmd.maxText??4096;
  if(!Number.isInteger(max) || max<256 || max>8192 ||
    (cmd.expect!==undefined && (typeof cmd.expect!=="string" || !cmd.expect.length || cmd.expect.length>160)))
    throw Error("INVALID_ARGUMENT");
  const snap=await terminalScreen(cmd,tab,b);
  const meta={source:snap.source,verified:false,execution:"unknown"};
  if(snap.sensitive || !snap.lines.length){
    delete b.lastRead;
    return {...meta,state:snap.sensitive?"sensitive":"unavailable",automaticRetryAllowed:false};
  }
  const ids=await Promise.all(snap.lines.map(digestText));
  const matches=prior && prior.source===snap.source && !prior.truncated && !snap.truncated &&
    prior.ids.every((id,i)=>id===ids[i]);
  const state=!prior?"snapshot":!matches?"replaced":ids.length===prior.ids.length?"unchanged":"appended";
  const raw=snap.lines.slice(matches?prior.ids.length:0).join("\n"),truncated=snap.truncated || raw.length>max;
  const text=raw.slice(-max),redacted=raw.includes("[已隐藏敏感行]");
  await terminalGuard(cmd,tab)();
  if(terminalBindings.get(tab.id)!==b)throw Error("TERMINAL_BINDING_EXPIRED");
  const cursor=crypto.randomUUID();
  b.lastRead={source:snap.source,cursor,ids,truncated};
  return {...meta,cursor,text,state,redacted,truncated,window:"visible_tail",
    ...(cmd.expect!==undefined?{markerSeen:state==="appended" && !truncated && !redacted && text.includes(cmd.expect)}:{})};
}
