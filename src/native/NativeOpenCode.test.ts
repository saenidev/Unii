import { expect, test } from "bun:test";
import type { Event } from "../models/AskAI.ts";
import { nativeOpenCode, openCodeEnv } from "./NativeOpenCode.ts";
import type { NativeTurn } from "./NativeProtocol.ts";
import { LABELS, Pick } from "../models/Pick.ts";
import { assess, observed } from "../server/Health.ts";
import type { Totals } from "../server/Usage.ts";

const model = "opencode-go/deepseek-v4.1-flash";
const muse = "opencode-go/muse-ember-1.1";
const config = {model, speed:"slow", effort:"low", cwd:"/fixture", server:"http://127.0.0.1:9000/fixture/main"};
const configOptions = Object.entries({model, effort:"low", mode:"build"}).map(([id,currentValue]) => ({id,currentValue}));
const update = (u:object, sessionId="s") => ({method:"session/update",params:{sessionId,update:u}});
const chunk = (text:string, sid="s") => update({sessionUpdate:"agent_message_chunk",content:{type:"text",text}},sid);
const end = (id:number) => ({id,result:{stopReason:"end_turn",usage:{inputTokens:40,cachedReadTokens:65,outputTokens:4}}});
const start = [
  {id:1,result:{agentCapabilities:{mcpCapabilities:{http:true}}}},
  {id:2,result:{sessionId:"s",configOptions}},
  {id:3,result:{configOptions}},
];
function fixture(...messages:object[]) {
  const events:Event[] = [], sent:any[] = [], usage:Totals[] = [], approvals:Parameters<NativeTurn["permit"]>[] = [];
  const turn:NativeTurn = {
    ...config, state:{}, signal:new AbortController().signal, text:"first",
    ask:{...config,vendor:"opencode-go",system:"",blocks:[],searches:0,nativeHarness:{scope:"",view:0,context:-1}},
    lines:(async function* () { for (const msg of messages) yield JSON.stringify(msg); })(),
    send:async m=>{sent.push(m);}, on:e=>events.push(e), usage:u=>usage.push(u),
    permit:async (title,input,kind,id)=>{approvals.push([title,input,kind,id]); return true;}, inbox:{pending:[],notify(){}},
  };
  return {turn,events,sent,approvals,usage};
}

test("Go pins a single allowed model per process and keeps MCP-only permissions closed",()=>{
  expect(Pick.models(["opencode-go"],LABELS).map(([,m])=>[m.id,m.title])).toEqual([
    [model,"DeepSeek V4.1 Flash"],[muse,"Muse Ember 1.1"]]);
  const settings = (native:boolean) => JSON.parse(openCodeEnv("/empty",config,native).OPENCODE_CONFIG_CONTENT);
  expect(settings(false).permission).toEqual({"*":"deny","unii_*":"allow"});
  expect(settings(true).permission).toMatchObject({"*":"deny",read:"ask",edit:"ask",bash:"ask","unii_*":"allow"});
  expect(settings(true).provider["opencode-go"].whitelist).toEqual(["deepseek-v4.1-flash"]);
  expect(nativeOpenCode.command(config).join(" ")).not.toContain(config.server);
  for (const value of [model+"-fast","opencode-go/deepseek-v4-pro","opencode-go/other"])
    expect(()=>openCodeEnv("/empty",{...config,model:value})).toThrow("Unsupported");
  expect(()=>openCodeEnv("/empty",{...config,effort:"medium"})).toThrow("Unsupported");
});

test("Go sets ACP effort, injects scoped HTTP MCP, uses images and reuses only the active session",async()=>{
  const f=fixture(...start,chunk("wrong","other"),chunk("yes"),end(4),chunk("second"),end(5));
  f.turn.ask.imgs=[{type:"image/png",data:"YQ=="}];
  expect(await nativeOpenCode.run(f.turn)).toBe("yes");
  expect(await nativeOpenCode.run({...f.turn,text:"next"})).toBe("second");
  expect(f.sent.map(m=>m.method)).toEqual(["initialize","session/new","session/set_config_option","session/prompt","session/prompt"]);
  expect(f.sent[1].params.mcpServers).toEqual([{name:"unii",type:"http",url:config.server,headers:[]}]);
  expect(f.sent[2].params).toEqual({sessionId:"s",configId:"effort",value:"low"});
  expect(f.sent[3].params.prompt[1]).toEqual({type:"image",mimeType:"image/png",data:"YQ=="});
  expect(f.sent[4].params.prompt[0].text).toBe("next");
  expect(f.usage[0]).toMatchObject({input:40,cached:65,output:4});
  await expect(nativeOpenCode.run({...f.turn,cwd:"/other"})).rejects.toThrow("scope");
  const drift=fixture(...start.slice(0,2),{id:3,result:{configOptions:configOptions.slice(0,1)}});
  await expect(nativeOpenCode.run(drift.turn)).rejects.toThrow("select");
  expect(drift.sent).toHaveLength(3);
});

