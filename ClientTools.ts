// Approval and execution stay together on the T3 machine. The VPS sends one
// request with the exact action. Only T3's matching allow-once reply releases
// that action, in the current session and turn. No permission is cached.
import { Machine, type Job } from "./Machine.ts";
import { redact } from "./Privacy.ts";
import { HostTools, type HostServer } from "./Mcp.ts";
import type { Out } from "./Agent.ts";

export function toolCall(id: string, job: Job) {
  const { name, input } = job;
  const kind = name === "shell" ? "execute" : name === "read" ? "read" : name === "computer" ? "other" : "edit";
  const files = name === "edit" ? (input.edits ?? []).map((e: any) => e.path) : [input.path];
  const locations = files.filter((p: unknown) => typeof p === "string").map((path: string) => ({ path }));
  const title = name === "computer" ? "Mac screen · " + String(input.action) : name === "shell" ? String(input.command) : [name, ...locations.map((l: any) => l.path)].join(" ");
  return { toolCallId: id, kind, title, rawInput: input, locations };
}

export function permissionRequest(id: string, sessionId: string, toolCall: object) {
  return { id, method: "session/request_permission", params: { sessionId, toolCall, options: [
    { optionId: "allow", name: "Allow once", kind: "allow_once" },
    { optionId: "deny", name: "Decline", kind: "reject_once" },
  ] } };
}

function output(toolCallId: string, status: "in_progress" | "completed" | "failed", text: string) {
  return { sessionUpdate: "tool_call_update", toolCallId, status,
    content: [{ type: "content", content: { type: "text", text: redact(text) } }] };
}

// Keep the approved command, progress and terminal result on one ACP row.
export async function workspaceJob(id: string, job: Job, signal: AbortSignal,
  update: (event: object) => void, permit: (tool: object) => Promise<boolean>,
  execute: (progress: (text: string) => void) => Promise<Out>,
  background?: { signal: AbortSignal; label: string; start: () => void; end: () => void }) {
  const toolCallId = background ? "unii-background:" + id : id;
  const tool = toolCall(toolCallId, job);
  if (background) tool.title = background.label;
  update({ sessionUpdate: "tool_call", ...tool, status: "pending" });
  const cancelled = () => update(output(toolCallId, "failed", "Cancelled."));
  signal.addEventListener("abort", cancelled, { once: true });
  let allowed: boolean;
  try { allowed = await permit(tool); }
  finally { signal.removeEventListener("abort", cancelled); }
  signal.throwIfAborted();
  if (!allowed) {
    const text = "Operation declined by T3 Code.";
    update(output(toolCallId, "failed", text));
    return { text, fail: true };
  }
  update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
  const execution = background?.signal ?? signal;
  const run = async () => {
    let raw: Out;
    try {
      raw = await execute(text => {
        if (!execution.aborted) update(output(toolCallId, "in_progress", text));
      });
    } catch (error) {
      raw = { text: String(error), fail: true };
    }
    const out = { ...raw, text: redact(raw.text) };
    background?.end();
    if (!execution.aborted) update(output(toolCallId, out.fail ? "failed" : "completed", out.text));
    return out;
  };
  if (background) {
    background.start();
    void run();
    return { text: "Started in T3: " + background.label + ". Still running. Output and exit status appear on the command.", fail: false };
  }
  signal.addEventListener("abort", cancelled, { once: true });
  try {
    const out = await run();
    signal.throwIfAborted();
    return out;
  } finally { signal.removeEventListener("abort", cancelled); }
}

export class ClientTools {
  private pending = new Map<string, (allowed: boolean) => void>();
  private prompts = new Set<number | string>();
  private turn?: AbortController;
  private host: HostTools;
  private running = new Map<string, AbortController>();
  private mcpTools = new WeakMap<AbortSignal, string>();

  constructor(private sessionId: string, private cwd: string, servers: HostServer[], private send: (msg: object) => void, private backgroundCommands = false) {
    this.host = new HostTools(servers, cwd, async (title, rawInput, signal, discovery) => {
      const toolCallId = crypto.randomUUID();
      const tool = { toolCallId, title, rawInput, kind: discovery ? "read" : "other" };
      this.update({ sessionUpdate: "tool_call", ...tool, status: "pending" });
      const allowed = await this.permission(tool, signal);
      if (allowed) this.mcpTools.set(signal, toolCallId);
      this.update({ sessionUpdate: "tool_call_update", toolCallId, status: allowed ? "in_progress" : "failed" });
      return allowed;
    });
  }

  begin(id: number | string) {
    if (!this.prompts.size) this.turn = new AbortController();
    this.prompts.add(id);
  }

  finish(id: number | string) {
    if (this.prompts.delete(id) && !this.prompts.size) this.turn?.abort();
  }

  cancel() {
    this.turn?.abort();
    for (const [id, ctrl] of this.running) {
      ctrl.abort();
      this.update(output("unii-background:" + id, "failed", "Stopped."));
    }
    this.running.clear();
  }

  async close() {
    this.cancel();
    await this.host.close();
  }

  private update(update: object) {
    this.send({ method: "session/update", params: { sessionId: this.sessionId, update } });
  }

  private permission(tool: object, signal: AbortSignal) {
    signal.throwIfAborted();
    const id = crypto.randomUUID();
    return new Promise<boolean>(resolve => {
      const finish = (allowed: boolean) => {
        this.pending.delete(id);
        signal.removeEventListener("abort", cancel);
        resolve(allowed);
      };
      const cancel = () => finish(false);
      this.pending.set(id, finish);
      signal.addEventListener("abort", cancel, { once: true });
      this.send(permissionRequest(id, this.sessionId, tool));
    });
  }

  reply(msg: any) {
    if (msg.method) return false;
    const finish = this.pending.get(msg.id);
    if (!finish) return false;
    const outcome = msg.result?.outcome;
    finish(!msg.error && outcome?.outcome === "selected" && outcome.optionId === "allow");
    return true;
  }

  async run(op: string, input: any, abort: AbortSignal) {
    if (!this.turn || !this.prompts.size) throw Error("No active T3 prompt.");
    const signal = AbortSignal.any([abort, this.turn.signal]);
    signal.throwIfAborted();
    if (op === "clientMcp" && (input.name === "mcp_call" || input.name === "mcp_list")) {
      let status = "failed";
      try {
        const out = await this.host.call(input.name, input.args, signal);
        if (!out.fail) status = "completed";
        return out;
      } finally {
        const toolCallId = this.mcpTools.get(signal);
        if (toolCallId && !signal.aborted) this.update({ sessionUpdate: "tool_call_update", toolCallId, status });
      }
    }
    if (op !== "clientJob" || !["read", "edit", "write", "shell"].includes(input.job?.name))
      throw Error("Unsupported client operation.");
    const { id, job } = input;
    const label = job.name === "shell" ? job.input.background : undefined;
    if (label !== undefined && (!this.backgroundCommands || typeof label !== "string" ||
      !label.trim() || label.length > 100 || /[\r\n]/.test(label))) {
      throw Error("T3 background commands require a supported launcher and a short label.");
    }
    // Approval belongs to this turn. Only an approved background process
    // transfers to the session, so ordinary prompt completion cannot kill it.
    const controller = label ? new AbortController() : undefined;
    return workspaceJob(id, job, signal,
      event => this.update(event), tool => this.permission(tool, signal),
      progress => Machine.run({ ...job, cwd: "." }, this.cwd, controller?.signal ?? signal, progress),
      controller ? {
        signal: controller.signal, label: label.trim(),
        start: () => this.running.set(id, controller),
        end: () => this.running.delete(id),
      } : undefined);
  }
}
