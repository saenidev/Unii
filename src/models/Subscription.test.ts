import { expect, jest, test } from "bun:test";
import type { Ask, Event } from "./AskAI.ts";
import { Pick, type Offer } from "./Pick.ts";
import { antigravity, codex, runSubscription } from "./Subscription.ts";
import * as View from "../view/View.ts";
import { pick_html } from "../../web/src/Html.ts";

const offer: Offer = {
  vendors: ["codex", "claude-api", "antigravity"],
  models: ["gpt-6.3-astra", "gpt-6.2-sol", "opus-5.6", "sonnet-5.6", "fable-5.2", "gemini-4-neon"],
};
const pick: Pick = { vendor: "codex", model: "gpt-6.3-astra", effort: "max", speed: "slow" };

test("the web picker exposes only configured models at the efforts and speeds they support", () => {
  const v = Object.assign(View.view_new(), offer, { pick });
  const html = pick_html(null, false, View.view_pick(v), v).join("");
  expect(html.match(/<option /g)).toHaveLength(6);
  expect(html).toContain("ChatGPT · GPT-6.3 Astra");
  expect(html).toContain("Claude Sonnet 5.6");
  expect(html).not.toContain("haiku");
  for (const label of offer.models) {
    const next = Pick.move(pick, "model", offer, label)!;
    expect(Pick.read(next, offer)).toEqual(next);
    expect(html).toContain('value="' + label + '"');
  }
  const opus = Pick.move(pick, "model", offer, "opus-5.6")!;
  expect(Pick.ask(opus).model).toBe("claude-opus-5-6");
  expect(Pick.read({ ...opus, speed: "fast" }, offer)).toBeNull();
  const neon = Pick.move(pick, "model", offer, "gemini-4-neon")!;
  expect(neon.effort).toBe("xhigh");
  expect(Pick.read({ ...neon, effort: "max" }, offer)).toBeNull();
  expect(Pick.move(pick, "model", offer, "gpt-6-astra")).toBeNull();
});

async function* lines(...events: object[]) {
  for (const ev of events) yield JSON.stringify(ev);
}

test("Codex preserves matching zoom calls, results and the final answer", async () => {
  const events: Event[] = [];
  const tool = { id: "c", type: "mcp_tool_call", server: "unii", tool: "zoom", arguments: { id: 8 } };
  const input = lines(
    { type: "item.started", item: tool },
    { type: "item.completed", item: { ...tool, result: { content: [{ type: "text", text: "result" }] } } },
    { type: "item.completed", item: { type: "agent_message", text: "answer" } },
    { type: "turn.completed" });
  expect(await codex(input, e => events.push(e))).toBe("answer");
  expect(events.map(e => e.$ === "Context" ? e : [e.kind, e.text])).toEqual([["tool", 'zoom {"id":8}'], ["echo", "result"], ["unii", "answer"]]);
  await expect(codex(lines({ type: "turn.failed", error: { message: "quota" } }), () => {})).rejects.toThrow("quota");
});

const ask: Ask = { vendor: "antigravity", model: "gemini-4-neon", effort: "high", speed: "slow",
  server: "http://127.0.0.1:12345/test", blocks: [], system: "", searches: 0 };
