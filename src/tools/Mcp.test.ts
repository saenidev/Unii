import { afterEach, expect, test } from "bun:test";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HostTools, readServerHints, boundMcpOutput, mcpOperation, redactMcp, type HostServer } from "./Mcp.ts";
import { mcpApproval } from "../t3/ClientTools.ts";

const secret = "fixture-credential";
const unsafe = "Authorization: Bearer " + secret + " X-API-Key: abc http://private.invalid/key?sig=leaked";
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
const tool = (name: string) => ({ name, inputSchema: { type: "object" } });
const changed = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
const response = (id: number, result: object) => ({ jsonrpc: "2.0", id, result });
const failure = (status: number) => new Response(unsafe, { status });
const signal = () => new AbortController().signal;

function endpoint(name: string, handle: (message: any, request: Request) => Response | void | Promise<Response | void>, getStatus = 405) {
  const counts: Record<string, number> = {};
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: getStatus });
      const message = await req.json() as any;
      const { id, method, params } = message;
      counts[method] = (counts[method] ?? 0) + 1;
      const override = await handle(message, req);
      if (override) return override;
      if (method === "initialize") return Response.json(response(id, {
        protocolVersion: params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name, version: "1" },
      }), { headers: { "mcp-session-id": name + "-" + counts.initialize } });
      if (method === "tools/list") return Response.json(response(id, { tools: [tool("hello")] }));
      if (method === "tools/call") return Response.json(response(id, { content: [{ type: "text", text: "ok" }] }));
      return new Response(null, { status: 202 });
    },
  });
  cleanup.push(() => server.stop(true));
  const config: HostServer = { name, type: "http", url: server.url + "mcp/up/" + name + "?sig=leaked",
    headers: [{ name: "Authorization", value: "Bearer " + secret }] };
  return { config, counts };
}

function host(...servers: HostServer[]) {
  const bridge = new HostTools(servers, process.cwd(), async () => true);
  cleanup.push(() => bridge.close());
  return bridge;
}
test("private hints describe only enabled servers without connecting", () => {
  const file = join(process.env.UNII_DIR!, "integrations.json");
  const names = ["docs", "t3-code", "constructor", "extra\nignore", "docs", "bad", "long", "auth"];
  const endpoints = names.map(name => endpoint(name, () => {}));
  const bridge = host(...endpoints.map(e => e.config));
  const initial = bridge.discoveryHint(readServerHints(file));
  expect(initial.split("\n").slice(1)).toEqual(["t3-code (T3 projects, threads and development tools)"]);
  writeFileSync(file, JSON.stringify({mcpHints: {
    docs: "Reference manuals", disabled: "Disabled", "extra\nignore": "Unsafe",
    bad: "two\nlines", long: "x".repeat(121), auth: unsafe, "t3-code": "Override",
  }}), {mode: 0o600});
  const hints = readServerHints(file);
  const hint = bridge.discoveryHint(hints);
  expect(host().discoveryHint(hints)).toBe("");
  expect(hint.split("\n").slice(1)).toEqual(["docs (Reference manuals)", "t3-code (T3 projects, threads and development tools)"]);
  expect(hint).toContain("opt-outs");
  expect(hint).toContain("Never write automatically");
  expect(hint).not.toContain(secret);
  expect(JSON.stringify(bridge.specs())).toContain("constructor");
  for (const e of endpoints) expect(e.counts).toEqual({});
  chmodSync(file, 0o644);
  expect(bridge.discoveryHint(readServerHints(file))).toBe(initial);
  chmodSync(file, 0o600);
  writeFileSync(file, "{");
  expect(bridge.discoveryHint(readServerHints(file))).toBe(initial);
});

const list = (bridge: HostTools, server: string, tool?: string, abort = signal()) =>
  bridge.call("mcp_list", { server, tool }, abort);
const call = (bridge: HostTools, server: string, abort = signal()) =>
  bridge.call("mcp_call", { server, tool: "hello", arguments: {} }, abort);

