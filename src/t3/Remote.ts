// The VPS owns the conversation. The T3 machine owns its workspace,
// credentials, screen and local tools. ACP uses a private socket over SSH
// and a separate forward for Antigravity's per-call MCP URL.
import { createConnection } from "node:net";
import { spawn } from "node:child_process";
import { readLines } from "../shared/Lines.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { accountSocket } from "../memory/Note.ts";
import { Machine } from "../tools/Machine.ts";
import { Computer } from "../tools/Computer.ts";
import { HostTools } from "../tools/Mcp.ts";
import { availableNative, NativeHarness, nativeRoute } from "../native/NativeHarness.ts";
import { nativeCodex } from "../native/NativeCodex.ts";
import { nativeOpenCode } from "../native/NativeOpenCode.ts";
import { nativeAgy } from "../native/NativeAgy.ts";
import { nativeClaude } from "../native/NativeClaude.ts";
import { redact } from "../shared/Privacy.ts";
import type { Inbox, Say } from "../models/AskAI.ts";
import type { Agent } from "../models/Agent.ts";
import { KEYS } from "../shared/Config.ts";
import { voice } from "./Voice.ts";
import { remoteSocket, shareStartup, uniiSsh } from "./UniiSsh.ts";
import { isJobNotice } from "./RestedJobs.ts";
import { ClientTools } from "./ClientTools.ts";
import { emptyTotals, addTokens, type RecordUsage } from "../server/Usage.ts";
import { observed, probe } from "../server/Health.ts";
import { LABELS, macModel, Pick } from "../models/Pick.ts";
import { serveStdio, type Channel } from "./Continuity.ts";

const drivers = { codex:nativeCodex, antigravity:nativeAgy, "opencode-go":nativeOpenCode, "claude-api":nativeClaude };
type View = { native?: NativeHarness; cwd: string; host: HostTools; client?: ClientTools };
type ClaudeRunner = (ask: import("../models/AskAI.ts").Ask, signal: AbortSignal) => Promise<{text:string; usage:import("../server/Usage.ts").Totals}>;

// Hermes can run beside the account owner. The relay still owns model
// credentials and the permission channel, without an SSH hop to itself.
export function localRelay(home: string, claude?: ClaudeRunner, account = "local@unii.invalid") {
  const socket = accountSocket(home, account);
  serveStdio((receive, lost) => channel("", receive, lost, socket, () => {}, claude));
}

export async function remote(host: string, runner?: ClaudeRunner) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host)) throw Error("Use an SSH host alias.");
  let socket: string | undefined;
  try {
    socket = remoteSocket(host, fs.readFileSync(path.join(os.homedir(), ".config/uniichat/remote-home"), "utf8"));
  } catch { /* The regular SSH command discovers its own home. */ }
  let direct = true;
  serveStdio((receive, lost) => channel(host, receive, lost, direct ? socket : undefined,
    () => { direct = false; }, runner));
}

let claude: Promise<boolean> | undefined;
function prepareClaude(refresh = false) {
  if (refresh) claude = undefined;
  return claude ??= import("../models/LocalClaude.ts").then(m => m.configureClaude());
}

