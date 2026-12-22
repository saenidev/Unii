import { harnesses, harnessName } from "./HarnessModes.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { Session, LiveChat } from "./Acp.ts";
import { Chat } from "./Server.ts";
import { Memory } from "./Memory.ts";
import { Tools } from "./Tools.ts";
import { Pick } from "./Pick.ts";
import * as config from "./Config.ts";
import * as Import from "./Import.ts";
import { voice } from "./Voice.ts";
import { harness, help as harnessHelp, resumeTurn } from "./Harness.ts";

const help = [
  harnessHelp,
  "**harness [codex|claude|antigravity|opencode] mcp|native** — choose Unii MCP tools only or add native CLI tools. Omit the provider for the current model. Use **harness status** to see all providers.",
  "**events on|off|status** — control automatic follow-up for background commands in this session",
  "Use /unii followed by one of these commands.",
  "**status · account · web · devices · mcp** — account, active work, browser, devices or T3 connections",
  "**history [count] · tree · fold · open #id[+n] · close #id[+n] · date #id** — inspect the shared chat",
  "**model [name] · effort [level] · speed [speed]** — list or change settings",
  "**goal <task> · halt · stop [agent] · tab [agent]** — direct work and inspect reports",
  "**build <task>** — run a fresh Pi Builder · Opus 5.6 inside Unii",
  "**spawn [--model label] [--effort level] [--worktree] <task> · agents · tell <name> <message>** — delegate through T3",
  "**image <path> · voice <path>** — attach an image to the next prompt or send transcribed speech",
  "**import <path> [tools] [since YYYY-MM-DD] [sessions] [-#n] [go] · import pause|resume · export** — preview first, append with go",
  "**computer on|off** — allow Mac screen requests in this session. Screen actions still use the T3 permission channel.",
].join("\n\n");
export const commands = [
  { name: "unii-harness", description: "Choose MCP only or Native per provider", input: { hint: "[codex|claude|antigravity|opencode] mcp | native | status" } },
  { name: "unii-events", description: "Follow background completions in this session", input:{hint:"on | off | status"} },
  { name: "unii-recover", description: "Recover assignments or completed worker reports", input:{hint:"[resume|retry <name>]"} },
  { name: "unii-health", description: "Check model availability and subscription limits", input:{hint:"[refresh]"} },
  { name: "unii-usage", description: "See model, quota and compression usage", input:{hint:"[1d|7d|30d]"} },
  { name: "unii-memory", description: "List or edit shared memories", input: {hint: "[pin|unpin|correct|forget|restore|supersede] #id"} },
  { name: "unii-recall", description: "Find relevant memories for this project", input: {hint:"topic"} },
  { name: "unii-build", description: "Pi Builder · Opus 5.6", input: {hint: "self-contained task"} },
  { name: "unii-spawn", description: "Launch a native T3 worker", input: {hint: "[--model label] [--effort level] [--worktree] task"} },
  { name: "unii-agents", description: "List this thread's T3 workers and links" },
  { name: "unii-tell", description: "Send a follow-up to a T3 worker", input: {hint:"name message"} },
  { name: "unii-stop", description: "Stop a T3 worker by name", input: {hint:"name"} },
  { name: "unii", description: "Unii commands and help", input: { hint: "help, status, history, agents, import, export, computer…" } },
  { name: "unii-tree", description: "Inspect the account memory tree and open the full HTML view" },
  { name: "unii-goal", description: "Work toward a goal until it is satisfied", input: { hint: "task" } },
  { name: "unii-halt", description: "Clear the active Unii goal" },
  { name: "unii-export", description: "Export the full chat, images and summaries to a private file" },
  { name: "unii-import", description: "Preview or import Claude or ChatGPT history", input: { hint: "path [go]" } },
  { name: "unii-history", description: "Show the last messages across T3 projects" },
];
type Command = { name: string; arg: string };
export function parseCommand(text: string): Command | null {
  const m = /^\/unii(?:-|\s+)?([a-z]+)?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (m && /^\/unii(?:$|[-\s])/i.test(text.trim())) return { name: m[1]?.toLowerCase() || "help", arg: m[2]?.trim() || "" };
  const bare = /^\/(goal|halt|tree|fold|open|close|image|tab|speed|effort|model|stop|import|export|account)(?:\s+([\s\S]+))?$/i.exec(text.trim());
  return bare ? { name: bare[1].toLowerCase(), arg: bare[2]?.trim() ?? "" } : null;
}