test("Go binds one-time approvals to actual tool arguments, session and mode",async()=>{
  const options = ["allow_always","allow_once","reject_once"].map(kind=>({kind,optionId:kind}));
  const permission=(id:number,sessionId="s",toolCallId="a",choices=options)=>({method:"session/request_permission",id,
    params:{sessionId,toolCall:{toolCallId,title:"read",kind:"read",rawInput:{}},options:choices}});
  const read = update({sessionUpdate:"tool_call_update",status:"in_progress",title:"read",kind:"read",toolCallId:"a",rawInput:{filePath:"/fixture/x"}});
  const f=fixture(...start,read,permission(0),permission(1,"other"),permission(2,"s","missing"),permission(3,"s","a",options.slice(0,1)),
    update({sessionUpdate:"tool_call_update",toolCallId:"a",status:"completed",rawOutput:{output:"ok"}}),
    permission(9),chunk("ok"),end(4));
  await nativeOpenCode.run(f.turn);
  expect(f.approvals).toEqual([["read",{filePath:"/fixture/x"},"read","a"]]);
  expect(f.sent.slice(4).map(m=>m.result.outcome.optionId)).toEqual(["allow_once",undefined,"reject_once",undefined,"reject_once"]);
  const managed=fixture(...start,read,permission(1),chunk("done"),end(4));
  managed.turn.ask.nativeHarness=undefined;
  await nativeOpenCode.run(managed.turn);
  expect(managed.sent.at(-1).result.outcome.optionId).toBe("reject_once");
  expect(managed.approvals).toHaveLength(0);
});

test("Go acknowledges only the prompt that produced output and leaves rejected steering queued",async()=>{
  const steer={text:"more",imgs:[]};
  const f=fixture(...start,chunk("one"),end(4),chunk("two"),end(5));
  f.turn.inbox.pending.push(steer);
  expect(await nativeOpenCode.run(f.turn)).toBe("two");
  expect(f.sent[4].params.prompt).toEqual([{type:"text",text:"more"}]);
  expect(f.events.filter(e=>e.$==="Entry"&&e.kind==="user")).toHaveLength(1);
  expect(f.turn.inbox.pending).toEqual([]);
  const fail=fixture(...start,chunk("one"),end(4),chunk("stale","other"),{id:5,error:{message:"HTTP 429 secret"}});
  fail.turn.inbox.pending.push(steer);
  await expect(nativeOpenCode.run(fail.turn)).rejects.toThrow(/^OpenCode Go quota reached\.$/);
  expect(fail.turn.inbox.pending).toEqual([steer]);
});

test("Go records observed quota errors only for the affected model",()=>{
  const p={...config,vendor:"opencode-go" as const};
  const status=(model:string)=>assess({...p,model},Pick.model(p.vendor,model)!,{state:"listed"}).state;
  observed(p,false,"OpenCode Go quota reached.");
  expect(status(model)).toBe("quota");
  expect(status(muse)).toBe("listed");
  observed(p,true,"");
  expect(status(model)).toBe("listed");
});

test.each(["bash","shell"])("Go checks the original %s command and never grants a cancelled request",async tool=>{
  const begin=update({sessionUpdate:"tool_call",status:"pending",toolCallId:"c",title:tool,kind:"execute"});
  const input={command:"pwd",cwd:config.cwd};
  const args=update({sessionUpdate:"tool_call_update",status:"in_progress",toolCallId:"c",kind:"execute",title:"pwd",rawInput:input});
  const request=(command:string)=>({method:"session/request_permission",id:0,params:{sessionId:"s",
    toolCall:{toolCallId:"c",kind:"execute",title:command,rawInput:{command}},
    options:[{optionId:"once",kind:"allow_once"},{optionId:"no",kind:"reject_once"}]}});
  const f=fixture(...start,begin,args,request("other"),request("pwd"),chunk("ok"),end(4));
  await nativeOpenCode.run(f.turn);
  expect(f.sent.slice(4).map(m=>m.result.outcome.optionId)).toEqual(["no","once"]);
  expect(f.approvals).toEqual([[tool,input,"execute","c"]]);
  const cancelled=fixture(...start,begin,args,request("pwd"));
  const stop=new AbortController();
  cancelled.turn.signal=stop.signal;
  cancelled.turn.permit=async()=>{stop.abort(Error("cancelled")); return true;};
  await expect(nativeOpenCode.run(cancelled.turn)).rejects.toThrow("cancelled");
  expect(cancelled.sent).toHaveLength(4);
});

