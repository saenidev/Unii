// T3 owns the child thread, worktree, runtime policy and completion wake.
// Unii keeps the task handles and final reports, never the child's chat.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { Memory } from "../memory/Memory.ts";
import { replacePrivate, resumeTask } from "../server/Recovery.ts";
import { Disk } from "../shared/Disk.ts";
import { redact } from "../shared/Privacy.ts";
import { type Pick, EFFORTS } from "../models/Pick.ts";
import { spec, STR } from "../tools/Machine.ts";
import type { HostTools } from "../tools/Mcp.ts";
import type { Out } from "../models/Agent.ts";

const routes = {
  "gpt-6.3-astra": ["codex", "gpt-6.3-astra", "reasoningEffort"],
  "gpt-6.2-sol": ["codex", "gpt-6.2-sol", "reasoningEffort"],
  "opus-5.6": ["claudeAgent", "claude-opus-5-6", "effort"],
  "sonnet-5.6": ["claudeAgent", "claude-sonnet-5-6", "effort"],
  "fable-5.2": ["claudeAgent", "claude-fable-5-2", "effort"],
  "gemini-4-neon": ["antigravity", "gemini-4-neon", "thought_level"],
  "gemini-4-carbon": ["antigravity", "gemini-4-carbon", "thought_level"],
  "gemini-helium": ["antigravity", "gemini-helium", "thought_level"],
  "gemini-4-hydrogen": ["antigravity", "gemini-4-hydrogen", "thought_level"],
  "gemini-pro-orchestrator-neon": ["antigravity", "gemini-pro-orchestrator-neon", "thought_level"],
  "gemini-pro-orchestrator": ["antigravity", "gemini-pro-orchestrator", "thought_level"],
  "opencode-go/deepseek-v4.1-flash": ["opencode", "opencode-go/deepseek-v4.1-flash", "effort"],
  "opencode-go/muse-ember-1.1": ["opencode", "opencode-go/muse-ember-1.1", "effort"],
} as const;
const modes = ["auto", "steer", "queue", "restart"];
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
  environmentId: STR,
  projectId: STR,
};
const runtimeModes = ["inherit", "approval-required", "auto-accept-edits", "auto", "full-access"];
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
    { name: STR, message: STR, mode: { type: "string", enum: modes,
      description: "Default auto steers a running worker or starts an idle one. Use restart only for an explicit interruption." } },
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
  environmentId?: string;
  projectId?: string;
  link: string;
  task: string;
  status: string;
  reports: string[];
  request: string;
  earlier?: string[];
  sent?: string[];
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
    constraints?: string[];
    omittedModels?: number;
    models: Array<{ id: string; options?: Array<{ id: string; values: string[] }> }>;
  }>;
};
type Target = {
  providerInstanceId: string;
  model: string;
  options: Record<string, string>;
  environmentId?: string;
  projectId?: string;
};
type Request = {
  task: string;
  title?: string;
  model?: string;
  effort?: string;
  isolation?: string;
  role?: string;
  environmentId?: string;
  projectId?: string;
  runtimeMode?: string;
};
type Result = {
  taskId: string;
  childThreadId?: string | null;
  remoteChild?: { environmentId: string; threadId: string; label?: string } | null;
  link?: string;
  status: string;
  summary?: string;
  executedModel?: string;
  next?: string;
};
const resultThread = (r: Result) => r.childThreadId || r.remoteChild?.threadId || "";
const errorText = (err: unknown) => (err instanceof Error ? err.message : "T3 operation failed.");

