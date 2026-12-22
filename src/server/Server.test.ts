// Server test
// ===========
// `bun test Server.test.ts`. `./Server.ts <port>` alone serves the site
// (its prices only if it bills); with workers set, it is their
// supervisor, which only routes (a proxy in front sends each request to
// the worker it names).

import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";

// `./Server.ts <port>` on a fresh dir, with `env`: its answer to `path`,
// read whole, once it answers
async function server_get(port: number, env: Record<string, string>, path: string): Promise<Response> {
  const dir = fs.mkdtempSync(os.tmpdir() + "/unii-server-");
  const site = "http://127.0.0.1:" + port;
  const proc = Bun.spawn([process.execPath, import.meta.dir + "/Server.ts", String(port)], {
    env    : { ...process.env, UNII_DIR: dir, UNII_SITE: site, ...env },
    stdout : "ignore",
    stderr : "inherit",
  });
  try {
    for (let k = 0; k < 100; k++) {
      const res = await fetch(site + path).catch(() => null);
      if (res !== null) {
        return new Response(await res.text(), res);
      }
      await Bun.sleep(50);
    }
    throw new Error("no answer on " + site);
  } finally {
    proc.kill();
    await proc.exited;
  }
}

test("the Unii page uses this host for its sharing preview", async () => {
  const res = await server_get(9461, {}, "/");
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).toContain("<title>Unii</title>");
  expect(html).toContain('<meta property="og:image" content="http://127.0.0.1:9461/og.png">');
  expect(html).toContain("<span>Unii</span>");
});

test("with workers, Server.ts routes to them", async () => {
  const res = await server_get(9471, { UNII_WORKERS: "2" }, "/");
  expect(res.headers.get("x-unii-worker")).toMatch(/^127\.0\.0\.1:947[23]$/);
  expect(await res.text()).toBe("");
});

// a server says whether it bills (Billing.ts): this one doesn't, so it
// serves no prices or terms
test("a free server bills nothing: it says so, and shows no prices or terms", async () => {
  expect(await (await server_get(9481, {}, "/api/hello")).json()).toMatchObject({ bills: false, github: false });
  expect((await server_get(9482, {}, "/pricing")).status).toBe(404);
  expect((await server_get(9483, {}, "/terms.html")).status).toBe(404);
});

// a /model while the turn's call runs picks the next call's: the wait
// names the model the running one asked. Its own process, as config is
// read once a process (another test file's dir is not this one's)
const TURN = `
const { Chat } = await import(${JSON.stringify(import.meta.dir + "/Server.ts")});
const { AskAI } = await import(${JSON.stringify(import.meta.dir + "/../models/AskAI.ts")});
const { Cloud } = await import(${JSON.stringify(import.meta.dir + "/Cloud.ts")});
Chat.cloud = Cloud.open(() => {}, () => {}, async () => null);
const chat = Chat.open({ id: "u1", name: "a@b.c" });
AskAI.ask = (ask, on) => AskAI.tie(on, ask.bill, () => {}, () => {})[0];
Chat.take(chat, Chat.push(chat, null, "user", "hi"));
await Bun.sleep(10);
const model = chat.pick.model;
const waited = Chat.waits(chat);
const to = { ...chat.pick, model: model === "opus-5.6" ? "haiku-5.5" : "opus-5.6" };
const acted = await Chat.act(chat, "pick", { $: "pick", to }, "");
console.log(JSON.stringify({ model, waited, acted, picked: chat.pick.model, to: to.model, after: Chat.waits(chat) }));
process.exit(0);
`;

test("a turn's wait names the model it runs on, not one picked since", async () => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/unii-server-");
  fs.writeFileSync(dir + "/turn.ts", TURN);
  const proc = Bun.spawn([process.execPath, dir + "/turn.ts"], { env: { ...process.env, UNII_DIR: dir }, stdout: "pipe", stderr: "inherit" });
  const out = JSON.parse((await new Response(proc.stdout).text()).trim().split("\n").at(-1) ?? "{}");
  expect(out.model).toMatch(/\w/);
  expect(out.to).not.toBe(out.model);
  expect(out.waited).toBe(out.model);
  expect(out.acted).toEqual({});
  expect(out.picked).toBe(out.to);
  expect(out.after).toBe(out.model);
});

test("Continuum is served for the Unii header, favicon and logo", async () => {
  for (const [index, path] of ["/mark.svg", "/favicon.svg", "/logo.svg"].entries()) {
    const res = await server_get(9631 + index, {}, path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/svg+xml");
    const svg = await res.text();
    expect(svg).toContain("M6 17v18c0 25");
    expect(svg).toContain("prefers-color-scheme:dark");
    expect(svg).toBe(fs.readFileSync(import.meta.dir + (index === 2 ? "/../../web/logo.svg" : "/../../web/mark.svg"), "utf8"));
  }
});

// a call that takes a while to stop, as a CLI does
const STOP = `
const { Chat } = await import(${JSON.stringify(import.meta.dir + "/Server.ts")});
const { AskAI } = await import(${JSON.stringify(import.meta.dir + "/../models/AskAI.ts")});
const { Cloud } = await import(${JSON.stringify(import.meta.dir + "/Cloud.ts")});
const { Memory } = await import(${JSON.stringify(import.meta.dir + "/../memory/Memory.ts")});
Chat.cloud = Cloud.open(() => {}, () => {}, async () => null);
const chat = Chat.open({ id: "u1", name: "a@b.c" });
const asked = [];
AskAI.ask = (ask, on) => {
  if (!ask.server) return { done: Promise.resolve({ ok: true, text: "s", left: [] }), stop() {}, send() {} };
  asked.push(ask.blocks.at(-1).text);
  const done = Promise.withResolvers();
  if (asked.length > 1) done.resolve({ ok: true, text: "answer", left: [] });
  return { done: done.promise, send() {}, stop() { setTimeout(() => done.resolve({ ok: false, text: "stopped", left: [] }), 60); } };
};
const say = (text) => Chat.take(chat, Chat.push(chat, null, "user", text));
say("first");
await Bun.sleep(20);
Chat.stop(chat, "Stopped.");
say("dropped by a second stop");
Chat.stop(chat, "Stopped.");
say("second");
await Bun.sleep(200);
console.log(JSON.stringify({ asked, busy: chat.busy, left: chat.wait.length + chat.next.length }));
process.exit(0);
`;

test("a message sent while a turn stops starts the next one", async () => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/unii-server-");
  fs.writeFileSync(dir + "/stop.ts", STOP);
  const proc = Bun.spawn([process.execPath, dir + "/stop.ts"], { env: { ...process.env, UNII_DIR: dir }, stdout: "pipe", stderr: "inherit" });
  const out = JSON.parse((await new Response(proc.stdout).text()).trim().split("\n").at(-1) ?? "{}");
  expect(out.asked).toHaveLength(2);
  expect(out.asked[1]).toContain("second");
  expect(out.asked[1]).not.toContain("dropped by");
  expect(out).toMatchObject({ busy: false, left: 0 });
});
