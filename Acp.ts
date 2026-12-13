// UniiChat as an ACP v1 provider. The web server is not involved. T3's
// disposable model probes never create a chat or call a model.
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { AskAI } from "./AskAI.ts";
import { Chat } from "./Server.ts";
import { Cloud } from "./Cloud.ts";
import * as config from "./Config.ts";
import { Disk } from "./Disk.ts";
import { Machine, type Job } from "./Machine.ts";
import { Memory } from "./Memory.ts";
import { EFFORTS, Pick } from "./Pick.ts";
import { Tools } from "./Tools.ts";
import type { Server } from "./View.ts";

type Send = (msg: object) => void;
type LiveChat = NonNullable<ReturnType<typeof Chat.open>>;
const choices = (values: string[]) => values.map(value => ({ value, name: value }));
const catalog = Pick.models(config.OFFER.vendors, config.OFFER.models);
const sessionDir = (id: string) => path.join(config.DIR, "users", id);

export function options(pick: Pick) {
  const model = Pick.model(pick.vendor, pick.model)!;
  return [
    { id: "model", category: "model", type: "select", name: "Model", currentValue: pick.model,
      options: catalog.map(([, m]) => ({ value: m.label, name: m.title ?? m.label })) },
    { id: "thought_level", category: "thought_level", type: "select", name: "Effort", currentValue: pick.effort,
      options: choices(model.efforts ?? EFFORTS) },
  ];
}

function setup(session: Session) {
  return {
    sessionId: session.id, configOptions: options(session.pick),
    models: {
      currentModelId: session.pick.model,
      availableModels: catalog.map(([, m]) => ({
        modelId: m.label, name: m.title ?? m.label,
        _meta: { reasoningEfforts: choices(m.efforts ?? EFFORTS), reasoningEffort: "medium" },
      })),
    },
  };
}

function toolCall(id: string, job: Job) {
  const { name, input } = job;
  const kind = name === "shell" ? "execute" : name === "read" ? "read" : "edit";
  const files = name === "edit" ? (input.edits ?? []).map((e: any) => e.path) : [input.path];
  const locations = files.filter((p: unknown) => typeof p === "string").map((path: string) => ({ path }));
  const title = name === "shell" ? String(input.command) : [name, ...locations.map((l: any) => l.path)].join(" ");
  return { toolCallId: id, kind, title, rawInput: input, locations };
}

class Session {
  chat?: LiveChat;
  lock?: Database;
  pick = config.PICK;
  active = false;
  cancelled = false;
  streamed = false;
  wrote = false;
  memoryTool?: string;
  failure = "";
  jobs = new Map<string, AbortController>();
  constructor(readonly id: string, readonly cwd: string, readonly api: Provider) {}

  update(update: object) {
    this.api.send({ method: "session/update", params: { sessionId: this.id, update } });
  }

