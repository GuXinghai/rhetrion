import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { createSshCodexRolloutReader } from "../src/platform/index.js";

const sourceKey="a".repeat(64), threadKey="c".repeat(64), turnKey="e".repeat(64);
const responseKey=createHash("sha256").update("codex-response-usage/v1\0")
  .update(JSON.stringify(["synthetic-thread","synthetic-response"])).digest("hex");
const after={device:"4",inode:"72",size:6200,ctime:"48",mtime:"48"};
const before={...after,size:6000,ctime:"42",mtime:"42"};
const tokens={input_tokens:500,cached_input_tokens:300,cache_write_input_tokens:null,output_tokens:20,reasoning_output_tokens:5,total_tokens:520};
const evidence={model:"gpt-6.2-astra",tier:"fast",effort:"high",billingSurface:"chatgpt_subscription",weeklyQuota:null};
const carry={...evidence,threadKey,turnKey,settingsModel:null,settingsTier:null,workForeign:false,
  factVersion:2,contextAt:null,settingsAt:null,
  modelAt:null,tierAt:null,effortAt:null,settingsModelAt:null,settingsTierAt:null};
const cursor={key:sourceKey,offset:before.size,previous:before,anchor:"b".repeat(64)};
const row=()=>({responseKey,threadKey,turnKey,at:1780000000000,end:after.size,tokens:{...tokens},evidence});
const projected=()=>({rows:[row()],work:[],quota:[],carry,rejectedUsage:0});
const wire=(request,observations=[])=>({status:"page",version:1,stat:after,offset:after.size,anchor:"f".repeat(64),
  prefixDigest:request.kind==="timing"?null:"8".repeat(64),verificationBytes:request.kind==="timing"?0:10096,
  bytesRead:200,deferred:false,threadKey,observations});