test("Go translates scoped MCP calls into Unii tool records without a second approval",async()=>{
  const f=fixture(...start,
    update({sessionUpdate:"tool_call",status:"pending",toolCallId:"d",title:"unii_date",rawInput:{}}),
    update({sessionUpdate:"tool_call_update",status:"in_progress",toolCallId:"d",title:"unii_date",rawInput:{id:0}}),
    update({sessionUpdate:"tool_call_update",status:"completed",toolCallId:"d",rawOutput:{output:"2026-12-21"}}),
    chunk("done"),end(4));
  await nativeOpenCode.run(f.turn);
  expect(f.events.flatMap(e=>e.$==="Entry" && e.of ? [[e.of,e.kind,e.text]] : []))
    .toEqual([["d","tool",'date {"id":0}'],["d","echo","2026-12-21"]]);
  expect(f.approvals).toHaveLength(0);
});

test("Go 2.x approvals use the tool name and path, and reject a different path",async()=>{
  const options = ["allow_once","reject_once"].map(kind=>({kind,optionId:kind}));
  const ask=(id:number,path:string)=>({method:"session/request_permission",id,
    params:{sessionId:"s",toolCall:{toolCallId:"a",name:"read",title:path,kind:"read",rawInput:{path}},options}});
  const read = update({sessionUpdate:"tool_call_update",status:"in_progress",name:"read",title:"read",kind:"read",toolCallId:"a",rawInput:{path:"/fixture/x"}});
  const f=fixture(...start,read,ask(0,"/fixture/x"),ask(1,"/fixture/other"),chunk("ok"),end(4));
  await nativeOpenCode.run(f.turn);
  expect(f.approvals).toEqual([["read",{path:"/fixture/x",filePath:"/fixture/x"},"read","a"]]);
  expect(f.sent.slice(4).map(m=>m.result.outcome.optionId)).toEqual(["allow_once","reject_once"]);
});

test("Go 2.x results come from content, with failures and diffs, and web tools ask with their exact target",async()=>{
  const done=(id:string,u:object)=>[
    update({sessionUpdate:"tool_call_update",status:"in_progress",toolCallId:id,title:"shell",kind:"execute",rawInput:{command:id}}),
    update({sessionUpdate:"tool_call_update",status:"completed",toolCallId:id,...u})];
  const text=(t:string)=>({type:"content",content:{type:"text",text:t}});
  const diff={type:"diff",path:"/fixture/a",oldText:"one",newText:"two"};
  const options = ["allow_once","reject_once"].map(kind=>({kind,optionId:kind}));
  const url="https://example.com";
  const fetching=(id:number,target:string)=>({method:"session/request_permission",id,params:{sessionId:"s",options,
    toolCall:{toolCallId:"w",name:"webfetch",title:target,kind:"fetch",rawInput:{url:target}}}});
  const f=fixture(...start,
    ...done("ok",{content:[text("hi\n")],rawOutput:{metadata:{exit:0}}}),
    ...done("bad",{content:[text("no such file"),text("Exit code: 1")],rawOutput:{metadata:{exit:1}}}),
    ...done("edit",{content:[text("Edited"),diff],rawOutput:{metadata:{}}}),
    ...done("silent",{rawOutput:{metadata:{exit:0}}}),
    update({sessionUpdate:"tool_call_update",status:"in_progress",toolCallId:"w",title:"webfetch",kind:"fetch",rawInput:{url}}),
    fetching(0,"https://other.test"),fetching(1,url),chunk("done"),end(4));
  await nativeOpenCode.run(f.turn);
  expect(f.events.flatMap((e:any)=>e.kind==="echo"?[[e.of,e.text,e.fail,e.diffs?.length]]:[])).toEqual([
    ["ok","hi\n",undefined,undefined],["bad","no such file\nExit code: 1",true,undefined],
    ["edit","Edited",undefined,1],["silent","completed",undefined,undefined]]);
  expect(f.approvals).toEqual([["webfetch",{url},"other","w"]]);
  expect(f.sent.slice(4).map(m=>m.result.outcome.optionId)).toEqual(["reject_once","allow_once"]);
});

