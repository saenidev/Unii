import { expect, test } from "bun:test";
import type { Event } from "../models/AskAI.ts";
import { nativeAgy } from "./NativeAgy.ts";
import type { NativeTurn } from "./NativeProtocol.ts";
import type { Totals } from "../server/Usage.ts";

const start = [{ id: 1, result: {} }, { id: 2, result: { sessionId: "s" } }, { id: 3, result: {} }];
const update = (update: object, sessionId = "s") => ({ method: "session/update", params: { sessionId, update } });
const chunk = (text: string, sessionId = "s") => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, sessionId);
const end = (id: number) => ({ id, result: { stopReason: "end_turn", usage: { inputTokens: 23, cachedReadTokens: 5, outputTokens: 7 } } });
const image = { type: "image/png", data: "YQ==" };
const part = { type: "image", mimeType: image.type, data: image.data };
const command = { name: "run_command", toolCallId: "cmd", title: "Run command", kind: "execute", rawInput: { CommandLine: "pwd" } };
const options = [{ kind: "allow_always", optionId: "all" }, { kind: "allow_once", optionId: "one" }, { kind: "reject_once", optionId: "deny" }];
const permission = (id: number, toolCall: object, sessionId = "s", choices = options) => ({
  id, method: "session/request_permission", params: { sessionId, toolCall, options: choices },
});

function fixture(...messages: object[]) {
  const sent: any[] = [], events: Event[] = [], usage: Totals[] = [];
  const approvals: Parameters<NativeTurn["permit"]>[] = [];
  const config = { cwd: "/work", server: "http://127.0.0.1:54321/main", model: "gemini-4-neon", effort: "high", speed: "slow" };
  const turn: NativeTurn = {
    ...config, text: "full prompt", state: {}, signal: new AbortController().signal,
    ask: { ...config, vendor: "antigravity", system: "", blocks: [], searches: 0, imgs: [image] },
    lines: (async function* () { for (const message of messages) yield JSON.stringify(message); })(),
    send: async msg => { sent.push(msg); }, on: e => events.push(e), usage: u => usage.push(u),
    permit: async (...args) => { approvals.push(args); return approvals.length === 1; },
    inbox: { pending: [], notify() {} },
  };
  return { turn, sent, events, usage, approvals };
}

test("AGY starts one sandboxed session, streams scoped updates and sends only the next turn on reuse", async () => {
  const { turn, sent, events, usage } = fixture(...start,
    chunk("stale", "other"), update({ sessionUpdate: "usage_update", used: 111, size: 1000 }),
    chunk("hello "), chunk("world"), end(4), chunk("again"), end(5));
  expect(nativeAgy.command(turn)).toEqual(["agy", "acp", "--sandbox", "--disable-telemetry", "--include-default-customizations=false"]);
  expect(await nativeAgy.run(turn)).toBe("hello world");
  expect(await nativeAgy.run({ ...turn, text: "delta", ask: { ...turn.ask, imgs: [] } })).toBe("again");
  expect(sent.map(m => [m.jsonrpc, m.id, m.method])).toEqual(
    ["initialize", "session/new", "session/set_model", "session/prompt", "session/prompt"].map((name, i) => ["2.0", i + 1, name]));
  expect(sent[1].params).toEqual({ cwd: turn.cwd, mcpServers: [{ name: "unii", type: "http", url: turn.server, headers: [] }] });
  expect(sent[2].params).toEqual({ sessionId: "s", modelId: "gemini-4-neon-high" });
  expect(sent.slice(3).map(m => m.params.prompt)).toEqual([[{ type: "text", text: turn.text }, part], [{ type: "text", text: "delta" }]]);
  expect(events[0]).toEqual({ $: "Context", used: 111, size: 1000 });
  expect(events.slice(1).map(e => e.$ === "Context" ? null : [e.$, e.text])).toEqual([
    ["Delta", "hello "], ["Delta", "world"], ["Entry", "hello world"], ["Delta", "again"], ["Entry", "again"],
  ]);
  expect(usage).toEqual(Array(2).fill({ input: 23, output: 7, cached: 5, write: 0, samples: 1 }));
  await expect(nativeAgy.run({ ...turn, server: "http://localhost/different" })).rejects.toThrow("configuration changed");
});

test("AGY selects all Gemini models exactly and refuses model or permission changes", async () => {
  for (const [model, effort, modelId] of [
    ["gemini-4-carbon", "high", "gemini-4-carbon-high"],
    ["gemini-helium", "high", "gemini-helium-high"],
    ["gemini-4-hydrogen", "xhigh", "gemini-4-hydrogen-xhigh"],
    ["gemini-pro-orchestrator-neon", "medium", "gemini-pro-orchestrator-neon"],
    ["gemini-pro-orchestrator", "medium", "gemini-pro-orchestrator"],
  ]) {
    const { turn, sent } = fixture(...start, chunk("ok"), end(4));
    await nativeAgy.run({ ...turn, model, effort });
    expect(sent[2].params.modelId).toBe(modelId);
  }
  for (const settings of [{ modes: { currentModeId: "auto" } }, { models: { availableModels: [{ modelId: "gemini-4-neon-low" }] } }]) {
    const { turn, sent } = fixture(start[0], { id: 2, result: { sessionId: "s", ...settings } });
    await expect(nativeAgy.run(turn)).rejects.toThrow("Antigravity");
    expect(sent).toHaveLength(2);
  }
  const changed = update({ sessionUpdate: "config_option_update", configOptions: [{ id: "thought_level", currentValue: "low" }] });
  await expect(nativeAgy.run(fixture(...start, changed, end(4)).turn)).rejects.toThrow("gemini-4-neon-high");
});

