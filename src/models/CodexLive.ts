// A managed ACP session can retain its own ephemeral thread between turns.
// Keep the existing login. Never edit the user's settings or credentials.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AskAI, type Ask, type Event, type Inbox, type Say } from "./AskAI.ts";
import { providerTokens, type Totals } from "../server/Usage.ts";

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

export type Cursor = { thread?: string; total?: Totals; reset?: boolean; next?: number };

export async function liveCodex(
  lines: AsyncIterable<string>,
  send: (msg: object) => void,
  cwd: string,
  ask: Ask,
  text: string,
  inbox: Inbox,
  on: (event: Event) => void,
  usage?: (sample: Totals) => void,
  signal?: AbortSignal,
  fail?: (reason: unknown) => void,
  cursor: Cursor = {},
) {
  let threadId = cursor.thread ?? "",
    turnId = "",
    answer = "";
  const startId = cursor.next ?? 3;
  let counter = startId,
    pending = 0,
    closed = false;
  let tokens: Totals | undefined;
  const pump = () => {
    if (signal?.aborted || closed || !turnId || pending || !inbox.pending.length) return;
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
    } catch (error) {
      closed = true;
      fail?.(error);
    }
  };
  inbox.notify = pump;
  try {
    const start = () => send({ id: startId, method: "turn/start",
      params: { threadId, effort: ask.effort, input: input({ text, imgs: ask.imgs ?? [] }) } });
    if (threadId) start();
    else send({ id: 1, method: "initialize", params: { clientInfo: { name: "unii", version: "1" } } });
    for await (const line of lines) {
      signal?.throwIfAborted();
      const { id, method, params: p, result, error } = JSON.parse(line);
      if (method && id != null) {
        send({ id, error: { code: -32601, message: "Unsupported request" } });
        continue;
      }
      if (!method) {
        if (pending && id === pending) {
          // A completed turn may reject a racing steer. Leave that message
          // and everything after it for Chat.ended, in the original order.
          if (!error && result?.turnId !== turnId)
            throw Error("Codex acknowledged a different turn. Check /unii recover.");
          if (error) {
            pending = 0;
            closed = true;
            continue;
          }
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
          start();
        } else if (id === startId) {
          turnId = result.turn.id;
          pump();
        }
        continue;
      }
      if (p?.threadId !== threadId) continue;
      if (threadId && method === "thread/closed") throw Error("Codex closed the active thread.");
      if (p.turnId != null && p.turnId !== turnId) continue;
      if (method === "thread/compacted" || p.item?.type === "contextCompaction") cursor.reset = true;
      if (method === "thread/tokenUsage/updated" && turnId) {
        // The latest model call describes context occupancy. Totals count
        // repeated reads of the same prompt and belong only in accounting.
        const { last, modelContextWindow: size, total } = p.tokenUsage;
        const used = last?.totalTokens;
        if (Number.isSafeInteger(size) && size > 0 && Number.isSafeInteger(used) && used >= 0)
          on({ $: "Context", used, size });
        if (!(used >= 0 && used < size * 0.65)) cursor.reset = true;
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
        cursor.thread = threadId;
        cursor.next = counter + 1;
        if (tokens?.samples) {
          const delta = { ...tokens };
          if (cursor.total) for (const k of ["input", "cached", "output"] as const) {
            delta[k] -= cursor.total[k];
            if (delta[k] < 0) { cursor.reset = true; delta[k] = tokens[k]; }
          }
          usage?.(delta);
          cursor.total = tokens;
        } else cursor.reset = true;
        if (p.turn.status !== "completed")
          throw Error(p.turn.error?.message || "Codex turn interrupted.");
        if (pending) throw Error("Codex finished without acknowledging a correction. Check /unii recover before continuing.");
        return answer;
      }
    }
    throw Error("Codex disconnected during an active turn.");
  } finally {
    closed = true;
    inbox.notify = () => {};
  }
}
