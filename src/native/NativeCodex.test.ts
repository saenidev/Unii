import { expect, test } from "bun:test";
import type { Event } from "../models/AskAI.ts";
import { nativeCodex } from "./NativeCodex.ts";
import type { NativeTurn } from "./NativeProtocol.ts";
import type { Totals } from "../server/Usage.ts";

const config = { cwd: "/project", model: "gpt-6.3-astra", speed: "slow", effort: "high",
  server: "http://127.0.0.1:1234/scoped/main" };
const plugin = "unified-computer-use@openai-curated";
const thread = {
  thread: { id: "t", ephemeral: true }, model: config.model, reasoningEffort: config.effort, cwd: config.cwd,
  sandbox: { type: "workspaceWrite", networkAccess: false, writableRoots: [] },
  approvalPolicy: "untrusted", approvalsReviewer: "user",
};
const init = [
  { id: 1, result: {} },
  { id: 2, result: { config: { mcp_servers: { uniichat: { command: "ambient" }, personal: {} },
    plugins: { [plugin]: { enabled: true }, "local@test": { enabled: true } } } } },
  { id: 3, result: thread },
];
const start = (id = 4, turn = "a") => ({ id, result: { turn: { id: turn } } });
const frame = (method: string, params: object, turnId = "a") =>
  ({ method, params: { threadId: "t", turnId, ...params } });
const item = (type: string, id: string, data: object, phase = "completed") =>
  frame("item/" + phase, { item: { type, id, ...data } });
const finish = (id = "a") => frame("turn/completed", { turn: { id, status: "completed" } }, id);
const tokens = (turn: string, inputTokens: number, cachedInputTokens: number, outputTokens: number) =>
  frame("thread/tokenUsage/updated", { tokenUsage: {
    last: { totalTokens: 20 }, modelContextWindow: 100, total: { inputTokens, cachedInputTokens, outputTokens },
  } }, turn);

function harness(...frames: object[]) {
  const sent: any[] = [], events: Event[] = [], usage: Totals[] = [];
  const turn: NativeTurn = {
    ...config, state: {}, text: "first prompt",
    ask: { ...config, vendor: "codex", system: "", blocks: [], searches: 0, imgs: [{ type: "image/png", data: "eA==" }] },
    signal: new AbortController().signal, inbox: { notify: () => {}, pending: [] },
    lines: (async function* () { for (const frame of frames) yield JSON.stringify(frame); })(),
    send: async m => { sent.push(m); }, on: e => events.push(e), usage: u => usage.push(u),
    permit: async () => { throw Error("Unexpected permission request"); },
  };
  return { turn, sent, events, usage, run: () => nativeCodex.run(turn) };
}

