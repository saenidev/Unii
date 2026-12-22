import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { ClientTools } from "./ClientTools.ts";
import type { Ask } from "./AskAI.ts";
import type { Provider as ProviderType } from "./Acp.ts";
process.env.UNII_VENDORS="codex,claude-api,antigravity,opencode-go";
process.env.UNII_PICK="codex:gpt-6.3-astra:medium:slow";
process.env.UNII_COMPACTOR="claude-api:opus-5.6:low:slow";
const { Provider } = await import("./Acp.ts");
const { Memory } = await import("./Memory.ts");
const meta={uniiRemote:true,uniiMac:true,uniiClientTools:true,uniiNativeV1:["codex","antigravity","claude-api"]};
const cwd = tmpdir();

test("native selection negotiates only with a capable Mac and restores with the session",async()=>{
  const api=new Provider(()=>{});
  try {
    const make=async(_meta:object)=>await api.handle("session/new",{cwd,_meta}) as any;
    for(const flags of [{},{...meta,uniiMac:false},{...meta,uniiClientTools:false}]){
      const s=await make(flags);
      expect(s.configOptions.some((o:any)=>o.id==="harness_codex")).toBeFalse();
      await expect(api.handle("session/set_config_option",{sessionId:s.sessionId,configId:"harness",value:"native"})).rejects.toThrow("relay");
    }
    const s=await make(meta);
    const {sessionId}=s;
    const value=(r:any)=>r.configOptions.find((o:any)=>o.id==="harness_codex").currentValue;
    expect(value(s)).toBe("unii");
    expect(value(await api.handle("session/set_config_option",{sessionId,configId:"harness",value:"native"}))).toBe("native");
    await api.handle("session/close",{sessionId});
    expect(value(await api.handle("session/resume",{sessionId,cwd,_meta:{...meta,uniiResume:{settings:{harness:"native"}}}}))).toBe("native");
    await api.handle("session/prompt",{sessionId,prompt:[{type:"text",text:"/unii harness managed"}]});
    expect(api.sessions.get(sessionId)?.harness).toBe("unii");
  } finally {await api.close();}
});

test("primary native calls preserve memory across drivers and managed mode and record one copy",async()=>{
  const requests:Ask[]=[];
  const outputs:string[]=[];
  let api: ProviderType;
  api=new Provider((message:any)=>{
    if (message.params?.update?.sessionUpdate==="agent_message_chunk") outputs.push(message.params.update.content.text);
    if(message.local!=="operation"||message.op!=="model")return;
    const {id,input}=JSON.parse(JSON.stringify(message));
    requests.push(input);
    const answer="answer-"+requests.length;
    queueMicrotask(async()=>{
      await api.receive({local:"modelEvent",id,event:{$:"Entry",kind:"tool",text:"read demo",of:"n"}});
      await api.receive({local:"modelEvent",id,event:{$:"Entry",kind:"echo",text:"demo output",of:"n"}});
      await api.receive({local:"modelEvent",id,event:{$:"Entry",kind:"unii",text:answer}});
      await api.receive({local:"operationResult",id,value:{text:answer,consumed:0,usage:{input:4,cached:1,write:0,output:2,samples:1}}});
    });
  });
  const sessionId=(await api.handle("session/new",{cwd,_meta:meta}) as any).sessionId;
  const session=api.sessions.get(sessionId)!;
  const prompt=(text:string)=>api.handle("session/prompt",{sessionId,prompt:[{type:"text",text}]});
  try{
    await prompt("/unii harness native");
    await prompt("/unii harness claude native");
    await prompt("/unii harness antigravity native");
    for (const modelId of ["gpt-6.3-astra","opus-5.6","gemini-4-neon"]) {
      await api.handle("session/set_model",{sessionId,modelId});
      await prompt("sample-"+modelId);
    }
    expect(requests.map(a=>a.vendor)).toEqual(["codex","claude-api","antigravity"]);
    for (const ask of requests) {
      expect(ask.warm).toBeUndefined();
      expect(ask.nativeHarness?.scope).toMatch(/^[a-f0-9]{64}$/);
      expect(ask.nativeHarness?.computer).toBeFalse();
      expect(ask.blocks.at(-1)?.text).toContain("sample-");
    }
    expect(outputs.join("")).not.toContain("answer-");
    await prompt("/unii harness managed");
    await prompt("managed");
    expect(requests[3].nativeHarness).toBeUndefined();
    expect(outputs.join("").match(/answer-4/g)).toHaveLength(1);
    const mem=session.open().mem;
    const rows=Array.from({length:mem.count},(_,i)=>Memory.read(mem,"main",i));
    for(let i=1;i<=4;i++)expect(rows.filter(r=>r?.text==="answer-"+i)).toHaveLength(1);
    expect(rows.filter(r=>r?.text==="demo output")).toHaveLength(4);
    session.detach();
  }finally{await api.close();}
});