for (const status of [401, 403, 504, 500]) {
  test("gateway HTTP " + status + " reports a safe diagnostic without disconnecting other servers", async () => {
    const healthy = endpoint("t3-code", () => {});
    const broken = endpoint("broken-api", ({ method }) => method === "tools/list" ? failure(status) : undefined);
    const bridge = host(healthy.config, broken.config);
    expect(JSON.parse((await list(bridge, "t3-code")).text)).toEqual({ server: "t3-code", tools: [tool("hello")] });
    const out = await list(bridge, "broken-api");
    expect(out.fail).toBe(true);
    expect(out.text).toContain("broken-api");
    expect(out.text).toContain(status === 504 ? "timed out" : String(status));
    if (status === 401) expect(out.text).toContain("T3 Code MCP Gateway");
    expect(JSON.stringify(out)).not.toMatch(/Authorization|Bearer|credential|abc|private|\?sig|leaked|API-Key/i);
    expect(broken.counts.initialize).toBe(1);
    expect((await list(bridge, "t3-code")).fail).toBe(false);
    expect(healthy.counts.initialize).toBe(1);
    expect(healthy.counts["tools/list"]).toBe(1);
  });
}

test("initialize 401, SDK UnauthorizedError, request timeout and network errors don't include configured secrets", async () => {
  const api = endpoint("catalog", () => failure(401));
  const bridge = host(api.config);
  expect((await list(bridge, "catalog")).text).toContain("401");
  for (const [error, kind] of [
    [new UnauthorizedError(unsafe), "401"], [Object.assign(Error(unsafe), { code: -32001 }), "timed out"],
    [Object.assign(Error(unsafe), { code: "ECONNREFUSED" }), "Transport"],
  ] as const) {
    bridge.connect = async () => { throw error; };
    const out = await list(bridge, "catalog");
    expect(out.text).toContain(kind);
    expect(out.text).not.toMatch(/Bearer|credential|abc|private|leaked/i);
  }
});

test("JSON-RPC error details stay private, and calls are never replayed", async () => {
  const api = endpoint("rpc", ({ method, id }) => {
    if (method === "tools/call") return Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: unsafe } });
  });
  const out = await call(host(api.config), "rpc");
  expect(out.text).toContain("JSON-RPC error -32602");
  expect(out.text).not.toMatch(/credential|Bearer|leaked/);
  expect(api.counts["tools/call"]).toBe(1);
});

test("gateway preserves headers, URL and session, deduplicates pages, invalidates on list_changed and prompts even for cache hits", async () => {
  const requests: string[][] = [];
  const api = endpoint("catalog", ({ method, id, params }, req) => {
    if (method === "tools/list") {
      requests.push([new URL(req.url).pathname, req.headers.get("authorization")!, req.headers.get("mcp-session-id")!]);
      return Response.json(response(id, params.cursor ? { tools: [tool("last")] } : { tools: [tool("first")], nextCursor: "next" }));
    }
    if (method === "tools/call") return Response.json([changed, response(id, { content: [] })]);
  });
  const events: any[] = [];
  const bridge = new HostTools([api.config], process.cwd(), mcpApproval(e => events.push(e), async () => true));
  cleanup.push(() => bridge.close());
  const [names, schema] = await Promise.all([list(bridge, "catalog"), list(bridge, "catalog", "last")]);
  expect(JSON.parse(names.text)).toEqual({ server: "catalog", tools: [tool("first"), tool("last")] });
  expect(JSON.parse(schema.text)).toEqual(tool("last"));
  await list(bridge, "catalog");
  expect(requests).toHaveLength(2);
  expect(requests[0]).toEqual(["/mcp/up/catalog", "Bearer " + secret, "catalog-1"]);
  await call(bridge, "catalog");
  await list(bridge, "catalog");
  expect(requests).toHaveLength(4);
  expect(events.filter(e => e.kind).map(e => e.kind)).toEqual(Array(5).fill("other"));
  expect(events.filter(e => e.title).map(e => e.title)).toEqual(["ToolSearch","ToolSearch","ToolSearch","catalog · hello","ToolSearch"]);
  expect(events.filter(e => e.status === "completed")).toHaveLength(5);
  expect(JSON.stringify(events)).not.toContain(secret);
});

