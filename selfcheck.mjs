import assert from "node:assert/strict";
import {readFileSync,existsSync} from "node:fs";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
import {apply} from "./lib/index.js";
import {manifest,TOOL_CONCURRENCY,validate,resolveBridgeDir} from "./lib/runtime.js";
import {CLI_TOOLS} from "./examples/cli.mjs";
const registrations=[],disposals=[];
apply({tools:{register:t=>registrations.push(t)},on:(_event,fn)=>disposals.push(fn)},
  {profile:"all",autoStart:false,port:8765,requestTimeoutMs:60000,searchEngine:"bing",searchMaxResults:8});
try {
  const names=manifest.tools.map(t=>t.name).sort();
  assert.equal(new Set(names).size,names.length);
  assert.equal(names.length,35,"public tool inventory including browser_terminal");
  // Subsets must be unambiguous and keep the recovery path available.
  for(const selected of Object.values(manifest.profiles)){
    assert.equal(new Set(selected).size,selected.length);
    assert.ok(selected.every(name=>names.includes(name)));
    for(const tool of ["browser_status","browser_session","browser_session_status","browser_request_status"])
      assert.ok(selected.includes(tool));
  }
  assert.deepEqual(registrations.map(t=>t.name).sort(),names);
  assert.deepEqual(CLI_TOOLS.map(t=>"browser_"+t).sort(),names);
  for(const spec of manifest.tools) {
    const registered=registrations.find(t=>t.name===spec.name);
    assert.deepEqual(Object.keys(registered.parameters.properties).sort(),Object.keys(spec.inputSchema.properties).sort());
    assert.deepEqual((registered.parameters.required || []).sort(),[...spec.inputSchema.required].sort());
    assert.equal(TOOL_CONCURRENCY[spec.name],spec.concurrencySafe);
    assert.equal(typeof registered.isConcurrencySafe,"function");
  }
  assert.equal(TOOL_CONCURRENCY.browser_eval,false);
  const pkg=JSON.parse(readFileSync(new URL("./package.json",import.meta.url),"utf8"));
  const lock=JSON.parse(readFileSync(new URL("./package-lock.json",import.meta.url),"utf8"));
  assert.equal(pkg.version,manifest.version);
  // A single policy feeds both server and adapter; keep five-minute retention distinct from tool deadlines.
  assert.deepEqual(manifest.controlPolicy,{leaseMs:300000,idleMs:300000,renewIntervalMs:20000});
  assert.equal(lock.version,pkg.version);assert.equal(lock.packages[""].version,pkg.version);
  assert.ok(pkg.files.includes("lib"));assert.ok(pkg.files.includes("tools.manifest.json"));
  for(const path of ["bridge","extension","examples"])assert.ok(pkg.files.includes(path));
  assert.deepEqual(lock.packages[""].dependencies,pkg.dependencies);
  assert.deepEqual(lock.packages[""].engines,pkg.engines);
  const originalDir=process.env.DSH_BROWSER_BRIDGE_DIR;
  try {
    delete process.env.DSH_BROWSER_BRIDGE_DIR;
    assert.equal(resolveBridgeDir(),resolve(fileURLToPath(new URL("./bridge",import.meta.url))));
  } finally {
    if(originalDir!==undefined)process.env.DSH_BROWSER_BRIDGE_DIR=originalDir;
  }
  const require=createRequire(new URL("./bridge/bridge.js",import.meta.url));
  assert.equal(require("ws/package.json").version,lock.packages["node_modules/ws"].version);
  assert.equal(require("./package.json").type,"commonjs");
  const extension=JSON.parse(readFileSync(new URL("./extension/manifest.json",import.meta.url),"utf8"));
  // Chrome forbids optional debugger permission; the required declaration must stay version-aligned.
  assert.equal(extension.version,pkg.version);
  assert.ok(extension.permissions.includes("debugger"));
  assert.deepEqual(extension.optional_permissions,["downloads"]);
  assert.ok(!extension.permissions.includes("downloads"));
  // Check the actual worker import graph and every static resource referenced from the popup.
  const worker=readFileSync(new URL("./extension/"+extension.background.service_worker,import.meta.url),"utf8");
  const popup=readFileSync(new URL("./extension/"+extension.action.default_popup,import.meta.url),"utf8");
  const scripts=[...worker.matchAll(/importScripts\(([^)]+)\)/g)].flatMap(match=>JSON.parse("["+match[1]+"]"));
  for(const match of popup.matchAll(/(?:src|href)="([^"]+)"/g))scripts.push(match[1]);
  assert.ok(scripts.includes("site-policy.js") && scripts.includes("handoff.js"));
  for(const file of scripts)assert.ok(existsSync(new URL("./extension/"+file,import.meta.url)),"Missing script "+file);
  const features=require("./features.cjs");
  for(const action of ["observe","events","snapshot","drag","viewport","file","download","finish","terminal"]) {
    const flags=features.requirements(action);
    assert.ok(flags.length>0 && flags.every(flag=>features.capabilities.includes(flag)),"Missing capability for "+action);
  }
  for(const name of ["observe","drag","viewport","file","download","session","screenshot","terminal"])
    assert.equal(TOOL_CONCURRENCY["browser_"+name],false);
  for(const path of [extension.background.service_worker,extension.action.default_popup,...Object.values(extension.icons)]) {
    assert.ok(existsSync(new URL("./extension/"+path,import.meta.url)),"Missing extension resource: "+path);
  }
  // A shipped package must contain the on-device recognizer and negotiate every terminal capability.
  // Quick approvals need the local coordinator in addition to the optional OCR helpers.
  for(const file of ["terminal-ocr.ps1","terminal-ocr.cjs","terminal-quick.cjs"])
    assert.ok(existsSync(new URL("./bridge/"+file,import.meta.url)),"Missing terminal asset");
  assert.ok(features.requirements("terminal",{operation:"prefill",waitForApprovalMs:45000}).includes("terminal-quick-v1"));
  for(const operation of ["inspect","read","prepare","prefill","file","download","vision"]){
    const flags=features.requirements("terminal",{operation});
    assert.ok(flags.includes("terminal-v1") && flags.every(flag=>features.capabilities.includes(flag)));
    if(operation==="prefill")for(const f of ["terminal-read-v1","terminal-input-v1","terminal-prefill-v1","terminal-screen-guard-v1"])assert.ok(flags.includes(f));
  }
  const batch=manifest.tools.find(t=>t.name==="browser_batch").inputSchema;
  assert.throws(()=>validate(batch,{tabId:1,steps:[]}),/INVALID_ARGUMENT/);
  console.log(JSON.stringify({manifestTools:names.length,dshRegistrations:registrations.length,cliTools:CLI_TOOLS.length,
    parameterNamesAndRequiredMatch:true,concurrencyMatch:true,packageMetadataMatch:true,bundledComponentsMatch:true,
    note:"MCP schema and transport behavior are verified by tests/transport.test.mjs."},null,2));
} finally {disposals.forEach(fn=>fn());}
