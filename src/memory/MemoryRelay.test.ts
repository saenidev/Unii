import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import { join } from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { memoryTools, memoryServer, type Forward } from "./MemoryMcp.ts";
import { relayPath } from "./MemoryRemote.ts";
import { Backend, listen } from "./MemoryRelay.ts";
import { accountSocket } from "./Note.ts";

// Keep AF_UNIX test paths short even on Macs with a long per-user TMPDIR.
const home = process.env.UNII_DIR = fs.mkdtempSync("/tmp/unii-relay-");
const account = "connector@fixture.invalid";
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

function local(server: ReturnType<typeof memoryServer>) {
  const [front, back] = InMemoryTransport.createLinkedPair();
  void server.connect(back);
  return front;
}

async function peer(path: string) {
  const socket = net.createConnection(path);
  await once(socket, "connect");
  const client = new Client({ name: "isolated-relay", version: "1" });
  await client.connect(new StdioServerTransport(socket, socket));
  return { client, async close() { await client.close(); socket.destroy(); } };
}

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
  const reply = await client.callTool({ name: "uniichat_" + name, arguments: args }, undefined, { signal });
  if (reply.isError) throw Error((reply.content as { text: string }[])[0].text);
  return JSON.parse((reply.content as { text: string }[])[0].text);
}

test("relay permissions, alias and private path are separate and fail closed", () => {
  const file = relayPath("private-host", false, home);
  expect(file).not.toBe(relayPath("private-host", true, home));
  expect(file).not.toBe(relayPath("another-private-host", false, home));
  expect(() => relayPath("-p", true, home)).toThrow();
  expect(() => relayPath("a b", false, home)).toThrow();
  const bad = fs.mkdtempSync("/tmp/unii-mode-");
  const dir = join(bad, ".config", "uniichat", "mcp");
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o755);
  expect(() => relayPath("private-host", true, bad)).toThrow();
  fs.rmSync(bad, { recursive: true });
});

test("one backend handles overlapping IDs, cancellation, reconnect, restricted tools and idle exit", async () => {
  const path = relayPath("private-host", false, home);
  const calls: string[] = [];
  const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>(), waiting = Promise.withResolvers<void>();
  const remote: Forward = async (name, args, signal) => {
    calls.push(name);
    if (args.id === 7) { arrived.resolve(); await release.promise; }
    if (args.id === 9) {
      waiting.resolve();
      await new Promise<void>(done => signal.addEventListener("abort", () => { stopped.resolve(); done(); }, { once: true }));
    }
    return result({ id: args.id, text: "🦋한글".repeat(2000) });
  };
  const upstream: ReturnType<typeof memoryTools>[] = [];
  const backend = new Backend(() => {
    const server = memoryTools(remote, true);
    upstream.push(server);
    return local(server);
  });
  const server = listen(path, backend, false, 100);
  await once(server, "listening");
  expect(fs.statSync(path).mode & 0o777).toBe(0o600);
  const [a, b] = await Promise.all([peer(path), peer(path)]);
  try {
    const first = call(a.client, "zoom", { id: 7 });
    await arrived.promise;
    const second = await call(b.client, "zoom", { id: 8 });
    expect(second.id).toBe(8);
    expect(second.text).toBe("🦋한글".repeat(2000));
    release.resolve();
    expect((await first).id).toBe(7);
    expect(upstream).toHaveLength(1);
    expect((await a.client.listTools()).tools).toHaveLength(8);
    await expect(call(a.client, "manage", {action:"forget",id:0})).rejects.toThrow();
    await expect(call(a.client, "note", { memory: "blocked" })).rejects.toThrow();
    await expect(call(a.client, "zoom", { id: -1 })).rejects.toThrow();
    expect(calls).toEqual(["uniichat_zoom", "uniichat_zoom"]);
    const ctrl = new AbortController();
    const cancelled = call(a.client, "zoom", { id: 9 }, ctrl.signal);
    await waiting.promise;
    ctrl.abort();
    await expect(cancelled).rejects.toThrow();
    await stopped.promise;
    expect((await call(b.client, "zoom", { id: 10 })).id).toBe(10);
    await upstream[0].close();
    expect((await call(b.client, "zoom", { id: 11 })).id).toBe(11);
    expect(upstream).toHaveLength(2);
  } finally {
    release.resolve();
    const closed = once(server, "close");
    await Promise.all([a.close(), b.close()]);
    await closed;
  }
  expect(fs.existsSync(path)).toBe(false);
});