const start = [{ id: 1, result: {} }, { id: 2, result: { sessionId: "session" } }, { id: 3, result: {} }];
const chunk = (text: string) => ({ method: "session/update", params: { update: {
  sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });

test("Antigravity selects the exact variant and allows only the chat's MCP server", async () => {
  const sent: any[] = [];
  const request = (id: number, name: string, server: string) => ({
    id, method: "session/request_permission", params: {
      options: [{ kind: "allow_once", optionId: "one" }], toolCall: { name, rawInput: { ServerName: server } },
    },
  });
  const input = lines(...start, request(5, "call_mcp_tool", "unii"), request(6, "call_mcp_tool", "other"),
    request(7, "run_command", "unii"), chunk("hello "), chunk("world"), { id: 4, result: { stopReason: "end_turn" } });
  const events: Event[] = [];
  const answer = await antigravity(input, async msg => { sent.push(msg); }, "/tmp", ask, "test", e => events.push(e));
  expect(answer).toBe("hello world");
  expect(events.at(-1)).toMatchObject({ $: "Entry", text: answer });
  expect(sent[2].params.modelId).toBe("gemini-4-neon-high");
  expect(sent.slice(4).map(m => m.result.outcome.outcome)).toEqual(["selected", "cancelled", "cancelled"]);
});

test("a quota warning disguised as an ACP reply never becomes a model entry", async () => {
  const events: Event[] = [];
  const input = lines(...start, chunk("\n⚠ Individual quota reached. Resets in 20m."), { id: 4, result: { stopReason: "end_turn" } });
  await expect(antigravity(input, async () => {}, "/tmp", ask, "test", e => events.push(e))).rejects.toThrow("Resets in 20m");
  expect(events).toEqual([]);
});

test("Codex steers the expected turn in order and leaves a rejected late message for the next call", async () => {
  const {liveCodex} = await import("./CodexLive.ts");
  const inbox = { pending: ["first","second"].map(text => ({text,imgs:[]})), notify:()=>{} };
  const sent:any[] = [];
  const input = lines({id:1,result:{}}, {id:2,result:{thread:{id:"thread"},sandbox:{type:"readOnly",networkAccess:false},approvalPolicy:"never"}},
    {id:3,result:{turn:{id:"original"}}}, {id:4,result:{turnId:"original"}},
    {id:5,error:{message:"turn already complete"}},
    {method:"item/completed",params:{threadId:"thread",item:{type:"agentMessage",text:"done"}}},
    {method:"turn/completed",params:{threadId:"thread",turn:{id:"original",status:"completed"}}});
  expect(await liveCodex(input,m=>sent.push(m),"/tmp",{...ask,...pick},"start",inbox,()=>{})).toBe("done");
  expect(sent.filter(m=>m.method==="turn/steer").map(m=>[m.params.expectedTurnId,m.params.input[0].text]))
    .toEqual([["original","first"],["original","second"]]);
  expect(inbox.pending.map(m=>m.text)).toEqual(["second"]);
});

test("live Codex sends only visible text deltas of the active turn and one complete entry", async () => {
  const {liveCodex} = await import("./CodexLive.ts");
  const events:Event[] = [];
  const delta = (method:string, turnId:string, text:string) => ({method,params:{threadId:"t",turnId,delta:text}});
  const input = lines({id:1,result:{}}, {id:2,result:{thread:{id:"t"},sandbox:{type:"readOnly",networkAccess:false},approvalPolicy:"never"}},
    {id:3,result:{turn:{id:"active"}}},
    delta("item/reasoning/textDelta","active","hidden"),
    delta("item/agentMessage/delta","old","stale"),
    delta("item/agentMessage/delta","active","hello"),
    delta("item/agentMessage/delta","active"," world"),
    {method:"item/completed",params:{threadId:"t",item:{type:"agentMessage",text:"hello world"}}},
    {method:"turn/completed",params:{threadId:"t",turn:{id:"active",status:"completed"}}});
  await liveCodex(input,()=>{},"/tmp",{...ask,...pick},"start",{pending:[],notify:()=>{}},e=>events.push(e));
  expect(events.map(e=>[e.$,e.$ === "Context" ? e.used : e.text])).toEqual([["Delta","hello"],["Delta"," world"],["Entry","hello world"]]);
});

test("silence during work and approval never expires a call", async () => {
  jest.useFakeTimers();
  try {
    const exit = Promise.withResolvers<number>();
    const proc = { kill() { exit.resolve(0); }, exited: exit.promise };
    const seen: Event[] = [];
    const result = await runSubscription(proc, new AbortController().signal, e => seen.push(e), async emit => {
      for (const kind of ["tool", "echo"] as const) {
        expect(jest.getTimerCount()).toBe(0);
        jest.advanceTimersByTime(24 * 3600_000);
        emit({ $: "Entry", kind, text: kind });
      }
      return "done";
    });
    expect(result).toBe("done");
    expect(seen).toHaveLength(2);
    expect(jest.getTimerCount()).toBe(0);
  } finally { jest.useRealTimers(); }
});

test("exit drains a buffered answer and never waits on inherited stdout", async () => {
  const { AskAI } = await import("./AskAI.ts");
  for (const completed of [false, true]) {
    const frames = completed ? [
      {type:"item.completed",item:{type:"agent_message",text:"saved"}},
      {type:"turn.completed"}
    ].map(x=>JSON.stringify(x)).join("\n")+"\n" : "";
    const proc = Bun.spawn(["sh","-c",'printf %s "$1"; cat & exit 0', "fixture", frames],
      { stdin:"pipe", stdout:"pipe", stderr:"ignore" });
    await proc.exited;
    const answer = runSubscription(proc,new AbortController().signal,()=>{},(emit, signal) =>
      codex(AskAI.lines(proc.stdout,signal),emit));
    if (completed) expect(await answer).toBe("saved");
    else await expect(answer).rejects.toThrow(/exited|stopped/);
  }
});

test("a confirmed exit cancels a held pipe and fences late output", async () => {
  const { AskAI } = await import("./AskAI.ts");
  const exit = Promise.withResolvers<number>();
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({cancel(){closed=true;}});
  const result = runSubscription({exited:exit.promise,kill(){}},new AbortController().signal,
    () => { throw Error("unexpected output"); }, (emit,signal) => codex(AskAI.lines(stream,signal),emit));
  exit.resolve(7);
  await expect(result).rejects.toThrow("exit 7");
  expect(closed).toBe(true);
});

test("thread closure fails only the matching Codex session, preserving an unacknowledged steer", async () => {
  const { liveCodex } = await import("./CodexLive.ts");
  const inbox = { pending: [{ text: "more", imgs: [] }], notify: () => {} };
  const input = lines({id:1,result:{}}, {id:2,result:{thread:{id:"t"},sandbox:{type:"readOnly",networkAccess:false},approvalPolicy:"never"}},
    {id:3,result:{turn:{id:"active"}}},
    {method:"thread/closed",params:{threadId:"other"}},
    {method:"thread/status/changed",params:{threadId:"t",status:{type:"idle"}}},
    {method:"thread/closed",params:{threadId:"t"}});
  await expect(liveCodex(input,()=>{},"/tmp",{...ask,...pick},"start",inbox,()=>{})).rejects.toThrow("closed the active thread");
  expect(inbox.pending).toHaveLength(1);
});

test("Stop releases a stalled reader and escalates only if the CLI ignores termination", async () => {
  jest.useFakeTimers();
  try {
    const stop = new AbortController();
    const exit = Promise.withResolvers<number>();
    const signals: unknown[] = [];
    const proc = { exited: exit.promise, kill(signal?: number | NodeJS.Signals) {
      signals.push(signal ?? "SIGTERM");
      if (signal === "SIGKILL") exit.resolve(137);
    }};
    const result = runSubscription(proc, stop.signal, () => {}, () => new Promise(() => {}));
    stop.abort(Error("Stopped"));
    await Promise.resolve();
    await Promise.resolve();
    expect(signals).toEqual(["SIGTERM"]);
    jest.advanceTimersByTime(2000);
    await expect(result).rejects.toThrow("Stopped");
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(jest.getTimerCount()).toBe(0);
  } finally { jest.useRealTimers(); }
});

test("Codex context uses the last call, including decreases, while billing uses totals", async () => {
  const { liveCodex } = await import("./CodexLive.ts");
  const events: Event[] = [];
  const usage = (used: number, size: number | null, turnId = "active") => ({
    method: "thread/tokenUsage/updated", params: { threadId: "t", turnId,
      tokenUsage: { last: { totalTokens: used }, modelContextWindow: size,
        total: { inputTokens: 700000, outputTokens: 500 } } },
  });
  const input = lines({ id: 1, result: {} },
    { id: 2, result: { thread: { id: "t" }, sandbox: { type: "readOnly", networkAccess: false }, approvalPolicy: "never" } },
    { id: 3, result: { turn: { id: "active" } } },
    usage(10, null), usage(10, 0), usage(-1, 200000), usage(100, 200000, "old"),
    usage(150000, 200000), usage(25000, 200000),
    { method: "turn/completed", params: { threadId: "t", turn: { id: "active", status: "completed" } } });
  const totals: number[] = [];
  await liveCodex(input, () => {}, "/tmp", { ...ask, ...pick }, "start",
    { pending: [], notify: () => {} }, e => events.push(e), t => totals.push(t.input));
  expect(events).toEqual([{ $: "Context", used: 150000, size: 200000 }, { $: "Context", used: 25000, size: 200000 }]);
  expect(totals).toEqual([700000]);
});

test("Antigravity relays genuine context snapshots for both model families", async () => {
  for (const [model, size] of [["gemini-4-neon", 1048576], ["claude-opus-5-6", 1000000]] as const) {
    const update = (used: number, capacity = size, sessionId = "session") => ({
      method: "session/update", params: { sessionId, update: { sessionUpdate: "usage_update", used, size: capacity } },
    });
    const input = lines(...start, update(0), update(-1), update(40, size, "other"),
      update(12400), chunk("ok"), update(4321), { id: 4, result: { stopReason: "end_turn" } });
    const events: Event[] = [];
    await antigravity(input, async () => {}, "/tmp", { ...ask, model }, "test", e => events.push(e));
    expect(events.filter(e => e.$ === "Context")).toEqual([
      { $: "Context", used: 12400, size }, { $: "Context", used: 4321, size },
    ]);
  }
});

test("Claude counts cached input once and replaces running output on each delta", async () => {
  const { Anthropic } = await import("./Anthropic.ts");
  const model = "fixture";
  const request = { ...ask, model, vendor: "claude-api" as const };
  const st = Anthropic.wire.start(request);
  const read = (event: object) => {
    Anthropic.read(st, event, () => {});
    return Anthropic.context(st, event, request);
  };
  const start = { type: "message_start", message: { usage: {
    input_tokens: 11, cache_creation_input_tokens: 22, cache_read_input_tokens: 33, output_tokens: 1,
  } } };
  expect(read(start)).toBeUndefined();
  Anthropic.limits.set(model, 1000000);
  try {
    expect(read(start)).toEqual({ used: 67, size: 1000000 });
    for (const n of [10, 20]) {
      expect(read({ type: "message_delta", delta: {}, usage: { output_tokens: n } }))
        .toEqual({ used: 66 + n, size: 1000000 });
    }
    expect(read({ type: "message_stop" })).toBeUndefined();
  } finally { Anthropic.limits.delete(model); }
});

test("both Antigravity routes follow ordered text and image corrections in the same ACP session", async () => {
  for (const model of ["gemini-4-neon","claude-opus-5-6"]) {
    const inbox = { pending:[{text:"first",imgs:[]},{text:"second",imgs:[{type:"image/png",data:"YQ=="}]}], notify(){} };
    const sent:any[] = [];
    const finish = (id:number) => ({id,result:{stopReason:"end_turn"}});
    const events:Event[] = [];
    const input = lines(...start, chunk("first answer"),finish(4),
      {method:"session/update",params:{sessionId:"wrong",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"stale"}}}},
      chunk("corrected answer"),finish(5));
    const result = await antigravity(input,async m=>{ sent.push(m); },"/tmp",{...ask,model},"initial",e=>events.push(e),undefined,inbox);
    expect(result).toBe("corrected answer");
    expect(sent[4].params).toEqual({sessionId:"session",prompt:[{type:"text",text:"first"},
      {type:"text",text:"second"},{type:"image",mimeType:"image/png",data:"YQ=="}]});
    expect(inbox.pending).toHaveLength(0);
    expect(events.filter(e=>e.$==="Entry" && e.kind==="user")).toHaveLength(2);
  }
});

