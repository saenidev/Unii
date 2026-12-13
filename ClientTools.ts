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

// Use the same ACP events on either side. With a capable launcher the
// request payload and the result each cross the SSH connection just once.
export async function workspaceJob(id: string, job: Job, signal: AbortSignal,
  update: (event: object) => void, permit: (tool: object) => Promise<boolean>, execute: () => Promise<Out>) {
  const tool = toolCall(id, job);
  update({ sessionUpdate: "tool_call", ...tool, status: "pending" });
  const allowed = await permit(tool);
  signal.throwIfAborted();
  if (allowed) update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress" });
  const raw = allowed ? await execute() : { text: "Operation declined by T3 Code.", fail: true };
  const out = { ...raw, text: redact(raw.text) };
  signal.throwIfAborted();
  update({ sessionUpdate: "tool_call_update", toolCallId: id, status: out.fail ? "failed" : "completed",
    content: [{ type: "content", content: { type: "text", text: out.text } }] });
  return out;
}

export class ClientTools {
  private pending = new Map<string, (allowed: boolean) => void>();
  private prompts = new Set<number | string>();
  private turn?: AbortController;
  private host: HostTools;

  constructor(private sessionId: string, private cwd: string, servers: HostServer[], private send: (msg: object) => void) {
    this.host = new HostTools(servers, cwd, async (title, rawInput, signal, discovery) => {
      const toolCallId = crypto.randomUUID();
      const tool = { toolCallId, title, rawInput, kind: discovery ? "read" : "other" };
      this.update({ sessionUpdate: "tool_call", ...tool, status: "pending" });
      const allowed = await this.permission(tool, signal);
      this.update({ sessionUpdate: "tool_call_update", toolCallId, status: allowed ? "completed" : "failed" });
      return allowed;
    });
  }

  begin(id: number | string) {
    if (!this.prompts.size) this.turn = new AbortController();
    this.prompts.add(id);
  }

  finish(id: number | string) {
    if (this.prompts.delete(id) && !this.prompts.size) this.cancel();
  }

  cancel() { this.turn?.abort(); }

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
    if (op === "clientMcp" && (input.name === "mcp_call" || input.name === "mcp_list"))
      return this.host.call(input.name, input.args, signal);
    if (op !== "clientJob" || !["read", "edit", "write", "shell"].includes(input.job?.name))
      throw Error("Unsupported client operation.");
    const { id, job } = input;
    return workspaceJob(id, job, signal,
      event => this.update(event), tool => this.permission(tool, signal),
      () => Machine.run({ ...job, cwd: "." }, this.cwd, signal));
  }
}
