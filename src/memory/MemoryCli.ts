// Keep the per-client stdio shim and one-shot Hermes startup off the SDK
// dependency path. The server and relay load the full SDK on demand.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { serveMemory } from "./MemoryMcp.ts";

export async function run(serve?: typeof serveMemory) {
  const { values, positionals } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: {
    home: { type: "string" }, account: { type: "string" }, write: { type: "boolean" },
    remote: { type: "string" }, relay: { type: "boolean" }, web: { type: "boolean" },
  } });
  const writable = !!values.write;
  if (values.web && (writable || positionals.length || values.remote !== undefined || values.relay))
    throw Error("--web is read-only and serves this machine's account. Use it with --home and --account only.");
  if (values.remote !== undefined || values.relay) {
    if (!values.remote || positionals.length || values.home !== undefined || values.account !== undefined)
      throw Error("Use --remote <SSH alias> [--write] for the default remote MCP account.");
    const { remoteMemory } = await import("./MemoryRemote.ts");
    return remoteMemory(values.remote, writable, !!values.relay);
  }

  const home = resolve(values.home ?? join(homedir(), ".unii"));
  const account = values.account ?? "local@unii.invalid";
  const [cmd] = positionals;
  if (cmd === "wake" || cmd === "status") {
    const { readAccount } = await import("./MemoryReader.ts");
    try {
      const value = readAccount(home, account, v => cmd === "wake" ? v.wake(36) : v.status(writable));
      console.log(JSON.stringify(value));
    } catch {
      console.log(JSON.stringify({ error: "Account or memory block unavailable. Refresh with uniichat_wake." }));
      process.exitCode = 1;
    }
    return;
  }
  if (values.web) return void (await import("./MemoryWeb.ts")).serveWeb(home, account);
  const start = serve ?? (await import("./MemoryMcp.ts")).serveMemory;
  return start(home, account, writable, positionals);
}

if (import.meta.main) await run();