test("a remote tool failure cannot replay an uncertain note or echo transport secrets", async () => {
  let starts = 0, writes = 0;
  const backend = new Backend(() => {
    starts++;
    const server = memoryTools(async () => {
      writes++;
      await server.close();
      throw Error("private diagnostic");
    }, true);
    return local(server);
  });
  const reply = await backend.call("uniichat_note", { memory: "isolated" }, new AbortController().signal);
  expect(reply.isError).toBe(true);
  expect(JSON.stringify(reply)).not.toContain("private diagnostic");
  expect(starts).toBe(1);
  expect(writes).toBe(1);
  await backend.close();
});

test("a writable relay uses the sole account writer, deduplicates retries and sees new memory immediately", async () => {
  const { Provider } = await import("../t3/Acp.ts");
  const { AskAI } = await import("../models/AskAI.ts");
  const { Billing } = await import("../server/Billing.ts");
  const { Chat } = await import("../server/Server.ts");
  const { Cloud } = await import("../server/Cloud.ts");
  const { Disk } = await import("../shared/Disk.ts");
  const original = AskAI.ask;
  AskAI.ask = () => { throw Error("No model allowed in memory test"); };
  Chat.cloud = Cloud.open(() => {}, () => {}, async () => null);
  const user = Billing.here(Chat.cloud, account);
  const chat = Chat.open(user, null, null, true)!;
  chat.posts++;
  const host = net.createServer(socket => {
    const api = new Provider(msg => { socket.write(JSON.stringify(msg) + "\n"); }, account);
    socket.once("close", () => void api.close());
    createInterface({ input: socket }).on("line", line => { void api.receive(JSON.parse(line)); });
  });
  host.listen(accountSocket(home, account));
  await once(host, "listening");
  const backend = new Backend(() => local(memoryServer(home, account, true)));
  const relay = listen(relayPath("private-host", true, home), backend, true, 100);
  await once(relay, "listening");
  const client = await peer(relayPath("private-host", true, home));
  try {
    const c = client.client;
    expect((await c.listTools()).tools).toHaveLength(10);
    expect((await call(c, "status")).writable).toBe(true);
    expect((await call(c, "find", { words: "fixture" })).hits).toEqual([]);
    const memory = "Fixture note belongs only to this isolated account.";
    expect(await call(c, "note", { memory })).toEqual({ saved: true, id: 0, duplicate: false });
    expect(await call(c, "note", { memory })).toEqual({ saved: true, duplicate: true });
    expect((await call(c, "find", { words: "fixture" })).hits[0].excerpt).toBe(memory);
    expect((await call(c, "zoom", { id: 0 })).text).toBe(memory);
    await expect(call(c, "note", { memory: "x\ny" })).rejects.toThrow("single non-empty line");
    await expect(call(c, "note", { memory: "🦋".repeat(121) })).rejects.toThrow("480 bytes");
    await expect(call(c, "note", { memory: "password=example-only" })).rejects.toThrow("Possible credential");
    expect((await call(c, "status")).messages).toBe(1);
    const flush = Disk.flush;
    const next = { memory: "Durability after storage failure." };
    try {
      Disk.flush = async () => { throw Error("simulate disk unavailable"); };
      await expect(call(c, "note", next)).rejects.toThrow("No acknowledgement");
      await expect(call(c, "note", next)).rejects.toThrow("No acknowledgement");
      expect(Disk.health().failedAt).toBeDefined();
    } finally { Disk.flush = flush; }
    expect(await call(c, "note", next)).toEqual({ saved: true, duplicate: true });
    expect(Disk.health().failedAt).toBeUndefined();
    expect((await call(c, "status")).messages).toBe(2);
    expect((await call(c, "manage", { action: "pin", id: 0 })).pinned).toBe(true);
    expect((await call(c, "wake")).priority[0].id).toBe(0);
    expect((await call(c, "manage", { action: "correct", id: 0, text: "Updated preference" })).corrected).toBe(true);
    expect((await call(c, "search", {query:"fixture"})).hits).toHaveLength(0);
    expect((await call(c, "zoom", {id:0})).text).toBe("Updated preference");
    await call(c, "manage", { action: "forget", id: 0 });
    expect((await call(c, "zoom", {id:0})).text).toBe("[Forgotten]");
    expect(await call(c, "note", { memory })).toEqual({ saved: true, duplicate: true });
    expect((await call(c, "status")).messages).toBe(2);
    expect((await call(c, "search", {query:"fixture"})).hits).toHaveLength(0);
    expect((await call(c, "memories")).entries[0].forgotten).toBe(true);
    await call(c, "manage", { action: "restore", id: 0 });
    expect((await call(c, "zoom", {id:0})).text).toBe(memory);
  } finally {
    const closed = once(relay, "close");
    await client.close();
    await closed;
    host.close();
    chat.posts--;
    Chat.free(chat);
    await Disk.synced();
    Chat.cloud.db.close();
    AskAI.ask = original;
  }
});