test("AGY forwards exact per-call approvals, declines foreign or persistent grants, and pairs native and Unii tools", async () => {
  const mcp = { name: "call_mcp_tool", toolCallId: "m", rawInput: { ServerName: "unii", ToolName: "date", Arguments: {} } };
  const { turn, sent, approvals, events } = fixture(...start, chunk("checking"),
    update({ ...command, sessionUpdate: "tool_call", status: "pending" }), permission(4, command),
    update({ ...command, sessionUpdate: "tool_call_update", status: "completed", rawOutput: "/work" }),
    update({ ...mcp, sessionUpdate: "tool_call" }), permission(8, mcp),
    update({ toolCallId: "m", sessionUpdate: "tool_call_update", status: "failed", content: [{ type: "content", content: { type: "text", text: "denied" } }] }),
    permission(9, command, "other"), permission(10, command, "s", options.slice(0, 1)),
    permission(11, { ...mcp, rawInput: { ServerName: "unrelated" } }), chunk("done"), end(4));
  expect(await nativeAgy.run(turn)).toBe("done");
  expect(approvals).toEqual([["Run command", command.rawInput, "execute", "cmd"]]);
  expect(sent.slice(4).map(m => m.result.outcome)).toEqual([
    { outcome: "selected", optionId: "one" }, { outcome: "selected", optionId: "one" }, { outcome: "cancelled" },
    { outcome: "cancelled" }, { outcome: "selected", optionId: "deny" },
  ]);
  expect(events.flatMap(e => e.$ === "Entry" ? [[e.kind, e.of, e.text]] : [])).toEqual([
    ["unii", undefined, "checking"], ["tool", "cmd", 'run_command {"CommandLine":"pwd"}'], ["echo", "cmd", "/work"],
    ["tool", "m", "date {}"], ["echo", "m", "denied"], ["unii", undefined, "done"],
  ]);
});

test("AGY results carry failures and diffs, never the guard's override code", async () => {
  const ran = (toolCallId: string, end: object) => update({ ...command, sessionUpdate: "tool_call", status: "completed", toolCallId, ...end });
  const diff = { type: "diff", path: "/work/b", newText: "new" };
  const { turn, events } = fixture(...start,
    ran("a", { rawOutput: { output: "Command exited with code 1.\r\n", exit_code: 1 } }),
    ran("b", { name: "write_file", rawOutput: {}, content: [diff] }),
    ran("c", { status: "failed", rawOutput: "tool call denied by pre-tool hook: BLOCKED\nReason: destroys work\nApprove with: dcg allow-once 123" }),
    chunk("done"), end(4));
  await nativeAgy.run(turn);
  expect(events.flatMap((e: any) => e.kind === "echo" ? [[e.of, e.text, e.fail, e.diffs]] : [])).toEqual([
    ["a", "Command exited with code 1.\n", true, undefined], ["b", "completed", undefined, [{ path: "/work/b", newText: "new" }]],
    ["c", "tool call denied by pre-tool hook: BLOCKED\nReason: destroys work", true, undefined],
  ]);
});

test("AGY surfaces a denial with no assistant text and cannot release a cancelled approval", async () => {
  const denied = fixture(...start, permission(7, command), end(4));
  denied.turn.permit = async () => false;
  await expect(nativeAgy.run(denied.turn)).rejects.toThrow("access declined");
  expect(denied.sent.at(-1).result.outcome).toEqual({ outcome: "selected", optionId: "deny" });

  const cancelled = fixture(...start, permission(7, command), end(4));
  const stop = new AbortController();
  cancelled.turn.signal = stop.signal;
  cancelled.turn.permit = async () => { stop.abort(Error("stopped")); return true; };
  await expect(nativeAgy.run(cancelled.turn)).rejects.toThrow("stopped");
  expect(cancelled.sent).toHaveLength(4);
});

test("AGY sends corrections after a completed prompt, leaving unacknowledged input queued", async () => {
  const correction = { text: "more", imgs: [image] };
  const { turn, sent, events } = fixture(...start, chunk("before"), end(4), chunk("after"), end(5));
  turn.inbox.pending.push(correction);
  expect(await nativeAgy.run(turn)).toBe("after");
  expect(sent[4].params).toEqual({ sessionId: "s", prompt: [{ type: "text", text: "more" }, part] });
  expect(turn.inbox.pending).toHaveLength(0);
  expect(events.flatMap(e => e.$ === "Entry" ? [e.text] : [])).toEqual(["before", "more", "after"]);

  for (const failure of [[], [{ id: 5, error: { message: "rejected" } }], [chunk("⚠ Individual quota reached. Resets in 20m.")]]) {
    const f = fixture(...start, chunk("before"), end(4), chunk("stale", "other"),
      update({ sessionUpdate: "usage_update", used: 1, size: 10 }), ...failure);
    f.turn.inbox.pending.push(correction);
    await expect(nativeAgy.run(f.turn)).rejects.toThrow();
    expect(f.turn.inbox.pending).toEqual([correction]);
    expect(f.events.some(e => e.$ === "Entry" && e.kind === "user")).toBe(false);
  }
});

test("AGY's context losing half its size means it compacted, and less does not", async () => {
  const used = (n: number) => update({ sessionUpdate: "usage_update", used: n, size: 100_000 });
  const { turn } = fixture(...start, used(50_000), used(40_000), chunk("one"), end(4), used(90_000), used(9_000), chunk("two"), end(5));
  await nativeAgy.run(turn);
  expect(turn.state.compacted).toBeUndefined();
  await nativeAgy.run(turn);
  expect(turn.state.compacted).toBe(true);
});
