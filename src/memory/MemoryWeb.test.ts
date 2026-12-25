import { test, expect, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const home = process.env.UNII_DIR = fs.mkdtempSync(join(os.tmpdir(), "unii-web-"));
const { Memory } = await import("./Memory.ts");
const { webConfig, webHandler } = await import("./MemoryWeb.ts");

const env = { UNII_WEB_LISTEN: "127.0.0.1", UNII_WEB_PORT: "8793", UNII_WEB_HOST: "memory.example.com",
  UNII_WEB_EMAILS: "Owner@test.invalid", CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", CF_ACCESS_AUD: "a".repeat(64) };
const issuer = "https://team.cloudflareaccess.com";
const secret = "sk-" + "abcd1234".repeat(4);

const db = new Database(join(home, "cloud.db"), { create: true });
db.exec("create table users(id integer primary key,email text);insert into users values (1,'me@test.invalid')");
db.close();
const dir = join(home, "users", "1");
fs.mkdirSync(dir, { recursive: true });
const mem = Memory.load(dir, () => { throw Error("No model allowed"); });
Memory.stop(mem);
Memory.log(mem, "main", [
  { i: 0, kind: "user", date: "2026-01-01", text: "plain needle" },
  { i: 1, kind: "echo", date: "2026-01-01", text: "needle from a private command" },
  { i: 2, kind: "tool", date: "2026-01-01", text: "needle in a command" },
  { i: 3, kind: "unii", date: "2026-01-01", text: "answer" },
]);
Memory.log(mem, "tree", [{ l: 2, i: 0, text: "all, with " + secret }, { l: 1, i: 0, text: "first" }, { l: 1, i: 1, text: "second" },
  { l: 0, i: 0, text: "plain needle" }, { l: 0, i: 1, text: "needle from a private command" }]);

const pair = await generateKeyPair("RS256");
const other = await generateKeyPair("RS256");
const keys = createLocalJWKSet({ keys: [{ ...await exportJWK(pair.publicKey), kid: "k", alg: "RS256" }] });
const log: any[] = [];
const make = () => webHandler({ home, account: "me@test.invalid" }, webConfig(env), keys, line => log.push(line));
const token = (claims: Record<string, unknown> = {}, key = pair.privateKey, exp: string | number = "5m") =>
  new SignJWT({ email: "owner@test.invalid", iss: issuer, aud: [env.CF_ACCESS_AUD], ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuedAt().setExpirationTime(exp).sign(key);
const post = (jwt?: string, { path = "/mcp", host = env.UNII_WEB_HOST, method = "POST", headers = {} } = {}) =>
  new Request("http://127.0.0.1" + path, { method, headers: { host, "content-type": "application/json",
    accept: "application/json, text/event-stream", ...(jwt ? { "cf-access-jwt-assertion": jwt } : {}), ...headers },
    ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) } : {}) });

const handler = make();
let jwt = await token();
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: req => {
  const headers = new Headers(req.headers);
  headers.set("host", env.UNII_WEB_HOST);
  return handler(new Request(req, { headers }));
} });
afterAll(() => server.stop(true));

test("only the owner's current sign-in for this app gets through", async () => {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = [{ alg: "none" }, { email: "owner@test.invalid", iss: issuer, aud: env.CF_ACCESS_AUD, exp: now + 300 }]
    .map(p => Buffer.from(JSON.stringify(p)).toString("base64url")).join(".") + ".";
  const refused = {
    "no token": post(),
    "a client's own bearer token": post(undefined, { headers: { authorization: "Bearer " + jwt } }),
    "an email header alone": post(undefined, { headers: { "cf-access-authenticated-user-email": "owner@test.invalid" } }),
    "another person": post(await token({ email: "else@test.invalid" })),
    "a service without an email": post(await token({ email: undefined })),
    "another app": post(await token({ aud: ["b".repeat(64)] })),
    "another team": post(await token({ iss: "https://evil.cloudflareaccess.com" })),
    "an old token": post(await token({}, pair.privateKey, now - 120)),
    "a forged signature": post(await token({}, other.privateKey)),
    "an unsigned token": post(unsigned),
    "another host name": post(jwt, { host: "evil.example.com" }),
  };
  for (const [name, req] of Object.entries(refused)) {
    const res = await handler(req);
    expect([name, res.status, await res.text()]).toEqual([name, 403, "Forbidden"]);
  }
  expect((await handler(post(jwt, { path: "/" }))).status).toBe(404);
  expect((await handler(post(jwt, { path: "/mcp/../status" }))).status).toBe(404);
  expect((await handler(post(jwt, { method: "GET" }))).status).toBe(405);
  expect((await handler(post(jwt))).status).toBe(200);
});

