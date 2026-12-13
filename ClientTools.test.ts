import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { ClientTools } from "./ClientTools.ts";
import { shareStartup, uniiSsh } from "./UniiSsh.ts";

const root = fs.mkdtempSync("/tmp/uc-");
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function workspace(name: string) {
  const sent: any[] = [];
  const cwd = join(root, name);
  fs.mkdirSync(cwd);
  const client = new ClientTools(name, cwd, [], m => sent.push(m));
  const write = (text: string) => client.run("clientJob", {
    id: text, job: { name: "write", cwd: "ignore-this", input: { path: "local.txt", content: text } },
  }, new AbortController().signal);
  const pending = () => sent.findLast(m => m.method === "session/request_permission");
  const reply = (id: string, choice = "allow") =>
    client.reply({ id, result: { outcome: { outcome: "selected", optionId: choice } } });
  return { client, sent, file: join(cwd, "local.txt"), write, pending, reply };
}

test("approval is bound to one exact action and workspace with no intermediate VPS grant", async () => {
  const a = workspace("a"), b = workspace("b");
  await expect(a.write("before-prompt")).rejects.toThrow("No active T3 prompt");
  a.client.begin(1);
  b.client.begin(1);
  const wa = a.write("alpha"), wb = b.write("beta");
  expect(a.pending().params.toolCall.rawInput).toEqual({ path: "local.txt", content: "alpha" });
  expect(a.pending().params.sessionId).toBe("a");
  expect(a.reply(b.pending().id)).toBe(false);
  expect(a.reply("unknown")).toBe(false);
  expect(fs.existsSync(a.file)).toBe(false);
  expect(b.reply(b.pending().id, "deny")).toBe(true);
  expect((await wb).fail).toBe(true);
  expect(fs.existsSync(b.file)).toBe(false);
  expect(a.reply(a.pending().id)).toBe(true);
  expect(a.reply(a.pending().id)).toBe(false);
  expect((await wa).fail).toBe(false);
  expect(fs.readFileSync(a.file, "utf8")).toBe("alpha");
  expect(a.sent.flatMap(m => m.params.update?.status ?? [])).toEqual(["pending", "in_progress", "completed"]);
  expect(b.sent.flatMap(m => m.params.update?.status ?? [])).toEqual(["pending", "failed"]);
  await Promise.all([a.client.close(), b.client.close()]);
});

test("a cancelled action, late approval and a finished turn cannot write", async () => {
  const a = workspace("c");
  a.client.begin(1);
  a.client.begin(2); // a concurrent /unii status command
  a.client.finish(2);
  const write = a.write("old");
  const old = a.pending().id;
  a.client.cancel();
  expect(a.reply(old)).toBe(false);
  await expect(write).rejects.toThrow();
  a.client.finish(1);
  await expect(a.write("late")).rejects.toThrow();
  a.client.begin(3);
  const next = a.write("new");
  expect(a.reply(old)).toBe(false);
  expect(a.reply(a.pending().id)).toBe(true);
  a.client.finish(3);
  await expect(next).rejects.toThrow();
  expect(fs.existsSync(a.file)).toBe(false);
  await a.client.close();
});

test("MCP discovery uses the local T3 permission channel before connecting or disclosing credentials", async () => {
  const sent: any[] = [];
  const client = new ClientTools("discovery", root, [{
    name: "t3-code", type: "http", url: "http://127.0.0.1:1/fixture-only", headers: [],
  }], m => sent.push(m));
  client.begin("turn");
  const ctrl = new AbortController();
  const list = client.run("clientMcp", { name: "mcp_list", args: { server: "t3-code" } }, ctrl.signal);
  const request = sent.find(m => m.method === "session/request_permission");
  expect(request.params.toolCall.kind).toBe("read");
  expect(JSON.stringify(sent)).not.toContain("fixture-only");
  client.reply({ id: request.id, result: { outcome: { outcome: "cancelled" } } });
  expect(await list).toEqual({ text: "Declined by T3 Code.", fail: true });
  await expect(client.run("clientMcp", { name: "unknown" }, ctrl.signal)).rejects.toThrow("Unsupported");
  await expect(client.run("clientJob", { job: { name: "computer" } }, ctrl.signal)).rejects.toThrow("Unsupported");
  await client.close();
});

test("SSH reuse is private, scoped by host and optional for long paths", () => {
  expect(uniiSsh("my-vps", root).control).toBeTruthy();
  expect(uniiSsh("my-vps", root).control).not.toBe(uniiSsh("other-vps", root).control);
  expect(uniiSsh("my-vps", root + "/very-long-directory".repeat(5)).control).toBeNull();
  expect(() => uniiSsh("-X", root)).toThrow();
  const dir = join(root, ".config/uniichat/mux");
  fs.chmodSync(dir, 0o755);
  expect(() => uniiSsh("my-vps", root)).toThrow();
});

test("other launches share an in-flight login and a failed starter releases the next client", async () => {
  const dir = join(root, "mux");
  fs.mkdirSync(dir, { mode: 0o700 });
  const opening = { dir, key: "fixture" };
  const release = await shareStartup(opening);
  expect(release).toBeFunction();
  const second = shareStartup(opening);
  release!();
  const retry = await second;
  expect(retry).toBeFunction();
  const waiting = shareStartup(opening);
  fs.writeFileSync(join(dir, "fixture-" + "d".repeat(40)), "");
  expect(await waiting).toBeUndefined();
  retry!();
  expect(fs.existsSync(join(dir, "fixture.starting"))).toBe(false);
});
