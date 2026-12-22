import { expect, test } from "bun:test";
import { nativeClaude } from "./NativeClaude.ts";
import type { NativeTurn } from "./NativeProtocol.ts";
import type { Event } from "../models/AskAI.ts";
import type { Totals } from "../server/Usage.ts";

const config = { cwd: "/work", model: "claude-opus-5-6", speed: "slow", effort: "high", server: "http://127.0.0.1:1234/test/main" };
const init = { type: "system", subtype: "init", model: config.model, permissionMode: "default",
  mcp_servers: [{ name: "unii", status: "connected" }] };
const result = { type: "result", subtype: "success", result: "done", stop_reason: "end_turn" };
const request = { type: "control_request", request_id: "permission", request: {
  subtype: "can_use_tool", tool_name: "Bash", input: { command: "touch test" },
  permission_suggestions: [{ type: "setMode", mode: "acceptEdits" }],
} };
const image = { type: "image/png", data: "AAAA" };

function fixture(...frames: (object | ((sent: any[]) => object))[]) {
  const sent: any[] = [], events: Event[] = [], usage: Totals[] = [];
  async function* lines() {
    yield JSON.stringify({ type: "control_response", response: { request_id: sent[0].request_id,
      subtype: "success", response: { added: ["unii"], errors: {} } } });
    for (const frame of frames) yield JSON.stringify(typeof frame === "function" ? frame(sent) : frame);
  }
  const turn: NativeTurn = {
    ...config, text: "memory + prompt", ask: { imgs: [image] } as NativeTurn["ask"],
    lines: lines(), state: {}, signal: new AbortController().signal,
    inbox: { pending: [], notify() {} }, send: async msg => { sent.push(msg); },
    on: event => events.push(event), usage: sample => usage.push(sample), permit: async () => false,
  };
  return { turn, sent, events, usage };
}

test("Claude isolates settings and memory, keeps workspace tools and sends no credentials or endpoint on argv", () => {
  const args = nativeClaude.command(config);
  const flag = (name: string) => args[args.indexOf(name) + 1];
  expect(args.slice(0, 2)).toEqual(["claude", "-p"]);
  for (const name of ["--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands",
    "--replay-user-messages", "--include-partial-messages"]) expect(args).toContain(name);
  // Bare mode offers only Bash, Read and Edit, whatever --tools names.
  expect(args).not.toContain("--bare");
  expect(args.join(" ")).not.toContain(config.server);
  expect(args.join(" ")).not.toMatch(/skip-permissions|bypassPermissions|allowedTools|ANTHROPIC_API_KEY/);
  expect(flag("--setting-sources")).toBe("");
  expect(flag("--permission-mode")).toBe("manual");
  expect(flag("--permission-prompt-tool")).toBe("stdio");
  expect(flag("--tools").split(",")).toEqual(["Bash", "Read", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch"]);
  expect(JSON.parse(flag("--settings"))).toMatchObject({ disableAllHooks: true, autoMemoryEnabled: false,
    fastMode: false, autoCompactWindow: 400_000, promptCacheTtl: "1h", idleCompaction: false, env: { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" } });
  expect(nativeClaude.command({ ...config, speed: "fast" }).join(" ")).toContain('"fastMode":true');
});

test("Claude connects once, streams public text and meters only this turn across two prompts", async () => {
  const usage = { input_tokens: 7, cache_creation_input_tokens: 3, cache_read_input_tokens: 5, output_tokens: 2 };
  const { turn, events, sent, usage: samples } = fixture(init,
    { type: "stream_event", event: { type: "message_start", message: { usage } } },
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "private" } } },
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "done" } } },
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "done" }] } },
    { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 2 } } },
    { ...result, usage, modelUsage: { [config.model]: { contextWindow: 1000 } } },
    { type: "command_lifecycle", state: "completed" }, init,
    { ...result, result: "two", usage, modelUsage: { [config.model]: { inputTokens: 14 } } });
  expect(await nativeClaude.run(turn)).toBe("done");
  expect(await nativeClaude.run({ ...turn, text: "delta", ask: { ...turn.ask, imgs: [] } })).toBe("two");
  expect(sent.map(m => m.type)).toEqual(["control_request", "user", "user"]);
  expect(sent[0].request).toEqual({ subtype: "mcp_set_servers", servers: { unii: { type: "http", url: config.server, timeout: 604800000 } } });
  expect(sent[1].message.content).toEqual([{ type: "text", text: turn.text },
    { type: "image", source: { type: "base64", media_type: image.type, data: image.data } }]);
  expect(sent[2].message.content).toEqual([{ type: "text", text: "delta" }]);
  expect(events).toEqual([{ $: "Delta", kind: "unii", text: "done" }, { $: "Entry", kind: "unii", text: "done" },
    { $: "Context", used: 17, size: 1000 }, { $: "Entry", kind: "unii", text: "two" }]);
  expect(samples).toEqual(Array(2).fill({ input: 7, cached: 5, output: 2, write: 3, samples: 1 }));
});

test("Claude marks the last cut of a new prompt for the cache and loses none of its text", async () => {
  const { turn, sent } = fixture(init, result);
  await nativeClaude.run({ ...turn, text: "rules old lines new lines", stable: [6, 16], ask: { ...turn.ask, imgs: [] } });
  expect(sent[1].message.content).toEqual([{ type: "text", text: "rules " },
    { type: "text", text: "old lines ", cache_control: { type: "ephemeral", ttl: "1h" } }, { type: "text", text: "new lines" }]);
});