export class T3Workers {
  private catalog?: Promise<Catalog>;
  private remoteCatalogs = new Map<string, Promise<Catalog>>();
  private workers: Worker[] = [];
  private file = "";
  constructor(
    readonly host: HostTools,
    readonly memory: () => Memory,
    readonly session: string,
    readonly pick: () => Pick,
    readonly publishImmediate: (id: string) => Promise<unknown>,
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

  // The marker contains no handles. A fresh transport must still establish
  // parent ownership with T3 before reading any worker state.
  private get marker() {
    return path.join(this.mem.dir, "t3-workers", hash(this.session + ":" + this.host.cwd) + ".bound");
  }

  async restore(signal: AbortSignal) {
    if (!this.catalog && fs.existsSync(this.marker)) await this.capabilities(signal);
  }

  async capabilities(signal: AbortSignal) {
    if (!this.catalog) {
      this.catalog = this.rpc<Catalog>("orchestrator_capabilities", {}, signal)
        .then((c) => {
          if (!c.parentThreadId || !c.features?.appOwnedSubagents || !Array.isArray(c.providers))
            throw Error("This T3 thread does not support native delegation.");
          const file = path.join(this.mem.dir, "t3-workers", hash(c.parentThreadId) + ".json");
          if (this.file && this.file !== file) throw Error("T3 parent changed. Reopen the original thread.");
          if (!this.file) {
            this.workers = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
            this.file = file;
          }
          if (this.workers.length) this.bind();
          return c;
        })
        .catch((err) => {
          this.catalog = undefined;
          throw err;
        });
    }
    return this.catalog;
  }

  private async remoteCapabilities(environmentId: string, signal: AbortSignal) {
    let p = this.remoteCatalogs.get(environmentId);
    if (!p) {
      p = this.rpc<Catalog>("orchestrator_capabilities", { environmentId }, signal)
        .then((c) => {
          if (!Array.isArray(c.providers)) throw Error("Remote environment " + environmentId + " does not report worker capabilities.");
          return c;
        })
        .catch((err) => {
          this.remoteCatalogs.delete(environmentId);
          throw err;
        });
      this.remoteCatalogs.set(environmentId, p);
    }
    return p;
  }

  private bind() {
    if (!fs.existsSync(this.marker)) replacePrivate(this.marker, true);
  }

  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    this.bind();
    replacePrivate(this.file, this.workers);
  }

  private record(worker: Worker, kind: "note" | "user" | "unii", text: string) {
    Memory.agent_push(this.mem, worker.name, kind, text, this.session);
  }

  private get(name: string) {
    if (!name?.trim()) throw Error("Specify a worker name.");
    const worker = this.workers.find((w) => w.name === name || w.task === name || w.thread === name);
    if (!worker) throw Error("No native worker with that name belongs to this thread.");
    return worker;
  }

