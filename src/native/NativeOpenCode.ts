import type { Say } from "../models/AskAI.ts";
import { measured, type NativeConfig, type NativeDriver, type NativeTurn } from "./NativeProtocol.ts";
import { Pick } from "../models/Pick.ts";
import { redact } from "../shared/Privacy.ts";
import { formatRawOutput } from "../models/Subscription.ts";
import { reported } from "../t3/ToolRows.ts";
import { antigravityTokens } from "../server/Usage.ts";

const workspace = ["read", "glob", "grep", "edit", "bash", "webfetch", "websearch"];

// OpenCode 2 installs to ~/.opencode/bin. Its `acp` takes no extra flags;
// other commands take --standalone for a private server instead of 1.x's --pure.
export function openCodeCli(): {bin: string; acp: string[]; flag: string} {
  const v2 = `${process.env.HOME}/.opencode/bin/opencode`;
  if (process.env.HOME && Bun.which(v2)) return {bin: v2, acp: ["acp"], flag: "--standalone"};
  return {bin: "opencode", acp: ["acp", "--pure"], flag: "--pure"};
}

// Keep auth in the CLI's normal data directory. Use an empty config tree and
// no project plugins, snapshots or auto-sharing. OpenCode 1.x gets an
// in-memory session DB; 2.x keeps credentials in its DB, so it keeps the default.
export function openCodeEnv(dir: string, config?: NativeConfig, native = false) {
  if (config && (config.speed !== "slow" || !Pick.model("opencode-go", config.model)?.efforts?.includes(config.effort)))
    throw Error("Unsupported OpenCode Go model or effort.");
  const model = config?.model;
  const v2 = openCodeCli().flag !== "--pure";
  return {
    XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir,
    ...(v2 ? {} : {OPENCODE_DB: ":memory:"}),
    OPENCODE_SERVER_PASSWORD: crypto.randomUUID(),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    OPENCODE_DISABLE_LSP_DOWNLOAD: "1", ...(native ? {} : {OPENCODE_DISABLE_AUTOCOMPACT: "1"}),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      enabled_providers: ["opencode-go"], model, small_model: model, snapshot: false, share: "disabled",
      provider: model ? { "opencode-go": { whitelist: [model.split("/")[1]] } } : undefined,
      // OpenCode 2 otherwise asks which provider to use, in a form no one
      // sees here. Exa needs no key.
      ...(native && v2 ? { websearch: { provider: "exa" } } : {}),
      permission: { "*": "deny", ...(native ? Object.fromEntries(workspace.map(k => [k, "ask"])) : {}),
        ...(config?.server ? { "unii_*": "allow" } : {}) },
    }),
  };
}

function failure(error: unknown) {
  // Provider errors may contain request headers or prompt fragments.
  const text = JSON.stringify(error);
  if (/quota|usage.limit|rate.limit|insufficient.balance|\b429\b/i.test(text)) return Error("OpenCode Go quota reached.");
  if (/unauthorized|authenticat|invalid.api.key|\b40[13]\b/i.test(text)) return Error("OpenCode Go login required.");
  if (/model.not.found|unsupported.model/i.test(text)) return Error("OpenCode Go model unavailable.");
  return Error("OpenCode Go request failed. Check the CLI and /unii health refresh.");
}

function content({text, imgs}: Say) {
  return [...(text ? [{type:"text", text}] : []), ...imgs.map(i => ({type:"image", mimeType:i.type, data:i.data}))];
}

// What a call returned, and whether it failed. OpenCode 1.x puts the output in
// rawOutput. 2.x puts it in content, leaving rawOutput the exit code and error.
function result({ rawOutput: raw, content, status }: any) {
  const parts = Array.isArray(content) ? content.filter((p: any) => p?.type !== "diff").map((p: any) => p.content ?? p) : [];
  const output = raw?.output ?? (parts.length ? parts : raw?.error ?? (raw?.metadata ? undefined : raw));
  return { text: formatRawOutput(output, status), fail: status !== "completed" || !!raw?.metadata?.exit };
}

