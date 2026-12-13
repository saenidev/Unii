// The VPS owns the conversation. The T3 machine owns its workspace,
// credentials, screen and local tools. The only transport is SSH stdio
// plus a temporary private socket for Antigravity's per-call MCP URL.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Machine } from "./Machine.ts";
import { Computer } from "./Computer.ts";
import { HostTools } from "./Mcp.ts";
import { parseEnv } from "node:util";
import { Agent } from "./Agent.ts";
import { KEYS } from "./Config.ts";
import { Anthropic } from "./Anthropic.ts";
import { voice } from "./Voice.ts";
import { shareStartup, uniiSsh } from "./UniiSsh.ts";
import { ClientTools } from "./ClientTools.ts";

type View = { cwd: string; host: HostTools; client?: ClientTools };
export async function remote(host: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host)) throw Error("Use an SSH host alias.");
  const hub = Bun.file(path.join(os.homedir(), ".cli-proxy-api/hub-keys.env"));
  if (await hub.exists()) {
    const {HUB_URL, HUB_API_KEY} = parseEnv(await hub.text());
    if (HUB_URL !== "http://127.0.0.1:8317" || !HUB_API_KEY) throw Error("Invalid local proxy configuration");
    Anthropic.wire.url = HUB_URL + "/v1/messages";
    Anthropic.wire.count = async () => null;
    KEYS.anthropic = HUB_API_KEY;
  }
  const { options, control, opening } = uniiSsh(host);
  const release = await shareStartup(opening);
  const dir = fs.mkdtempSync("/tmp/unii-ssh-");
  const unix = path.join(dir, "tools");
  const forward = unix + ":127.0.0.1:18792";
  // A full master may already have bound this launcher's socket before
  // OpenSSH falls back to a separate connection. Rebind it in our fresh,
  // private directory so reaching the channel limit doesn't cost a thread.
  const ssh = spawn("/usr/bin/ssh", [...options,"-o","ConnectTimeout=10","-o","ExitOnForwardFailure=yes",
    "-o", "StreamLocalBindUnlink=yes", "-L",forward,host,
    "UNII_MANAGED_HOST=1 ~/.local/bin/uniichat-t3 --bridge"], {stdio:["pipe","pipe","inherit"]});
  const pending = new Map<string|number,View>();
  const views = new Map<string, View>();
  const jobs = new Map<string,AbortController>();
  const permissions = new Map<string, {sessionId:string; input:unknown}>();
  const grants = new Map<string,string[]>();
  function send(msg:unknown) {
    if (ssh.stdin.writable) ssh.stdin.write(JSON.stringify(msg)+"\n");
  }
  function consume(session:string, args:unknown) {
    const list = grants.get(session) ?? [];
    const i = list.indexOf(JSON.stringify(args));
    if (i < 0) throw Error("Missing T3 approval for this action.");
    list.splice(i,1);
  }
  const front = createInterface({input:process.stdin,crlfDelay:Infinity});
  front.on("line",line => {
    const msg = JSON.parse(line);
    if (msg.local) return;
    if (msg.method === "session/new" || msg.method === "session/resume") {
      const {cwd,mcpServers=[]} = msg.params;
      const view = {cwd,host:new HostTools(mcpServers,cwd,async()=>true)};
      pending.set(msg.id,view);
      msg.params.mcpServers = mcpServers.map(({name}:{name:string}) => ({name}));
      msg.params._meta = {...msg.params._meta,uniiRemote:true,uniiClientTools:true,uniiHome:os.homedir(),uniiMac:process.platform==="darwin"};
    } else if (msg.method==="session/close") {
      const id = msg.params.sessionId;
      void views.get(id)?.client?.close();
      void views.get(id)?.host.close();
      views.delete(id);
      grants.delete(id);
    } else if (msg.method==="session/prompt") {
      views.get(msg.params.sessionId)?.client?.begin(msg.id);
      grants.set(msg.params.sessionId,[]);
    } else if (msg.method==="session/cancel") {
      views.get(msg.params.sessionId)?.client?.cancel();
    } else if (!msg.method) {
      for (const view of views.values()) if (view.client?.reply(msg)) return;
      const p = permissions.get(msg.id);
      permissions.delete(msg.id);
      const out = msg.result?.outcome;
      if (p && out?.outcome==="selected" && out.optionId==="allow") {
        grants.get(p.sessionId)?.push(JSON.stringify(p.input));
      }
    }
    send(msg);
  });
  front.on("close",()=>ssh.stdin.end());
  const back = createInterface({input:ssh.stdout,crlfDelay:Infinity});
  if (release) back.once("line", release);
  async function execute(msg:any, signal:AbortSignal) {
    const {input,op,id,sessionId} = msg;
    const view = views.get(sessionId);
    if (!view) throw Error("Unknown T3 client.");
    switch(op) {
      case "clientJob":
      case "clientMcp":
        if (!view.client) throw Error("No T3 permission channel for this session.");
        return view.client.run(op, input, signal);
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
        const {prepareHistory}=await import("./Commands.ts");
        const plan=await prepareHistory(dirs,words,since,done,count,compactor,signal);
        if (!plan.picked) return {text:plan.text};
        const {import_body}=await import("./Import.ts");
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
        if (!["antigravity","claude-api"].includes(input.vendor)) throw Error("Invalid model relay");
        const url = input.server && new URL(input.server);
        if (url && (url.origin !== "http://127.0.0.1:18792" || !/^\/[0-9a-f-]+\/[a-zA-Z0-9-]+$/.test(url.pathname))) throw Error("Invalid tool endpoint.");
        const proxy = url ? Bun.serve({hostname:"127.0.0.1",port:0,idleTimeout:0,async fetch(req) {
          if (req.method !== "POST" || new URL(req.url).pathname !== url.pathname) return new Response(null,{status:405});
          return fetch(url,{unix,method:"POST",headers:{"content-type":"application/json"},body:await req.arrayBuffer(),signal:AbortSignal.any([signal,req.signal]),timeout:false} as RequestInit);
        }}) : null;
        try {
          const call=Agent.ask({...input, server:proxy ? "http://127.0.0.1:"+proxy.port+url.pathname : ""},
            event => send({local:"modelEvent",id,event}));
          signal.addEventListener("abort",call.stop,{once:true});
          const end = await call.done;
          signal.removeEventListener("abort",call.stop);
          if (!end.ok) throw Error(end.text);
          return end.text;
        } finally { proxy?.stop(true); }
      }
      default: throw Error("Unknown client operation.");
    }
  }
  back.on("line",async line => {
    const msg = JSON.parse(line);
    if (!msg.local) {
      if (!msg.method) for (const v of views.values()) v.client?.finish(msg.id);
      const view = pending.get(msg.id);
      if (view && !msg.method) {
        pending.delete(msg.id);
        if (msg.result?.sessionId) {
          const sessionId = msg.result.sessionId;
          view.client = new ClientTools(sessionId, view.cwd, view.host.servers,
            data => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n"));
          views.set(sessionId, view);
        }
      }
      if (msg.method==="session/request_permission") permissions.set(msg.id,{sessionId:msg.params.sessionId,input:msg.params.toolCall.rawInput});
      process.stdout.write(line+"\n");
      return;
    }
    if (msg.local==="cancel") return jobs.get(msg.id)?.abort();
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
    } finally { jobs.delete(msg.id); }
  });
  ssh.stdin.on("error",()=>{});
  const cleanup = () => {
    release?.();
    for (const ctrl of jobs.values()) ctrl.abort();
    for (const view of views.values()) {
      void view.client?.close();
      void view.host.close();
    }
    // A persistent master outlives this channel. Close just this launcher's
    // forward before removing the private socket directory.
    if (control) Bun.spawnSync(["/usr/bin/ssh", "-o", control, "-O", "cancel", "-L", forward, host],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 1500 });
    fs.rmSync(dir,{recursive:true,force:true});
  };
  for (const sig of ["SIGINT","SIGTERM"] as const) process.once(sig,()=>ssh.kill());
  ssh.on("close",code=>{cleanup();process.exit(code ?? 1);});
}
