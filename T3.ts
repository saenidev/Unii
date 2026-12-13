// One account owner per data directory. Each T3 provider process relays
// ACP over a private local socket. Web, terminal and T3 use the same Chat.
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { createInterface } from "node:readline";
import { accountSocket } from "./Note.ts";

process.umask(0o077);
const { values } = parseArgs({ args: process.argv.slice(2), options: {
  remote: { type: "string" }, bridge: { type: "boolean" }, home: { type: "string" }, port: { type: "string" }, account: { type: "string" },
  host: { type: "boolean" }, start: { type: "boolean" }, stop: { type: "boolean" },
  login: { type: "boolean" }, acp: { type: "boolean" }, status: { type: "boolean" },
} });
const home = path.resolve(values.home ?? path.join(os.homedir(), ".unii"));
const port = Number(values.port ?? 8788);
const account = (values.account ?? "local@unii.invalid").trim().toLowerCase();
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account)) throw Error("Invalid account address");
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw Error("Invalid port");
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
const scope = Bun.hash(home).toString(16);
const label = "dev.uniichat.t3." + scope;
const socket = accountSocket(home, account);
const site = process.env.UNII_SITE || "http://localhost:" + port;
const output = path.join(home, "t3.log");
const errors = path.join(home, "t3.err");
const args = ["--host", "--home", home, "--port", String(port), "--account", account];
const self = process.execPath;
const launch = Bun.main.startsWith("/$bunfs/") ? [self] : [self, "--no-env-file", import.meta.path];
const mac = process.platform === "darwin";

function connect(): Promise<net.Socket | null> {
  return new Promise(resolve => {
    const s = net.createConnection(socket);
    s.once("error", () => resolve(null));
    s.once("connect", () => resolve(s));
  });
}

async function runHost() {
  if (process.env.UNII_ALLOWED_ACCOUNT && process.env.UNII_ALLOWED_ACCOUNT !== account) {
    throw Error("Refusing to run with mismatched web and ACP accounts.");
  }
  if (await connect()) throw Error("An account host is already running");
  process.env.PATH = [path.join(os.homedir(), ".local/share/uniichat/runtime/node_modules/.bin"), "/opt/homebrew/bin", path.join(os.homedir(), ".local/bin"), "/usr/local/bin", process.env.PATH].join(":");
  Object.assign(process.env, {
    UNII_DIR: home, UNII_SITE: site, UNII_NO_TELEMETRY: "1", UNII_LOCAL_VOICE: process.env.UNII_LOCAL_VOICE ?? (mac ? "1" : "0"), UNII_COMPUTER_HOME: home,
    UNII_VENDORS: process.env.UNII_VENDORS ?? "codex,claude-api,antigravity",
    UNII_MODELS: process.env.UNII_MODELS ?? "gpt-6.3-astra,gpt-6.2-sol,opus-5.5,fable-5.2,gemini-4-neon,agy-opus-5.5",
    UNII_PICK: process.env.UNII_PICK ?? "codex:gpt-6.3-astra:medium:slow",
    UNII_COMPACTOR: process.env.UNII_COMPACTOR ?? "claude-api:opus-5.5:low:slow",
  });
  // The registered provider never forwards ambient service credentials.
  for (const key of ["OPENAI_API_KEY","ANTHROPIC_API_KEY","APNS_KEY","RESEND_API_KEY","UNII_AFTER","UNII_WORKER"]) delete process.env[key];
  const { serve } = await import("./Server.ts");
  const { Anthropic } = await import("./Anthropic.ts");
  const { KEYS } = await import("./Config.ts");
  const { Provider } = await import("./Acp.ts");
  const hub = Bun.file(path.join(os.homedir(), ".cli-proxy-api/hub-keys.env"));
  if (await hub.exists()) {
    const { HUB_URL, HUB_API_KEY } = parseEnv(await hub.text());
    if (HUB_URL !== "http://127.0.0.1:8317" || !HUB_API_KEY) throw Error("Check the Claude proxy configuration.");
    Anthropic.wire.url = HUB_URL + "/v1/messages";
    Anthropic.wire.count = async () => null;
    KEYS.anthropic = HUB_API_KEY;
  } else {
    throw Error("No Claude proxy found. Set up the local Claude hub before starting the T3 profile.");
  }
  await serve(port, null);
  const server = net.createServer(stream => {
    const api = new Provider(msg => {
      if (stream.writable) stream.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
    }, account);
    stream.on("error", () => stream.destroy());
    stream.once("close", () => void api.close());
    const input = createInterface({ input: stream, crlfDelay: Infinity });
    input.on("line", line => {
      try { void api.receive(JSON.parse(line)); }
      catch { api.send({ id: null, error: { code: -32700, message: "Invalid JSON" } }); }
    });
  });
  if (fs.existsSync(socket) && fs.lstatSync(socket).isSocket()) fs.unlinkSync(socket);
  server.listen(socket, () => fs.chmodSync(socket, 0o600));
}

