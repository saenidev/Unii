// Approval and execution stay together on the T3 machine. The VPS sends one
// request with the exact action. Only T3's matching allow-once reply releases
// that action, in the current session and turn. No permission is cached.
import { Machine, type Job } from "../tools/Machine.ts";
import { piBuilder } from "../native/PiBuilder.ts";
import { guardNote, redact } from "../shared/Privacy.ts";
import { HostTools, boundMcpOutput, type HostServer } from "../tools/Mcp.ts";
import { Changes, mcpRow, toolRow, unwrapped, type Row } from "./ToolRows.ts";
import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import type { Event } from "../models/AskAI.ts";
import type { Out } from "../models/Agent.ts";

export function toolCall(id: string, job: Job) {
  const { name, input } = job;
  if (name === "pi_builder") return { toolCallId:id, kind:"other", title:"Pi Builder · Opus 5.6", rawInput:input, locations:[] };
  const kind = name === "shell" ? "execute" : name === "read" ? "read" : name === "computer" ? "other" : "edit";
  const files = name === "edit" ? (input.edits ?? []).map((e: any) => e.path) : [input.path];
  const locations = files.filter((p: unknown) => typeof p === "string").map((path: string) => ({ path }));
  const title = name === "computer" ? "Mac screen · " + String(input.action) : name === "shell" ? String(input.command) : [name, ...locations.map((l: any) => l.path)].join(" ");
  return { toolCallId: id, kind, title, rawInput: input, locations };
}

// The row of a job, named as the native CLIs' rows are. What T3 asks to
// approve is always the exact action of toolCall.
function jobRow(id: string, job: Job) {
  const tool = toolCall(id, job);
  if (!["read", "write", "edit"].includes(job.name)) return tool;
  const row = toolRow(job.name + " " + JSON.stringify(job.name === "edit" ? job.input.edits ?? [] : job.input));
  return { toolCallId: id, ...row, locations: tool.locations };
}

export function permissionRequest(id: string, sessionId: string, toolCall: object) {
  return { id, method: "session/request_permission", params: { sessionId, toolCall, options: [
    { optionId: "allow", name: "Allow once", kind: "allow_once" },
    { optionId: "deny", name: "Decline", kind: "reject_once" },
  ] } };
}

function output(toolCallId: string, status: "in_progress" | "completed" | "failed", text: string, diffs: object[] = []) {
  return { sessionUpdate: "tool_call_update", toolCallId, status,
    content: [...diffs, { type: "content", content: { type: "text", text: redact(text) } }] };
}

// A command the model waits on, until `asked` moves it to the background. A
// short one gets that many ms to end first.
type Movable = { controller: AbortController; asked: Promise<number>; start: () => void; end: (out: Out) => void };
const MOVED = "The user sent a message while this command was running, so it moved to the background. It has not finished, and its result will reach this turn automatically. Don't run it again or wait for it. Read the user's message and answer it now.";

// Keep the approved command, progress and terminal result on one ACP row.
export async function workspaceJob(id: string, job: Job, signal: AbortSignal,
  update: (event: object) => void, permit: (tool: object) => Promise<boolean>,
  execute: (progress: (text: string) => void) => Promise<Out>,
  background?: { signal: AbortSignal; label: string; start: () => void; end: (out:Out) => void }, changes?: Changes,
  movable?: Movable) {
  const toolCallId = background ? "unii-background:" + id : id;
  const tool = toolCall(toolCallId, job);
  if (background) tool.title = background.label;
  update({ sessionUpdate: "tool_call", ...(background ? tool : jobRow(toolCallId, job)), status: "pending" });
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
  const execution = background?.signal ?? movable?.controller.signal ?? signal;
  changes?.before(tool);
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
    const diffs = changes?.after(tool);
    if (!execution.aborted) {
      update(output(toolCallId, out.fail ? "failed" : "completed", out.text, diffs));
      (background ?? movable)?.end(out);
    }
    return out;
  };
  if (background) {
    background.start();
    void run();
    return { text: "Started in T3: " + background.label + ". Still running. Output and exit status appear on the command.", fail: false };
  }
  // Until it moves, the command ends with its turn.
  const stop = () => { movable?.controller.abort(); cancelled(); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const out = await Promise.race([run(), ...(movable ? [movable.asked.then(ms => Bun.sleep(ms))] : [])]);
    signal.throwIfAborted();
    if (out) return out;
    movable!.start();
    return { text: MOVED, fail: false };
  } finally { signal.removeEventListener("abort", stop); }
}

