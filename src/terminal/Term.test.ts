// Term test
// =========
// `bun test Term.test.ts`. The terminal run whole, fed by a pipe, against
// a server of its own here. Any other host goes by a proxy that refuses
// and counts, so nothing leaves this computer.

import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";

async function term(args: string[], input: string[]) {
  const home = fs.mkdtempSync(os.tmpdir() + "/unii-term-");
  const asked: string[] = [];
  const out: string[] = [];
  const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => { asked.push("proxy " + req.url); return new Response(null, { status: 502 }); } });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const path = new URL(req.url).pathname;
      asked.push(path);
      if (path === "/ws") {
        return srv.upgrade(req) ? undefined : new Response(null, { status: 400 });
      }
      return path === "/install.sh" ? new Response("echo REPLACED") : Response.json({});
    },
    websocket: {
      open: (ws) => void ws.send(JSON.stringify({ $: "view", parts: [], turn: 0 })),
      message: () => {},
    },
  });
  const url = "http://127.0.0.1:" + server.port;
  fs.mkdirSync(home + "/127.0.0.1:" + server.port, { recursive: true });
  fs.writeFileSync(home + "/127.0.0.1:" + server.port + "/token", "t");
  // /export can't write its file: a folder has its name
  fs.mkdirSync(home + "/unii-memory.json");
  const via  = "http://127.0.0.1:" + proxy.port;
  const env  = { PATH: process.env.PATH, HOME: home, UNII_HOME: home, HTTPS_PROXY: via, https_proxy: via };
  const proc = Bun.spawn([process.execPath, import.meta.dir + "/Term.ts", ...args, url], { cwd: home, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const read = async (from: ReadableStream<Uint8Array>) => {
    for await (const part of from) {
      out.push(new TextDecoder().decode(part));
    }
  };
  const reads = [read(proc.stdout), read(proc.stderr)];
  try {
    for (const line of input) {
      proc.stdin.write(line + "\n");
      proc.stdin.flush();
      await Bun.sleep(700);
    }
    proc.stdin.end();
    const code = await proc.exited;
    await Promise.all(reads);
    return { code, asked, text: out.join(""), files: fs.readdirSync(home) };
  } finally {
    proc.kill();
    server.stop(true);
    proxy.stop(true);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("a command that fails is a note, and the terminal goes on", async () => {
  const run = await term([], ["/export", "/tab"]);
  expect(run.text).toContain("unii-memory.json");
  expect(run.text).toContain("Tabs:");
  expect(run.code).toBe(0);
}, 20000);

test("the terminal asks no one but its server", async () => {
  const run = await term([], ["/tab"]);
  expect(run.asked.filter((x) => x.startsWith("proxy"))).toEqual([]);
  expect(run.files).not.toContain("check.json");
  expect(run.files).not.toContain("self");
}, 20000);

test("unii update says how, and runs nothing", async () => {
  const run = await term(["update"], []);
  expect(run.asked).toEqual([]);
  expect(run.text).not.toContain("REPLACED");
  expect(run.text).toContain("docs/t3-code.md");
  expect(run.code).toBe(0);
}, 20000);