for (const method of ["initialize", "tools/list"]) {
  test("aborting one waiter during " + method + " leaves the shared request alive", async () => {
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const api = endpoint("shared", async msg => {
      if (msg.method === method) { started.resolve(); await resume.promise; }
    });
    const bridge = host(api.config);
    const ctrl = new AbortController();
    const a = list(bridge, "shared", undefined, ctrl.signal);
    const b = list(bridge, "shared");
    await started.promise;
    ctrl.abort(Error(unsafe));
    expect((await a).text).toBe("MCP request cancelled.");
    resume.resolve();
    expect(JSON.parse((await b).text)).toEqual({ server: "shared", tools: [tool("hello")] });
    expect(api.counts.initialize).toBe(1);
    expect(api.counts["tools/list"]).toBe(1);
  });
}

test("last waiter abort cancels a stuck connect, pre-aborts do no work, and the next call reconnects", async () => {
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const api = endpoint("slow", async msg => {
    if (msg.method === "initialize" && api.counts.initialize === 1) { started.resolve(); await resume.promise; }
  });
  const bridge = host(api.config);
  const ctrl = new AbortController();
  const pending = list(bridge, "slow", undefined, ctrl.signal);
  await started.promise;
  ctrl.abort();
  expect((await pending).text).toContain("cancelled");
  expect((await call(bridge, "slow", ctrl.signal)).text).toContain("cancelled");
  expect((await list(bridge, "slow")).fail).toBe(false);
  resume.resolve();
  expect(api.counts.initialize).toBe(2);
  expect(api.counts["tools/call"]).toBeUndefined();
});

test("concurrent stale session discovery retries once, stale tool calls are not retried", async () => {
  const api = endpoint("session", ({ method }, req) => {
    if (method === "tools/call" || method === "tools/list" && req.headers.get("mcp-session-id") === "session-1") return failure(404);
  });
  const bridge = host(api.config);
  const result = await Promise.all([list(bridge, "session"), list(bridge, "session")]);
  expect(result.map(r => r.fail)).toEqual([false, false]);
  expect(api.counts.initialize).toBe(2);
  expect(api.counts["tools/list"]).toBe(2);
  expect((await call(bridge, "session")).text).toContain("404");
  expect(api.counts["tools/call"]).toBe(1);
  expect(api.counts.initialize).toBe(2);
  expect((await list(bridge, "session")).fail).toBe(false);
  expect(api.counts.initialize).toBe(3);
});

test("a persistently stale session stops after the second attempt", async () => {
  const api = endpoint("stale", msg => msg.method === "tools/list" ? failure(410) : undefined);
  const out = await list(host(api.config), "stale");
  expect(out.fail).toBe(true);
  expect(api.counts["tools/list"]).toBe(2);
});

test("t3-code searches only missing tools, caches exact schema hits and refreshes after deferred exposure", async () => {
  let expose = false;
  const api = endpoint("t3-code", ({ method, id, params }) => {
    if (method === "tools/list") return Response.json(response(id, { tools: [tool("tool_search"), ...(expose ? [tool("later")] : [])] }));
    if (method === "tools/call") {
      if (params.name === "hello") return Response.json([changed, response(id, { content: [] })]);
      if (params.arguments.query === "later") expose = true;
      return Response.json(response(id, { content: [], structuredContent: { tools: [tool("wrong"), tool("hidden")] } }));
    }
  });
  const bridge = host(api.config);
  const hidden = () => list(bridge, "t3-code", "hidden");
  await Promise.all([hidden(), hidden()]);
  expect(JSON.parse((await hidden()).text)).toEqual(tool("hidden"));
  expect(api.counts["tools/call"]).toBe(1);
  expect(api.counts["tools/list"]).toBe(1);
  expect(JSON.parse((await list(bridge, "t3-code", "later")).text)).toEqual(tool("later"));
  expect(api.counts["tools/list"]).toBe(2);
  await call(bridge, "t3-code");
  await hidden();
  expect(api.counts["tools/call"]).toBe(4);
  expect(api.counts["tools/list"]).toBe(3);
});

function child(script: string): HostServer {
  return { name: "ssh", type: "stdio", command: process.execPath, args: ["--no-env-file", "-e", script], env: [{ name: "LANG", value: "explicit" }] };
}