test("an ambiguous Codex steering acknowledgement never causes automatic replay", async () => {
  const {liveCodex} = await import("./CodexLive.ts");
  const inbox = { pending: [{text:"do once",imgs:[]}], notify(){} };
  const input = lines({id:1,result:{}},{id:2,result:{thread:{id:"t"},sandbox:{type:"readOnly",networkAccess:false},approvalPolicy:"never"}},
    {id:3,result:{turn:{id:"turn"}}},
    {method:"turn/completed",params:{threadId:"t",turn:{id:"turn",status:"completed"}}});
  await expect(liveCodex(input,()=>{},"/tmp",{...ask,...pick},"start",inbox,()=>{})).rejects.toThrow("without acknowledging");
  expect(inbox.pending).toHaveLength(1);
});

test("warm Codex sends only changed history, refreshes the current prompt and isolates scope changes", async () => {
  const { WarmCodex } = await import("./WarmCodex.ts");
  const session = new WarmCodex();
  const fake = [process.execPath, "-e", `
    let turns=0;
    for await (const line of console) {
      const {id,method,params}=JSON.parse(line);
      const send = x => console.log(JSON.stringify(x));
      if(method==="initialize") send({id,result:{}});
      if(method==="thread/start") send({id,result:{thread:{id:"t"},sandbox:{type:"readOnly",networkAccess:false},approvalPolicy:"never"}});
      if(method!=="turn/start") continue;
      const turnId=String(++turns);
      send({id,result:{turn:{id:turnId}}});
      const notify=(method,more)=>send({method,params:{threadId:"t",turnId,...more}});
      notify("thread/tokenUsage/updated",{tokenUsage:{last:{totalTokens:300},modelContextWindow:20000,
        total:{inputTokens:100*turns,cachedInputTokens:80*turns,outputTokens:20*turns}}});
      notify("item/completed",{item:{type:"agentMessage",text:turnId+" "+params.input[0].text}});
      notify("turn/completed",{turn:{id:turnId,status:"completed"}});
    }
  `];
  const keys:string[] = [];
  const usage:number[] = [];
  let active = false;
  const run = (scope:string, note:string, signal = new AbortController().signal) => {
    const warm = {session,view:1,scope,bind(key:string){
      expect(active).toBe(false);
      active = true; keys.push(key);
      return () => {active=false};
    }};
    return session.run({...ask,...pick,blocks:[
      {text:"<chat>\n0+1|user: stable\n1+1|note: "+note+"\n</chat>\n",mark:false},
      {text:"current request "+note,mark:true}]},warm,fake,"initial rules\n",
      {pending:[],notify(){}},()=>{},signal,t=>usage.push(t.input,t.cached,t.output));
  };
  try {
    expect(await run("a","first")).toContain("1 initial rules");
    const next=await run("a","second");
    expect(next).toStartWith("2 ");
    expect(next).not.toContain("stable");
    expect(next).toContain("1+1|note: second");
    expect(next).toContain("current request second");
    expect(keys[0]).toBe(keys[1]);
    expect(usage).toEqual([20,80,20,20,80,20]);
    expect(await run("edited","new")).toContain("1 initial rules");
    expect(keys[2]).not.toBe(keys[1]);
    const stop=new AbortController();
    const turn=run("edited","stop",stop.signal);
    stop.abort(Error("cancelled"));
    await expect(turn).rejects.toThrow("cancelled");
    expect(active).toBe(false);
    expect(await run("edited","recover")).toContain("1 initial rules");
    expect(keys[4]).not.toBe(keys[3]);
  } finally { session.close(); }
});