test("Go 2.x goes on after a declined permission cancels the prompt, with the correction or the reason",async()=>{
  const options = ["allow_once","reject_once"].map(kind=>({kind,optionId:kind}));
  const input = {command:"pwd"};
  const bash = update({sessionUpdate:"tool_call_update",status:"in_progress",name:"bash",title:"bash",kind:"execute",toolCallId:"c",rawInput:input});
  const ask = {method:"session/request_permission",id:0,params:{sessionId:"s",options,
    toolCall:{toolCallId:"c",name:"bash",title:"pwd",kind:"execute",rawInput:input}}};
  const cancelled = {id:4,result:{stopReason:"cancelled"}};
  const steer = {text:"use the other file",imgs:[]};

  const steered = fixture(...start,bash,ask,cancelled,chunk("two"),end(5));
  steered.turn.permit = async()=>{steered.turn.inbox.pending.push(steer); return false;};
  expect(await nativeOpenCode.run(steered.turn)).toBe("two");
  expect(steered.sent[4].result.outcome.optionId).toBe("reject_once");
  expect(steered.sent[5].params.prompt).toEqual([{type:"text",text:steer.text}]);
  expect(steered.events.filter(e=>e.$==="Entry"&&e.kind==="user")).toHaveLength(1);
  expect(steered.turn.inbox.pending).toEqual([]);

  const failed = update({sessionUpdate:"tool_call_update",status:"failed",toolCallId:"c",rawOutput:{metadata:{},error:"The user declined this tool call"}});
  const guarded = fixture(...start,bash,ask,failed,cancelled,chunk("safer"),end(5));
  guarded.turn.permit = async(_t,_i,_k,_id,refuse)=>{refuse?.("Destroys work."); return false;};
  expect(await nativeOpenCode.run(guarded.turn)).toBe("safer");
  expect(guarded.sent[5].params.prompt[0].text).toContain("Destroys work.");
  expect(guarded.events.find((e:any)=>e.kind==="echo")).toMatchObject({text:"Destroys work.",fail:true});
  expect(guarded.events.some(e=>e.$==="Entry"&&e.kind==="user")).toBe(false);

  // A model that only repeats what is declined does not go on forever.
  const stuck = fixture(...start,...Array.from({length:6},(_,i)=>[bash,{...ask,id:i},failed,{...cancelled,id:4+i}]).flat());
  stuck.turn.permit = async()=>false;
  await expect(nativeOpenCode.run(stuck.turn)).rejects.toThrow("kept being declined");
  expect(stuck.sent.filter(m=>m.method==="session/prompt")).toHaveLength(6);

  // A prompt cancelled for any other reason still fails, correction or not.
  const other = fixture(...start,chunk("one"),cancelled);
  other.turn.inbox.pending.push(steer);
  await expect(nativeOpenCode.run(other.turn)).rejects.toThrow("before completing");
  expect(other.turn.inbox.pending).toEqual([steer]);
});

test("Go compacts itself in Native, which the next turn hears of with or without its event",async()=>{
  expect(openCodeEnv("/empty",config,true)).not.toHaveProperty("OPENCODE_DISABLE_AUTOCOMPACT");
  expect(openCodeEnv("/empty",config)).toHaveProperty("OPENCODE_DISABLE_AUTOCOMPACT");
  const used=(n:number)=>update({sessionUpdate:"usage_update",used:n,size:100_000});
  const meta=(status:string)=>update({sessionUpdate:"session_info_update",_meta:{"opencode/compaction":{status,messageId:"m",reason:"auto"}}});
  const started=fixture(...start,meta("started"),used(9_000),chunk("ok"),end(4));
  await nativeOpenCode.run(started.turn);
  expect(started.turn.state.compacted).toBeUndefined();
  for (const updates of [[meta("completed")],[update({sessionUpdate:"compaction_update",compactionId:"c",status:"completed"})],[used(36_000),used(3_000)]]) {
    const f=fixture(...start,...updates,chunk("ok"),end(4));
    await nativeOpenCode.run(f.turn);
    expect(f.turn.state.compacted).toBe(true);
  }
});