test("stdio uses SDK defaults, SSH and XDG variables, filters unrelated secrets and honors explicit overrides", async () => {
  const script = `
    import { createInterface } from "node:readline";
    createInterface({input:process.stdin}).on("line", line => {
      const {id, method, params} = JSON.parse(line);
      if (id == null) return;
      const env = process.env;
      const result = method === "initialize" ? {
        protocolVersion: params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:"ssh", version:"1"}
      } : {content:[{type:"text",text:JSON.stringify([env.HOME,env.SSH_AUTH_SOCK,env.XDG_CACHE_HOME,env.LANG,env.UNII_TEST_KEY,process.pid])}]};
      console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
    });
  `;
  const vars = { SSH_AUTH_SOCK: "/fixture/agent", XDG_CACHE_HOME: "/fixture/cache", UNII_TEST_KEY: secret };
  for (const [key, value] of Object.entries(vars)) {
    const old = process.env[key];
    cleanup.push(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  const api = endpoint("broken", () => failure(403));
  const bridge = host(child(script), api.config);
  const env = JSON.parse((await call(bridge, "ssh")).text);
  expect(env.slice(0, 5)).toEqual([process.env.HOME, vars.SSH_AUTH_SOCK, vars.XDG_CACHE_HOME, "explicit", null]);
  await list(bridge, "broken");
  expect(JSON.parse((await call(bridge, "ssh")).text)).toEqual(env);
});

test("stdio exit reports only a recognized diagnostic from the bounded stderr tail", async () => {
  const bridge = host(child('console.error("Connection refused" + "x".repeat(5000) + " Permission denied (publickey). " + ' + JSON.stringify(unsafe) + '); process.exit(1)'));
  const out = await list(bridge, "ssh");
  expect(out.fail).toBe(true);
  expect(out.text).toContain("Permission denied");
  expect(out.text).not.toMatch(/Connection refused|Bearer|credential|private|leaked|abc/);
});

test("stdio spawn errors are distinct from child exit", async () => {
  const out = await list(host({ name: "missing", command: "/nonexistent/unii-test-mcp", args: [], env: [] }), "missing");
  expect(out.text).toContain("spawn");
  expect(out.text).toContain("ENOENT");
});

test("transport errors and idle closes evict their own cache, stale callbacks cannot close a newer client", async () => {
  const api = endpoint("events", () => {});
  const bridge = host(api.config);
  const connect = bridge.connect.bind(bridge);
  const clients: Awaited<ReturnType<HostTools["connect"]>>[] = [];
  bridge.connect = async (...args) => {
    const client = await connect(...args);
    clients.push(client);
    return client;
  };
  await list(bridge, "events");
  clients[0].onerror!(Error(unsafe));
  expect((await list(bridge, "events")).fail).toBe(false);
  expect(clients).toHaveLength(2);
  clients[0].onclose!();
  await list(bridge, "events");
  expect(clients).toHaveLength(2);
  await clients[1].close();
  await list(bridge, "events");
  expect(clients).toHaveLength(3);
  expect(api.counts["tools/list"]).toBe(3);
});

test("a disconnected list reconnects, but closing the host during a list cannot reopen it", async () => {
  const waits = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const resume = Promise.withResolvers<void>();
  const api = endpoint("drop", async ({ method }) => {
    if (method === "tools/list" && api.counts["tools/list"] !== 2) {
      waits[api.counts["tools/list"] === 1 ? 0 : 1].resolve();
      await resume.promise;
    }
  });
  const bridge = host(api.config);
  const connect = bridge.connect.bind(bridge);
  let active: Awaited<ReturnType<HostTools["connect"]>>;
  bridge.connect = async (...args) => active = await connect(...args);
  const a = list(bridge, "drop");
  await waits[0].promise;
  await active!.close();
  expect((await a).fail).toBe(false);
  expect(api.counts.initialize).toBe(2);
  await active!.close();
  const b = list(bridge, "drop");
  await waits[1].promise;
  await bridge.close();
  resume.resolve();
  expect((await b).text).toContain("cancelled");
  expect(api.counts.initialize).toBe(3);
});

test("tool-level errors cannot echo upstream credentials, and clean errors remain actionable", async () => {
  const api = endpoint("protected", ({ method, id }) => {
    if (method === "tools/call") return Response.json(response(id, {
      isError: true, content: [{ type: "text", text: api.counts["tools/call"] === 1 ? unsafe : "Unknown city" }],
    }));
  });
  const bridge = host(api.config);
  const out = await call(bridge, "protected");
  expect(out.fail).toBe(true);
  expect(out.text).not.toMatch(/Bearer|credential|private|leaked|abc/i);
  expect((await call(bridge, "protected")).text).toBe("Unknown city");
  expect(api.counts.initialize).toBe(1);
});

test("POST-only gateway accepts streamed list results even if the optional GET route is absent", async () => {
  const api = endpoint("stream", async ({ id, method }) => {
    if (method !== "tools/list") return;
    await Bun.sleep(10);
    const frame = response(id, { tools: [tool("streamed")] });
    return new Response("event: message\ndata: " + JSON.stringify(frame) + "\n\n", { headers: { "content-type": "text/event-stream" } });
  }, 404);
  const bridge = host(api.config);
  expect(JSON.parse((await list(bridge, "stream")).text)).toEqual({ server: "stream", tools: [tool("streamed")] });
  expect((await list(bridge, "stream")).fail).toBe(false);
  expect(api.counts.initialize).toBe(1);
  expect(api.counts["tools/list"]).toBe(1);
});

test("mcp_list combines instructions (<=2 KiB), resources, and tiered tool catalogs", async () => {
  const longInstructions = "Use carefully. " + "x".repeat(3000);
  const small = endpoint("small", ({ method, id, params }) => {
    if (method === "initialize") return Response.json(response(id, {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "small", version: "1" },
      instructions: longInstructions,
    }), { headers: { "mcp-session-id": "small-1" } });
    if (method === "tools/list") return Response.json(response(id, {
      tools: [{ name: "ping", description: "Check health", inputSchema: { type: "object", properties: { q: { type: "string" } } } }],
    }));
    if (method === "resources/list") return Response.json(response(id, {
      resources: [{ uri: "small://guide", name: "Guide", description: "Usage notes" }],
    }));
  });
  const smallData = JSON.parse((await list(host(small.config), "small")).text);
  expect(smallData.server).toBe("small");
  expect(Buffer.byteLength(smallData.instructions, "utf8")).toBeLessThanOrEqual(2048);
  expect(smallData.resources).toEqual([{ uri: "small://guide", name: "Guide", description: "Usage notes" }]);
  expect(smallData.tools[0].inputSchema).toBeDefined();

  // Medium (>6 KiB full, <=12 KiB compact): omits schemas, clips descriptions to ~160 chars
  const mediumTools = Array.from({ length: 24 }, (_, i) => ({
    name: "tool_" + i,
    description: "Desc " + i + " " + "d".repeat(220),
    inputSchema: { type: "object", properties: { a: { type: "string", description: "p".repeat(300) } } },
  }));
  const medium = endpoint("medium", ({ method, id }) => {
    if (method === "tools/list") return Response.json(response(id, { tools: mediumTools }));
  });
  const medData = JSON.parse((await list(host(medium.config), "medium")).text);
  expect(medData.tools).toHaveLength(24);
  expect(medData.tools[0].inputSchema).toBeUndefined();
  expect(medData.tools[0].description.length).toBeLessThanOrEqual(160);

  // Huge (>12 KiB compact): falls back to names-only string[]
  const hugeTools = Array.from({ length: 260 }, (_, i) => ({
    name: "op_" + String(i).padStart(3, "0"),
    description: "Long description for operation " + i + " " + "z".repeat(120),
    inputSchema: { type: "object" },
  }));
  const huge = endpoint("huge", ({ method, id }) => {
    if (method === "tools/list") return Response.json(response(id, { tools: hugeTools }));
  });
  const hugeData = JSON.parse((await list(host(huge.config), "huge")).text);
  expect(hugeData.tools).toHaveLength(260);
  expect(typeof hugeData.tools[0]).toBe("string");
  expect(hugeData.tools[0]).toBe("op_000");
});

test("batch tools lookup returns whole schemas (max 4), listing omitted and missing", async () => {
  const bigProp = "x".repeat(15000);
  const api = endpoint("batch", ({ method, id }) => {
    if (method === "tools/list") return Response.json(response(id, {
      tools: [
        { name: "t1", inputSchema: { type: "object", description: bigProp } },
        { name: "t2", inputSchema: { type: "object", description: bigProp } },
        { name: "t3", inputSchema: { type: "object" } },
        { name: "t5", inputSchema: { type: "object" } },
      ],
    }));
  });
  const bridge = host(api.config);
  const out = await bridge.call("mcp_list", { server: "batch", tools: ["t1", "t2", "t3", "missing_one", "t5"] }, signal());
  expect(out.fail).toBe(false);
  const data = JSON.parse(out.text);
  expect(data.tools.map((t: any) => t.name)).toEqual(["t1", "t3"]);
  expect(data.omitted).toEqual(["t5", "t2"]);
  expect(data.missing).toEqual(["missing_one"]);
});

test("concurrent sibling safety: -32602 and HTTP 500 do not evict or abort sibling calls (1 initialize)", async () => {
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const api = endpoint("sib", async ({ method, id, params }) => {
    if (method === "tools/call" && params.name === "slow_ok") {
      started.resolve();
      await release.promise;
      return Response.json(response(id, { content: [{ type: "text", text: "sibling-ok" }] }));
    }
    if (method === "tools/call" && params.name === "bad_args") {
      return Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "bad params" } });
    }
    if (method === "tools/call" && params.name === "server_err") {
      return failure(500);
    }
  });
  const bridge = host(api.config);
  const sibling = bridge.call("mcp_call", { server: "sib", tool: "slow_ok", arguments: {} }, signal());
  await started.promise;
  const bad = await bridge.call("mcp_call", { server: "sib", tool: "bad_args", arguments: {} }, signal());
  const err500 = await bridge.call("mcp_call", { server: "sib", tool: "server_err", arguments: {} }, signal());
  release.resolve();
  const ok = await sibling;
  expect(bad.fail).toBe(true);
  expect(bad.text).toContain("-32602");
  expect(err500.fail).toBe(true);
  expect(err500.text).toContain("500");
  expect(ok).toEqual({ text: "sibling-ok", imgs: [], fail: false });
  expect(api.counts.initialize).toBe(1);
});

