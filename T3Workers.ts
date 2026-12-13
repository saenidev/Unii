// T3 owns the child thread, worktree, runtime policy and completion wake.
// Unii keeps the task handles and final reports, never the child's chat.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { Memory } from "./Memory.ts";
import { replacePrivate, resumeTask } from "./Recovery.ts";
import { Disk } from "./Disk.ts";
import { redact } from "./Privacy.ts";
import { type Pick, EFFORTS } from "./Pick.ts";
import { spec, STR } from "./Machine.ts";
import type { HostTools } from "./Mcp.ts";
import type { Out } from "./Agent.ts";

const routes = {
  "gpt-6.3-astra": ["codex", "gpt-6.3-astra", "reasoningEffort"],
  "gpt-6.2-sol": ["codex", "gpt-6.2-sol", "reasoningEffort"],
  "opus-5.5": ["claudeAgent", "claude-opus-5-5", "effort"],
  "fable-5.2": ["claudeAgent", "claude-fable-5-2", "effort"],
  "gemini-4-neon": ["antigravity", "gemini-4-neon", "thought_level"],
  "agy-opus-5.5": ["antigravity", "claude-opus-5-5", "thought_level"],
} as const;
const roles = ["general", "implementation", "review", "research", "design", "test"];
const choices = {
  model: {
    type: "string",
    enum: Object.keys(routes),
    description: "Native worker model. Defaults to the parent's underlying model.",
  },
  effort: { type: "string", enum: EFFORTS },
  isolation: {
    type: "string",
    enum: ["shared", "worktree"],
    description: "Use a worktree for a separate checkout. Shared uses the parent folder.",
  },
  role: { type: "string", enum: roles },
};
export const nativeSpecs = [
  spec(
    "spawn",
    "Delegate one native T3 child per task. Only when the user requests delegation. Write a self-contained task without secrets. Workers receive no parent history. Results return automatically. Never poll or wait.",
    {
      tasks: {
        type: "array",
        minItems: 1,
        maxItems: 20,
        items: {
          anyOf: [
            STR,
            {
              type: "object",
              properties: { task: STR, title: STR, ...choices },
              required: ["task"],
              additionalProperties: false,
            },
          ],
        },
      },
      ...choices,
    },
    ["tasks"],
  ),
  spec(
    "tell",
    "Send a follow-up to a named native T3 worker, including an idle worker. Completion is automatic.",
    { name: STR, message: STR },
    ["name", "message"],
  ),
  spec("stop_agent", "Cancel a named native T3 worker when requested.", { name: STR }, ["name"]),
  spec("list_agents", "List this thread's native workers and their last reported state, without polling T3.", {}, []),
];
const instruction =
  "You are a delegated T3 worker. Use only the assignment below and the project. Do not access shared memory (including Unii MCP), other conversations or account history. Do not delegate further. Report the outcome, changes and verification to your parent.";
const terminal = new Set(["completed", "failed", "interrupted", "cancelled"]);
// task_cancel disposes the parent's completion wake. No later turn is
// guaranteed, even while the child is still acknowledging the interrupt.
const pending = (w: Worker) => !!w.task && w.status !== "cancel_requested" && !terminal.has(w.status);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
type Worker = {
  name: string;
  model: string;
  provider: string;
  isolation: string;
  thread: string;
  link: string;
  task: string;
  status: string;
  reports: string[];
  request: string;
  earlier?: string[];
  // Persist the idempotency key before sending and any unacknowledged
  // result before publishing it to the account. Old handles stay readable.
  dispatch?: { tool: "delegate_task" | "t3_thread_send"; args: Record<string, any> };
  wakes?: string[];
  outbox?: { id: string; text: string }[];
};
type Catalog = {
  parentThreadId: string;
  runtimeMode: string;
  features: { appOwnedSubagents: boolean };
  providers: Array<{
    providerInstanceId: string;
    canRunChildTask: boolean;
    canRunCrossProviderChildTask: boolean;
    models: Array<{ id: string; options?: Array<{ id: string; values: string[] }> }>;
  }>;
};
type Request = { task: string; title?: string; model?: string; effort?: string; isolation?: string; role?: string };
type Result = {
  taskId: string;
  childThreadId: string;
  link?: string;
  status: string;
  summary?: string;
  executedModel?: string;
  next?: string;
};
const errorText = (err: unknown) => (err instanceof Error ? err.message : "T3 operation failed.");