  // Separate successive assistant messages even when the CLI emits no newline.
  text(text: string) {
    const prefix = !this.streamed && this.wrote ? "\n\n" : "";
    this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: prefix + text } });
    this.wrote = true;
  }

  // A completion repeats the text already streamed by Claude and Antigravity.
  // Codex also sends complete messages without preceding deltas.
  observe = (msg: Server) => {
    if (!this.active || this.cancelled || (msg.$ !== "entry" && msg.$ !== "delta") || msg.agent) return;
    if (msg.kind === "note" && msg.text.startsWith("No reply:")) this.failure = msg.text;
    if (msg.$ === "entry" && msg.kind === "tool" && /^(zoom|date) /.test(msg.text)) {
      this.memoryTool = crypto.randomUUID();
      this.update({ sessionUpdate: "tool_call", toolCallId: this.memoryTool, kind: "read",
        title: "UniiChat · " + msg.text, status: "in_progress" });
    }
    if (msg.$ === "entry" && msg.kind === "echo" && this.memoryTool) {
      this.update({ sessionUpdate: "tool_call_update", toolCallId: this.memoryTool, status: "completed",
        content: [{ type: "content", content: { type: "text", text: msg.text } }] });
      this.memoryTool = undefined;
    }
    if (msg.kind !== "unii") return;
    if (msg.$ === "delta" || !this.streamed) this.text(msg.text);
    this.streamed = msg.$ === "delta";
  };

  open() {
    if (this.chat) return this.chat;
    const dir = sessionDir(this.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Do not let two clients append to the same indexes. The OS releases
    // the lock on a crash, including when T3 replaces a provider process.
    const lock = new Database(path.join(dir, "owner.sqlite"), { create: true });
    try {
      lock.exec("begin exclusive");
      Chat.cloud ??= Cloud.open(() => {}, () => {}, async () => null);
      const chat = Chat.open({ id: this.id, name: "T3 Code" }, null, null, this.observe);
      if (!chat) throw Error("Could not open the UniiChat session.");
      this.chat = chat;
      this.lock = lock;
      chat.tools.workspace = true;
      Tools.attach(chat.tools, this.id, "t3", this.id, {
        work: this.cwd, computer: false, live: () => this.active,
        send: (msg) => this.device(msg as Server),
      });
      return chat;
    } catch (err) {
      lock.close();
      throw err;
    }
  }

  device(msg: Server) {
    if (msg.$ === "jobs") {
      for (const [id, ctrl] of this.jobs) if (!msg.ids.includes(id)) ctrl.abort();
    } else if (msg.$ === "job") {
      const ctrl = new AbortController();
      this.jobs.set(msg.id, ctrl);
      this.runJob(msg.id, msg.job as Job, ctrl.signal).catch(err => {
        if (this.chat) Tools.done(this.chat.tools, "t3", msg.id, { text: err.message, fail: true });
      }).finally(() => this.jobs.delete(msg.id));
    }
  }

  async runJob(id: string, job: Job, signal: AbortSignal) {
    const chat = this.chat!;
    if (!this.active || this.cancelled || !["read", "write", "edit", "shell"].includes(job.name)) {
      Tools.done(chat.tools, "t3", id, { text: "No active T3 workspace for this operation.", fail: true });
      return;
    }
    const tool = toolCall(id, job);
    this.update({ sessionUpdate: "tool_call", ...tool, status: "pending" });
    const allowed = await this.api.permission(this.id, tool, signal);
    if (signal.aborted) return;
    if (allowed) this.update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress" });
    const out = allowed
      ? await Machine.run({ ...job, cwd: "." }, this.cwd, signal)
      : { text: "Operation declined by T3 Code.", fail: true };
    if (signal.aborted) return;
    this.update({ sessionUpdate: "tool_call_update", toolCallId: id, status: out.fail ? "failed" : "completed",
      content: [{ type: "content", content: { type: "text", text: out.text } }] });
    Tools.done(chat.tools, "t3", id, out);
  }

  async prompt(parts: any[]) {
    if (this.active) throw Error("This session is already running.");
    const chat = this.open();
    this.active = true;
    this.cancelled = false;
    this.failure = "";
    this.streamed = this.wrote = false;
    this.memoryTool = undefined;
    try {
      const text: string[] = [];
      const images: string[] = [];
      for (const p of parts) {
        if (p.type === "text") text.push(p.text);
        else if (p.type === "resource" && typeof p.resource?.text === "string") text.push(p.resource.text);
        else if (p.type === "resource_link") text.push(p.uri);
        else if (p.type === "image") {
          const name = await Memory.image_add(chat.mem, Buffer.from(p.data, "base64"));
          if (!name) throw Error("UniiChat could not decode the attached image.");
          images.push(name);
        } else throw Error("Unsupported ACP content: " + p.type);
      }
      if (!text.length && !images.length) throw Error("An empty prompt cannot start a turn.");
      if (this.cancelled) return { stopReason: "cancelled" };
      chat.mem.pick = chat.pick = this.pick;
      Memory.save(chat.mem);
      chat.wait.push(Chat.push(chat, null, "user", text.join("\n\n"), images));
      await Chat.turn(chat);
      await Disk.synced();
      if (this.cancelled) return { stopReason: "cancelled" };
      if (this.failure) throw Error(this.failure);
      return { stopReason: "end_turn" };
    } finally {
      this.active = false;
    }
  }

  cancel() {
    if (!this.active) return;
    this.cancelled = true;
    for (const [id, ctrl] of this.jobs) {
      ctrl.abort();
      if (this.chat) Tools.done(this.chat.tools, "t3", id, { text: "Cancelled.", fail: true });
    }
    if (this.chat) Chat.stop(this.chat, "Cancelled from T3 Code.");
  }

  async close() {
    this.cancel();
    if (this.chat) {
      Tools.detach(this.chat.tools, this.id, "t3");
      await Chat.end(this.chat);
      await Disk.synced();
      this.chat = undefined;
      this.lock?.close();
    }
  }
}