test("self-healing validation errors attach cached schema or known names without extra fetches or replays", async () => {
  let version = 1;
  const api = endpoint("heal", ({ method, id, params }) => {
    if (method === "tools/list") return Response.json(response(id, {
      tools: [{ name: "create_item", inputSchema: { type: "object", required: ["title"], properties: { title: { type: "string" } } } }],
    }));
    if (method === "tools/call" && params.name === "create_item") {
      if (version === 1) return Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "missing title" } });
      return Response.json(response(id, {
        isError: true,
        content: [{ type: "text", text: "Invalid argument 'title' (Accept: application/json, see heal://guide); leaked " + unsafe }],
      }));
    }
    if (method === "tools/call" && params.name === "typo_tool") {
      return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Tool not found" } });
    }
  });
  api.config.headers.push({ name: "Accept", value: "application/json" });
  const bridge = host(api.config);
  await list(bridge, "heal");
  expect(api.counts["tools/list"]).toBe(1);

  // Known tool -32602: attaches cached schema, no refetch, no replay
  const r1 = await bridge.call("mcp_call", { server: "heal", tool: "create_item", arguments: {} }, signal());
  expect(r1.fail).toBe(true);
  expect(r1.text).toContain("Expected schema for create_item");
  expect(r1.text).toContain('"required":["title"]');
  expect(api.counts["tools/list"]).toBe(1);
  expect(api.counts["tools/call"]).toBe(1);

  // Span-level redaction on isError validation preserves Accept header, safe URI, and attaches cached schema
  version = 2;
  const r2 = await bridge.call("mcp_call", { server: "heal", tool: "create_item", arguments: {} }, signal());
  expect(r2.fail).toBe(true);
  expect(r2.text).toContain("Accept: application/json");
  expect(r2.text).toContain("heal://guide");
  expect(r2.text).toContain("Expected schema for create_item");
  expect(r2.text).not.toMatch(/Bearer|credential|private|leaked|abc/i);
  expect(api.counts["tools/list"]).toBe(1);

  // Unknown tool -32601: attaches known names and invalidates cache
  const r3 = await bridge.call("mcp_call", { server: "heal", tool: "typo_tool", arguments: {} }, signal());
  expect(r3.fail).toBe(true);
  expect(r3.text).toContain("Known tools on heal: create_item");
  expect(api.counts["tools/list"]).toBe(1);
  await list(bridge, "heal");
  expect(api.counts["tools/list"]).toBe(2);
});

