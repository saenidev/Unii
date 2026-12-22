// Read-only end-to-end comparison of two stdio binaries. Every invocation
// gets the same disposable home. No live account, model or login is needed.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import { join, resolve } from "node:path";

const [previous, candidate, size = "10000"] = process.argv.slice(2);
const count = Number(size);
if (!previous || !candidate || !Number.isSafeInteger(count) || count < 256 || count > 200000)
  throw Error("bun scripts/bench-memory.ts <previous-binary> <candidate-binary> [rows 256..200000]");

const home = fs.mkdtempSync(join(os.tmpdir(), "unii-mcp-bench-"));
process.env.UNII_DIR = home;
const { Memory } = await import("../src/memory/Memory.ts");
const { Disk } = await import("../src/shared/Disk.ts");
const account = "bench@unii.invalid";

async function fixture() {
  const db = new Database(join(home, "cloud.db"), { create: true });
  db.exec("create table users(id integer primary key, email text)");
  db.run("insert into users values (1, ?)", [account]);
  db.close();
  const mem = Memory.load(join(home, "users", "1"), () => { throw Error("No model"); });
  Memory.stop(mem);
  for (let base = 0; base < count; base += 512) {
    const rows = Array.from({ length: Math.min(512, count - base) }, (_, j) => {
      const i = base + j;
      const kind = ["note", "user", "unii", "echo", "tool", "user", "note"][i % 7];
      const body = i % 47 === 0 ? "café 한글 café project" : i % 3 ? "Project memory" : "recent news";
      return { i, kind, date: "2026-01-05", text: body + " " + i + " " + "example marked text ".repeat(i % 25),
        imported: i % 13 === 0, thread: "workspace-" + i % 6 };
    });
    Memory.log(mem, "main", rows);
    Memory.log(mem, "tree", rows.flatMap(r => {
      const parts = [];
      for (let n = 1, l = 0; (r.i + 1) % n === 0; n *= 2, l++)
        parts.push({ i: (r.i + 1) / n - 1, l, text: "summary " + r.i + " " + l });
      return parts;
    }));
  }
  await Disk.synced();
}

const calls: [string, Record<string, unknown>, string?][] = [
  ["status", {}], ["wake", { budget: 80 }], ["zoom", { id: count - 1 }],
  ["find", { words: "project memory" }], ["brief", { topic: "cafe 한글" }],
  ["find", { words: "uncommon memory marker" }, "find (full scan)"],
  ["search", { query: "absent-token" }], ["recall", { pattern: "^absent-[a-z]+$" }],
];
async function measure(binary: string) {
  const client = new Client({ name: "memory-benchmark", version: "1" });
  const transport = new StdioClientTransport({ command: resolve(binary), args: ["--home", home, "--account", account] });
  const times: Record<string, number[]> = {};
  const output = new Bun.CryptoHasher("sha256");
  const record = (name: string, start: number) => (times[name] ??= []).push(performance.now() - start);
  try {
    const start = performance.now();
    await client.connect(transport);
    const tools = await client.listTools();
    record("ready", start);
    output.update(JSON.stringify(tools));
    for (let i = 0; i < 11; i++) {
      for (const [name, args, label = name] of calls) {
        const begin = performance.now();
        const result = await client.callTool({ name: "uniichat_" + name, arguments: args });
        record(i ? label : "first " + label, begin);
        assert(!result.isError, name + " failed");
        output.update(JSON.stringify(result));
      }
    }
    return { times, hash: output.digest("hex") };
  } finally { await client.close(); }
}

try {
  await fixture();
  const a = await measure(previous), b = await measure(candidate);
  assert.equal(a.hash, b.hash, "Tool metadata or results differ");
  const median = (xs: number[]) => xs.slice().sort((x, y) => x - y)[Math.floor(xs.length / 2)].toFixed(2);
  console.log(count, "synthetic entries, matching responses, times in ms");
  console.table(Object.keys(a.times).map(tool => ({
    tool, n: a.times[tool].length, previous: median(a.times[tool]), candidate: median(b.times[tool]),
  })));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
// The Linux group-commit helper otherwise keeps a pipe open.
process.exit(process.exitCode ?? 0);
