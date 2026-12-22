import type { Say } from "../models/AskAI.ts";
import { measured, type NativeDriver, type NativeTurn } from "./NativeProtocol.ts";
import { antigravityId } from "../models/Pick.ts";
import { guardNote, redact } from "../shared/Privacy.ts";
import { formatRawOutput } from "../models/Subscription.ts";
import { reported } from "../t3/ToolRows.ts";
import { antigravityTokens } from "../server/Usage.ts";

function content({ text, imgs }: Say) {
  return [
    ...(text ? [{ type: "text", text }] : []),
    ...imgs.map(img => ({ type: "image", mimeType: img.type, data: img.data })),
  ];
}

function describe(call: any) {
  const input = call.rawInput ?? call.args ?? {};
  if (call.name === "call_mcp_tool" && input.ServerName === "unii")
    return [input.ToolName, input.Arguments ?? {}] as const;
  return [call.name || call.title || "Antigravity", input] as const;
}

// What a call returned, and whether it failed: agy completes a command that
// exits with an error, and answers an edit with an empty object.
function result(u: any) {
  const { rawOutput: raw, status } = u;
  const output = typeof raw?.output === "string" ? raw.output.replaceAll("\r\n", "\n")
    : raw && typeof raw === "object" && !Object.keys(raw).length ? undefined
    : raw ?? u.content?.filter((part: any) => part?.type !== "diff").map((part: any) => part.content ?? part);
  const text = formatRawOutput(Array.isArray(output) && !output.length ? undefined : output, status);
  // agy runs the user's guard itself, as a hook, and reports all it printed.
  return { fail: status !== "completed" || !!raw?.exit_code,
    text: status === "failed" && /denied by pre-tool hook/.test(text) ? guardNote(text) : text };
}

async function permission(turn: NativeTurn, params: any) {
  const { toolCall, options } = params;
  const once = (kind: string) => Array.isArray(options) && options.find(o =>
    o?.kind === kind && typeof o.optionId === "string" && o.optionId);
  const allow = once("allow_once");
  const input = toolCall?.rawInput ?? toolCall?.args;
  let approved = false;
  if (allow && (toolCall?.name || toolCall?.title) && input && typeof input === "object" && !Array.isArray(input)
      && (toolCall.name !== "call_mcp_tool" || input.ServerName === "unii")) {
    const kind = ["execute", "read", "edit"].includes(toolCall.kind) ? toolCall.kind : "other";
    // The scoped Unii tool endpoint already enforces T3 approval policy.
    approved = toolCall.name === "call_mcp_tool" && input.ServerName === "unii" ||
      await turn.permit(toolCall.title || toolCall.name, input, kind, toolCall.toolCallId);
  }
  const selected = approved ? allow : once("reject_once");
  const outcome = selected ? { outcome: "selected", optionId: selected.optionId } : { outcome: "cancelled" };
  return { approved, outcome };
}

