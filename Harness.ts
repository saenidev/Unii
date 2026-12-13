// The authenticated web/terminal channel and the T3 adapter both dispatch
// here. Commands are control messages, never text appended to the model.
import { Chat } from "./Server.ts";
import { Disk } from "./Disk.ts";
import { snapshot } from "./MemoryFocus.ts";
import { parseEdit } from "./MemoryRules.ts";
import { configured, health, preflight } from "./Providers.ts";
import { formatHealth } from "./Health.ts";
import { usageText } from "./Usage.ts";
import { checkpoints, checkpoint, resumeTask } from "./Recovery.ts";
import { Tools } from "./Tools.ts";
import type { Session, LiveChat } from "./Acp.ts";

export const help = [
  "/unii recover   Review pending work and recover completed reports",
  "/unii recover resume <name>   Continue an interrupted assignment after checking current state",
  "/unii health [refresh]   Check providers and available limits",
  "/unii usage [1d|7d|30d]   Inspect model and compression usage",
  "/unii recall <words>   Find relevant originals",
  "/unii memory   List pinned, corrected and hidden memories",
  "/unii memory pin #12   Keep a memory in focus",
  "/unii memory unpin #12   Remove its pin",
  "/unii memory correct #12 <new text>   Replace the remembered wording",
  "/unii memory supersede #12 #17   Prefer a newer entry",
  "/unii memory forget #12   Hide from recall and future model context",
  "/unii memory restore #12   Restore the original and clear edits",
].join("\n");

export async function harness(chat: LiveChat, name: string, arg: string, session?: Session) {
  const { mem } = chat;
  const root = chat.parent ?? chat;
  if (arg.length > 2048) throw Error("Command is too long.");
  switch (name) {
    case "help": return help;
    case "recover": {
      const [action = "", target = "", extra] = arg.trim().split(/\s+/);
      if (extra || action && !target) throw Error("Use /unii recover or /unii recover resume <name>.");
      const mine = checkpoints(mem.dir).filter(c => c.session === session?.id && (!c.project || c.project === chat.project));
      const item = mine.find(c => c.name === target);
      if (action === "resume" && item) {
        if (item.name === "turn") {
          if (session) throw Error("Resume this turn from its original T3 thread.");
          if (chat.busy || root.sessions.size) throw Error("A turn is already active.");
          await preflight(chat.pick);
          Chat.take(chat, Chat.push(chat, null, "user", resumeTask));
          checkpoint(mem.dir, "turn", undefined, "complete");
          return "Reviewing the interrupted turn.";
        }
        const worker = Tools.agent(chat.tools, item.name);
        if (!worker || worker.call || worker.role.$ === "hands") throw Error("Use the original workspace. Active or screen workers cannot resume here.");
        await preflight(chat.pick, session?.probe);
        return Tools.tell(chat.tools, item.name, resumeTask);
      }
      const lines = mine.map(row => row.name + " · " +
        (row.state === "running" && !chat.tools.agents.get(row.name)?.call ? "interrupted" : row.state) +
        (row.anchor !== undefined ? " · request #" + row.anchor : ""));
      if (session?.native) {
        const status = await session.native.recover(action, target, session.abort.signal);
        lines.push(status);
        const received = await session.receiveReports(chat, false);
        if (received.length) lines.push(received.length + (received.length === 1 ? " worker report recovered." : " worker reports recovered."));
      } else if (action) throw Error("No matching unfinished work in this session.");
      if (!lines.length) return "No interrupted assignments in this session.";
      return lines.join("\n") + "\nCheck the workspace before resuming an interrupted action.";
    }
    case "health":
    case "usage": {
      const picks = configured(session?.pick ?? chat.pick);
      const routes = await health(picks, session?.probe, arg === "refresh");
      const text = formatHealth(routes);
      return name === "health" ? text : usageText(mem.dir,arg,mem.busy.size) + "\n\nProvider limits\n" + text;
    }
    case "status": {
      const disk = Disk.health();
      return [mem.count + " messages", mem.rules.size + " memory controls", root.sessions.size + " T3 sessions",
        disk.failedAt ? "Storage sync failed. Retry the last write." : "Storage ready"].join(" · ");
    }
    case "memory": {
      if (!arg || arg === "list") {
        const view = snapshot(mem);
        const items = mem.rules.describe().map(r => {
          const label = [r.forgotten && "forgotten", r.pinned && "pinned", r.corrected && "corrected",
            r.supersededBy !== undefined && "superseded by #" + r.supersededBy].filter(Boolean).join(", ");
          const preview = mem.rules.hidden(r.id) || r.id >= mem.count || (chat.tools.turn && !chat.tools.turn.visible(r.id))
            ? "" : "\n" + view.message(r.id).text.replace(/\s+/g," ").slice(0,140);
          return "#" + r.id + " · " + label + preview;
        });
        return [(items.length ? items.join("\n") : "No memory edits yet."),
          ...(session ? [help.split("\n").filter(s => s.startsWith("/unii memory ") || s.startsWith("/unii recall")).join("\n")] : []),
          "Edits affect future recall. Originals remain in the private archive and existing backups."].join("\n\n");
      }
      const edit = parseEdit(arg);
      const result = await Chat.writing(root, () => Chat.manage(root, edit));
      return "Memory #" + result.id + " · " + ({
        pin: "pinned", unpin: "unpinned", correct: "corrected", forget: "hidden from recall, original retained",
        supersede: "superseded by #" + result.replacement, restore: "original restored",
      })[result.action] + ".";
    }
    case "recall": {
      if (!arg || arg.length > 200) return "Use /unii recall followed by up to 200 characters.";
      const turn = chat.tools.turn;
      const hits = snapshot(mem).find(arg, 8, false,
        { project: chat.project, thread: turn?.session, visible: turn?.visible }).hits;
      return hits.map(hit => "#" + hit.id + " · " + hit.kind + " · " + hit.date.slice(0,10) +
        "\n" + hit.excerpt.replace(/\s+/g, " ")).join("\n\n") || "No matching memories.";
    }
    default: throw Error("Unknown Unii command. Use /unii help.");
  }
}

export function resumeTurn(chat: LiveChat, s: Session) {
  const item = checkpoints(chat.mem.dir).find(c => c.name === "turn" && c.session === s.id && c.project === chat.project);
  if (!item || item.anchor === undefined || chat.mem.rules.hidden(item.anchor)) throw Error("No visible interrupted turn in this workspace.");
  return resumeTask + " The original request starts at #" + item.anchor + ". Inspect it with zoom before continuing.";
}
