import { expect, jest, test } from "bun:test";
import type { Ask, Event } from "./AskAI.ts";
import { Pick, type Offer } from "./Pick.ts";
import { antigravity, codex, runSubscription } from "./Subscription.ts";
import * as View from "./View.ts";
import { pick_html } from "./web/src/Html.ts";

const offer: Offer = {
  vendors: ["codex", "claude-api", "antigravity"],
  models: ["gpt-6.3-astra", "gpt-6.2-sol", "opus-5.5", "fable-5.2", "gemini-4-neon", "agy-opus-5.5"],
};
const pick: Pick = { vendor: "codex", model: "gpt-6.3-astra", effort: "max", speed: "slow" };

test("the web picker exposes only configured models and distinguishes both Opus routes", () => {
  const v = Object.assign(View.view_new(), offer, { pick });
  const html = pick_html(null, false, View.view_pick(v), v).join("");
  expect(html.match(/<option /g)).toHaveLength(6);
  expect(html).toContain("ChatGPT · GPT-6.3 Astra");
  expect(html).toContain("Antigravity · Opus 5.5");
  expect(html).not.toContain("haiku");
  for (const label of offer.models) {
    const next = Pick.move(pick, "model", offer, label)!;
    expect(Pick.read(next, offer)).toEqual(next);
    expect(html).toContain('value="' + label + '"');
  }
  const agy = Pick.move(pick, "model", offer, "agy-opus-5.5")!;
  const opus = Pick.move(pick, "model", offer, "opus-5.5")!;
  expect(Pick.ask(agy).model).toBe(Pick.ask(opus).model);
  expect(agy.vendor).not.toBe(opus.vendor);
  expect(agy.effort).toBe("high");
  expect(Pick.read({ ...agy, effort: "xhigh" }, offer)).toBeNull();
  expect(Pick.move(pick, "model", offer, "gemini-4-neon")?.effort).toBe("xhigh");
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
  expect(events.map(e => [e.kind, e.text])).toEqual([["tool", 'zoom {"id":8}'], ["echo", "result"], ["unii", "answer"]]);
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
  expect(events.map(e=>[e.$,e.text])).toEqual([["Delta","hello"],["Delta"," world"],["Entry","hello world"]]);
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