function harness(reply,projection=()=>projected()) {
  const calls=[],projections=[];
  function spawnProcess(executable,args,options){
    const child=new EventEmitter();child.stdout=new PassThrough();child.kill=()=>child.emit("close",1);
    child.stdin=new Writable({write(chunk,_,done){
      const request=JSON.parse(chunk.toString("utf8"));calls.push({request,executable,args,options});done();
      queueMicrotask(()=>{child.stdout.end(JSON.stringify(reply(request)));child.emit("close",0);});
    }});return child;
  }
  const reader=createSshCodexRolloutReader({executable:"C:\\Windows\\System32\\OpenSSH\\ssh.exe",alias:"owner-configured",
    spawnProcess,reviewedModelIds:["gpt-6.2-astra"],projectObservations:async input=>{projections.push(input);return projection(input);}});
  return {reader,calls,projections};
}
test("discovery and stat-only polling require the known host key and send no business carry",async()=>{
  const {reader,calls,projections}=harness(request=>request.kind==="discover"
    ?{status:"discovered",sources:[{key:sourceKey,stat:before,partition:"active-20261121"}]}:{status:"unchanged",bytesRead:0});
  assert.deepEqual(await reader.discover(),{status:"discovered",sources:[{key:sourceKey,stat:before}]});
  assert.deepEqual(await reader.read({...cursor,carry}),{status:"unchanged",bytesRead:0});
  assert.deepEqual(calls[0].request,{kind:"discover"});assert.equal(calls[1].request.partition,"active-20261121");
  assert.equal(Object.hasOwn(calls[1].request,"carry"),false);assert.equal(projections.length,0);
  assert.ok(calls[0].args.includes("StrictHostKeyChecking=yes"));assert.ok(calls[0].args.includes("BatchMode=yes"));
  assert.equal(calls[0].args.at(-2),"owner-configured");assert.equal(calls[0].options.stdio[2],"ignore");
  assert.doesNotMatch(calls[0].args.at(-1),/def observe\(|def project\(|def timing_line\(/u);
});
test("append passes closed observations and external owner to the injected fact projection",async()=>{
  const observations=[{end:6200,at:1780000000000,kind:"token_usage_record",responseKey,
    payload:{thread_id:threadKey,turn_id:turnKey,response_id:"d".repeat(64),usage:tokens}}];
  const {reader,calls,projections}=harness(request=>wire(request,observations));
  assert.deepEqual((await reader.read(cursor)).rows,projected().rows);
  assert.deepEqual(projections[0].sourceBinding,{threadKey,identityEncoding:"ssh-projected-v1"});
  assert.equal(projections[0].observations[0].responseKey,responseKey);
  assert.equal(projections[0].observations[0].record.type,"token_usage_record");
  assert.equal(Object.hasOwn(projections[0].observations[0].record.payload,"ssh_source_owner"),false);
  assert.equal(calls[0].request.offset,before.size);assert.equal(calls[0].request.anchor,"b".repeat(64));
  assert.throws(()=>reader.read({...cursor,offset:6001}),/Invalid SSH rollout cursor/u);
  assert.throws(()=>reader.read({...cursor,anchor:null}),/Invalid SSH rollout cursor/u);
});
test("local projection preserves quota precision and rejects invalid or widened output",async()=>{
  const receipt={plan:"pro",usedPercent:0,resetAt:1800000000,at:1780000000000,end:after.size,turnKey};
  const output={...projected(),rows:[],quota:[receipt]};
  const {reader,calls,projections}=harness(request=>wire(request),()=>output);
  const position={...cursor,carry:{...carry,weeklyQuota:{plan:"pro",at:1780000000000,resetAt:1800000000}}};
  for(const usedPercent of [0,19.25,100]){receipt.usedPercent=usedPercent;
    assert.deepEqual((await reader.read(position)).quota,[receipt]);assert.equal(projections.at(-1).carry.weeklyQuota,null);
    assert.equal(Object.hasOwn(calls.at(-1).request,"carry"),false);}
  for(const usedPercent of [-1,101,null,undefined,"25"]){receipt.usedPercent=usedPercent;
    assert.deepEqual(await reader.read(position),{status:"invalid_projection"});}
  receipt.usedPercent=1;output.content="synthetic forbidden field";
  assert.deepEqual(await reader.read(position),{status:"invalid_projection"});
});
test("work replay is bounded to the committed prefix and admits no response receipts",async()=>{
  const output={...projected(),rows:[],work:[{taskKey:"d".repeat(64),kind:"start",at:1,end:400,durationMs:null}]};
  const {reader}=harness(request=>({...wire(request),offset:before.size,bytesRead:before.size}),()=>output);
  const position={key:sourceKey,previous:before,workThrough:before.size,workAnchor:"f".repeat(64)};
  assert.deepEqual((await reader.read(position)).work,output.work);output.rows=[row()];
  assert.deepEqual(await reader.read(position),{status:"invalid_projection"});
  output.rows=[];output.work[0].durationMs=1;assert.deepEqual(await reader.read(position),{status:"invalid_projection"});
});
test("timing consumes the same observations without fabricated ownership fields",async()=>{
  const observations=[{end:6050,at:1780000000000,kind:"session_meta",payload:{id:threadKey,forked_from_id:"d".repeat(64)}},
    {end:6100,at:1780000000000,kind:"turn_context",payload:{turn_id:turnKey,model:"gpt-6.2-astra",effort:"high"}},
    {end:6200,at:1780000000000,kind:"event_msg",payload:{type:"task_complete",turn_id:turnKey,duration_ms:100}}];
  const {reader,calls,projections}=harness(request=>wire(request,observations));const result=await reader.readTiming(cursor);
  assert.equal(calls[0].request.kind,"timing");assert.equal(result.observations[1].record.payload.model,"gpt-6.2-astra");
  assert.equal(Object.hasOwn(result.observations[0].record.payload,"ssh_source_owner"),false);assert.equal(projections.length,0);
  observations[0].payload.ssh_source_owner=true;assert.deepEqual(await reader.readTiming(cursor),{status:"invalid_projection"});
});
test("bad versions, ordering, fields and changed owner fail before the reducer",async()=>{
  const cases=[request=>({...wire(request),version:2}),request=>({...wire(request),cwd:"synthetic forbidden field"}),
    request=>wire(request,[{end:6000,at:null,kind:"invalid",payload:false}]),
    request=>wire(request,[{end:6200,at:0,kind:"turn_context",payload:{model:"synthetic-unreviewed-model"}}]),
    request=>wire(request,[{end:6200,at:0,kind:"response_item",payload:{type:"message",content:"synthetic forbidden content"}}])];
  for(const reply of cases){const {reader,projections}=harness(reply);assert.deepEqual(await reader.read(cursor),{status:"invalid_projection"});
    assert.equal(projections.length,0);}
  const {reader,projections}=harness(request=>wire(request));
  assert.deepEqual(await reader.read({...cursor,carry:{...carry,threadKey:"f".repeat(64)}}),{status:"replaced"});
  assert.equal(projections.length,0);
});
test("legacy carry remains unproven and future fact versions are rejected before SSH work",async()=>{
  const {reader,calls,projections}=harness(request=>wire(request));
  const legacy={...carry,model:"gpt-6.2-astra",tier:"fast"};
  for(const key of ["factVersion","contextAt","settingsAt","modelAt","tierAt","effortAt","settingsModelAt","settingsTierAt"])delete legacy[key];
  assert.equal((await reader.read({...cursor,carry:legacy})).status,"page");
  assert.equal(projections[0].carry.factVersion,2);
  assert.equal(projections[0].carry.contextAt,null);
  assert.equal(projections[0].carry.settingsAt,null);
  const count=calls.length;
  assert.throws(()=>reader.read({...cursor,carry:{...carry,factVersion:3}}),{code:"codex_ssh_fact_version_unavailable"});
  assert.equal(calls.length,count);
});
test("v1 resume upgrades only its proved model time and retains independent unknown timestamps",async()=>{
  const {reader,projections}=harness(request=>wire(request));
  const v1={...carry,factVersion:1,model:"gpt-6.2-astra",tier:"fast",contextAt:0,settingsAt:0};
  for(const key of ["modelAt","tierAt","effortAt","settingsModelAt","settingsTierAt"])delete v1[key];
  const beforeUpgrade=structuredClone(v1);
  assert.equal((await reader.read({...cursor,carry:v1})).status,"page");
  assert.deepEqual(v1,beforeUpgrade,"format normalization leaves the caller's retained snapshot unchanged");
  assert.equal(projections[0].carry.factVersion,2);
  assert.equal(Object.keys(projections[0].carry).length,18);
  assert.equal(projections[0].carry.modelAt,0);
  for(const key of ["tierAt","effortAt","settingsModelAt","settingsTierAt"])assert.equal(projections[0].carry[key],null);
});