export class Provider {
  sessions = new Map<string, Session>();
  pending = new Map<string, (allow: boolean) => void>();
  constructor(readonly send: Send) {}

  permission(sessionId: string, toolCall: object, signal: AbortSignal) {
    const id = crypto.randomUUID();
    return new Promise<boolean>(resolve => {
      const done = (allowed: boolean) => { this.pending.delete(id); resolve(allowed); };
      this.pending.set(id, done);
      signal.addEventListener("abort", () => done(false), { once: true });
      this.send({ id, method: "session/request_permission", params: { sessionId, toolCall, options: [
        { optionId: "allow", name: "Allow once", kind: "allow_once" },
        { optionId: "deny", name: "Decline", kind: "reject_once" },
      ] } });
    });
  }

  async handle(method: string, p: any) {
    if (method === "initialize") return {
      protocolVersion: 1, agentInfo: { name: "UniiChat", version: "0.1.0" }, authMethods: [],
      agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true }, sessionCapabilities: { resume: {}, close: {} } },
    };
    if (method === "session/new" || method === "session/resume") {
      const id = method === "session/new" ? crypto.randomUUID() : p.sessionId;
      if (typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) throw Error("Invalid session ID.");
      if (!path.isAbsolute(p.cwd)) throw Error("ACP requires an absolute project directory.");
      const session = new Session(id, p.cwd, this);
      if (method === "session/resume") {
        const saved = Memory.saved(sessionDir(id));
        if (!saved) throw Error("UniiChat session is missing.");
        session.pick = Pick.load(saved.pick, config.OFFER, config.PICK);
      }
      if (this.sessions.has(id)) throw Error("Session already open.");
      this.sessions.set(id, session);
      // Even an empty command list lets T3 finish model discovery immediately.
      setImmediate(() => session.update({ sessionUpdate: "available_commands_update", availableCommands: [] }));
      return setup(session);
    }
    const s = this.sessions.get(p.sessionId);
    if (!s) throw Error("Unknown UniiChat session.");
    switch (method) {
      case "session/set_model":
      case "session/set_config_option": {
        const key = method === "session/set_model" ? "model" : p.configId;
        const value = p.modelId ?? p.value;
        const move = key === "model" ? "model" : key === "thought_level" ? "effort" : null;
        if (!move || !Pick.options(s.pick, move, config.OFFER).some(([name]) => name === value)) throw Error("Unsupported " + key + ": " + value);
        s.pick = Pick.move(s.pick, move, config.OFFER, value)!;
        return { configOptions: options(s.pick) };
      }
      case "session/prompt": return s.prompt(p.prompt);
      case "session/cancel": s.cancel(); return {};
      case "session/close": await s.close(); this.sessions.delete(s.id); return {};
      default: throw Object.assign(Error("Unknown method " + method), { code: -32601 });
    }
  }

  async receive(msg: any) {
    if (!msg.method) {
      const outcome = msg.result?.outcome;
      this.pending.get(msg.id)?.(outcome?.outcome === "selected" && outcome.optionId === "allow");
      return;
    }
    try {
      const result = await this.handle(msg.method, msg.params ?? {});
      if (msg.id != null) this.send({ id: msg.id, result });
    } catch (err: any) {
      if (msg.id != null) this.send({ id: msg.id, error: { code: Number.isInteger(err.code) ? err.code : -32603, message: err.message } });
    }
  }
}

export async function start() {
  const send = (msg: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const api = new Provider(send);
  const quit = async () => {
    await Promise.all([...api.sessions.values()].map(s => s.close()));
    process.exit(0);
  };
  process.once("SIGTERM", quit);
  process.once("SIGINT", quit);
  for await (const line of AskAI.lines(Bun.stdin.stream())) {
    // A turn can be waiting on a permission response or cancellation.
    try { void api.receive(JSON.parse(line)); }
    catch { send({ id: null, error: { code: -32700, message: "Invalid JSON" } }); }
  }
  await quit();
}
