import type { Say } from "../models/AskAI.ts";
import type { NativeDriver, NativeTurn } from "./NativeProtocol.ts";
import { TOOL_SECONDS } from "../models/Subscription.ts";

const workspace = ["Bash", "Read", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch"];

function prompt(uuid: string, { text, imgs }: Say, stable: number[] = []) {
  const cuts = [0, ...stable, text.length];
  const content = [
    // Claude Code uses three of the four cache marks a request may have. An
    // earlier cut is found from the marked one, so one is enough.
    ...(text ? cuts.slice(1).map((end, i) => ({ type: "text", text: text.slice(cuts[i], end),
      ...(stable.length && i === stable.length - 1 ? { cache_control: { type: "ephemeral", ttl: "1h" } } : {}) })) : []),
    ...imgs.map(img => ({ type: "image", source: { type: "base64", media_type: img.type, data: img.data } })),
  ];
  return { type: "user", uuid, message: { role: "user", content } };
}

async function permission(turn: NativeTurn, { request_id, request }: any) {
  const { subtype, tool_name: name, input } = request ?? {};
  if (subtype !== "can_use_tool" || typeof name !== "string" ||
      (!workspace.includes(name) && !name.startsWith("mcp__unii__")) ||
      !input || typeof input !== "object" || Array.isArray(input)) {
    await turn.send({ type: "control_response", response: { subtype: "error", request_id, error: "Unsupported Claude request" } });
    return;
  }
  const kind = name === "Bash" ? "execute" : ["Edit", "Write", "NotebookEdit"].includes(name) ? "edit" :
    name === "Read" ? "read" : "other";
  let why = "Denied by T3.";
  // The only connected MCP is the scoped Unii endpoint. Its workspace
  // and external operations already invoke the T3 permission channel.
  const allow = name.startsWith("mcp__unii__") ||
    await turn.permit(name, input, kind, request.tool_use_id, reason => { why = reason; });
  turn.signal.throwIfAborted();
  // Grant only this exact invocation. Never accept suggested settings changes.
  const response = allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: why };
  await turn.send({ type: "control_response", response: { subtype: "success", request_id, response } });
}

const count = (n: number) => Number.isSafeInteger(n) && n > 0 ? n : 0;

// Error frames can contain hub credentials and excerpts from the prompt.
// Return only known categories, never the upstream message.
function claudeFailure(detail: string) {
  const limited = /quota cooldown|rate[_ -]?limit|usage limit|insufficient_quota|\b429\b/i.test(detail);
  const unauthorized = /unauthorized|authentication_error|invalid.api.key|\b401\b/i.test(detail);
  if (limited || unauthorized || /auth_unavailable/i.test(detail)) {
    const cause = limited && unauthorized ? "Claude is rate limited and another credential was rejected."
      : limited ? "Claude reached a usage limit."
      : unauthorized ? "Claude authentication failed." : "The hub has no available Claude credential.";
    return Error("Claude Code failed. " + cause +
      " Select Astra in this thread and send a message to review the last result before resuming.");
  }
  return Error("Claude Code failed. Check the local Claude hub and model availability.");
}