test("history updates never slice a partial memory line", async () => {
  const {updateHistory}=await import("./WarmCodex.ts");
  expect(updateHistory("<chat>\n0+2|old\n</chat>\n","<chat>\n0+4|summary\n</chat>\n"))
    .toContain("<chat>\n0+4|summary");
});

test("Orchestrator models have no effort suffix", async () => {
  for (const model of ["gemini-pro-orchestrator-neon", "gemini-pro-orchestrator"]) {
    const sent:any[] = [];
    await antigravity(lines(...start,chunk("ok"),{id:4,result:{stopReason:"end_turn"}}),
      async msg => { sent.push(msg); }, "/tmp", {...ask,model}, "test", () => {});
    expect(sent[2].params.modelId).toBe(model);
  }
});

test("warm Codex omits static clientContext after turn 1 and resends after scope change or compaction", async () => {
  const { WarmCodex } = await import("./WarmCodex.ts");
  const session = new WarmCodex();
  const fake = [process.execPath, "-e", `
    let turns=0;
    for await (const line of console) {
      const {id,method,params}=JSON.parse(line);
      const send = x => console.log(JSON.stringify(x));
      if(method==="initialize") send({id,result:{}});
      if(method==="thread/start") send({id,result:{thread:{id:"t"},sandbox:{type:"readOnly",networkAccess:false},approvalPolicy:"never"}});
      if(method!=="turn/start") continue;
      const turnId=String(++turns);
      send({id,result:{turn:{id:turnId}}});
      const notify=(method,more)=>send({method,params:{threadId:"t",turnId,...more}});
      notify("thread/tokenUsage/updated",{tokenUsage:{last:{totalTokens:300},modelContextWindow:20000,
        total:{inputTokens:100*turns,cachedInputTokens:80*turns,outputTokens:20*turns}}});
      if(params.input[0].text.includes("TRIGGER_COMPACT")) notify("thread/compacted",{});
      notify("item/completed",{item:{type:"agentMessage",text:process.pid+":"+turnId+"|"+params.input[0].text}});
      notify("turn/completed",{turn:{id:turnId,status:"completed"}});
    }
  `];
  const run = (ctx: string, note: string) => {
    const blocks = [
      { text: "<chat>\n0+1|user: stable\n</chat>\n", mark: false },
      { text: "Devices open now: t3\n", mark: false },
      { text: ctx + "\n\n", mark: false },
      { text: "Turn: " + note, mark: true },
    ];
    const warm = { session, view: 1, context: 2, scope: ctx, bind: () => () => {} };
    return session.run({ ...ask, ...pick, blocks }, warm, fake, "rules\n",
      { pending: [], notify() {} }, () => {}, new AbortController().signal);
  };
  try {
    const t1 = await run("STATIC_CLIENT_CTX_V1", "first");
    const pid1 = t1.split(":")[0];
    expect(t1).toContain("STATIC_CLIENT_CTX_V1");
    expect(t1).toContain("Devices open now: t3");
    expect(t1).toContain("Turn: first");

    // Turn 2: same PID, omits static clientContext, keeps devices and current input
    const t2 = await run("STATIC_CLIENT_CTX_V1", "second");
    expect(t2.split(":")[0]).toBe(pid1);
    expect(t2).not.toContain("STATIC_CLIENT_CTX_V1");
    expect(t2).toContain("Devices open now: t3");
    expect(t2).toContain("Turn: second");

    // Scope change (context changed): new PID, resends full new context
    const t3 = await run("STATIC_CLIENT_CTX_V2", "third");
    const pid2 = t3.split(":")[0];
    expect(pid2).not.toBe(pid1);
    expect(t3).toContain("STATIC_CLIENT_CTX_V2");

    // Compaction reset during turn 4 closes host so turn 5 spawns fresh process with full context
    const t4 = await run("STATIC_CLIENT_CTX_V2", "TRIGGER_COMPACT");
    expect(t4.split(":")[0]).toBe(pid2);
    expect(t4).not.toContain("STATIC_CLIENT_CTX_V2");

    const t5 = await run("STATIC_CLIENT_CTX_V2", "after-compact");
    expect(t5.split(":")[0]).not.toBe(pid2);
    expect(t5).toContain("STATIC_CLIENT_CTX_V2");
  } finally { session.close(); }
});