async function run(turn: NativeTurn) {
  const { signal, state, model, effort, cwd, server, on, inbox } = turn;
  const reader = turn.lines[Symbol.asyncIterator]();
  const send = (frame: object) => {
    signal.throwIfAborted();
    return turn.send({jsonrpc:"2.0", ...frame});
  };
  let sessionId = state.sessionId;
  let reply = "", steering = 0, declined = false;
  let refusals = 0; // prompts in a row that ended in one
  const reasons = new Map<string, string>(); // why a call was refused
  const names = new Map<string, string>();
  const calls = new Map<string, {name:string; input:Record<string,unknown>; kind:string}>();
  function flush() {
    const text = reply.trim();
    if (text) on({$:"Entry", kind:"unii", text});
    reply = "";
    return text;
  }
  // As in AGY, a write is not an acknowledgement. Consume exactly the
  // submitted prefix on the next prompt's first output or successful end.
  function accepted() {
    for (const say of inbox.pending.splice(0, steering)) on({$:"Entry", kind:"user", text:say.text});
    steering = 0;
  }
  function check(options: any[]) {
    for (const [id, value] of [["model",model], ["effort",effort], ["mode","build"]])
      if (options?.find(o => o.id === id)?.currentValue !== value) throw Error("OpenCode Go did not select " + value + ".");
  }
  function update(u: any) {
    // To a client without the newer update, 2.x tells it in _meta.
    if ((u.sessionUpdate === "compaction_update" ? u : u._meta?.["opencode/compaction"])?.status === "completed") state.compacted = true;
    if (u.sessionUpdate === "config_option_update") check(u.configOptions);
    if (u.sessionUpdate === "usage_update" && Number.isSafeInteger(u.used) && u.used > 0 && Number.isSafeInteger(u.size) && u.size > 0) {
      measured(state, u.used);
      on({$:"Context", used:u.used, size:u.size});
    }
    if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text" && u.content.text) {
      accepted();
      reply += u.content.text;
      on({$:"Delta", kind:"unii", text:u.content.text});
    }
    const of = u.toolCallId;
    if (!of || !["tool_call", "tool_call_update"].includes(u.sessionUpdate)) return;
    // OpenCode announces a pending call before it has parsed the input.
    if (u.sessionUpdate === "tool_call" && typeof (u.name ?? u.title) === "string") names.set(of, u.name ?? u.title);
    if (u.status === "in_progress" && !calls.has(of) && typeof u.title === "string" &&
        u.rawInput && typeof u.rawInput === "object" && !Array.isArray(u.rawInput)) {
      accepted();
      flush();
      const tool = names.get(of) ?? u.title;
      calls.set(of, {name:tool, input:u.rawInput, kind:u.kind});
      const name = tool.startsWith("unii_") ? tool.slice(5) : tool === "apply_patch" ? tool :
        tool[0]?.toUpperCase() + tool.slice(1);
      on({$:"Entry", kind:"tool", of, text:redact(name + " " + formatRawOutput(u.rawInput, "{}"))});
    }
    if (["completed","failed","cancelled"].includes(u.status) && calls.delete(of)) {
      const {text, fail} = result(u);
      const diffs = reported(u.content);
      on({$:"Entry", kind:"echo", of, text:redact(reasons.get(of) ?? text), ...(fail ? {fail} : {}), ...(diffs.length ? {diffs} : {})});
    }
  }
  // OpenCode 1.x sends filePath/filepath; 2.x sends path and names the tool in `name`.
  // Its command tool is bash in 1.x and shell in 2.x.
  const path = (i: any) => i?.filePath ?? i?.filepath ?? i?.path;
  async function permission({toolCall, options}: any) {
    const once = (kind:string) => Array.isArray(options) && options.find(o => o?.kind === kind && typeof o.optionId === "string");
    const allow = once("allow_once");
    const id = toolCall?.toolCallId;
    const call = calls.get(id);
    let ok = false;
    // OpenCode 1.19 can send empty rawInput here. Only trust arguments from the
    // matching in-progress tool in this prompt, never a persistent grant.
    if (turn.ask.nativeHarness && allow && call && Object.keys(call.input).length && call.kind === toolCall.kind) {
      // Bash titles become the command, edit titles become the path.
      const {name, input} = call;
      const refuse = (why: string) => { reasons.set(id, why); };
      const web = name === "webfetch" ? "url" : name === "websearch" ? "query" : "";
      if (["bash","shell"].includes(name) && typeof input.command === "string" && input.command === toolCall.rawInput?.command)
        ok = await turn.permit(name, input, "execute", id, refuse);
      else if (web && typeof input[web] === "string" && (toolCall.name === undefined || input[web] === toolCall.rawInput?.[web]))
        ok = await turn.permit(name, input, "other", id, refuse);
      else if (["edit","write","apply_patch"].includes(name) && call.kind === "edit" &&
          (name === "apply_patch" ? typeof input.patchText === "string" : typeof path(input) === "string" && path(input) === path(toolCall.rawInput)))
        ok = await turn.permit(name, {...input, filePath:path(input), diff:toolCall.rawInput?.diff}, "edit", id, refuse);
      else if (["read","glob","grep"].includes(name) && name === (toolCall.name ?? toolCall.title) &&
          (name !== "read" || typeof path(input) === "string" && (toolCall.name === undefined || path(input) === path(toolCall.rawInput))))
        ok = await turn.permit(name, name === "read" ? {...input, filePath:path(input)} : input, "read", id, refuse);
    }
    if (ok) refusals = 0;
    else declined = true;
    const choice = ok ? allow : once("reject_once");
    return choice ? {outcome:"selected", optionId:choice.optionId} : {outcome:"cancelled"};
  }
  async function request(method:string, params:object) {
    const id = state.nextId = (state.nextId ?? 0) + 1;
    await send({id, method, params});
    for (;;) {
      const line = await reader.next();
      signal.throwIfAborted();
      if (line.done) throw Error("OpenCode Go disconnected.");
      let msg;
      try { msg = JSON.parse(line.value); }
      catch { throw Error("Invalid OpenCode Go ACP response."); }
      if (!msg.method) {
        if (msg.id !== id) continue;
        if (msg.error) throw failure(msg.error);
        return msg.result;
      }
      const active = method === "session/prompt" && msg.params?.sessionId === sessionId;
      if (msg.method === "session/request_permission" && msg.id != null) {
        const outcome = active ? await permission(msg.params) : {outcome:"cancelled"};
        await send({id:msg.id, result:{outcome}});
      } else if (msg.method === "session/update") {
        if (active) update(msg.params.update);
      } else if (msg.id != null) await send({id:msg.id, error:{code:-32601, message:"Unsupported client request"}});
    }
  }
  if (!sessionId) {
    const init = await request("initialize", {protocolVersion:1, clientCapabilities:{}, clientInfo:{name:"unii",version:"1"}});
    if (server && !init.agentCapabilities?.mcpCapabilities?.http) throw Error("OpenCode requires HTTP MCP support.");
    const session = await request("session/new", {cwd, mcpServers:server ? [{name:"unii",type:"http",url:server,headers:[]}] : []});
    sessionId = session.sessionId;
    if (!sessionId || session.configOptions?.find((o:any) => o.id === "model")?.currentValue !== model) throw Error("OpenCode Go model unavailable.");
    const selected = await request("session/set_config_option", {sessionId, configId:"effort", value:effort});
    check(selected.configOptions);
    Object.assign(state, {sessionId, model, effort, cwd, server});
  } else if (state.model !== model || state.effort !== effort || state.cwd !== cwd || state.server !== server)
    throw Error("OpenCode Go session scope changed.");
  let prompt = content({text:turn.text, imgs:turn.ask.imgs ?? []});
  for (;;) {
    calls.clear();
    names.clear();
    reasons.clear();
    declined = false;
    const out = await request("session/prompt", {sessionId, prompt});
    // OpenCode 2 cancels a prompt when a permission is declined. A waiting
    // correction is then the next prompt. Otherwise go on, as Claude Code
    // does, with the reason the model has not heard.
    const refused = declined && out.stopReason === "cancelled";
    if (out.stopReason !== "end_turn" && !refused) throw Error("OpenCode Go stopped before completing the prompt.");
    accepted();
    // OpenCode also reports cache reads separately from fresh input.
    turn.usage(antigravityTokens(out.usage));
    const text = flush();
    if (refused && !inbox.pending.length) {
      if (++refusals > 5) throw Error("OpenCode Go stopped because its tool requests kept being declined.");
      const why = [...reasons.values()].join("\n\n") || "It was not approved. Do not retry it.";
      prompt = content({text:"[Unii, not the user] Your last tool call did not run, nor did any other still open:\n" + why +
        "\n\nContinue the task from there.", imgs:[]});
      continue;
    }
    if (!inbox.pending.length) return text;
    steering = inbox.pending.length;
    prompt = inbox.pending.flatMap(content);
  }
}

export const nativeOpenCode: NativeDriver = {
  command: () => { const {bin, acp} = openCodeCli(); return [bin, ...acp]; },
  env: (config, dir) => openCodeEnv(dir, config, true),
  run,
};