export const nativeClaude: NativeDriver = {
  command({ model, effort, speed }) {
    if (speed !== "slow" && speed !== "fast") throw Error("Unsupported Claude Code speed.");
    // Empty setting sources skip CLAUDE.md and user customizations. Bare mode
    // would too, but silently drops Write, WebSearch and WebFetch. The relay
    // supplies the hub credentials in the child environment only.
    const settings = {
      disableAllHooks: true, autoMemoryEnabled: false, fastMode: speed === "fast",
      // User settings are not loaded here, so repeat their auto-compact limit.
      autoCompactWindow: 400_000,
      // An hour is what a subscription gets. The hub's key would get five
      // minutes, less than many pauses. Idle, it must not compact unseen.
      promptCacheTtl: "1h", idleCompaction: false,
      permissions: { ask: ["Bash", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch"] },
      attribution: { commit: "", pr: "" },
      // This process can close between turns. Unii's shell runs background
      // jobs in T3 instead.
      env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    };
    return ["claude", "-p", "--setting-sources", "", "--settings", JSON.stringify(settings),
      "--disable-slash-commands", "--no-session-persistence", "--strict-mcp-config",
      "--tools", workspace.join(","),
      "--permission-mode", "manual", "--permission-prompt-tool", "stdio",
      "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--include-partial-messages", "--replay-user-messages", "--model", model, "--effort", effort];
  },

  async run(turn) {
    const { signal, inbox, on, state } = turn;
    const id = crypto.randomUUID();
    signal.throwIfAborted();
    const start = () => turn.send(prompt(id, { text: turn.text, imgs: turn.ask.imgs ?? [] }, turn.stable));
    // The scoped URL is a capability. Keep it off argv and configure it only
    // once, before sending the first prompt to this process.
    if (state.connected) await start();
    else await turn.send({ type: "control_request", request_id: id, request: {
      subtype: "mcp_set_servers", servers: { unii: { type: "http", url: turn.server, timeout: TOOL_SECONDS * 1000 } },
    } });
    let pending = "", answer = "", used = 0, output = 0;
    let active = false;
    let providerError = "";
    const failure = Promise.withResolvers<never>();
    const pump = () => {
      if (!active || signal.aborted || pending || !inbox.pending.length) return;
      pending = crypto.randomUUID();
      void turn.send(prompt(pending, inbox.pending[0])).catch(failure.reject);
    };
    const calls = new Set<string>();
    // Read up to exactly one result. A for-await break would close a shared
    // async generator before the next turn.
    const lines = turn.lines[Symbol.asyncIterator]();
    async function read() {
      for (;;) {
        const line = await lines.next();
        signal.throwIfAborted();
        if (line.done) throw Error("Claude Code disconnected during a turn.");
        const m = JSON.parse(line.value);
        if (!state.connected) {
          if (m.type === "system") continue;
          const ack = m.response;
          if (m.type !== "control_response" || ack?.request_id !== id || ack.subtype !== "success" ||
              !ack.response?.added?.includes("unii") || Object.keys(ack.response.errors ?? {}).length)
            throw Error("Claude Code could not configure the scoped Unii MCP server.");
          state.connected = true;
          await start();
          continue;
        }
        if (m.type === "control_request") {
          if (!active) throw Error("Unexpected Claude Code permission request outside a turn.");
          await permission(turn, m);
          continue;
        }
        if (m.parent_tool_use_id) continue;
        if (m.type === "system" && m.subtype === "init") {
          if (!["default", "manual"].includes(m.permissionMode) || m.model !== turn.model ||
              (turn.speed === "fast" && m.fast_mode_state !== "on"))
            throw Error("Claude Code did not start with the requested permissions, model or speed.");
          const servers = m.mcp_servers;
          if (servers?.length !== 1 || servers[0].name !== "unii" || servers[0].status !== "connected")
            throw Error("Claude Code needs the scoped Unii MCP connection.");
          active = true;
          inbox.notify = pump;
          pump();
        }
        if (m.type === "system" && m.subtype === "compact_boundary") state.compacted = true;
        if (m.type === "stream_event") {
          const e = m.event;
          if (e.type === "message_start") {
            const u = e.message.usage;
            used = count(u?.input_tokens) + count(u?.cache_read_input_tokens) + count(u?.cache_creation_input_tokens);
            output = 0;
          }
          if (e.type === "message_delta") output = count(e.usage?.output_tokens);
          if (e.type === "content_block_delta" && e.delta.type === "text_delta" && e.delta.text)
            on({ $: "Delta", kind: "unii", text: e.delta.text });
        }
        if (m.type === "user" && m.isReplay) {
          if (pending && m.uuid === pending) {
            on({ $: "Entry", kind: "user", text: inbox.pending.shift()!.text });
            pending = "";
            pump();
          }
          continue;
        }
        if (m.type === "assistant" && m.error)
          providerError = JSON.stringify([m.error, m.message?.content]);
        if ((m.type === "assistant" || m.type === "user") && !m.error && Array.isArray(m.message?.content)) {
          for (const b of m.message.content) {
            if (m.type === "assistant" && b.type === "text" && b.text) {
              answer = b.text;
              on({ $: "Entry", kind: "unii", text: answer });
            } else if (b.type === "tool_use" && !calls.has(b.id)) {
              calls.add(b.id);
              const name = b.name.replace(/^mcp__unii__/, "");
              on({ $: "Entry", kind: "tool", of: b.id, text: name + " " + JSON.stringify(b.input) });
            } else if (b.type === "tool_result" && calls.delete(b.tool_use_id)) {
              const text = Array.isArray(b.content) ? b.content.map((p: any) => p.text ?? "[" + p.type + "]").join("\n") : b.content;
              on({ $: "Entry", kind: "echo", of: b.tool_use_id, text: text || "(no output)",
                ...(b.is_error ? { fail: true } : {}) });
            }
          }
        }
        if (m.type !== "result") continue;
        // usage is per turn. modelUsage and total_cost_usd accumulate across turns.
        const u = m.usage;
        if (u) turn.usage({ input: count(u.input_tokens), cached: count(u.cache_read_input_tokens),
          write: count(u.cache_creation_input_tokens), output: count(u.output_tokens), samples: 1 });
        const size = count(m.modelUsage?.[turn.model]?.contextWindow);
        if (size && used) on({ $: "Context", used: used + output, size });
        if (m.is_error || m.subtype !== "success")
          throw claudeFailure(providerError + " " + JSON.stringify([m.result, m.errors, m.error]));
        if (m.stop_reason && m.stop_reason !== "end_turn")
          throw Error("Claude Code stopped early (" + m.stop_reason + ").");
        if (turn.speed === "fast" && u?.speed !== "fast") throw Error("Claude Code did not report fast speed.");
        if (!active || (m.user_message_uuids && !m.user_message_uuids.includes(id))) throw Error("Claude Code answered a different turn.");
        // A correction queued after the last tool can become a new CLI turn.
        // Retire that process and leave the unacknowledged suffix for Unii.
        if (pending) state.reset = true;
        if (!m.result?.trim()) throw Error("Claude Code returned an empty reply.");
        if (answer !== m.result) on({ $: "Entry", kind: "unii", text: m.result });
        return m.result;
      }
    }
    try {
      return await Promise.race([read(), failure.promise]);
    } finally {
      active = false;
      inbox.notify = () => {};
    }
  },
};