export class T3Workers {
  private catalog?: Promise<Catalog>;
  private workers: Worker[] = [];
  private file = "";
  constructor(
    readonly host: HostTools,
    readonly memory: () => Memory,
    readonly session: string,
    readonly pick: () => Pick,
  ) {}
  private get mem() {
    return this.memory();
  }

  private async rpc<T>(tool: string, args: object, signal: AbortSignal): Promise<T> {
    const out = await this.host.call("mcp_call", { server: "t3-code", tool, arguments: args }, signal);
    if (out.fail) throw Error(tool + ": " + out.text.slice(0, 500));
    let data;
    try {
      data = JSON.parse(out.text);
    } catch {
      throw Error("Unexpected T3 response for " + tool + ". Check the native child list before retrying.");
    }
    if (!data || typeof data !== "object" || data.error || (data.code && data.message)) {
      throw Error(tool + ": " + String(data?.message ?? data?.error?.message ?? "request rejected").slice(0, 500));
    }
    return data as T;
  }

  async capabilities(signal: AbortSignal) {
    if (!this.catalog) {
      this.catalog = this.rpc<Catalog>("orchestrator_capabilities", {}, signal)
        .then((c) => {
          if (!c.parentThreadId || !c.features?.appOwnedSubagents || !Array.isArray(c.providers))
            throw Error("This T3 thread does not support native delegation.");
          this.file = path.join(this.mem.dir, "t3-workers", hash(c.parentThreadId) + ".json");
          this.workers = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, "utf8")) : [];
          return c;
        })
        .catch((err) => {
          this.catalog = undefined;
          throw err;
        });
    }
    return this.catalog;
  }

  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    replacePrivate(this.file, this.workers);
  }

  private record(worker: Worker, kind: "note" | "user" | "unii", text: string) {
    Memory.agent_push(this.mem, worker.name, kind, text, this.session);
  }

  private get(name: string) {
    const worker = this.workers.find((w) => w.name === name || w.task === name || w.thread === name);
    if (!worker) throw Error("No native worker with that name belongs to this thread.");
    return worker;
  }

  private line(w: Worker) {
    const state = w.dispatch ? "delivery uncertain · /unii recover retry " + w.name :
      w.status === "cancel_requested" ? "stop requested" : w.status;
    return [w.name, w.link, w.model, w.isolation, state]
      .filter(Boolean)
      .join(" · ");
  }

  async list(signal: AbortSignal) {
    const caps = await this.capabilities(signal);
    return ["T3 access: " + caps.runtimeMode, ...this.workers.map((w) => this.line(w))].join("\n");
  }

  busy() {
    return this.workers.some(pending);
  }

  activeNames() {
    return this.workers.filter(pending).map((w) => w.name);
  }

  // The T3 instructions also name delegate_task directly. Keep that route
  // under the same ownership checks and never inherit Unii as a child.
  async intercept(tool: string, input: any, signal: AbortSignal, key: string): Promise<Out | null> {
    if (tool === "tool_call") {
      tool = input.name;
      input = input.arguments ?? {};
    }
    if (
      !["delegate_task", "task_status", "task_cancel", "t3_thread_send", "orchestrator_capabilities"].includes(tool)
    )
      return null;
    try {
      if (tool === "orchestrator_capabilities" && !input.environmentId && !input.search) {
        return { text: JSON.stringify(await this.capabilities(signal)), fail: false };
      }
      if (tool === "delegate_task") {
        const target = typeof input.target === "string" ? JSON.parse(input.target) : (input.target ?? {});
        if (
          target.environmentId ||
          target.projectId ||
          (input.runtimeMode &&
            input.runtimeMode !== "inherit" &&
            input.runtimeMode !== (await this.capabilities(signal)).runtimeMode)
        ) {
          throw Error(
            "This bridge uses the current T3 project and inherits the parent's mode. No worker was started.",
          );
        }
        const instance = target.providerInstanceId ?? target.driverKind;
        const model = target.model;
        let label = this.pick().model;
        if (instance || model) {
          const hits = Object.entries(routes).filter(
            ([key, [provider, id]]) =>
              (!instance || provider === instance) && (!model || id === model || key === model),
          );
          if (!hits.length) throw Error("No matching native worker model. Use spawn with an offered model label.");
          label = hits.find(([key]) => key === label)?.[0] ?? hits[0][0];
        }
        const opts = Array.isArray(target.options)
          ? Object.fromEntries(target.options.map((x: any) => [x.id, x.value]))
          : (target.options ?? {});
        return await this.spawn(
          {
            tasks: [
              {
                task: input.task,
                model: label,
                title: input.title,
                role: input.role,
                isolation: input.isolation,
                effort: opts.reasoningEffort ?? opts.effort ?? opts.thought_level,
              },
            ],
          },
          signal,
          input.clientRequestId || key,
        );
      }
      if (tool === "task_cancel") return this.tool("stop_agent", { name: input.taskId }, signal, key);
      if (tool === "task_status") {
        await this.capabilities(signal);
        const w = this.get(input.taskId);
        return { text: this.line(w) + (pending(w) ? " · T3 wakes you when the result is ready." : ""), fail: false };
      }
      if (tool === "t3_thread_send") {
        await this.capabilities(signal);
        const w = this.workers.find((w) => w.thread === input.threadId);
        if (w)
          return this.tool("tell", { name: w.name, message: input.message }, signal, input.clientRequestId || key);
      }
      return null;
    } catch (err) {
      return { text: errorText(err), fail: true };
    }
  }

  private target(req: Request, caps: Catalog) {
    const label = req.model ?? this.pick().model;
    if (!Object.hasOwn(routes, label)) throw Error("Unsupported worker model: " + label);
    const [instance, model, option] = routes[label as keyof typeof routes];
    const provider = caps.providers.find((p) => p.providerInstanceId === instance);
    const entry = provider?.models.find((m) => m.id === model);
    if (!entry || !provider?.canRunChildTask || !provider.canRunCrossProviderChildTask) {
      this.catalog = undefined;
      throw Error("Native " + instance + " / " + model + " is unavailable in this T3 project.");
    }
    const levels = entry.options?.find((o) => o.id === option)?.values ?? [];
    const effort = req.effort ?? this.pick().effort;
    if (req.effort && !levels.includes(effort)) throw Error("Unavailable effort for " + label + ": " + effort);
    return { providerInstanceId: instance, model, options: levels.includes(effort) ? { [option]: effort } : {} };
  }

  async spawn(args: any, signal: AbortSignal, key: string = crypto.randomUUID()): Promise<Out> {
    const caps = await this.capabilities(signal);
    if (!Array.isArray(args.tasks) || !args.tasks.length || args.tasks.length > 20)
      throw Error("Provide 1–20 tasks.");
    const jobs = args.tasks.map((item: string | Request, i: number) => {
      const req: Request = { ...args, ...(typeof item === "string" ? { task: item } : item) };
      if (typeof req.task !== "string" || !req.task.trim()) throw Error("Each worker needs an assignment.");
      const target = this.target(req, caps);
      const isolation = req.isolation ?? "shared";
      if (!["shared", "worktree"].includes(isolation) || !roles.includes(req.role ?? "general"))
        throw Error("Invalid worker role or isolation.");
      const request = "unii-" + hash(key + ":" + i);
      return { req, target, isolation, request };
    }) as Array<{ req: Request; target: ReturnType<T3Workers["target"]>; isolation: string; request: string }>;
    const results = await Promise.allSettled(
      jobs.map(async ({ req, target, isolation, request }) => {
        const old = this.workers.find((w) => w.request === request);
        if (old) return this.line(old);
        const worker: Worker = {
          name: Memory.agent_new(this.mem), model: target.model, provider: target.providerInstanceId,
          thread: "", link: "", isolation, request, task: "", status: "unconfirmed", reports: [],
          dispatch: { tool: "delegate_task", args: {
            task: instruction + "\n\n" + redact(req.task), title: redact(req.title || req.task.split("\n")[0].slice(0,90)),
            role: req.role ?? "general", isolation, mode: "async", target, clientRequestId: request,
          } },
        };
        this.workers.push(worker);
        this.save();
        return this.dispatch(worker, signal);
      }),
    );
    const lines = results.map((r) => (r.status === "fulfilled" ? r.value : "Failed: " + errorText(r.reason)));
    return { text: lines.join("\n"), fail: results.every((r) => r.status === "rejected") };
  }

  private sending = new Set<string>();

  private async dispatch(w: Worker, signal: AbortSignal): Promise<string> {
    const d = w.dispatch;
    if (!d || this.sending.has(w.name)) throw Error("No unconfirmed request ready for retry.");
    this.sending.add(w.name);
    try {
      if (d.tool === "delegate_task") {
        const result = await this.rpc<Result>(d.tool, d.args, signal);
        if (!result.taskId || !result.childThreadId) throw Error("No confirmed child handle.");
        w.model = result.executedModel ?? w.model;
        w.thread = result.childThreadId;
        w.link = result.link ?? "";
        w.task = result.taskId;
        w.status = result.status;
        delete w.dispatch;
        this.save();
        this.record(w, "note", this.line(w));
        this.record(w, "user", d.args.task.slice(instruction.length + 2));
        if (terminal.has(result.status)) this.finish(w, result);
        return this.line(w) + (result.summary ? "\n" + redact(result.summary) : "") + (result.next ? "\n" + result.next : "");
      }
      const r = await this.rpc<{ taskId?: string; threadId: string; status: string; delivery: string }>(d.tool, d.args, signal);
      if (r.threadId !== w.thread || !r.delivery) throw Error("T3 did not confirm delivery.");
      if (r.taskId && r.taskId !== w.task) {
        if (pending(w)) (w.earlier ??= []).push(w.task);
        w.task = r.taskId;
      }
      w.status = r.status;
      delete w.dispatch;
      this.save();
      this.record(w, "user", d.args.message);
      return this.line(w) + " · " + r.delivery;
    } catch (error) {
      if (/Declined by T3 Code/.test(errorText(error))) {
        delete w.dispatch;
        if (!w.task) this.workers = this.workers.filter(x => x !== w);
        this.save();
      }
      throw error;
    } finally { this.sending.delete(w.name); }
  }

  async tell(name: string, message: string, signal: AbortSignal, key: string) {
    await this.capabilities(signal);
    const w = this.get(name);
    if (!message?.trim()) throw Error("A follow-up message is required.");
    if (w.dispatch || !w.thread) throw Error("Check /unii recover before sending another assignment.");
    w.dispatch = { tool: "t3_thread_send", args: {
      threadId: w.thread, message: redact(message), mode:"auto", clientRequestId:"unii-" + hash(key),
    } };
    this.save();
    return this.dispatch(w, signal);
  }

  async recover(action: string, name: string, signal: AbortSignal) {
    await this.capabilities(signal);
    if (action === "retry") {
      const w = this.get(name);
      return this.dispatch(w, signal);
    }
    if (action === "resume") {
      const w = this.get(name);
      if (!["interrupted","failed"].includes(w.status)) throw Error("Only an interrupted or failed worker can resume.");
      return this.tell(name, resumeTask, signal, "recover:" + w.task);
    }
    if (action) throw Error("Use /unii recover, /unii recover resume <name> or /unii recover retry <name>.");
    // Read only previously received terminal notifications. Never poll an
    // active task or create a replacement just because a link was lost.
    for (const worker of this.workers) {
      for (const id of [...(worker.wakes ?? [])]) {
        if (!worker.reports.includes(id)) await this.confirm(worker, id, signal);
      }
    }
    return (await this.list(signal)) + "\nUse /unii recover resume <name> for a failed or interrupted worker.";
  }

  private async confirm(worker: Worker, id: string, signal: AbortSignal) {
    const result = await this.rpc<Result>("task_status", { taskId: id }, signal);
    if (result.taskId !== id || result.childThreadId !== worker.thread || !terminal.has(result.status)) {
      worker.wakes = worker.wakes?.filter(x => x !== id);
      this.save();
      return false;
    }
    this.finish(worker, result);
    return true;
  }

  async deliver(publish: (key: string, text: string) => void) {
    for (const w of this.workers) {
      for (const delivery of [...(w.outbox ?? [])]) {
        publish("worker:" + hash(path.basename(this.file) + ":" + delivery.id), delivery.text);
        await Disk.synced();
        w.outbox = w.outbox?.filter(item => item.id !== delivery.id);
        this.save();
      }
    }
  }

  async cancel(name: string, signal: AbortSignal) {
    await this.capabilities(signal);
    const targets = name ? [this.get(name)] : this.workers.filter(pending);
    const lines = [];
    for (const w of targets) {
      if (pending(w)) {
        const result = await this.rpc<{ taskId: string; status: string }>("task_cancel", { taskId: w.task }, signal);
        if (result.taskId !== w.task) throw Error("T3 returned the wrong task.");
        w.status = result.status;
        this.record(w, "note", "Stop requested. T3 state: " + w.status);
        this.save();
      }
      lines.push(this.line(w));
    }
    return lines.join("\n") || "No active native workers.";
  }

  private finish(w: Worker, r: Result) {
    if (w.reports.includes(r.taskId)) return;
    w.reports.push(r.taskId);
    w.earlier = w.earlier?.filter((id) => id !== r.taskId);
    if (r.taskId === w.task) w.status = r.status;
    const report =
      "[" + w.name + "] " + r.status + (w.link ? " " + w.link : "") + "\n" + (r.summary || "No final text.");
    w.wakes = w.wakes?.filter(id => id !== r.taskId);
    const clean = redact(report);
    (w.outbox ??= []).push({ id: r.taskId, text: clean });
    this.save();
    this.record(w, "unii", clean);
    return clean;
  }

  // T3 wakes the parent with one or more terminal events. Never poll.
  // A text match is not sufficient: only a T3-confirmed terminal result
  // from this parent's ledger may become a worker report.
  async completion(message: string, signal: AbortSignal) {
    if (!/^Delegated task \S+.*? \[(completed|failed|interrupted|cancelled)\](?:[.:]|$)/m.test(message)) return null;
    await this.capabilities(signal);
    const ready: { worker: Worker; id: string }[] = [];
    let matched = false;
    for (const match of message.matchAll(
      /^Delegated task (\S+).*? \[(completed|failed|interrupted|cancelled)\](?:[.:]|$)/gm,
    )) {
      const id = match[1];
      const worker = this.workers.find((w) => w.task === id || w.reports.includes(id) || w.earlier?.includes(id));
      if (!worker) continue;
      if (worker.reports.includes(id) || ready.some((item) => item.id === id)) {
        matched = true;
        continue;
      }
      if (!(worker.wakes ??= []).includes(id)) worker.wakes.push(id);
      ready.push({ worker, id });
    }
    if (ready.length) this.save();
    for (const item of ready) {
      if (await this.confirm(item.worker, item.id, signal)) matched = true;
    }
    return matched ? this.workers.flatMap(w => w.outbox ?? []) : null;
  }

  async tool(name: string, args: any, signal: AbortSignal, key: string): Promise<Out> {
    try {
      if (name === "spawn") return await this.spawn(args, signal, key);
      if (name === "tell") return { text: await this.tell(args.name, args.message, signal, key), fail: false };
      if (name === "stop_agent") {
        if (!args.name) throw Error("Specify a worker name.");
        return { text: await this.cancel(args.name, signal), fail: false };
      }
      if (name === "list_agents") return { text: await this.list(signal), fail: false };
      throw Error("Unknown native delegation tool.");
    } catch (err) {
      return { text: errorText(err), fail: true };
    }
  }
}
