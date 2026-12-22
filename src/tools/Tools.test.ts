// Tools test
// ==========
// `bun test Tools.test.ts`. A chat moves twice (A to B to C) while an
// agent's call still runs in A, its MCP requests sent to A's tools. B,
// once its relay is done, ends; A's requests must then reach C, not B:
// C taking the call tells A where the chat is (Main.far, Tools.went).

import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";

process.env.UNII_DIR = fs.mkdtempSync(os.tmpdir() + "/unii-tools-");

const { Tools } = await import("./Tools.ts");

test("a call's MCP requests follow its chat past a process that ended", async () => {
  const tools = Tools.serve({} as any, {} as any);
  const ask = () => fetch(Tools.at(tools, "main"), { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  // B: took the chat, then gave it on and ended
  const b = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("b") });
  const at_b = "http://127.0.0.1:" + b.port + "/";
  Tools.give(tools, at_b, () => "");
  expect(await (await ask()).text()).toBe("b");
  b.stop(true);
  // C: has the chat now; without Tools.went, A would still pass to B:
  // "Unable to connect", as every deploy's second handoff did
  const c = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new Response("c " + new URL(req.url).pathname) });
  Tools.went(tools.key, "http://127.0.0.1:" + c.port + "/");
  expect(await (await ask()).text()).toBe("c /" + tools.key + "/main");
  c.stop(true);
});

// a chat's tools with a device whose terminal answers each job by `job`
function device(job: (tools: any, id: string) => void) {
  const tools: any = Tools.serve({} as any, {} as any);
  const send = (msg: any) => { if (msg.$ === "job") job(tools, msg.id); };
  Tools.attach(tools, "t", "mac", "me", { send, live: () => true, computer: false, work: "~" });
  return tools;
}

const shell = (tools: any, key: string = tools.key) => fetch(Tools.base() + key + "/main", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "shell", arguments: { device: "mac", command: "x" } } }) });

// a move answers what waits here, of the chat's key and of a Codex
// call's own (Tools.bindCodex); one coming by that key later goes too
test("requests in flight as the chat moves go on where it went", async () => {
  const begun = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let n = 0;
  const tools = device(() => begun[n++]?.resolve());
  const free = Tools.bindCodex(tools, "codex-key");
  const seen: string[] = [];
  const b = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => {
    seen.push(req.headers.get("x-unii-job") ?? "");
    return new Response("b " + new URL(req.url).pathname);
  } });
  try {
    const waiting = [shell(tools), shell(tools, "codex-key")];
    await Promise.all(begun.map((p) => p.promise));
    const jobs = [...tools.devices.get("mac").jobs.keys()];
    Tools.give(tools, "http://127.0.0.1:" + b.port + "/", () => "");
    const texts = await Promise.all(waiting.map(async (res) => (await res).text()));
    expect(texts).toEqual(["b /" + tools.key + "/main", "b /codex-key/main"]);
    expect(seen.sort()).toEqual(jobs.sort());
    expect(await (await shell(tools, "codex-key")).text()).toBe("b /codex-key/main");
  } finally {
    free();
    b.stop(true);
  }
});

test("a tool's result is let go once answered", async () => {
  let n = 0;
  const data = () => Buffer.alloc(4e6, 65 + n).toString("latin1") + n++;
  const tools = device((t, id) => setTimeout(() => Tools.done(t, "mac", id, { text: "ok", fail: false, imgs: [{ type: "image/jpeg", data: data() }] }), 0));
  const held = async () => {
    await Bun.sleep(20);
    Bun.gc(true);
    return process.memoryUsage().heapUsed / 1e6;
  };
  await (await shell(tools)).arrayBuffer();
  const before = await held();
  for (let k = 0; k < 30; k++) {
    await (await shell(tools)).arrayBuffer();
  }
  expect(n).toBe(31);
  expect(await held() - before).toBeLessThan(40);
  Tools.close(tools);
});

test("a request already dropped starts no job", async () => {
  let started = 0;
  const tools = device(() => started++);
  const out = await Promise.race([
    Tools.job(tools, "mac", { name: "shell", input: {}, cwd: "main" }, AbortSignal.abort(), "z"),
    Bun.sleep(200).then(() => "still waiting"),
  ]);
  expect(out).toEqual({ text: "Stopped.", fail: true });
  expect(started).toBe(0);
  // one that runs here already (its chat moved) ends
  const run = Tools.job(tools, "mac", { name: "shell", input: {}, cwd: "main" }, new AbortController().signal, "y");
  await Tools.job(tools, "mac", { name: "shell", input: {}, cwd: "main" }, AbortSignal.abort(), "y");
  expect(await run).toEqual({ text: "Stopped.", fail: true });
  Tools.close(tools);
});

test("two tells at once start an idle agent once, and both reach it", async () => {
  const pushed: string[] = [];
  const sent: string[] = [];
  const tools: any = Tools.serve({} as any, { push: (_: any, __: any, text: string) => pushed.push(text) } as any);
  tools.turn = { session: "s", blocks: () => [] };
  tools.agents.set("Ant", { name: "Ant", role: { $: "sub", effort: null }, call: null, live: [], calls: {}, stop: false, view: [], replies: [] });
  const was = Tools.run;
  let runs = 0;
  (Tools as any).run = async (_: any, agent: any) => {
    runs++;
    agent.call = { send: (msg: any) => sent.push(msg.text), stop() {} };
  };
  try {
    const said = await Promise.all([Tools.tell(tools, "Ant", "one"), Tools.tell(tools, "Ant", "two")]);
    expect(runs).toBe(1);
    expect(pushed).toEqual(["one", "two"]);
    expect(sent).toEqual(["two"]);
    expect(said[1]).toContain("between its tool calls");
  } finally {
    (Tools as any).run = was;
    Tools.close(tools);
  }
});