// Keep the approval and its result on the same row, even when concurrent
// requests share a turn signal. Each call gets a fresh permission request.
export function mcpApproval(update: (event: object) => void, permission: (tool: object, signal: AbortSignal) => Promise<boolean>) {
  return async (title: string, rawInput: object, signal: AbortSignal, discovery: boolean) => {
    const toolCallId = crypto.randomUUID();
    const tool = { toolCallId, title, rawInput, kind: discovery ? "read" : "other" };
    const { server, tool: name, arguments: input, resource } = rawInput as any;
    // Listing a server's tools is what Claude Code calls ToolSearch.
    const row = input !== undefined ? mcpRow(server, name, input) : resource ? tool : { ...tool, title: "ToolSearch", kind: "other" };
    const status = (status: string, out?: Out) => update({ sessionUpdate: "tool_call_update", toolCallId, status,
      ...(out ? { content: [{ type: "content", content: { type: "text", text: boundMcpOutput(out).text } }] } : {}) });
    update({ sessionUpdate: "tool_call", toolCallId, ...row, status: "pending" });
    let allowed = false;
    try { allowed = await permission(tool, signal); }
    finally { status(allowed ? "in_progress" : "failed"); }
    if (!allowed) return false;
    return (out: Out) => status(out.fail || signal.aborted ? "failed" : "completed", out);
  };
}

// Run the user's installed command guard locally, independent of the
// provider's hook loader. Its response is never interpreted as an approval.
export function guardCommand(command:string, cwd:string, bin?:string) {
  return guardReason(command,cwd,bin) === undefined;
}