const file = (s: Session, name: string) => path.resolve(s.cwd, name.replace(/^(['"])(.*)\1$/, "$2").replace(/^~(?=\/|$)/, s.clientHome ?? os.homedir()));
const pretty = (text: string) => "\n\n~~~text\n" + text.replaceAll("~~~", "~ ~ ~") + "\n~~~";
function output(chat: LiveChat, kind: "tree" | "export", user: string) {
  const root = path.join(config.DIR, "exports", chat.acct.user);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const name = path.join(root, kind + "-" + crypto.randomUUID() + (kind === "tree" ? ".html" : ".json"));
  const data = kind === "tree" ? Memory.page(chat.mem) : Memory.dump(chat.mem, { id: chat.acct.user, name: user });
  const fd = fs.openSync(name, "wx", 0o600);
  try { for (const chunk of data) fs.writeFileSync(fd, chunk); }
  finally { fs.closeSync(fd); }
  return "[" + (kind === "tree" ? "Open the memory tree" : "Open the full export") + "](" + name + ")";
}

function outline(s: Session, chat: LiveChat) {
  const mem = chat.mem;
  const parts = s.folded ? Memory.roots(mem.count) : mem.view.parts;
  const rows: string[] = [];
  const draw = (part: { l: number; i: number }) => {
    if (rows.length >= 100) return;
    if (part.l && s.expanded.has(Memory.ref(part))) Memory.halves(part).forEach(draw);
    else rows.push(Memory.line(part, Memory.node(mem, part) ?? "(summary pending)"));
  };
  parts.slice(-100).forEach(draw);
  return pretty(rows.join("\n") || "No messages yet.");
}

export async function prepareHistory(dirs: string[], words: string[], since: string, done: Import.Done, count:number, compactor:string, signal:AbortSignal) {
  const go = words.includes("go");
  const sessions: Import.Session[] = [];
  for (const source of dirs) {
    if (!fs.existsSync(source)) throw Error("Missing chat source " + source);
    const files = fs.statSync(source).isDirectory() ? fs.readdirSync(source, { recursive: true, withFileTypes: true })
      .filter(e => e.isFile() && e.name.endsWith(".jsonl") && !e.parentPath.includes("/subagents"))
      .map(e => path.join(e.parentPath, e.name)) : [source];
    for (const name of files) {
      signal.throwIfAborted();
      if (/\.(zip|json)$/i.test(name)) sessions.push(...await Import.import_export(Bun.file(name)));
      else if (/\.jsonl$/i.test(name)) {
        const session = await Import.import_session(Bun.file(name), "log");
        if (session) sessions.push(session);
      } else throw Error("Expected .jsonl, .zip, .json or a folder.");
    }
  }
  const want: Import.Want = { since, tools: words.includes("tools"), off: [] };
  const shown = Import.import_plan(sessions, want, done, count).sessions;
  want.off = shown.filter((_, i) => words.includes("-#" + (i + 1))).map(Import.import_id);
  const plan = Import.import_plan(sessions, want, done, count);
  const total = Import.import_count(plan.msgs, "new ");
  if (!plan.msgs) return { text: "No new messages to import." };
  if (!go) {
    const list = words.includes("sessions") ? pretty(shown.map((x, i) => "#" + (i + 1) + " " + Import.import_line(x)).join("\n")) : "";
    return { text: total + ". Nothing imported. Add go to append and summarize using " + compactor + "." + list };
  }
  return { total, picked: plan.picked };
}

async function history(s: Session, chat: LiveChat, arg: string): Promise<string> {
  if (!arg) return "Choose a Claude or Codex folder, JSONL log, exported ZIP or conversations.json. Use /unii import <path> for a preview. Add go to import. You can also specify claude or chatgpt.";
  if (/^(pause|resume)$/.test(arg)) {
    const out = Chat.go(chat, arg === "resume");
    return out.error ?? (arg === "pause" ? "Paused." : "Resumed.");
  }
  const since = arg.match(/\bsince +(\d{4}-\d\d-\d\d)\b/)?.[1] ?? "";
  const words: string[] = arg.replace(/\bsince +\d{4}-\d\d-\d\d\b/, "").match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const sources = words.filter(w => !/^(go|tools|sessions|-#\d+)$/.test(w));
  if (!sources.length) return history(s, chat, "");
  const dirs = sources.flatMap(w => /^claude$/i.test(w) ? ["~/.claude/projects"] :
    /^chatgpt$/i.test(w) ? ["~/.codex/sessions", "~/.codex/archived_sessions"] : [w]).map(w => file(s, w));
  const go = words.includes("go");
  if (!await s.allow(go ? "Import selected chats into shared memory and summarize them" : "Preview selected local chat histories", { paths: dirs, go }, go ? "other" : "read")) return "Import declined.";
  const done = Chat.done(chat);
  const plan = s.remote ? await s.api.operation(s.id,"import",{dirs,words,since,done,count:chat.mem.count,compactor:config.COMPACTOR.model},s.abort.signal)
    : await prepareHistory(dirs,words,since,done,chat.mem.count,config.COMPACTOR.model,s.abort.signal);
  if (plan.text) return plan.text;
  const total = plan.total;
  const temp = path.join(chat.mem.dir, crypto.randomUUID() + ".import");
  const fh = await fs.promises.open(temp, "wx+", 0o600);
  try {
    fs.unlinkSync(temp);
    for await (const chunk of (s.remote ? plan.chunks : Import.import_body(plan.picked))) {
      s.abort.signal.throwIfAborted();
      await fh.writeFile(chunk);
    }
    const size = (await fh.stat()).size;
    const out = await Chat.writing(chat, async () => {
      if (chat.sessions.size > 1) throw Error("Wait for the other T3 turns to finish before importing history.");
      return Chat.ingest(chat, crypto.randomUUID(), { fh, size });
    });
    if (out.error) throw Error(out.error);
    return "Imported " + total + (out.going ? ". Summaries are running in the background." : ".");
  } finally { await fh.close(); }
}

export async function command(s: Session, chat: LiveChat, { name, arg }: Command): Promise<string | undefined> {
  const say = (text: string) => { s.text(text); return undefined; };
  const mem = chat.mem;
  const root = chat.parent ?? chat;
  switch (name) {
    case "harness": {
      const words = arg.toLowerCase().split(/\s+/);
      const mode = words.pop();
      const target = words.join(" ");
      const route = harnesses.find(h => [h.command, h.vendor, h.name.toLowerCase()].includes(target) ||
        (target === "agy" && h.vendor === "antigravity"));
      if (target && !route) throw Error("Choose codex, claude, antigravity or opencode.");
      if (mode && mode !== "status") {
        s.setHarness(mode, route?.vendor);
        s.configChanged();
      }
      const lines = harnesses.map(h => {
        const current = !s.builderSelected && h.vendor === s.pick.vendor;
        const unavailable = !s.nativeVendors.includes(h.vendor);
        return h.name + " · " + harnessName(s.modeFor(h.vendor)) +
          (current ? " (current)" : "") + (unavailable ? " (Native unavailable)" : "");
      });
      if (s.builderSelected) lines.push("Pi Builder · isolated (current)");
      return say(lines.join("\n\n"));
    }
    case "events":
      if (!s.jobEvents) throw Error("Update the T3 relay to enable background completions.");
      if (arg === "on" || arg === "off") {
        s.followJobs = arg === "on";
        s.configChanged();
      } else if (arg && arg !== "status") throw Error("Use /unii events on, off or status.");
      return say("Automatic background follow-up " + (s.followJobs ? "on" : "off") +
        ". Followed commands keep the turn open until they finish or you press Stop.");
    case "recover":
      if (/^resume turn(?: |$)/.test(arg)) return resumeTurn(chat, s, arg);
      return say(pretty(await harness(chat, name, arg, s)));
    case "health":
    case "usage":
    case "memory":
    case "recall": return say(pretty(await harness(chat, name, arg, s)));
    case "help": return say(help);
    case "status":
    case "account": return say("**Unii** · " + s.api.account + " · " + mem.count + " messages · " + Pick.label(s.pick) + " · " + (s.builderSelected ? "Pi Builder" : harnessName(s.harness)) +
      "\n\nGoal: " + (Chat.goal(chat) ?? "none") + "\n\nWorking: " + ([...Chat.running(chat), ...(s.native?.activeNames() ?? [])].join(", ") || "idle") + s.workStatus() +
      "\n\nOther active T3 turns: " + Math.max(0, root.sessions.size - 1) +
      "\n\nImport: " + (root.batch ? (mem.hold[1] || "summarizing") : "idle") + " · [Account](" + config.SITE + "/account)");
    case "web": return say("[Open this account in Unii](" + config.SITE + "). Use the local sign-in script if prompted.");
    case "devices": return say(Tools.devices(chat.tools).text);
    case "mcp": {
      if (!arg) return say("Connected to T3. Servers offered to this turn: " + (s.host.servers.map(x => x.name).join(", ") || "none"));
      const [server, tool] = arg.split(/\s+/);
      const result = await s.host.call("mcp_list", { server, tool }, s.abort.signal);
      if (!tool && !result.fail) {
        try {
          const data = JSON.parse(result.text);
          if (Array.isArray(data)) return say(pretty(JSON.stringify(data)));
          if (data && typeof data === "object" && Array.isArray(data.tools)) {
            const names = data.tools.map((t: any) => typeof t === "string" ? t : t?.name).filter(Boolean);
            const lines = ["Tools (" + names.length + (data.more ? "+" : "") + "): " + (names.join(", ") || "none")];
            if (Array.isArray(data.resources) && data.resources.length) {
              lines.push("Resources: " + data.resources.map((r: any) => r?.uri).filter(Boolean).join(", "));
            }
            if (typeof data.instructions === "string" && data.instructions) {
              lines.push("Instructions: " + data.instructions.slice(0, 240) + (data.instructions.length > 240 ? "…" : ""));
            }
            return say(lines.join("\n"));
          }
        } catch {}
      }
      return say(pretty(result.text));
    }
    case "tree": return say((s.remote ? "[Open the memory tree](" + config.SITE + "/tree)" : output(chat, "tree", s.api.account)) + outline(s, chat));
    case "export": return say(s.remote ? "[Download the account export](" + config.SITE + "/export)" : output(chat, "export", s.api.account));
    case "history": {
      const n = Math.min(100, Math.max(1, Number.parseInt(arg, 10) || 12));
      const rows = [];
      for (let i = Math.max(0, mem.count - n); i < mem.count; i++) rows.push(Memory.zoom(mem, i, 1, 0));
      return say(pretty(rows.join("\n") || "No messages yet."));
    }
    case "fold": s.folded = !s.folded; s.expanded.clear(); return say(outline(s, chat));
    case "zoom":
    case "open":
    case "close": {
      const block = /^#?(\d+)(?:\+(\d+))?(?:\s+(\d+))?$/.exec(arg);
      if (!block) return say("Use /unii open #id or /unii open #id+n.");
      const id = Number(block[1]), n = Number(block[2] ?? 1), key = id + "+" + n;
      if (name === "close") { s.expanded.delete(key); return say(outline(s, chat)); }
      s.expanded.add(key);
      return say(pretty(Memory.zoom(mem, id, n, Number(block[3] ?? 0))));
    }
    case "date": return say(Memory.date(mem, Number(arg.replace(/^#/, ""))));
    case "goal":
      if (!arg) return say("Goal: " + (Chat.goal(chat) ?? "none"));
      Chat.saveSettings(chat, arg);
      return arg;
    case "halt": Chat.saveSettings(chat, null); return say("Goal cleared.");
    case "build": {
      const out = await Tools.build(chat.tools, arg, s.abort.signal, crypto.randomUUID());
      return say((out.fail ? "Pi Builder failed — " : "") + out.text);
    }
    case "spawn":
    case "tell": {
      if (!s.native) return say("Native workers require T3 Code. In standalone chat ask Unii to delegate.");
      let rest=arg;
      const opts: Record<string,string> = {};
      while (name==="spawn" && rest.startsWith("--")) {
        const flag = /^--(model|effort|role)\s+(\S+)\s+|^--(worktree)\s+/.exec(rest);
        if (!flag) return say("Use /unii spawn [--model label] [--effort level] [--worktree] <task>.");
        if (flag[3]) opts.isolation="worktree";
        else opts[flag[1]]=flag[2];
        rest=rest.slice(flag[0].length);
      }
      const follow=/^(\S+)\s+([\s\S]+)$/.exec(rest);
      if (!rest || (name==="tell" && !follow)) return say("Supply a task, or use /unii tell <name> <message>.");
      const args=name==="spawn"?{tasks:[rest], ...opts}:{name:follow![1],message:follow![2]};
      const out=await s.native.tool(name,args,s.abort.signal,crypto.randomUUID());
      if (out.fail) return say(out.text);
      Chat.push(chat,null,"note",out.text);
      return;
    }
    case "stop":
      if (s.native && (!arg || !chat.tools.agents.has(arg))) {
        if (!arg) Chat.stop(chat,"Stopped by user.");
        try { return say(await s.native.cancel(arg,s.abort.signal)); }
        finally { if (!arg) s.cancel(); }
      }
      if (arg) Tools.stop(chat.tools, arg);
      else s.cancel();
      return say("Stop requested.");
    case "agents":
      if (s.native) return say(await s.native.list(s.abort.signal));
    case "tab": if (!arg && s.native) return say(await s.native.list(s.abort.signal));
      if (!arg && !fs.existsSync(path.join(mem.dir, "docs/agent"))) return say("Agents: none"); return say(arg ? pretty(Memory.agent_show(mem, arg)) : "Agents: " +
      (fs.readdirSync(path.join(mem.dir, "docs/agent"), { withFileTypes: true, recursive: false, encoding: "utf8" })
        .map(f => f.name.replace(/\.jsonl$/, "")).join(", ") || "none"));
    case "model":
    case "speed":
    case "effort": {
      const list = Pick.options(s.pick, name, config.OFFER);
      if (!arg) return say(list.map(([key]) => key + (s.pick[name] === key ? " (current)" : "")).join(", "));
      const next = Pick.move(s.pick, name, config.OFFER, arg);
      if (!next) return say("Available: " + list.map(([key]) => key).join(", "));
      if (name === "model") s.selectModel(next);
      else s.pick = next;
      chat.pick = next;
      Chat.saveSettings(chat);
      Chat.change(chat);
      s.configChanged();
      return say("Selected " + Pick.label(next));
    }
    case "computer":
      if (arg === "status" && s.mac) return say((await s.api.desktop({ action: "permissions" }, s.abort.signal, s.id)).text);
      if (arg === "on" && s.mac) {
        s.computer = await s.allow("Allow screen actions in this T3 session", { device: "t3" });
      } else if (arg === "off") {
        s.computer = false;
        if (s.nativeVendors.length) s.api.send({local:"nativeClose", sessionId:s.id});
      }
      return say(s.computer ? "Mac control enabled for this session. macOS Accessibility and Screen Recording permissions are required." :
        "Mac control is off. Use /unii computer on to enable it for this session.");
    case "voice":
    case "image": {
      if (!arg) return say("Supply a file path.");
      const location = file(s, arg);
      if (!await s.allow("Read " + name + " attachment", { path: location }, "read")) return say("Attachment declined.");
      const local = s.remote ? await s.api.operation(s.id, "attachment", {path:location,kind:name}, s.abort.signal) : undefined;
      if (s.remote && name === "voice") return local;
      const data = s.remote ? Buffer.from(local, "base64") : await fs.promises.readFile(location);
      if (name === "voice") return voice(data, Bun.file(location).type, s.abort.signal);
      const key = await Memory.image_add(mem, data);
      if (!key) throw Error("Unsupported image.");
      s.nextImages.push(key);
      return say("Image attached to the next message.");
    }
    case "import": return say(await history(s, root, arg));
    default: return say(help);
  }
}