test("a client reads memory, without edits, tool activity or secrets", async () => {
  const client = new Client({ name: "fixture", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url + "mcp"), { requestInit: { headers: { "cf-access-jwt-assertion": jwt } } }));
  const call = async (name: string, args: object = {}) => {
    const res = await client.callTool({ name: "uniichat_" + name, arguments: { ...args } });
    const { text } = (res.content as { text: string }[])[0];
    try { return JSON.parse(text); } catch { return { error: text }; }
  };
  log.length = 0;
  const { tools } = await client.listTools();
  expect(tools.map(t => t.name)).not.toContain("uniichat_note");
  expect(tools.map(t => t.name)).not.toContain("uniichat_manage");
  expect(tools.every(t => t.annotations?.readOnlyHint)).toBe(true);
  expect((await call("search", { query: "needle" })).hits.map((h: any) => h.id)).toEqual([0]);
  expect((await call("search", { query: "needle", includeTools: true })).error).toBeDefined();
  expect((await call("recall", { pattern: "needle", includeTools: true })).error).toBeDefined();
  expect((await call("zoom", { id: 0 })).text).toBe("plain needle");
  for (const id of [1, 2]) expect((await call("zoom", { id })).text).toBe("[tool activity, not shared]");
  expect((await call("zoom", { id: 0, n: 2 })).lines.map((l: any) => l.summary)).toEqual(["plain needle", "[tool activity, not shared]"]);
  expect(JSON.stringify(await call("wake", { budget: 8 }))).not.toContain("private command");
  expect((await call("status")).writable).toBe(false);
  await client.close();
  // The log says which tool ran, never what was asked or answered.
  expect(log.length).toBeGreaterThan(5);
  expect(log[0]).toMatchObject({ email: "owner@test.invalid", tool: "uniichat_search", ok: true });
  expect(JSON.stringify(log)).not.toContain("needle");
});

test("a secret inside a summary is masked", async () => {
  const { memoryTools } = await import("./MemoryMcp.ts");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const big = fs.mkdtempSync(join(os.tmpdir(), "unii-web-"));
  fs.cpSync(home, big, { recursive: true });
  const wide = Memory.load(join(big, "users", "1"), () => { throw Error("No model allowed"); });
  Memory.stop(wide);
  Memory.log(wide, "main", [4, 5, 6, 7].map(i => ({ i, kind: "user", date: "2026-01-01", text: "more" })));
  Memory.log(wide, "tree", [{ l: 3, i: 0, text: "everything" }, { l: 2, i: 1, text: "rest" }]);
  const server = memoryTools({ home: big, account: "me@test.invalid" }, false, true);
  const client = new Client({ name: "fixture", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const res = await client.callTool({ name: "uniichat_zoom", arguments: { id: 0, n: 8 } });
  const { text } = (res.content as { text: string }[])[0];
  expect(text).toContain("all, with [REDACTED]");
  expect(text).not.toContain(secret);
  await client.close();
});

test("too many requests are turned away, and only the owner's count", async () => {
  const fresh = make();
  for (let i = 0; i < 70; i++) await fresh(post());
  for (let i = 0; i < 60; i++) expect((await fresh(post(jwt))).status).toBe(200);
  expect((await fresh(post(jwt))).status).toBe(429);
});

test("it won't start without every setting", () => {
  expect(webConfig(env).emails).toEqual(["owner@test.invalid"]);
  for (const name of Object.keys(env)) {
    expect(() => webConfig({ ...env, [name]: undefined })).toThrow("Set " + name);
    expect(() => webConfig({ ...env, [name]: " " })).toThrow("Set " + name);
  }
  expect(() => webConfig({ ...env, CF_ACCESS_TEAM_DOMAIN: "evil.example.com" })).toThrow();
});