test("Claude asks once per command, pairs denied and MCP results, never adopts suggested rules", async () => {
  const { turn, sent, events } = fixture(init,
    { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: request.request.input }] } },
    request, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: true, content: "Denied" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "b", name: "mcp__unii__zoom", input: {} }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b", content: [{ type: "text", text: "history" }] }] } },
    { ...request, request_id: "second" }, result);
  let calls = 0;
  turn.permit = async (...args) => {
    expect(args.slice(0, 4)).toEqual(["Bash", request.request.input, "execute", undefined]);
    if (++calls === 2) return true;
    args[4]!("Guard: use git stash.");
    return false;
  };
  await nativeClaude.run(turn);
  expect(calls).toBe(2);
  expect(sent[2]).toMatchObject({ type: "control_response", response: { request_id: "permission",
    subtype: "success", response: { behavior: "deny", message: "Guard: use git stash." } } });
  expect(sent[3].response.response).toEqual({ behavior: "allow", updatedInput: request.request.input });
  expect(events.slice(0, 4)).toEqual([
    { $: "Entry", kind: "tool", of: "a", text: 'Bash {"command":"touch test"}' },
    { $: "Entry", kind: "echo", of: "a", text: "Denied", fail: true },
    { $: "Entry", kind: "tool", of: "b", text: "zoom {}" },
    { $: "Entry", kind: "echo", of: "b", text: "history" },
  ]);
});

test("Claude consumes only a matching steering replay and retires a process with a queued correction", async () => {
  const { turn, events, sent } = fixture(init, { type: "user", isReplay: true, uuid: "other" },
    (out: any[]) => ({ type: "user", isReplay: true, uuid: out[2].uuid }), result);
  turn.inbox.pending.push({ text: "one", imgs: [image] }, { text: "two", imgs: [] });
  expect(await nativeClaude.run(turn)).toBe("done");
  expect(sent[2].message.content[1].source.data).toBe(image.data);
  expect(sent[3].message.content[0].text).toBe("two");
  expect(events[0]).toEqual({ $: "Entry", kind: "user", text: "one" });
  expect(turn.inbox.pending).toEqual([{ text: "two", imgs: [] }]);
  expect(turn.state.reset).toBe(true);
  turn.inbox.notify();
  expect(sent).toHaveLength(4);
});

test("Claude fails closed on isolation, permission mode, speed, API and transport failures", async () => {
  for (const frames of [
    [{ ...init, mcp_servers: [] }], [{ ...init, mcp_servers: [...init.mcp_servers, { name: "extra" }] }],
    [{ ...init, permissionMode: "auto" }], [{ ...init, model: "other" }], [init, { ...result, is_error: true }],
    [init, { ...result, stop_reason: "max_tokens" }], [init],
  ]) {
    await expect(nativeClaude.run(fixture(...frames).turn)).rejects.toThrow("Claude Code");
  }
  const { turn } = fixture({ ...init, fast_mode_state: "off" }, result);
  await expect(nativeClaude.run({ ...turn, speed: "fast" })).rejects.toThrow("speed");
});

test("Claude explains hub limits without echoing credentials or replaying a failed turn", async () => {
  for (const [detail, cause] of [
    ["503 auth_unavailable quota cooldown (1), unauthorized (1) rate_limit_error", "rate limited and another credential"],
    ["rate_limit", "usage limit"], ["authentication_error", "authentication failed"],
    ["auth_unavailable", "no available Claude credential"],
  ]) {
    for (const early of [true, false]) {
      const raw = detail + " private-token";
      const { turn, events, sent } = fixture(init,
        ...(early ? [{ type: "assistant", error: "unknown", message: { content: [{type:"text", text:raw}] } }] : []),
        { ...result, is_error: true, result: early ? "" : raw });
      const failure = await nativeClaude.run(turn).catch((error: Error) => error.message);
      expect(failure).toContain(cause);
      expect(failure).toContain("Astra");
      expect(JSON.stringify([failure, events])).not.toContain("private-token");
      expect(sent).toHaveLength(2);
    }
  }
});

test("Claude withholds the prompt on setup failure and declines unsupported permission requests", async () => {
  const cold = fixture();
  cold.turn.lines = (async function* () {
    yield JSON.stringify({ type: "control_response", response: { request_id: cold.sent[0].request_id,
      subtype: "success", response: { added: [], errors: { unii: "unavailable" } } } });
  })();
  await expect(nativeClaude.run(cold.turn)).rejects.toThrow("MCP");
  expect(cold.sent).toHaveLength(1);
  const { turn, sent } = fixture(init, { ...request, request: { ...request.request, tool_name: "Agent" } }, result);
  turn.permit = async () => { throw Error("Unexpected authorization"); };
  await nativeClaude.run(turn);
  expect(sent[2].response.subtype).toBe("error");
});

test("Claude never approves after an abort during permission review", async () => {
  const { turn, sent } = fixture(init, request, result);
  const abort = new AbortController();
  turn.signal = abort.signal;
  turn.permit = async () => { abort.abort(Error("cancelled")); return true; };
  await expect(nativeClaude.run(turn)).rejects.toThrow("cancelled");
  expect(sent.map(m => m.type)).toEqual(["control_request", "user"]);
});
