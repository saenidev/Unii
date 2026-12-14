// The managed host runs one ephemeral stdio app-server per ACP call.
// Keep the existing login. Never edit the user's settings or credentials.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AskAI, type Ask, type Event, type Inbox, type Say } from "./AskAI.ts";
import { providerTokens, type Totals } from "./Usage.ts";

// app-server has no --ignore-user-config. Disable unrelated integrations
// per process. For an unfamiliar profile keep the isolated exec runner.
export function liveCommand(config: string[]) {
  const path = join(homedir(), ".codex", "config.toml");
  const flags = [
    "features.hooks=false",
    "features.apps=false",
    "web_search=disabled",
    "approval_policy=never",
    "sandbox_mode=read-only",
  ];
  try {
    const settings = (existsSync(path) ? Bun.TOML.parse(readFileSync(path, "utf8")) : {}) as Record<
      string,
      unknown
    >;
    const supported = new Set([
      "personality",
      "model",
      "model_reasoning_effort",
      "approvals_reviewer",
      "approval_policy",
      "sandbox_mode",
      "web_search",
      "project_doc_max_bytes",
      "projects",
      "notice",
      "plugins",
      "tui",
      "features",
      "hooks",
      "marketplaces",
      "mcp_servers",
    ]);
    if (Object.keys(settings).some((key) => !supported.has(key))) return;
    const features = new Set(["terminal_resize_reflow", "goals", "daemon_auto_start"]);
    if (Object.keys(settings.features ?? {}).some((key) => !features.has(key))) return;
    for (const name of Object.keys(settings.mcp_servers ?? {})) {
      if (!/^[a-zA-Z0-9_-]+$/.test(name) || name === "unii") return;
      flags.push("mcp_servers." + name + ".enabled=false");
    }
    for (const name of Object.keys(settings.plugins ?? {})) {
      if (!/^[a-zA-Z0-9_@-]+$/.test(name)) return;
      flags.push("plugins." + name + ".enabled=false");
    }
  } catch {
    return;
  }
  return ["codex", "app-server", "--stdio", ...config, ...flags.flatMap((flag) => ["-c", flag])];
}

const input = ({ text, imgs }: Say) => [
  ...(text ? [{ type: "text", text, text_elements: [] }] : []),
  ...imgs.map((img) => ({ type: "image", url: "data:" + img.type + ";base64," + img.data })),
];

export async function liveCodex(
  lines: AsyncIterable<string>,
  send: (msg: object) => void,
  cwd: string,
  ask: Ask,
  text: string,
  inbox: Inbox,
  on: (event: Event) => void,
  usage?: (sample: Totals) => void,
  progress?: () => void,
) {
  let threadId = "",
    turnId = "",
    answer = "";
  let counter = 3,
    pending = 0,
    closed = false;
  let tokens: Totals | undefined;
  const pump = () => {
    if (closed || !turnId || pending || !inbox.pending.length) return;
    pending = ++counter;
    try {
      send({
        id: pending,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: turnId,
          input: input(inbox.pending[0]),
        },
      });
    } catch {
      closed = true;
    }
  };
  inbox.notify = pump;
  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "unii", version: "1" } } });
    for await (const line of lines) {
      const { id, method, params: p, result, error } = JSON.parse(line);
      if (method && id != null) {
        send({ id, error: { code: -32601, message: "Unsupported request" } });
        continue;
      }
      if (!method) {
        if (pending && id === pending) {
          // A completed turn may reject a racing steer. Leave that message
          // and everything after it for Chat.ended, in the original order.
          if (error || result?.turnId !== turnId) {
            closed = true;
            continue;
          }
          progress?.();
          inbox.pending.shift();
          pending = 0;
          pump();
        } else if (error) throw Error(error.message);
        else if (id === 1) {
          send({ method: "initialized" });
          send({
            id: 2,
            method: "thread/start",
            params: {
              model: ask.model,
              cwd,
              ephemeral: true,
              approvalPolicy: "never",
              sandbox: "read-only",
            },
          });
        } else if (id === 2) {
          if (
            result.sandbox?.type !== "readOnly" ||
            result.sandbox.networkAccess !== false ||
            result.approvalPolicy !== "never"
          )
            throw Error("Unexpected Codex sandbox for Unii.");
          threadId = result.thread.id;
          send({
            id: 3,
            method: "turn/start",
            params: { threadId, effort: ask.effort, input: input({ text, imgs: ask.imgs ?? [] }) },
          });
        } else if (id === 3) {
          turnId = result.turn.id;
          pump();
        }
        continue;
      }
      if (p?.threadId !== threadId) continue;
      // Only count work on this turn. Never forward private deltas.
      if (p.turnId != null && p.turnId !== turnId) continue;
      if (turnId && p.turnId === turnId) {
        const reasoning = method === "item/reasoning/textDelta" || method === "item/reasoning/summaryTextDelta";
        if ((reasoning && p.delta) || (method === "item/mcpToolCall/progress" && p.message)) progress?.();
      }
      if (method === "thread/tokenUsage/updated") {
        const total = p.tokenUsage.total;
        tokens = providerTokens({ ...total, cached_input_tokens: total.cachedInputTokens });
      }
      // Forward public assistant text while the model writes it. The complete
      // item below is still the sole memory entry. Never relay reasoning.
      if (method === "item/agentMessage/delta" && p.turnId === turnId && typeof p.delta === "string" && p.delta) {
        on({ $: "Delta", kind: "unii", text: p.delta });
      }
      const item = p.item;
      if (item?.type === "mcpToolCall" && item.server === "unii") {
        if (method === "item/started")
          on({
            $: "Entry",
            kind: "tool",
            of: item.id,
            text: item.tool + " " + JSON.stringify(item.arguments),
          });
        if (method === "item/completed")
          on({
            $: "Entry",
            kind: "echo",
            of: item.id,
            text: item.error?.message ?? AskAI.show(item.result?.content),
          });
      }
      if (method === "item/completed" && item?.type === "agentMessage" && item.text) {
        answer = item.text;
        on({ $: "Entry", kind: "unii", text: answer });
      }
      if (method === "turn/completed" && p.turn.id === turnId) {
        if (tokens) usage?.(tokens);
        if (p.turn.status !== "completed")
          throw Error(p.turn.error?.message || "Codex turn interrupted.");
        return answer;
      }
    }
    throw Error("Codex disconnected during an active turn.");
  } finally {
    closed = true;
    inbox.notify = () => {};
  }
}