test("cyclic pagination terminates cleanly and marks catalog incomplete", async () => {
  const api = endpoint("cycle", ({ method, id, params }) => {
    if (method === "tools/list") {
      if (!params?.cursor) return Response.json(response(id, { tools: [tool("a")], nextCursor: "c1" }));
      if (params.cursor === "c1") return Response.json(response(id, { tools: [tool("b")], nextCursor: "c2" }));
      return Response.json(response(id, { tools: [tool("c")], nextCursor: "c1" }));
    }
  });
  const out = await list(host(api.config), "cycle");
  expect(out.fail).toBe(false);
  const data = JSON.parse(out.text);
  expect(data.tools.map((t: any) => t.name)).toEqual(["a", "b", "c"]);
  expect(data.more).toBe(true);
  expect(api.counts["tools/list"]).toBe(3);
});

test("resource reads use other approval kind, block steering, and never retry", async () => {
  const api = endpoint("docs", ({ method, id, params }) => {
    if (method === "resources/read") {
      if (params.uri === "docs://stale") return failure(404);
      return Response.json(response(id, { contents: [{ uri: params.uri, text: "Guide text for " + params.uri }] }));
    }
  });
  const events: any[] = [];
  const bridge = new HostTools([api.config], process.cwd(), mcpApproval(e => events.push(e), async () => true));
  cleanup.push(() => bridge.close());

  const op = mcpOperation("mcp_list", { server: "docs", resource: "docs://guide" });
  expect(op.kind).toBe("resource");
  expect(op.discovery).toBe(false);
  expect(op.steeringAllowed).toBe(false);
  expect(op.retryable).toBe(false);
  expect(op.title).toContain("docs://guide");

  const ok = await bridge.call("mcp_list", { server: "docs", resource: "docs://guide" }, signal());
  expect(ok).toEqual({ text: "Guide text for docs://guide", imgs: [], fail: false });
  expect(events.find(e => e.kind)?.kind).toBe("other");
  expect(events.find(e => e.title)?.title).toContain("docs://guide");

  const stale = await bridge.call("mcp_list", { server: "docs", resource: "docs://stale" }, signal());
  expect(stale.fail).toBe(true);
  expect(api.counts["resources/read"]).toBe(2);
});

