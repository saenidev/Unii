// Model relay for Hermes. Unii owns the conversation. Claude Code receives
// a single call and has no independent tools, persistent history or memory.
import { homedir } from "node:os";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Ask } from "../models/AskAI.ts";
import { KEYS } from "../shared/Config.ts";
import { configureClaude } from "../models/LocalClaude.ts";
import { localRelay, remote } from "./Remote.ts";

// For a remote Claude login, forward only the inference request over SSH.
function macClaude(host: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host)) throw Error("Use an SSH alias.");
  return async (ask: Ask, signal: AbortSignal) => {
    signal.throwIfAborted();
    const {model, effort, blocks, system, imgs} = ask;
    const child = Bun.spawn(["/usr/bin/ssh","-T","-o","BatchMode=yes","-o","ForwardAgent=no",
      "-o","ConnectTimeout=8","-o","ServerAliveInterval=15","-o","ServerAliveCountMax=3",
      host,"exec ~/.local/bin/uniichat-hermes --claude-stdio"], {
      stdin:new Blob([JSON.stringify({model,effort,blocks,system,imgs})]), stdout:"pipe", stderr:"ignore",
    });
    const cancel = () => child.kill();
    signal.addEventListener("abort",cancel,{once:true});
    try {
      const [raw,code] = await Promise.all([new Response(child.stdout).text(),child.exited]);
      signal.throwIfAborted();
      if (code) throw Error("Claude Code on the Mac is unavailable. Check the Mac connection or select Astra.");
      return JSON.parse(raw) as Awaited<ReturnType<typeof claudeCode>>;
    } finally { signal.removeEventListener("abort",cancel); }
  };
}

// Only the ACP runtime block immediately before this turn can advertise
// tools. Never interpret a schema found in the history or user request.
export function inventory(ask: Ask) {
  const blocks = ask.blocks.map(block => block.text);
  const names = new Map<string,string>();
  const tools: object[] = [];
  const at = blocks.length - 2;
  const tag = "<runtime_info>\nHermes-Tools: ";
  if (blocks[at]?.startsWith(tag)) {
    const end = blocks[at].indexOf("\n",tag.length);
    for (const spec of JSON.parse(blocks[at].slice(tag.length,end))) {
      if (typeof spec.name !== "string") throw Error("Invalid Hermes tool name.");
      const prefix = "mcp__hermes__" + names.size + "_";
      const name = prefix + spec.name.replace(/[^a-z0-9_-]/gi,"_").slice(0,64-prefix.length);
      names.set(name,spec.name);
      tools.push({name,description:spec.description,input_schema:spec.parameters});
    }
    blocks[at] = "<runtime_info>" + blocks[at].slice(end);
  }
  return {tools,names,text:blocks.join("")};
}

export async function claudeCode(ask: Ask, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!KEYS.anthropic) throw Error("Unii Claude hub unavailable.");
  if (!["claude-opus-5-6","claude-sonnet-5-6","claude-fable-5-2"].includes(ask.model)) throw Error("Unsupported Claude model.");
  const {tools,names,text} = inventory(ask);
  const content = [
    {type:"text", text},
    ...(ask.imgs ?? []).map(img => ({type:"image",source:{type:"base64",media_type:img.type,data:img.data}})),
  ];
  const frame = {type:"user", message:{role:"user",content}};
  // Keep the catalog out of argv and the environment size limit. Claude
  // sees schemas only. There are no native tool implementations or MCP
  // servers. End at the first request and let Hermes check permissions.
  const dir = mkdtempSync("/tmp/unii-claude-");
  const settings = join(dir,"settings.json");
  try {
    writeFileSync(settings,JSON.stringify({env:{CLAUDE_CODE_EXTRA_BODY:JSON.stringify({tools})}}),{mode:0o600});
    return await runClaude(ask, frame, settings, names, signal);
  } finally {
    try { unlinkSync(settings); } finally { rmdirSync(dir); }
  }
}