test("native Codex keeps one ephemeral workspace and bills the change in cumulative usage", async () => {
  const args = nativeCodex.command(config);
  expect(args.slice(0, 3)).toEqual(["codex", "app-server", "--stdio"]);
  expect(args).not.toContain(config.server);
  for (const flag of ["features.shell_tool=true", "features.plugins=true", "features.skip_host_skill_discovery=false",
    "features.hooks=false", "features.memories=false", "agents.enabled=false", "features.computer_use=false",
    "features.browser_use=false", 'history.persistence="none"']) expect(args).toContain(flag);
  const h = harness(...init, start(),
    frame("item/reasoning/textDelta", { delta: "private" }),
    frame("item/agentMessage/delta", { delta: "stale" }, "old"),
    frame("item/agentMessage/delta", { delta: "one" }),
    item("agentMessage", "1", { text: "one" }), tokens("a", 100, 30, 10), finish(),
    start(5, "b"), frame("item/completed", { item: { type: "agentMessage", text: "two" } }, "b"),
    tokens("b", 150, 40, 13), frame("thread/compacted", {}, "b"), finish("b"));
  expect(await h.run()).toBe("one");
  expect(h.turn.state.compacted).toBeUndefined();
  h.turn.text = "delta only";
  h.turn.ask.imgs = [];
  expect(await h.run()).toBe("two");
  expect(h.turn.state).toMatchObject({ compacted: true });
  expect(h.turn.state.reset).toBeUndefined();
  expect(h.sent.map(m => m.method)).toEqual(["initialize", "initialized", "config/read", "thread/start", "turn/start", "turn/start"]);
  expect(h.sent[2].params.cwd).toBe(config.cwd);
  expect(h.sent[3].params).toMatchObject({ ephemeral: true, model: config.model, cwd: config.cwd,
    sandbox: "workspace-write", approvalPolicy: "untrusted", approvalsReviewer: "user" });
  expect(h.sent[3].params.config).toEqual({
    plugins: { [plugin]: { enabled: false } },
    mcp_servers: { uniichat: { enabled: false }, personal: { enabled: false },
      unii: { url: config.server, required: true, default_tools_approval_mode: "approve", tool_timeout_sec: 604800 } },
  });
  expect(h.sent[4].params.input).toEqual([{ type: "text", text: "first prompt", text_elements: [] },
    { type: "image", url: "data:image/png;base64,eA==" }]);
  expect(h.sent[5].params).toEqual({ threadId: "t", effort: "high", input: [{ type: "text", text: "delta only", text_elements: [] }] });
  expect(h.events).toEqual([
    { $: "Delta", kind: "unii", text: "one" }, { $: "Entry", kind: "unii", text: "one" },
    { $: "Context", used: 20, size: 100 }, { $: "Entry", kind: "unii", text: "two" }, { $: "Context", used: 20, size: 100 },
  ]);
  expect(h.usage).toEqual([{ input: 70, cached: 30, output: 10, write: 0, samples: 1 },
    { input: 40, cached: 10, output: 3, write: 0, samples: 1 }]);
});

test("native Codex stops before sending a prompt on conflicting servers or downgraded settings", async () => {
  const conflict = harness(init[0], { id: 2, result: { config: { mcp_servers: { unii: {} } } } });
  await expect(conflict.run()).rejects.toThrow("isolate");
  expect(conflict.sent.some(m => m.method === "thread/start")).toBe(false);
  for (const override of [{ approvalPolicy: "on-request" }, { approvalsReviewer: "auto_review" },
    { model: "other" }, { cwd: "/elsewhere" }, { reasoningEffort: "low" }, { serviceTier: "fast" },
    { thread: { id: "t", ephemeral: false } },
    { sandbox: { ...thread.sandbox, networkAccess: true } }, { sandbox: { type: "dangerFullAccess" } }]) {
    const h = harness(init[0], init[1], { id: 3, result: { ...thread, ...override } });
    await expect(h.run()).rejects.toThrow("Unexpected Codex");
    expect(h.sent.some(m => m.method === "turn/start")).toBe(false);
  }
});