test("server names are deduplicated and sorted by code point", () => {
  const mk = (name: string): HostServer => ({ name, type: "http", url: "http://127.0.0.1:1/" + name, headers: [] });
  const bridge = host(mk("zoo"), mk("Alpha"), mk("beta"), mk("zoo"));
  expect(bridge.servers.map(s => s.name)).toEqual(["Alpha", "beta", "zoo"]);
  const enumVals = (bridge.specs()[0].schema as any).properties.server.enum;
  expect(enumVals).toEqual(["Alpha", "beta", "zoo"]);
});

test("boundMcpOutput redacts before cutting, respects 24 KiB UTF-8 on multibyte boundaries, and applies to failures", () => {
  const token = "sk-proj-secret1234567890abcdef";
  const koreanEmoji = "한글테스트🚀".repeat(2500);
  const payload = "HEAD " + token + " " + koreanEmoji + " TAIL " + token;
  for (const fail of [false, true]) {
    const out = boundMcpOutput({ text: payload, fail });
    expect(out.fail).toBe(fail);
    expect(Buffer.byteLength(out.text, "utf8")).toBeLessThanOrEqual(24576);
    expect(out.text).not.toContain(token);
    expect(out.text).toContain("[REDACTED]");
    expect(out.text).toContain("omitted");
    expect(out.text).toContain("Do not repeat a state-changing call");
    // Valid UTF-16 (no unpaired surrogates)
    expect(Buffer.from(out.text, "utf8").toString("utf8")).toBe(out.text);
  }
});

test("redactMcp covers stdio args and URL credentials without masking benign headers", () => {
  const stdioSrv: HostServer = {
    name: "cli", type: "stdio", command: "node",
    args: ["--token", "mySuperSecretArg99", "https://user:urlPass88@host.invalid/p?sig=querySecret77"],
    env: [{ name: "API_KEY", value: "envSecret66" }, { name: "LANG", value: "en_US.UTF-8" }],
  };
  const safe = redactMcp(stdioSrv, "en_US.UTF-8 failed: mySuperSecretArg99 urlPass88 querySecret77 envSecret66", false);
  expect(safe).toContain("en_US.UTF-8");
  expect(safe).not.toMatch(/mySuperSecretArg99|urlPass88|querySecret77|envSecret66/);
});