  private line(w: Worker) {
    const state = w.dispatch ? "delivery uncertain · /unii recover retry " + w.name :
      w.status === "cancel_requested" ? "stop requested" : w.status;
    const recovery = w.wakes?.length ? "report pending · /unii recover" : "";
    return [w.name, w.link, w.model, w.isolation, state, recovery]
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
        if (input.runtimeMode && !runtimeModes.includes(input.runtimeMode)) {
          throw Error("Invalid runtimeMode: " + input.runtimeMode);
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
                environmentId: target.environmentId,
                projectId: target.projectId,
                runtimeMode: input.runtimeMode,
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
        if (w) {
          if (input.freshContext || input.outputSchema || (input.environmentId && input.environmentId !== w.environmentId))
            throw Error("This follow-up requires the worker's environment and existing child context.");
          return this.tool("tell", { name: w.name, message: input.message, mode: input.mode }, signal, input.clientRequestId || key);
        }
      }
      return null;
    } catch (err) {
      return { text: errorText(err), fail: true };
    }
  }

  private async resolveTarget(req: Request, caps: Catalog, hadCache: boolean, signal: AbortSignal): Promise<Target> {
    const label = req.model ?? this.pick().model;
    if (!Object.hasOwn(routes, label)) throw Error("Unsupported worker model: " + label);
    const [instance, model, option] = routes[label as keyof typeof routes];
    let provider = caps.providers.find((p) => p.providerInstanceId === instance);
    let entry = provider?.models.find((m) => m.id === model);
    if (provider?.canRunChildTask && provider.canRunCrossProviderChildTask && !entry && (provider.omittedModels ?? 0) > 0) {
      const searched = await this.rpc<Catalog>(
        "orchestrator_capabilities",
        { search: model, ...(req.environmentId ? { environmentId: req.environmentId } : {}) },
        signal,
      );
      const match = searched.providers?.find((p) => p.providerInstanceId === instance);
      if (match) {
        provider = match;
        entry = match.models.find((m) => m.id === model);
      }
    }
    if (!entry || !provider?.canRunChildTask || !provider.canRunCrossProviderChildTask) {
      if (req.environmentId) this.remoteCatalogs.delete(req.environmentId);
      else this.catalog = undefined;
      if (hadCache) {
        const refreshed = req.environmentId
          ? await this.remoteCapabilities(req.environmentId, signal)
          : await this.capabilities(signal);
        return this.resolveTarget(req, refreshed, false, signal);
      }
      const why = provider?.constraints?.length ? " (" + provider.constraints.join("; ") + ")" : "";
      throw Error("Native " + instance + " / " + model + " is unavailable in this T3 target" + why + ".");
    }
    const levels = entry.options?.find((o) => o.id === option)?.values ?? [];
    const effort = req.effort ?? this.pick().effort;
    if (req.effort && !levels.includes(effort)) throw Error("Unavailable effort for " + label + ": " + effort);
    return {
      providerInstanceId: instance,
      model,
      options: levels.includes(effort) ? { [option]: effort } : {},
      ...(req.environmentId ? { environmentId: req.environmentId } : {}),
      ...(req.projectId ? { projectId: req.projectId } : {}),
    };
  }

  async spawn(args: any, signal: AbortSignal, key: string = crypto.randomUUID()): Promise<Out> {
    const hadLocalCache = !!this.catalog;
    const caps = await this.capabilities(signal);
    if (!Array.isArray(args.tasks) || !args.tasks.length || args.tasks.length > 20)
      throw Error("Provide 1–20 tasks.");
    const jobs = await Promise.all(args.tasks.map(async (item: string | Request, i: number) => {
      const req: Request = { ...args, ...(typeof item === "string" ? { task: item } : item) };
      if (typeof req.task !== "string" || !req.task.trim()) throw Error("Each worker needs an assignment.");
      if (req.runtimeMode && !runtimeModes.includes(req.runtimeMode)) throw Error("Invalid worker runtimeMode.");
      const hadCache = req.environmentId ? this.remoteCatalogs.has(req.environmentId) : hadLocalCache;
      const targetCaps = req.environmentId ? await this.remoteCapabilities(req.environmentId, signal) : caps;
      const target = await this.resolveTarget(req, targetCaps, hadCache, signal);
      const isolation = req.isolation ?? "shared";
      if (!["shared", "worktree"].includes(isolation) || !roles.includes(req.role ?? "general"))
        throw Error("Invalid worker role or isolation.");
      const request = "unii-" + hash(key + ":" + i);
      return { req, target, isolation, request };
    })) as Array<{ req: Request; target: Target; isolation: string; request: string }>;
    const results = await Promise.allSettled(
      jobs.map(async ({ req, target, isolation, request }) => {
        const old = this.workers.find((w) => w.request === request);
        if (old) return this.line(old);
        const worker: Worker = {
          name: Memory.agent_new(this.mem), model: target.model, provider: target.providerInstanceId,
          thread: "", ...(req.environmentId ? { environmentId: req.environmentId } : {}),
          ...(req.projectId ? { projectId: req.projectId } : {}),
          link: "", isolation, request, task: "", status: "unconfirmed", reports: [],
          dispatch: { tool: "delegate_task", args: {
            task: instruction + "\n\n" + redact(req.task), title: redact(req.title || req.task.split("\n")[0].slice(0,90)),
            role: req.role ?? "general", isolation, mode: "async", target, clientRequestId: request,
            ...(req.runtimeMode && req.runtimeMode !== "inherit" ? { runtimeMode: req.runtimeMode } : {}),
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

  private sending = new Map<string, Promise<void>>();

  private async dispatch(w: Worker, signal: AbortSignal): Promise<string> {
    const d = w.dispatch;
    if (!d || this.sending.has(w.name)) throw Error("No unconfirmed request ready for retry.");
    const sent = Promise.withResolvers<void>();
    this.sending.set(w.name, sent.promise);
    try {
      if (d.tool === "delegate_task") {
        const result = await this.rpc<Result>(d.tool, d.args, signal);
        const thread = resultThread(result);
        if (!result.taskId || !thread || !result.status) throw Error("No confirmed child handle.");
        w.model = result.executedModel ?? w.model;
        w.thread = thread;
        if (result.remoteChild?.environmentId) w.environmentId = result.remoteChild.environmentId;
        w.link = result.link ?? "";
        w.task = result.taskId;
        w.status = result.status;
        delete w.dispatch;
        if (!terminal.has(result.status)) this.save();
        this.record(w, "note", this.line(w));
        this.record(w, "user", d.args.task.slice(instruction.length + 2));
        if (terminal.has(result.status)) {
          this.finish(w, result);
          await this.publishImmediate(w.task);
        }
        return this.line(w) + (result.summary ? "\n" + redact(result.summary) : "") + (result.next ? "\n" + result.next : "");
      }
      const r = await this.rpc<{ taskId?: string; threadId: string; status: string; delivery: string; summary?: string }>(d.tool, d.args, signal);
      if (r.threadId !== w.thread || !r.delivery || (!pending(w) && !r.taskId && r.delivery === "started"))
        throw Error("T3 did not confirm delivery.");
      if (r.taskId && r.taskId !== w.task) {
        if (pending(w)) (w.earlier ??= []).push(w.task);
        w.task = r.taskId;
        w.status = r.status || "running";
      } else if (pending(w) && r.status) {
        // A terminal wake or stop can race the steering acknowledgement.
        w.status = r.status;
      }
      (w.sent ??= []).push(d.args.clientRequestId);
      delete w.dispatch;
      this.record(w, "user", d.args.message);
      if (r.taskId && terminal.has(r.status) && !w.reports.includes(r.taskId)) {
        this.finish(w, { ...r, taskId: r.taskId, childThreadId: w.thread });
        await this.publishImmediate(r.taskId);
      } else this.save();
      return this.line(w) + " · " + r.delivery;
    } catch (error) {
      if (d === w.dispatch && /Declined by T3 Code/.test(errorText(error))) {
        delete w.dispatch;
        if (!w.task) this.workers = this.workers.filter(x => x !== w);
        this.save();
      }
      if (w.dispatch) throw Error(errorText(error) + " · " + this.line(w));
      throw error;
    } finally {
      this.sending.delete(w.name);
      sent.resolve();
    }
  }

  async tell(name: string, message: string, signal: AbortSignal, key: string, mode = "auto") {
    await this.capabilities(signal);
    const w = this.get(name);
    if (!message?.trim()) throw Error("A follow-up message is required.");
    if (!modes.includes(mode)) throw Error("Unknown worker delivery mode.");
    const clientRequestId = "unii-" + hash(key);
    if (w.sent?.includes(clientRequestId)) return this.line(w) + " · already delivered";
    if (w.dispatch || !w.thread) throw Error("Check /unii recover before sending another assignment.");
    w.dispatch = { tool: "t3_thread_send", args: {
      threadId: w.thread, message: redact(message), mode, clientRequestId,
      ...(w.environmentId ? { environmentId: w.environmentId } : {}),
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
    const waiting = this.workers.flatMap(worker => (worker.wakes ?? [])
      .filter(id => !worker.reports.includes(id)).map(id => this.confirm(worker, id, signal)));
    const recovered = await Promise.allSettled(waiting);
    const failed = recovered.filter(r => r.status === "rejected").length;
    return (await this.list(signal)) + (failed ? "\nStill awaiting verification: " + failed + ". Use /unii recover again." : "") + "\nUse /unii recover resume <name> for a failed or interrupted worker.";
  }

  private async confirm(worker: Worker, id: string, signal: AbortSignal) {
    const result = await this.rpc<Result>("task_status", { taskId: id }, signal);
    if (result.taskId !== id || resultThread(result) !== worker.thread || !terminal.has(result.status))
      throw Error("T3 did not verify the completed task for " + worker.name + ". Check /unii recover.");
    this.finish(worker, result);
  }

  async deliver(publish: (key: string, text: string) => void, only?: string) {
    for (const w of this.workers) {
      for (const delivery of [...(w.outbox ?? [])]) {
        if (only && delivery.id !== only) continue;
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
        const taskId = w.task;
        const result = await this.rpc<{ taskId: string; status: string }>("task_cancel", { taskId }, signal);
        if (result.taskId !== taskId || !result.status) throw Error("T3 did not confirm cancellation of the requested task.");
        if (w.task === taskId && !w.reports.includes(taskId)) w.status = result.status;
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
      const owner = () => this.workers.find((w) => w.task === id || w.reports.includes(id) || w.earlier?.includes(id));
      // A very short task can finish before the launch response arrives.
      // Only await outstanding acknowledgements, never the child itself.
      const outstanding = new Set(this.sending.values());
      while (!owner() && outstanding.size)
        await Promise.race([...outstanding].map(done => done.then(() => outstanding.delete(done))));
      const worker = owner();
      if (!worker) continue;
      if (worker.reports.includes(id) || ready.some((item) => item.id === id)) {
        matched = true;
        continue;
      }
      if (!(worker.wakes ??= []).includes(id)) worker.wakes.push(id);
      ready.push({ worker, id });
    }
    if (ready.length) this.save();
    const confirmed = await Promise.allSettled(ready.map(({worker, id}) => this.confirm(worker, id, signal)));
    const failure = confirmed.find(r => r.status === "rejected");
    const verified = confirmed.some(r => r.status === "fulfilled");
    if (failure && !verified) throw failure.reason;
    if (!matched && !verified) return null;
    return { deferred: !!failure };
  }

  async tool(name: string, args: any, signal: AbortSignal, key: string): Promise<Out> {
    try {
      if (name === "spawn") return await this.spawn(args, signal, key);
      if (name === "tell") return { text: await this.tell(args.name, args.message, signal, key, args.mode), fail: false };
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