const request = (id: number, method: string, data: object) => ({ id, ...frame(method, data) });
const form = { mode: "form", requestedSchema: { type: "object", properties: {} }, serverName: "skydive" };
const elicit = "mcpServer/elicitation/request";
test("native Codex asks for edits and commands, grants only turn permissions, declines stale and unsupported requests", async () => {
  const changes = [{ path: "test", diff: "+one" }];
  const permissions = { network: { enabled: true } };
  const h = harness(...init, start(),
    item("commandExecution", "cmd", { command: "echo hi" }, "started"),
    request(0, "item/commandExecution/requestApproval", { command: "echo hi", availableDecisions: ["accept", "acceptForSession"] }),
    item("commandExecution", "cmd", { aggregatedOutput: "hi", exitCode: 0 }),
    item("fileChange", "patch", { changes }, "started"),
    request(1, "item/fileChange/requestApproval", { itemId: "patch" }),
    item("fileChange", "patch", { status: "declined" }),
    request(2, "item/permissions/requestApproval", { permissions }),
    request(3, "item/permissions/requestApproval", { permissions, turnId: "old" }),
    request(4, elicit, form), request(5, "unknown", {}),
    item("mcpToolCall", "mcp", { server: "unii", tool: "zoom", arguments: { id: 5 } }, "started"),
    item("mcpToolCall", "mcp", { server: "unii", result: { content: [{ type: "text", text: "detail" }] } }),
    finish());
  const asked: any[] = [];
  h.turn.permit = async (_, input, kind) => { asked.push([kind, input]); return kind !== "edit"; };
  await h.run();
  expect(asked.map(a => a[0])).toEqual(["execute", "edit", "other"]);
  expect(asked[1][1].changes).toEqual(changes);
  expect(h.sent.slice(5).map(m => m.result ?? m.error.code)).toEqual([
    { decision: "accept" }, { decision: "decline" }, { permissions, scope: "turn" },
    { permissions: {}, scope: "turn" }, { action: "decline", content: null, _meta: null }, -32601,
  ]);
  expect(h.events.map((e: any) => [e.kind, e.of])).toEqual([
    ["tool", "cmd"], ["echo", "cmd"], ["tool", "patch"], ["echo", "patch"], ["tool", "mcp"], ["echo", "mcp"],
  ]);
  expect(h.events.at(-1)).toMatchObject({ text: "detail" });
});

test("Codex hears why the guard refused a command, as a note and not as the user's words", async () => {
  const command = { command: "/bin/zsh -lc 'git reset --hard'" };
  for (const answer of [{ id: 5, result: { turnId: "a" } }, { id: 5, error: { message: "too late" } }]) {
    const h = harness(...init, start(), item("commandExecution", "cmd", command, "started"),
      request(0, "item/commandExecution/requestApproval", { ...command, itemId: "cmd" }), answer,
      item("commandExecution", "cmd", { ...command, status: "declined" }), { id: 6, result: { turnId: "a" } },
      item("agentMessage", "1", { text: "ok" }), finish());
    h.turn.permit = async (_t, _i, _k, _id, refuse) => { refuse?.("Destroys work."); return false; };
    // A correction typed later still goes through, whatever became of the note.
    const { on } = h.turn;
    h.turn.on = e => { on(e); if ((e as any).kind === "echo") { h.turn.inbox.pending.push({ text: "more", imgs: [] }); h.turn.inbox.notify(); } };
    expect(await h.run()).toBe("ok");
    expect(h.sent[5]).toMatchObject({ method: "turn/steer", params: { expectedTurnId: "a" } });
    expect(h.sent[5].params.input[0].text).toContain("Destroys work.");
    expect(h.sent[6].result).toEqual({ decision: "decline" });
    expect(h.events.map((e: any) => [e.kind, e.text, e.fail])).toEqual([["tool", command.command, undefined],
      ["echo", "Destroys work.", true], ["user", "more", undefined], ["unii", "ok", undefined]]);
  }
});

test("a Codex search is reported once, with the query and links it ends with", async () => {
  const results = [{ title: "Bun", url: "https://bun.sh/blog", snippet: "News" }];
  const h = harness(...init, start(), item("webSearch", "s", { query: "", action: null }, "started"),
    item("webSearch", "s", { query: "bun", action: { type: "search", query: "bun" }, results }),
    item("webSearch", "p", { query: "", action: null }, "started"),
    item("webSearch", "p", { query: "https://a.test", action: { type: "openPage", url: "https://a.test" } }), finish());
  await h.run();
  expect(h.events.map((e: any) => [e.kind, e.of, e.text])).toEqual([
    ["tool", "s", 'WebSearch {"query":"bun"}'], ["echo", "s", "Bun\nhttps://bun.sh/blog\nNews"],
    ["tool", "p", 'WebFetch {"type":"openPage","url":"https://a.test"}'], ["echo", "p", '{"type":"openPage","url":"https://a.test"}'],
  ]);
});