async function channel(host: string, receive: (frame: any) => void, lost: () => void, socket: string | undefined, fallback: () => void, runner?: ClaudeRunner): Promise<Channel> {
  const local = !host && !!socket;
  const { options, control, opening } = local ? {options:[],control:null,opening:null} : uniiSsh(host);
  const release = await shareStartup(opening);
  const dir = fs.mkdtempSync("/tmp/unii-ssh-");
  const unix = path.join(dir, "tools");
  const forward = unix + ":127.0.0.1:18792";
  const acp = path.join(dir, "acp");
  const forwards = ["-L", forward];
  const mux = (op: string) => control && Bun.spawnSync(
    ["/usr/bin/ssh", "-o", control, "-O", op, ...forwards, host],
    { stdin:"ignore", stdout:"ignore", stderr:"ignore", timeout:1500 }).exitCode === 0;
  let direct = local;
  if (socket && control && !release) {
    forwards.push("-L", acp + ":" + socket);
    direct = !!mux("forward");
    if (!direct) {
      mux("cancel");
      forwards.length = 2;
    }
  }
  // A full master may already have bound this launcher's socket before
  // OpenSSH falls back to a separate connection. Rebind it in our fresh,
  // private directory so reaching the channel limit doesn't cost a thread.
  // A cold connection uses the same socket relative to the login home.
  // OpenBSD nc closes the socket on stdin EOF and exits on host disconnect.
  const endpoint = accountSocket(".unii", "local@unii.invalid");
  const bridge = `if [ -x /usr/bin/nc.openbsd ] && [ -S "$HOME/${endpoint}" ]; then exec /usr/bin/nc.openbsd -UN "$HOME/${endpoint}"; fi; exec ~/.local/bin/uniichat-t3 --bridge`;
  const ssh = direct ? undefined : spawn("/usr/bin/ssh", [...options,"-o","ConnectTimeout=10","-o","ExitOnForwardFailure=yes",
    "-o", "StreamLocalBindUnlink=yes", "-L",forward,host,
    bridge], {stdio:["pipe","pipe","inherit"]});
  const pipe = direct ? createConnection(local ? socket! : acp) : undefined;
  const writer = pipe ?? ssh!.stdin;
  const reader = pipe ?? ssh!.stdout;
  let backgroundCommands = false;
  // Hermes brings its own runner, tools and approvals, so it never gets Native.
  const nativeVendors = !runner && process.platform === "darwin" && process.env.UNII_NATIVE !== "0" ? availableNative() : [];
  const pending = new Map<string|number,View>();
  const views = new Map<string, View>();
  const jobs = new Map<string,AbortController>();
  const steer = new Map<string, ReturnType<typeof Agent.ask>["send"]>();
  const permissions = new Map<string, {sessionId:string; input:unknown}>();
  const grants = new Map<string,string[]>();
  function send(msg:unknown) {
    if (writer.writable) writer.write(JSON.stringify(msg)+"\n");
  }
  function consume(session:string, args:unknown) {
    const list = grants.get(session) ?? [];
    const i = list.indexOf(JSON.stringify(args));
    if (i < 0) throw Error("Missing T3 approval for this action.");
    list.splice(i,1);
  }
  function input(msg: any) {
    if (msg.local) return;
    if (msg.method === "initialize") backgroundCommands = msg.params?.clientCapabilities?._meta?.uniiBackgroundCommands === true;
    if (msg.method === "session/new" || msg.method === "session/resume") {
      const {cwd,mcpServers=[]} = msg.params;
      const view = {cwd,host:new HostTools(mcpServers,cwd,async()=>true)};
      pending.set(msg.id,view);
      msg.params.mcpServers = mcpServers.map(({name}:{name:string}) => ({name}));
      msg.params._meta = {...msg.params._meta,uniiNativeV1:nativeVendors,uniiRemote:true,uniiClientTools:true,uniiMcpV2:true,uniiBackgroundCommands:backgroundCommands,
        uniiPiBuilder:process.platform==="darwin" && fs.existsSync("/opt/homebrew/bin/pi") &&
          fs.existsSync(path.join(os.homedir(),".config/uniichat/pi-builder/models.json")),uniiJobEvents:true,uniiMoveJobs:true,uniiStartTurn:true,uniiTurns:!runner,uniiHealth:true,uniiHome:os.homedir(),uniiMac:process.platform==="darwin"};
    } else if (msg.method==="session/close") {
      const id = msg.params.sessionId;
      views.get(id)?.native?.close();
      void views.get(id)?.client?.close();
      void views.get(id)?.host.close();
      views.delete(id);
      grants.delete(id);
    } else if (msg.method==="session/prompt") {
      views.get(msg.params.sessionId)?.client?.begin(msg.id);
      grants.set(msg.params.sessionId,[]);
    } else if (msg.method==="session/cancel") {
      views.get(msg.params.sessionId)?.client?.cancel();
      views.get(msg.params.sessionId)?.native?.close();
    } else if (!msg.method) {
      for (const view of views.values()) if (view.client?.reply(msg)) return;
      const p = permissions.get(msg.id);
      permissions.delete(msg.id);
      const out = msg.result?.outcome;
      if (p && out?.outcome==="selected" && out.optionId==="allow") {
        grants.get(p.sessionId)?.push(JSON.stringify(p.input));
      }
    }
    if (!writer.writable) throw Error("SSH channel closed.");
    send(msg);
  }
  const back = readLines(reader);
  if (release) back.once("line", release);
  async function execute(msg:any, signal:AbortSignal) {
    const {input,op,id,sessionId} = msg;
    const view = views.get(sessionId);
    if (!view) throw Error("Unknown T3 client.");
    switch(op) {
      case "health": {
        if (!Array.isArray(input.picks) || input.picks.length > LABELS.length || input.picks.some((p: Pick) =>
          !(macModel(p.vendor) || (input.native === true && p.vendor === "codex" && nativeVendors.includes("codex"))) || !Pick.model(p.vendor, p.model))) throw Error("Invalid health query.");
        if (!input.picks.some((p: Pick) => p.vendor === "claude-api")) return probe(input.picks, {}, input.refresh === true);
        await prepareClaude(input.refresh === true);
        const { Anthropic } = await import("../models/Anthropic.ts");
        return probe(input.picks, {proxy:Anthropic.wire.url, key:KEYS.anthropic}, input.refresh === true);
      }
      case "clientJob":
      case "clientMcp":
        if (!view.client) throw Error("No T3 permission channel for this session.");
        return view.client.run(op, input, signal);
      case "wake": {
        // A command the user approved has ended. Tell its own thread, and no
        // other, so this needs no approval of its own.
        const call = async (tool: string, args: object) => {
          const out = await view.host.call("mcp_call", {server:"t3-code", tool, arguments:args}, signal);
          if (out.fail) throw Error(tool + ": " + out.text.slice(0, 300));
          return JSON.parse(out.text);
        };
        const own = await call("orchestrator_capabilities", {});
        const able = typeof own.parentThreadId === "string" && own.features?.threadManagement === true;
        if (input.check === true) return able;
        if (!able || typeof input.key !== "string" || !isJobNotice(String(input.text))) throw Error("Can't start a turn in this thread.");
        const sent = await call("t3_thread_send", {threadId:own.parentThreadId, message:input.text, mode:"queue", clientRequestId:input.key});
        if (sent.threadId !== own.parentThreadId) throw Error("T3 did not accept the result.");
        return true;
      }
      case "job": {
        if (!["read","edit","write","shell"].includes(input.name)) throw Error("Unsupported operation");
        consume(sessionId,input.input);
        return Machine.run({...input,cwd:"."},view.cwd,signal);
      }
      case "mcp":
        consume(sessionId,input.args);
        return view.host.call(input.name,input.args,signal);
      case "audio": return voice(Buffer.from(input.data,"base64"),input.mimeType,signal);
      case "import": {
        const {dirs,words,since,done,count,compactor}=input;
        consume(sessionId,{paths:dirs,go:words.includes("go")});
        const {prepareHistory}=await import("../server/Commands.ts");
        const plan=await prepareHistory(dirs,words,since,done,count,compactor,signal);
        if (!plan.picked) return {text:plan.text};
        const {import_body}=await import("../server/Import.ts");
        let bytes=0;
        const chunks=[];
        for await(const chunk of import_body(plan.picked)){
          signal.throwIfAborted();
          bytes+=Buffer.byteLength(chunk);
          if(bytes>64*1024*1024) throw Error("Use the streaming web import for selections over 64 MiB.");
          chunks.push(chunk);
        }
        return {total:plan.total,chunks};
      }
      case "attachment": {
        consume(sessionId,{path:input.path});
        const data=await fs.promises.readFile(input.path,{signal});
        return input.kind==="voice" ? voice(data,"",signal) : data.toString("base64");
      }
      case "model": {
        if (input.nativeHarness) {
          const route = nativeRoute(input);
          if (!nativeVendors.includes(route) || !view.client) throw Error("Unavailable native harness on this relay.");
          const {signal:active, permit, display, finish} = view.client.nativeTurn(signal);
          const host = view.native ??= new NativeHarness(view.cwd, (url,body,stop) =>
            fetch(url,{unix:local ? undefined : unix, method:"POST", headers:{"content-type":"application/json"}, body, signal:stop,
              timeout:false, redirect:"error"} as RequestInit));
          const inbox: Inbox = {pending:[], notify:()=>{}};
          let forwarded = 0;
          steer.set(id, say => { forwarded++; inbox.pending.push(say); inbox.notify(); });
          try {
            if (route === "claude-api" && !await prepareClaude()) throw Error("Local Claude hub unavailable.");
            const result = await host.run(input, drivers[route], inbox, active, permit,
              event => {
                display(event);
                // A diff is for T3's row alone.
                if (event.$ !== "Delta") send({local:"modelEvent", id, event: "diffs" in event ? {...event, diffs:undefined} : event});
              });
            if (route === "opencode-go") observed(input, true, "");
            return {...result, consumed: forwarded - inbox.pending.length};
          } catch (error) {
            if (route === "opencode-go") observed(input, false, String(error));
            throw Error(redact(String(error)).replace(/http:\/\/127\.0\.0\.1:\d+\/[0-9a-f-]+\/main/g,"[Unii endpoint]").slice(0,1200));
          } finally { finish(); }
        }
        if (!macModel(input.vendor)) throw Error("Invalid model relay");
        // The relay can receive steering while a lazy module is loading.
        const early: Say[] = [];
        if (input.liveSteering) steer.set(id, say => early.push(say));
        if (input.vendor === "claude-api") {
          await prepareClaude();
          if (runner) {
            const result = await runner(input, signal);
            send({local:"modelEvent", id, event:{$:"Entry",kind:"unii",text:result.text}});
            return input.returnUsage ? {...result,consumed:0} : result.text;
          }
        }
        const { Agent } = await import("../models/Agent.ts");
        signal.throwIfAborted();
        const url = input.server && new URL(input.server);
        if (url && (url.origin !== "http://127.0.0.1:18792" || !/^\/[0-9a-f-]+\/[a-zA-Z0-9-]+$/.test(url.pathname))) throw Error("Invalid tool endpoint.");
        const proxy = url && !local ? Bun.serve({hostname:"127.0.0.1",port:0,idleTimeout:0,async fetch(req) {
          if (req.method !== "POST" || new URL(req.url).pathname !== url.pathname) return new Response(null,{status:405});
          return fetch(url,{unix,method:"POST",headers:{"content-type":"application/json"},body:await req.arrayBuffer(),signal:AbortSignal.any([signal,req.signal]),timeout:false} as RequestInit);
        }}) : null;
        try {
          const usage = emptyTotals();
          const call=Agent.ask({...input, meter: (row: RecordUsage) => addTokens(usage, row),
              server:proxy ? "http://127.0.0.1:"+proxy.port+url.pathname : local ? input.server : ""},
            event => send({local:"modelEvent",id,event}));
          let forwarded = early.length;
          for (const say of early) call.send(say);
          if (input.liveSteering)
            steer.set(id, say => { forwarded++; call.send(say); });
          signal.addEventListener("abort",call.stop,{once:true});
          const end = await call.done;
          signal.removeEventListener("abort",call.stop);
          if (!end.ok) throw Error(end.text);
          return input.returnUsage ? { text: end.text, usage, consumed: forwarded - end.left.length } : end.text;
        } finally { proxy?.stop(true); }
      }
      default: throw Error("Unknown client operation.");
    }
  }
  back.on("line",async line => {
    if (closed) return;
    let msg;
    try {
      msg = JSON.parse(line);
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) throw Error();
    } catch { disconnected(); return; }
    if (!msg.local) {
      if (!msg.method) for (const v of views.values()) v.client?.finish(msg.id);
      const view = pending.get(msg.id);
      if (view && !msg.method) {
        pending.delete(msg.id);
        if (msg.result?.sessionId) {
          const sessionId = msg.result.sessionId;
          view.client = new ClientTools(sessionId, view.cwd, view.host.servers,
            data => receive({ jsonrpc: "2.0", ...data }), backgroundCommands,
            (token, out) => send({local:"jobEvent",sessionId,token,out}));
          views.set(sessionId, view);
        }
      }
      if (msg.method==="session/request_permission") permissions.set(msg.id,{sessionId:msg.params.sessionId,input:msg.params.toolCall.rawInput});
      receive(msg);
      return;
    }
    if (msg.local==="turn") return receive(msg);
    if (msg.local==="nativeClose") return views.get(msg.sessionId)?.native?.close();
    if (msg.local==="modelSteer") return steer.get(msg.id)?.(msg.say);
    if (msg.local==="cancel") return jobs.get(msg.id)?.abort();
    if (msg.local==="stopJobs") return views.get(msg.sessionId)?.client?.cancel();
    if (msg.local==="moveJobs") return views.get(msg.sessionId)?.client?.moveJobs();
    const ctrl = new AbortController();
    jobs.set(msg.id,ctrl);
    try {
      if (msg.local==="desktop") {
        if (msg.input.action!=="permissions") consume(msg.sessionId,msg.input);
        const out = msg.input.action==="permissions" ? {text:(await Computer.hands("permissions",{})).text,fail:false} : await Computer.act(msg.input,ctrl.signal);
        send({local:"result",id:msg.id,out});
      } else if (msg.local==="operation") {
        const value=await execute(msg,ctrl.signal);
        send({local:"operationResult",id:msg.id,value});
      }
    } catch(e) {
      const error = String(e);
      send(msg.local==="desktop" ? {local:"result",id:msg.id,out:{fail:true,text:error}} : {local:"operationResult",id:msg.id,error});
    } finally { steer.delete(msg.id); jobs.delete(msg.id); }
  });
  let closed = false;
  const cleanup = () => {
    release?.();
    for (const ctrl of jobs.values()) ctrl.abort();
    for (const view of views.values()) {
      view.native?.close();
      void view.client?.close();
      void view.host.close();
    }
    // A persistent master outlives this channel. Close just this launcher's
    // forward before removing the private socket directory.
    mux("cancel");
    fs.rmSync(dir,{recursive:true,force:true});
  };
  // Report interrupted rows before Continuity discards this connection's events.
  const disconnected = () => {
    if (closed) return;
    closed = true;
    for (const view of views.values()) view.client?.cancel();
    lost();
  };
  if (pipe) {
    // A server can reject StreamLocal forwarding after the master binds.
    // Retry through the standard channel via Continuity, never replay work.
    let confirmed = false;
    back.once("line", () => { confirmed = true; });
    pipe.once("close", () => {
      if (!confirmed) fallback();
      cleanup();
      disconnected();
    });
  } else {
    ssh!.stdout.on("error", disconnected);
    ssh!.once("error", disconnected);
    ssh!.once("close", () => { cleanup(); disconnected(); });
  }
  writer.on("error", disconnected);
  back.once("close", disconnected);
  return { send: input, close: () => {
    closed = true;
    for (const ctrl of jobs.values()) ctrl.abort();
    for (const view of views.values()) view.client?.cancel();
    if (pipe) pipe.destroy();
    else {
      ssh!.stdin.end();
      if (ssh!.exitCode === null) ssh!.kill();
    }
  } };

}