test("local streaming emits a message once and terminates interrupted tool rows",async()=>{
  const updates:any[]=[];
  const client=new ClientTools("abc",cwd,[],(m:any)=>updates.push(m.params.update));
  client.begin(1);
  const channel=client.nativeTurn(new AbortController().signal);
  channel.display({$:"Delta",kind:"unii",text:"abc"});
  channel.display({$:"Entry",kind:"unii",text:"abc"});
  channel.display({$:"Entry",kind:"tool",text:"Bash pwd",of:"one"});
  channel.display({$:"Entry",kind:"echo",text:"ok",of:"one"});
  channel.display({$:"Entry",kind:"tool",text:"Bash sleep",of:"two"});
  channel.finish();
  expect(updates.filter(u=>u.sessionUpdate==="agent_message_chunk")).toHaveLength(1);
  expect(updates.slice(1).map(u=>u.status)).toEqual(["in_progress","completed","in_progress","failed"]);
  await client.close();
});

test("native workspace suppresses duplicate file schemas and keeps tracked background jobs",async()=>{
  const {Tools} = await import("./Tools.ts");
  const api=new Provider(()=>{});
  const setup=await api.handle("session/new",{cwd,_meta:{...meta,uniiBackgroundCommands:true,uniiJobEvents:true}}) as any;
  const session=api.sessions.get(setup.sessionId)!;
  session.setHarness("native");
  const tools=session.open().tools;
  const names=()=>Tools.list(tools,"main").map(t=>t.name);
  expect(names()).toContain("zoom");
  expect(names()).toContain("shell");
  expect(names()).not.toContain("computer");
  for(const name of ["read","edit","write"])expect(names()).not.toContain(name);
  session.detach();
  session.setHarness("managed");
  const managed=Tools.list(session.open().tools,"main").map(t=>t.name);
  for(const name of ["read","edit","write"])expect(managed).toContain(name);
  session.detach();
  await api.close();
});

test("native approval and vendor event refer to one operation, with edit paths",async()=>{
  const sent:any[]=[];
  const c=new ClientTools("abc",cwd,[],m=>sent.push(m));
  c.begin(1);
  const channel=c.nativeTurn(new AbortController().signal);
  channel.display({$:"Entry",kind:"tool",text:"apply_patch x",of:"file"});
  const decision=channel.permit("Codex file change",{changes:[{path:"a.ts"}]},"edit","file");
  const request=sent.at(-1);
  expect(request.params.toolCall.locations).toEqual([{path:"a.ts"}]);
  expect(request.params.toolCall.toolCallId).toBe(sent[0].params.update.toolCallId);
  c.reply({id:request.id,result:{outcome:{outcome:"selected",optionId:"deny"}}});
  expect(await decision).toBe(false);
  channel.display({$:"Entry",kind:"echo",text:"declined",of:"file"});
  channel.finish();
  expect(sent.filter(m=>m.params.update?.sessionUpdate==="tool_call")).toHaveLength(1);
  expect(sent.at(-1).params.update.status).toBe("failed");
  await c.close();
});

test("Antigravity counts input separately from cache reads, unlike Codex", async()=>{
  const {antigravityTokens,providerTokens}=await import("./Usage.ts");
  expect(antigravityTokens({inputTokens:250,cachedReadTokens:12000,outputTokens:20}))
    .toMatchObject({input:250,cached:12000,output:20});
  expect(providerTokens({input_tokens:12250,cached_input_tokens:12000,output_tokens:20}))
    .toMatchObject({input:250,cached:12000,output:20});
});