test("Antigravity rawOutput uses AskAI.show and strips base64 blobs", async () => {
  const { formatRawOutput } = await import("./Subscription.ts");
  const bigB64 = "A".repeat(700);
  expect(formatRawOutput([{ type: "text", text: "ok" }, { type: "image", data: bigB64, mimeType: "image/png" }], "completed"))
    .toBe("ok\n[image]");
  expect(formatRawOutput({ content: [{ type: "text", text: "hi" }, { type: "image", data: bigB64 }] }, "completed"))
    .toBe("hi\n[image]");
  const rawObj = formatRawOutput({ msg: "img", uri: "data:image/png;base64," + bigB64, raw: bigB64 }, "completed");
  expect(rawObj).not.toContain(bigB64);
  expect(rawObj).toContain("[base64 data omitted]");
  expect(rawObj).toContain("[base64 omitted]");
});

test("OpenAI wire preserves block order, cache breakpoints, and tool schemas without mutating blocks", async () => {
  const { OpenAI } = await import("./OpenAI.ts");
  const blocks = [
    { text: "<chat>\n0+1|user: hi\n</chat>\n", mark: true },
    { text: "Devices open now: t3\n", mark: false },
    { text: "Client instructions\n\n", mark: false },
    { text: "Turn: hello", mark: true },
  ];
  const snapshot = structuredClone(blocks);
  const tools = [{ name: "mcp_list", info: "Inspect server", schema: { type: "object", properties: { server: { type: "string" } } } }];
  const body = OpenAI.body(
    { ...ask, vendor: "openai-api", model: "gpt-6.3-astra", effort: "high", speed: "slow", blocks },
    [{ $: "User", parts: blocks, imgs: [] }],
    tools,
    4096,
  ) as any;
  expect(blocks).toEqual(snapshot);
  expect(body.input[0]).toEqual({ role: "developer", content: [{ type: "input_text", text: ask.system }] });
  expect(body.input[1].content.map((c: any) => [c.text, !!c.prompt_cache_breakpoint])).toEqual([
    ["<chat>\n0+1|user: hi\n</chat>\n", true],
    ["Devices open now: t3\n", false],
    ["Client instructions\n\n", false],
    ["Turn: hello", true],
  ]);
  expect(body.prompt_cache_options).toBeUndefined();
  expect(body.tools[0]).toEqual({ type: "function", name: "mcp_list", description: "Inspect server", parameters: tools[0].schema });
});

test("managed Codex lets a quiet Unii tool or approval outlast its default tool timeout", async () => {
  const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { subscription } = await import("./Subscription.ts");
  const dir = mkdtempSync("/tmp/unii-fake-codex-"), path = process.env.PATH;
  // The fake answers with its own arguments.
  writeFileSync(dir + "/codex", "#!" + process.execPath + `
    const text = JSON.stringify(process.argv.slice(2));
    console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text}}));
    console.log(JSON.stringify({type:"turn.completed"}));
  `);
  chmodSync(dir + "/codex", 0o700);
  process.env.PATH = dir + ":" + path;
  try {
    const args = JSON.parse(await subscription({ ...ask, ...pick }, () => {}, new AbortController().signal));
    const unii = args.find((arg: string) => arg.startsWith("mcp_servers.unii="));
    expect((Bun.TOML.parse("unii=" + unii.slice(17)) as any).unii).toEqual({ url: ask.server, required: true,
      default_tools_approval_mode: "approve", tool_timeout_sec: 604800 });
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
});