// Why the guard refuses a command, or undefined when it allows it. The model
// needs the reason, but never the code with which the user can override it.
const REFUSED = "Local command guard declined the command.";
export function guardReason(command:string, cwd:string, bin = join(homedir(),".local/bin/dcg")): string | undefined {
  if (!existsSync(bin)) return;
  // The guard lets its own override through. That is the user's to run.
  if (/(?:^|[;&|(\n])\s*(?:\S*\/)?dcg\s+allow/.test(unwrapped(command) ?? command))
    return REFUSED + "\nOnly the user can approve a command the guard refused. Ask them, or find a safer way.";
  const {HOME, USER, PATH, TMPDIR} = process.env;
  const check = Bun.spawnSync([bin],{cwd,env:{HOME, USER, PATH, TMPDIR, DCG_FAIL_CLOSED:"1"},
    stdin:Buffer.from(JSON.stringify({tool_name:"Bash",tool_input:{command},cwd})+"\n"),
    stdout:"pipe",stderr:"ignore",timeout:3000});
  if (check.exitCode !== 0) return REFUSED;
  const text = check.stdout.toString().trim();
  if (!text) return;
  try {
    const out = JSON.parse(text)?.hookSpecificOutput;
    if (out?.permissionDecision === "allow") return;
    return [REFUSED, guardNote(String(out?.permissionDecisionReason ?? ""))].filter(Boolean).join("\n");
  } catch {return REFUSED;}
}

// A command the guard refused: its row, never sent for approval.
export function guarded(id: string, job: Job, update: (event: object) => void, why: string): Out {
  update({ sessionUpdate: "tool_call", ...toolCall(id, job), status: "pending" });
  update(output(id, "failed", why));
  return { text: why, fail: true };
}

export class ClientTools {
  private pending = new Map<string, (allowed: boolean) => void>();
  private prompts = new Set<number | string>();
  private turn?: AbortController;
  private host: HostTools;
  private running = new Map<string, AbortController>(); // by tool row
  private asks = new Set<(ms: number) => void>();
  // The reply being written, as in Acp.ts.
  private message = "";

  constructor(private sessionId: string, private cwd: string, servers: HostServer[], private send: (msg: object) => void, private backgroundCommands = false,
    private completed?: (token:string,out:Out) => void) {
    this.host = new HostTools(servers, cwd, mcpApproval(event => this.update(event), (tool, signal) => this.permission(tool, signal)));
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
    for (const [row, ctrl] of this.running) {
      ctrl.abort();
      this.update(output(row, "failed", "Stopped."));
    }
    this.running.clear();
  }

  // The user wrote while the model waits on commands. Let it answer.
  moveJobs(ms = 3000) {
    for (const ask of this.asks) ask(ms);
  }

  async close() {
    this.cancel();
    await this.host.close();
  }

  private update(update: object) {
    if ((update as any).sessionUpdate === "tool_call") this.message = "";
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

  nativeTurn(abort: AbortSignal) {
    if (!this.turn || !this.prompts.size) throw Error("No active T3 prompt.");
    const signal = AbortSignal.any([abort, this.turn.signal]);
    signal.throwIfAborted();
    const tools = new Map<string,{id: string; row: Row}>();
    const changes = new Changes(this.cwd);
    const refused = new Set<string>();
    const permit = async (title: string, rawInput: object, kind = "other", itemId?: string, refuse?: (why: string) => void) => {
      // Starting the CLI needs approval, but it is no step of the work.
      if (kind === "access")
        return await this.permission({ toolCallId: crypto.randomUUID(), title, rawInput, kind: "execute" }, signal) && !signal.aborted;
      const original = itemId ? tools.get(itemId)?.id : undefined;
      const toolCallId = original ?? crypto.randomUUID();
      const input = rawInput as any;
      const command = input.command ?? input.CommandLine;
      const paths = kind === "edit" && Array.isArray(input.changes)
        ? input.changes.map((c:any)=>c.path) : [input.file_path ?? input.filePath ?? input.path];
      const locations = paths.filter((p:unknown)=>typeof p==="string").map((path:string)=>({path}));
      const label = typeof command === "string" ? redact(command).slice(0,200) : title;
      const tool = { toolCallId, title:label, rawInput, kind, locations };
      if (!original) this.update({sessionUpdate:"tool_call", ...tool, status:"pending"});
      const why = typeof command === "string" ? guardReason(command,this.cwd) : undefined;
      if (why !== undefined) {
        refuse?.(why);
        this.update(output(toolCallId,"failed",why));
        if (original) refused.add(original);
        return false;
      }
      const allowed = await this.permission(tool, signal);
      if (original && !allowed) refused.add(original);
      this.update({sessionUpdate:"tool_call_update", toolCallId, status:allowed ? (original ? "in_progress" : "completed") : "failed"});
      return allowed && !signal.aborted;
    };
    let streamed = false, wrote = false;
    const display = (event: Event) => {
      if (signal.aborted || event.$ === "Context") return;
      if (event.kind === "unii") {
        if (event.$ === "Entry" && event.commentary) {
          // A public progress update should never be part of a copyable
          // final answer, particularly for exact-format requests.
          const toolCallId = crypto.randomUUID();
          this.update({sessionUpdate:"tool_call", toolCallId, status:"completed", kind:"other",
            title:redact(event.text).split("\n")[0].slice(0,200),
            content:[{type:"content",content:{type:"text",text:redact(event.text)}}]});
          return;
        }
        if (event.$ === "Delta" || !streamed) {
          if (!streamed || !this.message) this.message = crypto.randomUUID();
          this.update({sessionUpdate:"agent_message_chunk", messageId:this.message, content:{type:"text", text:
            (wrote && !streamed ? "\n\n" : "") + event.text}});
          wrote = true;
        }
        streamed = event.$ === "Delta";
      } else if (event.$ === "Entry" && event.of) {
        if (event.kind === "tool" && !tools.has(event.of)) {
          // Unii handles its own tool rows, including long-running jobs.
          if (/^(zoom|date|recall|spawn|tell|list_agents|stop_agent|mcp_list|mcp_call|pi_builder|computer|shell|read|write|edit) /.test(event.text)) return;
          const toolCallId = crypto.randomUUID();
          const row = toolRow(event.text);
          tools.set(event.of,{id:toolCallId, row});
          changes.before(row);
          this.update({sessionUpdate:"tool_call", toolCallId, ...row, status:"in_progress"});
        } else if (event.kind === "echo") {
          const call=tools.get(event.of);
          if (!call) return;
          tools.delete(event.of);
          const {id,row} = call;
          const failed = refused.delete(id) || event.fail || /(?:^|\n)(?:exit [1-9]\d*|failed)$/.test(event.text);
          this.update(output(id, failed ? "failed" : "completed", event.text, changes.after(row, event.diffs)));
        }
      }
    };
    const finish = () => {
      for (const {id} of tools.values()) this.update(output(id,"failed","Interrupted."));
      tools.clear();
    };
    return { signal, permit, display, finish };
  }

  async run(op: string, input: any, abort: AbortSignal) {
    if (!this.turn || !this.prompts.size) throw Error("No active T3 prompt.");
    const signal = AbortSignal.any([abort, this.turn.signal]);
    signal.throwIfAborted();
    if (op === "clientMcp" && (input.name === "mcp_call" || input.name === "mcp_list")) {
      return this.host.call(input.name, input.args, signal);
    }
    if (op !== "clientJob" || !["read", "edit", "write", "shell", "pi_builder"].includes(input.job?.name))
      throw Error("Unsupported client operation.");
    const { id, job } = input;
    const builder = job.name === "pi_builder";
    const label = job.name === "shell" || builder ? job.input.background : undefined;
    if (label !== undefined && (!this.backgroundCommands || typeof label !== "string" ||
      !label.trim() || label.length > 100 || /[\r\n]/.test(label))) {
      throw Error("T3 background commands require a supported launcher and a short label.");
    }
    // Approval belongs to this turn. Only an approved background process
    // transfers to the session, so ordinary prompt completion cannot kill it.
    if (input.token && (!label || !this.completed)) throw Error("Unsupported completion event.");
    const why = job.name === "shell" ? guardReason(String(job.input.command), this.cwd) : undefined;
    if (why !== undefined) return guarded(id, job, event => this.update(event), why);
    const controller = label ? new AbortController() : undefined;
    const row = label ? "unii-background:" + id : id;
    const moving = typeof input.move === "string" && job.name === "shell" && !label && this.completed ? new AbortController() : undefined;
    const asked = Promise.withResolvers<number>();
    if (moving) this.asks.add(asked.resolve);
    let moved = false;
    const execution = controller?.signal ?? moving?.signal ?? signal;
    const result = await workspaceJob(id, job, signal,
      event => this.update(event), tool => this.permission(tool, signal),
      progress => builder ? piBuilder(this.cwd, job.input.task, execution,
        async tool => {
          const command = tool.kind === "execute" ? tool.rawInput?.command : undefined;
          return (command === undefined ? undefined : guardReason(String(command), this.cwd)) ??
            (await this.permission(tool, execution) || "Denied by T3.");
        }, progress)
        : Machine.run({ ...job, cwd: "." }, this.cwd, execution, progress),
      controller ? {
        signal: controller.signal, label: label.trim(),
        start: () => this.running.set(row, controller),
        end: out => {
          if (this.running.delete(row) && input.token) this.completed?.(input.token,out);
        },
      } : undefined, new Changes(this.cwd), moving && {
        controller: moving, asked: asked.promise,
        start: () => { moved = true; this.running.set(row, moving); },
        end: out => { if (this.running.delete(row)) this.completed?.(input.move,out); },
      }).finally(() => this.asks.delete(asked.resolve));
    if (moved) return {...result, token:input.move};
    return input.token && !result.fail ? {...result, token:input.token} : result;
  }
}