test("Computer Use requires opt-in and a decision for each empty app form, and keeps details out of events", async () => {
  const app = { server: "cua_repl", pluginId: plugin, tool: "js" };
  const h = harness(...init, start(), request(11, elicit, form), request(12, elicit, { ...form, turnId: null }),
    request(13, elicit, { ...form, serverName: "unii" }),
    request(14, elicit, { ...form, requestedSchema: { required: ["password"] } }),
    item("mcpToolCall", "app", { ...app, arguments: { code: "private request" } }, "started"),
    item("mcpToolCall", "app", { ...app, result: { content: [{ text: "private result" }] } }), finish());
  h.turn.computer = true;
  expect(nativeCodex.command(h.turn)).toContain("features.computer_use=true");
  let approvals = 0;
  h.turn.permit = async () => ++approvals === 2;
  await h.run();
  expect(h.sent[3].params.config.plugins).toEqual({});
  expect(approvals).toBe(2);
  expect(h.sent.slice(5).map(m => m.result.action)).toEqual(["decline", "accept", "accept", "decline"]);
  expect(h.events).toEqual([{ $: "Entry", kind: "tool", of: "app", text: "Computer Use" },
    { $: "Entry", kind: "echo", of: "app", text: "Computer Use finished" }]);
});

test("a cancellation while T3 is reviewing a command cannot send a late approval", async () => {
  const h = harness(...init, start(), request(0, "item/commandExecution/requestApproval", { command: "echo test" }));
  const stop = new AbortController();
  h.turn.signal = stop.signal;
  h.turn.permit = async () => { stop.abort(Error("cancelled")); return true; };
  await expect(h.run()).rejects.toThrow("cancelled");
  expect(h.sent.some(m => m.id === 0)).toBe(false);
});

test("Codex reports each accepted steering message immediately and keeps rejected input queued", async () => {
  const h = harness(...init, start(), { id: 5, result: { turnId: "a" } }, { id: 6, error: { message: "late" } },
    item("agentMessage", "1", { text: "ok" }), finish());
  h.turn.inbox.pending.push({ text: "first", imgs: [{ type: "image/png", data: "eA==" }] }, { text: "late", imgs: [] });
  await h.run();
  expect(h.sent[5].params).toMatchObject({ expectedTurnId: "a", threadId: "t" });
  expect(h.sent[5].params.input[1].url).toBe("data:image/png;base64,eA==");
  expect(h.events).toEqual([{ $: "Entry", kind: "user", text: "first" }, { $: "Entry", kind: "unii", text: "ok" }]);
  expect(h.turn.inbox.pending.map(m => m.text)).toEqual(["late"]);
});

test("mismatched and missing Codex steer acknowledgements cannot consume a correction", async () => {
  for (const frame of [finish(), { id: 5, result: { turnId: "other" } }]) {
    const h = harness(...init, start(), frame);
    h.turn.inbox.pending.push({ text: "keep", imgs: [] });
    await expect(h.run()).rejects.toThrow("acknowledg");
    expect(h.turn.inbox.pending).toHaveLength(1);
    expect(h.events).toEqual([]);
  }
});

test("Codex public updates and final content stay separate on the native relay",async()=>{
  const h=harness(...init,start(),
    item("agentMessage","update",{phase:"commentary"},"started"),
    frame("item/agentMessage/delta",{itemId:"update",delta:"Checking"}),
    item("agentMessage","update",{phase:"commentary",text:"Checking"}),
    item("agentMessage","reply",{phase:"final_answer"},"started"),
    frame("item/agentMessage/delta",{itemId:"reply",delta:"42"}),
    item("agentMessage","reply",{phase:"final_answer",text:"42"}),finish());
  expect(await h.run()).toBe("42");
  expect(h.events.map((e:any)=>[e.$,e.text,!!e.commentary])).toEqual([
    ["Entry","Checking",true],["Delta","42",false],["Entry","42",false]]);
});