async function run(turn: NativeTurn) {
  const { state, lines, on, signal, inbox, cwd, server, model, effort } = turn;
  const modelId = antigravityId(model, effort);
  const reader = lines[Symbol.asyncIterator]();
  let sessionId: string | undefined = state.sessionId;
  let reply = "";
  let declined = false;
  const flush = () => {
    const text = reply.trim();
    if (text) on({ $: "Entry", kind: "unii", text });
    reply = "";
    return text;
  };
  const tools = new Set<string>();
  const send = (msg: object) => {
    signal.throwIfAborted();
    return turn.send({ jsonrpc: "2.0", ...msg });
  };

  // agy has no separate prompt-accepted response. Wait for actual output
  // from this session or end_turn, never a write or a usage notification.
  let steering = 0;
  function accepted() {
    if (!steering) return;
    for (const say of inbox.pending.splice(0, steering))
      on({ $: "Entry", kind: "user", text: say.text });
    steering = 0;
  }

  function update(u: any) {
    switch (u.sessionUpdate) {
      case "config_option_update":
        for (const opt of u.configOptions ?? []) {
          if (opt.id === "mode" && opt.currentValue !== "default")
            throw Error("Antigravity did not retain the default permission mode.");
          if ((opt.id === "model" && opt.currentValue !== model && opt.currentValue !== modelId) ||
              (opt.id === "thought_level" && model !== modelId && opt.currentValue !== effort))
            throw Error("Antigravity did not select " + modelId + ".");
        }
        break;
      case "usage_update":
        if (Number.isSafeInteger(u.used) && u.used > 0 && Number.isSafeInteger(u.size) && u.size > 0) {
          measured(state, u.used);
          on({ $: "Context", used: u.used, size: u.size });
        }
        break;
      case "agent_message_chunk":
        if (u.content?.type !== "text" || !u.content.text) break;
        if (!reply && /^\s*⚠\s*Individual quota reached/i.test(u.content.text))
          throw Error("Antigravity quota reached for " + model + ". " +
            (u.content.text.match(/Resets in [^\n]+/)?.[0] ?? "Check agy usage.") + " Choose another model.");
        accepted();
        reply += u.content.text;
        on({ $: "Delta", kind: "unii", text: u.content.text });
        break;
      case "tool_call":
      case "tool_call_update": {
        const of = u.toolCallId;
        if (!of) break;
        if (u.sessionUpdate === "tool_call" && !tools.has(of)) {
          accepted();
          flush();
          tools.add(of);
          const [name, input] = describe(u);
          on({ $: "Entry", kind: "tool", of, text: redact(name + " " + formatRawOutput(input, "")) });
        }
        if (["completed", "failed", "cancelled"].includes(u.status) && tools.delete(of)) {
          const { fail, text } = result(u);
          const diffs = reported(u.content);
          on({ $: "Entry", kind: "echo", of, text: redact(text), ...(fail ? { fail } : {}), ...(diffs.length ? { diffs } : {}) });
        }
      }
    }
  }

  // Keep the iterator open across prompts. A for-await return would close
  // the relay's stdout stream, including for the next turn.
  async function request(method: string, params: object) {
    const id = state.nextId = (state.nextId ?? 0) + 1;
    await send({ id, method, params });
    for (;;) {
      const line = await reader.next();
      signal.throwIfAborted();
      if (line.done) throw Error("Antigravity disconnected. Check agy usage.");
      const msg = JSON.parse(line.value);
      if (!msg.method) {
        if (msg.id !== id) continue;
        if (msg.error) throw Error(msg.error.data?.details || msg.error.message || "Antigravity request failed.");
        return msg.result;
      }
      const active = method === "session/prompt" && msg.params?.sessionId === sessionId;
      if (msg.method === "session/request_permission" && msg.id != null) {
        const { outcome, approved } = active ? await permission(turn, msg.params) :
          { outcome: { outcome: "cancelled" }, approved: false };
        if (active && !approved) declined = true;
        await send({ id: msg.id, result: { outcome } });
      } else if (msg.method === "session/update") {
        if (active) update(msg.params.update);
      } else if (msg.id != null) {
        await send({ id: msg.id, error: { code: -32601, message: "Unsupported client request" } });
      }
    }
  }

  if (!sessionId) {
    const init = await request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "unii", version: "1" } });
    if (init.agentCapabilities?.mcpCapabilities?.http === false) throw Error("Antigravity cannot connect to Unii over HTTP.");
    const session = await request("session/new", { cwd, mcpServers: [{ name: "unii", type: "http", url: server, headers: [] }] });
    sessionId = session.sessionId;
    if (!sessionId) throw Error("Antigravity did not open a session.");
    if (session.modes?.currentModeId && session.modes.currentModeId !== "default")
      throw Error("Antigravity requires the default permission mode.");
    if (session.models?.availableModels && !session.models.availableModels.some((m: any) => m.modelId === modelId))
      throw Error("Antigravity does not offer " + modelId + ".");
    const selected = await request("session/set_model", { sessionId, modelId });
    if (selected?.currentModelId && selected.currentModelId !== modelId)
      throw Error("Antigravity did not select " + modelId + ".");
    Object.assign(state, { sessionId, cwd, server, modelId });
  } else if (state.modelId !== modelId || state.cwd !== cwd || state.server !== server) {
    throw Error("Antigravity session configuration changed. Start a fresh session.");
  }

  let prompt = content({ text: turn.text, imgs: turn.ask.imgs ?? [] });
  for (;;) {
    declined = false;
    const out = await request("session/prompt", { sessionId, prompt });
    turn.usage(antigravityTokens(out.usage));
    if (out.stopReason !== "end_turn") throw Error("Antigravity stopped: " + out.stopReason);
    accepted();
    const result = flush();
    if (!result && declined && !inbox.pending.length) throw Error("Antigravity tool access declined.");
    if (!inbox.pending.length) return result;
    steering = inbox.pending.length;
    prompt = inbox.pending.flatMap(content);
  }
}

export const nativeAgy: NativeDriver = {
  command: () => ["agy", "acp", "--sandbox", "--disable-telemetry", "--include-default-customizations=false"],
  run,
};