async function ensure() {
  const active = await connect();
  if (active) return active;
  if (process.env.UNII_MANAGED_HOST === "1") {
    throw Error("The managed UniiChat host is offline. Check the user service.");
  }
  if (mac) {
    const job = Bun.spawnSync(["/bin/launchctl", "list", label]);
    if (job.exitCode !== 0) {
      for (const log of [output, errors]) fs.closeSync(fs.openSync(log, "a", 0o600));
      Bun.spawnSync(["/bin/launchctl", "submit", "-l", label, "-o", output, "-e", errors, "--", ...launch, ...args]);
    }
  } else {
    const child = Bun.spawn([...launch, ...args], { stdin: "ignore", stdout: Bun.file(output), stderr: Bun.file(errors), detached: true });
    child.unref();
  }
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100);
    const conn = await connect();
    if (conn) return conn;
  }
  throw Error("Could not start the UniiChat account host. Check " + errors);
}

if (values.remote) {
  process.env.PATH = ["/opt/homebrew/bin",path.join(os.homedir(),".local/bin"),process.env.PATH].join(":");
  const { remote } = await import("./Remote.ts");
  await remote(values.remote);
} else if (values.bridge) {
  const conn = await connect();
  if (!conn) throw Error("Managed UniiChat account unavailable.");
  conn.on("close", () => process.exit(0));
  conn.pipe(process.stdout, { end: false });
  process.stdin.pipe(conn);
} else if (values.host) {
  await runHost();
} else if (values.stop) {
  if (!mac) throw Error("Stop the foreground --host process.");
  const job = Bun.spawnSync(["/bin/launchctl", "remove", label]);
  if (job.exitCode !== 0 && await connect()) throw Error("Could not stop the host.");
} else if (values.status) {
  const s = await connect();
  console.log(s ? "Running at " + site : "Stopped");
  s?.end();
} else if (values.start || values.login) {
  (await ensure()).end();
  console.log("UniiChat is running at " + site);
  if (values.login) {
    const before = fs.statSync(output).size;
    const result = await fetch("http://127.0.0.1:" + port + "/api/login", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ who: account }),
    });
    if (!result.ok) throw Error((await result.json()).error);
    const log = await Bun.file(output).slice(before).text();
    const line = log.split("\n").find(l => l.startsWith("sign-in link for " + account + ": "));
    if (!line) throw Error("See the host's private terminal output for the sign-in link.");
    console.log(line);
  }
} else {
  const conn = await ensure();
  process.env.UNII_COMPUTER_HOME = home;
  const jobs = new Map<string, AbortController>();
  conn.on("close", () => process.exit(0));
  const responses = createInterface({ input: conn, crlfDelay: Infinity });
  responses.on("line", async line => {
    const msg = JSON.parse(line);
    if (msg.local === "cancel") return jobs.get(msg.id)?.abort();
    if (msg.local !== "desktop") {
      process.stdout.write(line + "\n");
      return;
    }
    const ctrl = new AbortController();
    jobs.set(msg.id, ctrl);
    let out;
    try {
      const { Computer } = await import("./Computer.ts");
      out = msg.input.action === "permissions" ?
        { text: (await Computer.hands("permissions", {})).text, fail: false } :
        await Computer.act(msg.input, ctrl.signal);
    } catch (e) {
      out = { text: String(e), fail: true };
    } finally { jobs.delete(msg.id); }
    if (conn.writable) conn.write(JSON.stringify({ local: "result", id: msg.id, out }) + "\n");
  });
  process.stdin.pipe(conn);
}
