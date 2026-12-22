// One Mac-side Pi process per assignment. Only the model definition is shared.
// Pi's explicit extension asks the active ACP client before every native tool.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { clip } from "../shared/Clip.ts";
import { redact } from "../shared/Privacy.ts";
import { toolRow } from "../t3/ToolRows.ts";
import type { Out } from "../models/Agent.ts";

// The answer is "allow", or why not. A dismissed question is a refusal.
const guard = `export default function(pi) {
  pi.on("tool_call", async ({toolName, input}, ctx) => {
    const answer = await ctx.ui.input(toolName, JSON.stringify(input));
    if (answer !== "allow") return {block:true, reason:answer || "Declined by Unii"};
  });
  pi.registerCommand("unii-guard", {description:"Unii approval bridge", handler:async()=>{}});
}`;

export async function piBuilder(cwd: string, task: string, signal: AbortSignal,
  approve: (tool: { toolCallId: string; kind: string; title: string; rawInput: any }) => Promise<true | string>, progress: (text: string) => void): Promise<Out> {
  signal.throwIfAborted();
  if (typeof task !== "string" || !task.trim()) throw Error("Give Pi Builder a self-contained assignment.");
  const home = homedir();
  const dir = mkdtempSync(join(tmpdir(), "unii-pi-"));
  const extension = join(dir, "guard.mjs");
  try {
    copyFileSync(join(home, ".config/uniichat/pi-builder/models.json"), join(dir, "models.json"));
    writeFileSync(extension, guard, { mode: 0o600 });
    const child = spawn("/opt/homebrew/bin/pi", [
      "--mode", "rpc", "--offline", "--agent-dir", dir, "--no-session", "--no-approve",
      "--no-context-files", "--no-extensions", "--no-skills", "--no-themes", "--no-mcp",
      "--no-prompt-templates", "--extension", extension, "--provider", "local-claude",
      "--model", "claude-opus-5-6", "--thinking", "medium",
    ], { cwd, detached: true, env: { HOME: home, PATH: "/opt/homebrew/bin:" + process.env.PATH,
      LANG: process.env.LANG, TMPDIR: tmpdir(), SHELL: process.env.SHELL, USER: process.env.USER } });
    const stop = () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    };
    const lines = createInterface({input: child.stdout, crlfDelay: Infinity});
    child.on("error", () => lines.close());
    child.stdin.on("error", () => lines.close());
    child.stderr.resume();
    signal.addEventListener("abort", stop, {once:true});
    const send = (msg: object) => child.stdin.write(JSON.stringify(msg) + "\n");
    let last: any, started = false;
    // What it did so far, on Pi Builder's one row. It can outlive the turn,
    // where new rows have no place.
    const steps = new Map<string, string>();
    const show = () => progress([...steps.values()].slice(-40).join("\n") + "\n");
    try {
      send({type:"get_commands"});
      for await (const line of lines) {
        signal.throwIfAborted();
        const e = JSON.parse(line);
        if (e.type === "response") {
          if (!e.success) throw Error(redact(String(e.error || "Pi request failed.")));
          if (e.command === "get_commands" && !started) {
            if (!e.data.commands.some((c:any) => c.name === "unii-guard" && c.source === "extension"))
              throw Error("Pi approval hook unavailable.");
            send({type:"get_state"});
          } else if (e.command === "get_state" && !started) {
            const {model, messageCount, thinkingLevel} = e.data;
            if (messageCount !== 0 || model?.provider !== "local-claude" || model.id !== "claude-opus-5-6" ||
              model.baseUrl !== "http://127.0.0.1:8317" || thinkingLevel !== "medium")
              throw Error("Expected fresh local Opus 5.6 Medium.");
            started = true;
            send({type:"prompt", message:"Build and verify only this task. Do not access memory or other chats. Report changes and tests briefly.\n\n" + task});
          } else if (e.command === "prompt" && e.data?.disposition === "handled") throw Error("Pi did not start.");
        } else if (e.type === "extension_ui_request") {
          if (e.method === "notify") continue;
          if (!started || e.method !== "input" || !["bash","read","write","edit"].includes(e.title))
            throw Error("Unexpected Pi permission request.");
          const input = JSON.parse(e.placeholder);
          const kind = e.title === "bash" ? "execute" : e.title === "read" ? "read" : "edit";
          const title = "Pi Builder · " + e.title + " " + (input.command ?? input.path);
          const answer = await approve({ toolCallId:crypto.randomUUID(), kind, title, rawInput:input,
            ...(input.path ? {locations:[{path:input.path}]} : {}) });
          signal.throwIfAborted();
          // As Claude Code does, hear why and go on.
          send({type:"extension_ui_response", id:e.id, value:answer === true ? "allow" : answer});
        } else if (e.type === "tool_execution_start") {
          steps.set(e.toolCallId, "… " + redact(toolRow(e.toolName + " " + JSON.stringify(e.args)).title));
          show();
        } else if (e.type === "tool_execution_end" && steps.has(e.toolCallId)) {
          const lines = (e.result?.content ?? []).map((p:any) => p.text ?? "").join("\n").trim().split("\n");
          const why = e.isError ? (lines.find((l:string) => l.startsWith("Reason: ")) ?? lines.at(-1)).slice(0,200) : "";
          steps.set(e.toolCallId, (e.isError ? "✗" : "✓") + steps.get(e.toolCallId)!.slice(1) + (why ? "\n    " + redact(why) : ""));
          show();
        } else if (e.type === "message_end" && e.message.role === "assistant") last = e.message;
        else if (e.type === "agent_settled" && started) {
          const answer = clip();
          for (const part of last?.content ?? []) if (part.type === "text") answer.add(part.text);
          if (e.aborted || last?.stopReason !== "stop" || !answer.text().trim())
            throw Error(redact(String(last?.errorMessage || "Pi stopped without a final report.")).slice(0,500));
          return { text:redact(answer.text()), fail:false };
        }
      }
      throw Error("Pi Builder disconnected. Check the workspace before retrying.");
    } finally {
      signal.removeEventListener("abort", stop);
      lines.close();
      stop();
    }
  } finally { rmSync(dir, {recursive:true, force:true}); }
}