test("provider modes follow the vendor across models, Pi, slash commands and reconnects", async () => {
  const events: any[] = [];
  const api = new Provider(m => events.push(m));
  const flags = {...meta, uniiNativeV1:[...meta.uniiNativeV1,"opencode-go"], uniiPiBuilder:true};
  const created = await api.handle("session/new", {cwd, _meta:flags}) as any;
  const {sessionId} = created;
  const session = api.sessions.get(sessionId)!;
  const switchTo = (modelId:string) => api.handle("session/set_model", {sessionId, modelId});
  const configure = (configId:string, value:string) => api.handle("session/set_config_option", {sessionId, configId, value});
  const command = (text:string) => api.handle("session/prompt", {sessionId, prompt:[{type:"text",text}]});
  try {
    const controls = created.configOptions.filter((o:any) => o.id.startsWith("harness_"));
    expect(controls.map((o:any)=>o.name)).toEqual(["Unii · Codex","Unii · Claude Code","Unii · Antigravity","Unii · OpenCode Go"]);
    for (const control of controls) {
      expect(control.currentValue).toBe("unii");
      expect(control.options.map((o:any)=>o.name)).toEqual(["MCP only","Native"]);
    }
    await switchTo("opencode-go/deepseek-v4.1-flash");
    expect(session.pick.effort).toBe("low");
    await command("/unii harness opencode native");
    await switchTo("opencode-go/muse-ember-1.1");
    expect(session.harness).toBe("native");
    await expect(switchTo("opencode-go/deepseek-v4.1-flash-fast")).rejects.toThrow("Unsupported");
    await switchTo("gpt-6.3-astra");
    events.length = 0;
    await configure("harness_claude", "native");
    expect(session.harness).toBe("unii");
    await switchTo("opus-5.6");
    expect(session.harness).toBe("native");
    await command("/unii harness codex native");
    expect(events.filter(e=>e.local==="nativeClose")).toHaveLength(0);
    await command("/unii model gemini-helium");
    expect(session.harness).toBe("unii");
    expect(events.filter(e=>e.local==="nativeClose")).toHaveLength(1);
    await switchTo("fable-5.2");
    expect(session.harness).toBe("native");
    await command("/unii harness unii");
    expect(session.harness).toBe("unii");
    await switchTo("gpt-6.2-sol");
    expect(session.harness).toBe("native");
    await switchTo("pi-builder");
    expect(session.harness).toBe("unii");
    expect(()=>session.setHarness("native")).toThrow("Pi Builder");
    await command("/unii harness agy native");
    await command("/unii harness status");
    const status = events.filter(e=>e.params?.update?.sessionUpdate==="agent_message_chunk").at(-1).params.update.content.text;
    expect(status).toContain("Codex · Native");
    expect(status).toContain("Claude Code · MCP only");
    expect(status).toContain("Antigravity · Native");
    expect(status).toContain("Pi Builder · isolated");
    const last = await switchTo("gpt-6.3-astra") as any;
    const settings = Object.fromEntries(last.configOptions.map((o:any)=>[o.id,o.currentValue]));
    await api.handle("session/close",{sessionId});
    await api.handle("session/resume",{sessionId,cwd,_meta:{...flags,uniiResume:{settings}}});
    const restored = api.sessions.get(sessionId)!;
    expect(restored.harness).toBe("native");
    await switchTo("opus-5.6");
    expect(restored.harness).toBe("unii");
    await switchTo("gemini-4-neon");
    expect(restored.harness).toBe("native");
    await command("/unii harness mcp");
    expect(restored.harness).toBe("unii");
    await command("/unii harness native");
    await command("/unii harness managed");
    expect(restored.harness).toBe("unii");
    expect(restored.modeFor("codex")).toBe("native");
    expect(restored.modeFor("opencode-go")).toBe("native");
    const other = await api.handle("session/new",{cwd,_meta:flags}) as any;
    expect(api.sessions.get(other.sessionId)?.modeFor("codex")).toBe("unii");
  } finally { await api.close(); }
});

test("missing CLIs, invalid modes and active turns cannot change provider choices",async()=>{
  const api = new Provider(()=>{});
  try {
    const {sessionId,configOptions} = await api.handle("session/new",{cwd,_meta:{...meta,uniiNativeV1:["codex"]}}) as any;
    const set = (configId:string,value:string)=>api.handle("session/set_config_option",{sessionId,configId,value});
    expect(configOptions.filter((o:any)=>o.id.startsWith("harness_")).map((o:any)=>o.id)).toEqual(["harness_codex"]);
    await expect(set("harness_claude","native")).rejects.toThrow("CLI");
    await expect(set("harness_codex","wrong")).rejects.toThrow("mcp|native");
    const session = api.sessions.get(sessionId)!;
    session.active = true;
    try {
      await expect(set("harness_codex","native")).rejects.toThrow("between turns");
    } finally { session.active = false; }
    expect(session.harness).toBe("unii");
    await api.handle("session/close",{sessionId});
    await api.handle("session/resume",{cwd,sessionId,_meta:{...meta,uniiResume:{settings:{model:"opus-5.6",harness:"native"}}}});
    expect(api.sessions.get(sessionId)?.modeFor("claude-api")).toBe("native");
    expect(api.sessions.get(sessionId)?.modeFor("codex")).toBe("unii");
  } finally { await api.close(); }
});

test("a reconnect keeps a session whose model or native CLI is gone, and runs nothing in its place", async () => {
  const cwd = process.cwd();
  const api = new Provider(() => {}, "lost@example.invalid");
  const meta = { uniiRemote:true, uniiHome:cwd, uniiMac:true, uniiClientTools:true };
  const resume = async (settings:object) => {
    const sessionId = crypto.randomUUID();
    await api.handle("session/resume",{cwd,sessionId,_meta:{...meta,uniiResume:{settings}}});
    return api.sessions.get(sessionId)!;
  };
  try {
    const retired = await resume({model:"opus-5.5",harness_codex:"unii"});
    await expect(retired.checkModel()).rejects.toThrow("Select a model again");
    // Changing how a provider runs is not choosing a model.
    await api.handle("session/set_config_option",{sessionId:retired.id,configId:"harness_codex",value:"unii"});
    await expect(retired.checkModel()).rejects.toThrow("Select a model again");
    await api.handle("session/set_model",{sessionId:retired.id,modelId:"opus-5.6"});
    expect(retired.lostModel).toBe("");
    expect(retired.pick.model).toBe("opus-5.6");

    const native = await resume({model:"opus-5.6",harness_claude:"native",harness_antigravity:"native"});
    await expect(native.checkModel()).rejects.toThrow("CLI on the Mac relay");
    await api.handle("session/set_config_option",{sessionId:native.id,configId:"harness_claude",value:"unii"});
    expect([...native.lostModes.keys()]).toEqual(["antigravity"]);
  } finally { await api.close(); }
});