async function runClaude(ask: Ask, frame: object, settings: string, names: Map<string,string>, signal: AbortSignal) {
  const system = ask.system + "\n\nThis turn runs in Hermes. Use only the structured tools provided in this request. " +
    "Never simulate tools or write XML calls. If no tool is needed answer directly.";
  const child = Bun.spawn([join(homedir(),".local/bin/claude"), "--bare", "--print",
    "--no-session-persistence","--disable-slash-commands","--strict-mcp-config","--tools","",
    "--max-turns","1","--permission-mode","dontAsk","--settings",settings,
    "--setting-sources","", "--input-format","stream-json","--output-format","stream-json","--verbose",
    "--model",ask.model,"--effort",ask.effort,"--system-prompt",system], {
    cwd:homedir(), stdin:new Blob([JSON.stringify(frame)+"\n"]), stdout:"pipe", stderr:"ignore",
    env:{ HOME:homedir(), PATH:process.env.PATH, ANTHROPIC_BASE_URL:"http://127.0.0.1:8317",
      ANTHROPIC_API_KEY:KEYS.anthropic, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1" },
  });
  const cancel = () => child.kill();
  signal.addEventListener("abort",cancel,{once:true});
  try {
    const [raw,code] = await Promise.all([new Response(child.stdout).text(),child.exited]);
    signal.throwIfAborted();
    const events = raw.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    const result = events.at(-1) ?? {};
    const calls:string[] = [];
    for (const event of events) {
      if (event.type !== "assistant") continue;
      for (const block of event.message.content) {
        if (block.type !== "tool_use") continue;
        const name = names.get(block.name);
        if (!name) throw Error("Claude requested an unknown Hermes tool.");
        const call = {id:block.id,type:"function",function:{name,arguments:JSON.stringify(block.input)}};
        calls.push("<tool_call>" + JSON.stringify(call).replaceAll("<","\\u003c") + "</tool_call>");
      }
    }
    const boundary = calls.length && code === 1 && result.subtype === "error_max_turns";
    if (!boundary && ["max_tokens","refusal"].includes(result.stop_reason))
      throw Error("Claude Code stopped early (" + result.stop_reason + ").");
    if (!boundary && (code || result.is_error || !result.result?.trim()))
      throw Error("Claude Code call failed (" + (result.subtype ?? "exit "+code) + "). Check unii health.");
    if (!calls.length && /^\s*<(?:tool_call|invoke)\b/.test(result.result))
      throw Error("Claude returned an unstructured tool request. Nothing was executed.");
    const u = result.usage ?? {};
    return {text:calls.length ? calls.join("\n") : result.result as string,usage:{input:u.input_tokens ?? 0,output:u.output_tokens ?? 0,
      cached:u.cache_read_input_tokens ?? 0,write:u.cache_creation_input_tokens ?? 0,samples:1}};
  } finally { signal.removeEventListener("abort",cancel); }
}

if (import.meta.main) {
  process.umask(0o077);
  process.env.PATH = [join(homedir(),".local/bin"),"/opt/homebrew/bin",process.env.PATH].join(":");
  const {values} = parseArgs({args:process.argv.slice(2),options:{remote:{type:"string"},home:{type:"string"},
    "claude-host":{type:"string"}, "claude-stdio":{type:"boolean"}}});
  if (values["claude-stdio"]) {
    const abort = new AbortController();
    for (const sig of ["SIGHUP","SIGTERM","SIGINT"] as const) process.once(sig,() => abort.abort());
    await configureClaude();
    const result = await claudeCode(await Bun.stdin.json(),abort.signal);
    console.log(JSON.stringify(result));
  } else if (values.remote) await remote(values.remote,claudeCode);
  else localRelay(values.home ?? join(homedir(),".unii"),
    values["claude-host"] ? macClaude(values["claude-host"]) : claudeCode);
}
