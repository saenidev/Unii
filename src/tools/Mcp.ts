// Host tools are offered only to the active T3 turn. Keep transport secrets
// in memory and discover tool schemas on demand instead of filling the chat.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { containsSecret, redact } from "../shared/Privacy.ts";
import { STR, spec } from "./Machine.ts";
import type { Out } from "../models/Agent.ts";

type Pair = { name: string; value: string };
export type HostServer = { name: string } & (
  { type: "http"; url: string; headers: Pair[] } |
  { type?: "stdio"; command: string; args: string[]; env: Pair[] }
);
const record = (pairs: Pair[] = []) => Object.fromEntries(pairs.map(({ name, value }) => [name, value]));
const codePointOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const INSTRUCTIONS_MAX_BYTES = 2048;
const CATALOG_FULL_MAX_BYTES = 6144;
const CATALOG_COMPACT_MAX_BYTES = 12288;
const BATCH_SCHEMA_MAX_BYTES = 22528;
const COMPACT_DESC_CHARS = 160;
const RESOURCE_DESC_CHARS = 120;
const BATCH_TOOLS_MAX = 4;
const PAGE_MAX = 20;
const ITEMS_MAX = 500;
const LIST_DEADLINE_MS = 30000;
const MAX_HOST_BYTES = 8 * 1024 * 1024;
export const MODEL_MCP_MAX_BYTES = 24576;

const loadSdk = () => Promise.all([import("@modelcontextprotocol/sdk/client/index.js"), import("@modelcontextprotocol/sdk/types.js")]);
let sdk: ReturnType<typeof loadSdk> | undefined;
let http: Promise<typeof import("@modelcontextprotocol/sdk/client/streamableHttp.js")> | undefined;
let stdio: Promise<typeof import("@modelcontextprotocol/sdk/client/stdio.js")> | undefined;

const utf8Bytes = (s: string) => Buffer.byteLength(s, "utf8");
const cpBytes = (cp: number) => (cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4);

function sliceUtf8Start(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return "";
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const b = cpBytes(cp);
    if (bytes + b > maxBytes) break;
    bytes += b;
    i += cp > 0xffff ? 2 : 1;
  }
  return text.slice(0, i);
}

function sliceUtf8End(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return "";
  let bytes = 0;
  let i = text.length;
  while (i > 0) {
    let step = 1;
    let cp = text.charCodeAt(i - 1);
    if (cp >= 0xdc00 && cp <= 0xdfff && i >= 2) {
      const hi = text.charCodeAt(i - 2);
      if (hi >= 0xd800 && hi <= 0xdbff) {
        cp = ((hi - 0xd800) << 10) + (cp - 0xdc00) + 0x10000;
        step = 2;
      }
    }
    const b = cpBytes(cp);
    if (bytes + b > maxBytes) break;
    bytes += b;
    i -= step;
  }
  return text.slice(i);
}

function clipChars(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const cps = Array.from(clean);
  if (cps.length <= maxChars) return clean;
  return cps.slice(0, Math.max(0, maxChars - 1)).join("").trimEnd() + "…";
}

function clipUtf8(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  return sliceUtf8Start(text, Math.max(0, maxBytes - 3)).trimEnd() + "…";
}

// Redact first, then bound model-facing MCP outputs to a UTF-8 byte budget
// (75/25 head/tail on code-point boundaries with the marker inside budget).
export function boundMcpOutput(out: Out, maxBytes = MODEL_MCP_MAX_BYTES): Out {
  const safe = redact(out.text);
  const total = utf8Bytes(safe);
  if (total <= maxBytes) return safe === out.text ? out : { ...out, text: safe };
  const makeMarker = (omitted: number) =>
    `\n\n... [truncated: omitted ${omitted} bytes of ${total} total; narrow the query or filter arguments. Do not repeat a state-changing call just to view more output.] ...\n\n`;
  const worstMarker = makeMarker(total);
  const worstMarkerBytes = utf8Bytes(worstMarker);
  if (maxBytes <= worstMarkerBytes) {
    return { ...out, text: sliceUtf8Start(worstMarker.trim(), maxBytes) };
  }
  const budget = maxBytes - worstMarkerBytes;
  const headBudget = Math.floor(budget * 0.75);
  const tailBudget = budget - headBudget;
  let head = sliceUtf8Start(safe, headBudget);
  let tail = sliceUtf8End(safe, tailBudget);
  let omitted = Math.max(0, total - utf8Bytes(head) - utf8Bytes(tail));
  let marker = makeMarker(omitted);
  let combined = head + marker + tail;
  while (utf8Bytes(combined) > maxBytes && tail.length > 0) {
    tail = sliceUtf8End(tail, Math.max(0, utf8Bytes(tail) - 4));
    omitted = Math.max(0, total - utf8Bytes(head) - utf8Bytes(tail));
    marker = makeMarker(omitted);
    combined = head + marker + tail;
  }
  if (utf8Bytes(combined) > maxBytes) combined = sliceUtf8Start(combined, maxBytes);
  return { ...out, text: combined };
}

const SECRET_KEY = /auth|token|key|secret|cookie|session|credential|pass/i;
const SECRET_QUERY = /^(?:sig|signature|key|token|code|secret|auth|pass|api[_-]?key|access[_-]?token|refresh[_-]?token)$/i;
const SECRET_FLAG = /^--?(?:token|api[-_]?key|secret|password|passwd|auth|authorization|header|cookie)$/i;

function addUrlSecrets(raw: string, out: Set<string>) {
  try {
    const u = new URL(raw);
    if (u.password) {
      out.add(u.password);
      try { out.add(decodeURIComponent(u.password)); } catch {}
    }
    if (u.username && u.username.length >= 6) out.add(u.username);
    for (const [k, v] of u.searchParams) {
      if (!v) continue;
      if (SECRET_QUERY.test(k) || (v.length >= 8 && containsSecret(k + "=" + v))) {
        out.add(v);
        try { out.add(decodeURIComponent(v)); } catch {}
      }
    }
  } catch {}
}

function secretLiterals(server: HostServer): string[] {
  const vals = new Set<string>();
  const add = (value: string, force = false) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    const bare = trimmed.replace(/^(?:bearer|basic)\s+/i, "");
    const secretLike = force || containsSecret(trimmed) || /^(?:bearer|basic)\s+/i.test(trimmed);
    if (!secretLike) return;
    if (trimmed.length >= 6) vals.add(trimmed);
    if (bare.length >= 6) vals.add(bare);
  };
  if (server.type === "http") {
    addUrlSecrets(server.url, vals);
    for (const { name, value } of server.headers ?? []) {
      add(value, SECRET_KEY.test(name));
    }
  } else {
    for (const { name, value } of server.env ?? []) {
      add(value, SECRET_KEY.test(name));
    }
    const args = server.args ?? [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (/^[a-z][a-z0-9+.-]{1,18}:\/\//i.test(a)) addUrlSecrets(a, vals);
      const eq = a.indexOf("=");
      if (eq > 0 && SECRET_KEY.test(a.slice(0, eq))) add(a.slice(eq + 1), true);
      if (i > 0 && SECRET_FLAG.test(args[i - 1])) add(a, true);
    }
  }
  return [...vals].sort((a, b) => b.length - a.length);
}

// Span-level redaction preserves actionable errors and safe URIs while masking
// configured credentials, auth headers, and secret-bearing URLs.
export function redactMcp(server: HostServer, text: string, stripQueryUrls = false): string {
  let out = redact(text);
  for (const literal of secretLiterals(server)) {
    if (out.includes(literal)) out = out.replaceAll(literal, "[REDACTED]");
  }
  out = out
    .replace(/\b(?:authorization|proxy-authorization|x-api-key|cookie|set-cookie)\s*:\s*(?:(?:bearer|basic)\s+)?(?:\[REDACTED\]|[^\s,;'"<>]+)/gi, "[REDACTED]")
    .replace(/\bbearer\s+(?:\[REDACTED\]|[a-zA-Z0-9_./+=~-]{6,})/gi, "[REDACTED]");
  if (stripQueryUrls) {
    out = out.replace(/\b(?:https?|wss?):\/\/[^\s'"<>]*(?:@|\?[^\s'"<>]+)/gi, "[REDACTED_URL]");
  }
  return out;
}

function redactJsonValue(server: HostServer, value: unknown): unknown {
  if (typeof value === "string") return redactMcp(server, value, false);
  if (Array.isArray(value)) return value.map(v => redactJsonValue(server, v));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactJsonValue(server, v)]));
  }
  return value;
}

export type McpOp = {
  kind: "list" | "schema" | "resource" | "call";
  discovery: boolean;
  steeringAllowed: boolean;
  retryable: boolean;
  title: string;
};

// Single classifier across approval kind/title, steering admission, and retry.
export function mcpOperation(name: string, args: any): McpOp {
  const serverName = typeof args?.server === "string" && args.server ? args.server : "server";
  if (name === "mcp_list") {
    const resource = typeof args?.resource === "string" ? args.resource.trim() : "";
    if (resource) {
      return {
        kind: "resource",
        discovery: false,
        steeringAllowed: false,
        retryable: false,
        title: serverName + " · read " + resource.slice(0, 120),
      };
    }
    const batch = Array.isArray(args?.tools)
      ? args.tools.filter((t: unknown): t is string => typeof t === "string" && t.trim().length > 0)
      : [];
    if (batch.length) {
      const names = [...new Set([...(typeof args?.tool === "string" && args.tool ? [args.tool] : []), ...batch])];
      return {
        kind: "schema",
        discovery: true,
        steeringAllowed: true,
        retryable: true,
        title: serverName + " · " + names.slice(0, BATCH_TOOLS_MAX).join(", ").slice(0, 120),
      };
    }
    if (typeof args?.tool === "string" && args.tool) {
      return {
        kind: "schema",
        discovery: true,
        steeringAllowed: true,
        retryable: true,
        title: serverName + " · " + args.tool,
      };
    }
    return {
      kind: "list",
      discovery: true,
      steeringAllowed: true,
      retryable: true,
      title: serverName + " · list tools",
    };
  }
  const toolName = typeof args?.tool === "string" && args.tool ? args.tool : "call";
  const isCaps = serverName === "t3-code" && toolName === "orchestrator_capabilities";
  return {
    kind: "call",
    discovery: isCaps,
    steeringAllowed: false,
    retryable: false,
    title: serverName + " · " + toolName,
  };
}

// A turn may issue several requests together. Only the last waiter leaving
// should cancel their shared handshake, paginated list or schema search.
class Shared<T> {
  private controller = new AbortController();
  private waiting = 0;
  private settled = false;
  readonly promise: Promise<T>;
  constructor(start: (signal: AbortSignal) => Promise<T>) {
    this.promise = start(this.controller.signal).finally(() => { this.settled = true; });
  }
  get cancelled() { return this.controller.signal.aborted; }
  cancel() { if (!this.settled) this.controller.abort(); }

  async wait(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.settled) return this.promise;
    this.waiting++;
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([this.promise, cancelled.promise]);
    } finally {
      signal.removeEventListener("abort", abort);
      if (!--this.waiting) this.cancel();
    }
  }
}

// The SDK keeps listeners on request signals and sends the abort reason to
// the server. Detach finished requests and never forward a caller's reason.
async function scoped<T>(signal: AbortSignal, run: (local: AbortSignal) => Promise<T>) {
  signal.throwIfAborted();
  const local = new AbortController();
  const cancel = () => local.abort();
  signal.addEventListener("abort", cancel, { once: true });
  try { return await run(local.signal); }
  finally { signal.removeEventListener("abort", cancel); }
}

type Tool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];
type Resource = Awaited<ReturnType<Client["listResources"]>>["resources"][number];
type Schema = { name: string; description?: string; inputSchema?: unknown; annotations?: unknown };
type PageResult<T> = { items: T[]; incomplete: boolean };
type Connection = {
  opening: Shared<Client>;
  list?: Shared<PageResult<Tool>>;
  resources?: Shared<PageResult<Resource>>;
  searches: Map<string, Shared<Schema | undefined>>;
  cachedTools?: Tool[];
  cachedSearches: Map<string, Schema>;
  error?: unknown;
  stderr: string;
};

// stderr can include arbitrary credentials, even split across chunks. Only
// report known diagnostics from the tail, never interpolate child output.
const hints = ["Permission denied", "Host key verification failed", "Could not resolve hostname",
  "Connection refused", "Connection timed out", "No route to host", "Connection reset",
  "Bad configuration option", "No such file or directory", "command not found", "Cannot find module",
  "ModuleNotFoundError", "SyntaxError", "Invalid configuration", "Missing required environment variable"];

class SetupError extends Error {}

function safeLabel(server: HostServer) {
  return /^[\w. -]{1,100}$/.test(server.name) && !/bearer\s/i.test(server.name) && !containsSecret(server.name)
    ? server.name : "server";
}

function diagnostic(server: HostServer, error: unknown, stderr = "") {
  if (error instanceof SetupError) return { text: error.message, fail: true, retry: false, evict: true };
  const e = error as { code?: number | string; status?: number; name?: string; message?: string; cause?: {code?: string} } | undefined;
  const code = e?.status ?? e?.code ?? e?.cause?.code;
  const message = typeof e?.message === "string" ? e.message : "";
  const label = safeLabel(server);
  const failure = (reason: string, retry = false, evict = false) => ({ text: "MCP " + label + " · " + reason, fail: true, retry, evict });
  if (e?.name === "AbortError" || code === "ABORT_ERR") return failure("Request cancelled.", false, false);
  if (code === 401 || e?.name === "UnauthorizedError" || e?.constructor?.name === "UnauthorizedError")
    return failure("HTTP 401 Unauthorized. Sign in to this server in T3 Code MCP Gateway or check its authentication headers.", false, true);
  if (code === 403) return failure("HTTP 403 Forbidden. Check the account's permissions and OAuth scopes in T3 Code.", false, false);
  if (code === -32001 || code === 408 || code === 504 || e?.name === "TimeoutError" || code === "ETIMEDOUT" ||
    (typeof code !== "number" && /timed? ?out/i.test(message)))
    return failure("Request timed out. If this was a state-changing call, check whether it took effect before retrying.", false, false);
  const stale = /stale session|session (?:expired|not found)|invalid session|no valid session/i.test(message);
  if (typeof code === "number" && code >= 400 && code <= 599) {
    const staleHttp = code === 404 || code === 410 || (code === 400 && stale);
    const note = stale ? " The gateway rejected the session before executing." : "";
    return failure("HTTP " + code + ". Check the MCP endpoint and gateway session." + note, staleHttp, staleHttp);
  }
  const dropped = stale ||
    /^(ECONNRESET|EPIPE|ECONNABORTED|UND_ERR_SOCKET)$/.test(String(code)) ||
    /not connected|connection (?:closed|lost|reset)|socket (?:hang up|closed)|SSE stream disconnected|fetch failed/i.test(message);
  if (typeof code === "number" && code < -1 && !dropped)
    return failure("JSON-RPC error " + code + ". Check the tool name, schema and arguments.", false, false);
  if (server.type !== "http") {
    const reason = code === "ENOENT" || code === "EACCES" ? "Could not spawn stdio server (" + code + ")." : "Stdio server exited or disconnected.";
    return failure(reason + (hints.includes(stderr) ? " stderr: " + stderr + "." : " Check the command, environment and SSH access."), dropped, true);
  }
  return failure("Transport connection failed. Check the server, gateway and network.", dropped, true);
}

const VALIDATION_ERROR = /invalid (?:arg|param|input|schema|type|value|format)|missing required|required (?:field|param|property|arg)|unknown (?:tool|field|param|arg|property)|validation (?:error|failed)|unexpected (?:field|param|arg|property)|unrecognized key|tool .* not found/i;

function selfHealHint(entry: Connection, server: HostServer, toolName: string, methodNotFound: boolean): string {
  const known = entry.cachedTools?.find(t => t.name === toolName) ?? entry.cachedSearches.get(toolName);
  if (known && !methodNotFound) {
    if (known.inputSchema === undefined) return "";
    const schema = JSON.stringify(redactJsonValue(server, known.inputSchema));
    if (utf8Bytes(schema) > 4096) return "";
    return "\nExpected schema for " + toolName + ": " + schema;
  }
  const names = entry.cachedTools?.map(t => t.name);
  entry.list = undefined;
  entry.cachedTools = undefined;
  entry.searches.clear();
  entry.cachedSearches.clear();
  if (!names?.length) return "";
  return "\nKnown tools on " + safeLabel(server) + ": " + clipUtf8(names.join(", "), 2048);
}

async function paginate<T>(
  fetchPage: (cursor: string | undefined, signal: AbortSignal) => Promise<{ items: T[]; nextCursor?: string }>,
  signal: AbortSignal,
  deadlineMs = LIST_DEADLINE_MS,
): Promise<PageResult<T>> {
  const deadline = AbortSignal.timeout(deadlineMs);
  const stop = AbortSignal.any([signal, deadline]);
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  let incomplete = false;
  do {
    if (pages >= PAGE_MAX || items.length >= ITEMS_MAX) { incomplete = true; break; }
    pages++;
    let batch: { items: T[]; nextCursor?: string };
    try {
      batch = await scoped(stop, local => fetchPage(cursor, local));
    } catch (error) {
      if (deadline.aborted && !signal.aborted && items.length > 0) {
        return { items, incomplete: true };
      }
      throw error;
    }
    const room = ITEMS_MAX - items.length;
    if (batch.items.length > room) {
      items.push(...batch.items.slice(0, room));
      incomplete = true;
      break;
    }
    items.push(...batch.items);
    const next = batch.nextCursor;
    if (!next) break;
    if (seen.has(next)) { incomplete = true; break; }
    seen.add(next);
    cursor = next;
  } while (cursor);
  return { items, incomplete };
}

type Approval = boolean | ((out: Out) => void);

// Hints are trusted host configuration. Never take prompt text from a
// workspace, a transport definition or the server's self-description.
export function readServerHints(file?: string) {
  const hints = new Map([["t3-code", "T3 projects, threads and development tools"]]);
  if (!file && process.env.UNII_TEST_ISOLATED) return hints;
  file ??= join(homedir(), ".config/uniichat/integrations.json");
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size > 16384 || info.uid !== process.getuid?.() || (info.mode & 0o077)) return hints;
    const entries = JSON.parse(readFileSync(file, "utf8"))?.mcpHints;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return hints;
    for (const [name, text] of Object.entries(entries)) {
      if (hints.size >= 17) break;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name) || hints.has(name) ||
          typeof text !== "string" || !text.trim() || text.length > 120 ||
          /[\p{C}\p{Zl}\p{Zp}<>]/u.test(text) || containsSecret(name + " " + text)) continue;
      hints.set(name, text.trim());
    }
  } catch { /* Missing or malformed optional configuration leaves built-ins only. */ }
  return hints;
}

export class HostTools {
  // The scoped client owns both the T3 approval prompt and the MCP client.
  // Older relays use forward only after the server receives an approval.
  clientCall?: (name: string, args: any, signal: AbortSignal) => Promise<Out>;
  forward?: (name: string, args: any, signal: AbortSignal) => Promise<Out>;
  readonly servers: HostServer[];
  private clients = new Map<string, Connection>();
  private generation = 0;
  constructor(servers: HostServer[], readonly cwd: string,
    readonly permit: (title: string, input: object, signal: AbortSignal, discovery: boolean) => Promise<Approval>,
    readonly extended = true) {
    const unique = new Map<string, HostServer>();
    for (const s of servers) if (!unique.has(s.name)) unique.set(s.name, s);
    this.servers = [...unique.values()].sort((a, b) => codePointOrder(a.name, b.name));
  }

  private hints?: ReadonlyMap<string, string>;
  discoveryHint(serverHints?: ReadonlyMap<string, string>) {
    if (!this.servers.length) return "";
    const descriptions = serverHints ?? (this.hints ??= readServerHints());
    const hints = this.servers.flatMap(({ name }) => {
      const hint = descriptions.get(name);
      return hint ? [name + " (" + hint + ")"] : [];
    });
    return [
      "Use mcp_list with an enabled server to discover tools and schemas, then mcp_call. Before asking the user for facts, consult relevant read tools when permitted. Respect explicit opt-outs and permissions. Never write automatically.",
      ...hints,
    ].join("\n");
  }

  specs() {
    const servers = this.servers.map(s => s.name);
    if (!servers.length) return [];
    const server = { type: "string", enum: servers };
    const listProps = this.extended
      ? { server, tool: STR, tools: { type: "array", items: STR, maxItems: BATCH_TOOLS_MAX }, resource: STR }
      : { server, tool: STR };
    const listDesc = this.extended
      ? "Inspect a T3 Code MCP server. Omit tool/tools/resource to list instructions, resources and tools (inlining schemas when compact). Pass tool or up to 4 tools for full schemas, or resource to read a resource URI."
      : "List available tools from a T3 Code MCP server. Provide a tool name to read its full schema.";
    return [
      spec("mcp_list", listDesc, listProps, ["server"]),
      spec("mcp_call", "Call a T3 Code MCP tool using the exact schema returned by mcp_list.", { server, tool: STR, arguments: { type: "object", additionalProperties: true } }, ["server", "tool", "arguments"]),
    ];
  }

  async connect(server: HostServer, signal?: AbortSignal, log = { stderr: "" }) {
    try {
      return await this.open(server, signal, log);
    } catch (error) {
      if (signal?.aborted) throw new DOMException("MCP request cancelled.", "AbortError");
      throw new SetupError(diagnostic(server, error, log.stderr).text);
    }
  }

  private async open(server: HostServer, signal: AbortSignal | undefined, log: { stderr: string }) {
    signal?.throwIfAborted();
    const [{ Client }] = await (sdk ??= loadSdk());
    const client = new Client({ name: "Unii", version: "1.0.0" });
    let transport: Transport;
    if (server.type === "http") {
      const { StreamableHTTPClientTransport } = await (http ??= import("@modelcontextprotocol/sdk/client/streamableHttp.js"));
      transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: record(server.headers) },
        // Some POST-only gateways return 404 or 501 instead of the MCP
        // optional notification stream's 405. POST failures still propagate.
        fetch: async (url, init) => {
          const response = await fetch(url, init);
          if (init?.method !== "GET" || ![404, 501].includes(response.status)) return response;
          await response.body?.cancel();
          return new Response(null, { status: 405 });
        },
      });
    } else {
      const { StdioClientTransport, getDefaultEnvironment } = await (stdio ??= import("@modelcontextprotocol/sdk/client/stdio.js"));
      const env = getDefaultEnvironment();
      for (const key of ["SSH_AUTH_SOCK", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) {
        const value = process.env[key];
        if (value !== undefined && !value.startsWith("()")) env[key] = value;
      }
      const child = new StdioClientTransport({ command: server.command, args: server.args, env: { ...env, ...record(server.env) },
        cwd: this.cwd, stderr: "pipe" });
      let tail = "";
      child.stderr?.on("data", chunk => {
        tail = (tail + chunk).slice(-2048).toLowerCase();
        log.stderr = hints.find(h => tail.includes(h.toLowerCase())) ?? "";
      });
      transport = child;
    }
    // Client.connect's request timeout doesn't cover the initialized notification.
    const timeout = AbortSignal.timeout(15000);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    stop.throwIfAborted();
    const close = () => { void client.close().catch(() => {}); };
    // A malformed stdio frame can trigger onerror without rejecting initialize.
    let setupError: Error | undefined;
    client.onerror = error => { setupError ??= error; close(); };
    stop.addEventListener("abort", close, { once: true });
    try {
      await scoped(stop, signal => client.connect(transport, { signal, timeout: 15000 }));
      stop.throwIfAborted();
      if (setupError) throw setupError;
      return client;
    } catch (error) {
      close();
      throw stop.aborted ? stop.reason : setupError ?? error;
    } finally {
      client.onerror = undefined;
      stop.removeEventListener("abort", close);
    }
  }

  private async evict(name: string, entry: Connection) {
    if (this.clients.get(name)?.opening.promise !== entry.opening.promise) return;
    this.clients.delete(name);
    entry.opening.cancel();
    await entry.opening.promise.then(client => client.close()).catch(() => {});
  }

  private connection(server: HostServer) {
    const cached = this.clients.get(server.name);
    if (cached && !cached.opening.cancelled) return cached;
    const entry: Connection = { stderr: "", searches: new Map(), cachedSearches: new Map(), opening: new Shared(async signal => {
      const [, types] = await (sdk ??= loadSdk());
      const client = await this.connect(server, signal, entry);
      client.setNotificationHandler(types.ToolListChangedNotificationSchema, () => {
        entry.list = undefined;
        entry.cachedTools = undefined;
        entry.searches.clear();
        entry.cachedSearches.clear();
      });
      if (types.ResourceListChangedNotificationSchema) {
        client.setNotificationHandler(types.ResourceListChangedNotificationSchema, () => {
          entry.resources = undefined;
        });
      }
      client.onclose = () => { void this.evict(server.name, entry); };
      client.onerror = error => {
        // The SDK reports a late response after cancellation as an unknown id.
        if (error.message.startsWith("Received a response for an unknown message ID:")) return;
        // StreamableHTTPClientTransport fires onerror before rethrowing POST failures.
        // Only evict on fatal/stale transport errors so sibling calls survive.
        if (!diagnostic(server, error, entry.stderr).evict) return;
        entry.error ??= error;
        void this.evict(server.name, entry);
      };
      return client;
    }) };
    this.clients.set(server.name, entry);
    void entry.opening.promise.catch(() => this.evict(server.name, entry));
    return entry;
  }

  private listTools(entry: Connection, client: Client) {
    if (!entry.list || entry.list.cancelled) {
      const shared = new Shared(async signal => {
        const res = await paginate(async (cursor, local) => {
          const batch = await client.listTools({ cursor }, { signal: local });
          return { items: batch.tools, nextCursor: batch.nextCursor };
        }, signal);
        entry.cachedTools = res.items;
        return res;
      });
      entry.list = shared;
      void shared.promise.catch(() => { if (entry.list === shared) entry.list = undefined; });
    }
    return entry.list;
  }

  private listResources(entry: Connection, client: Client) {
    if (!entry.resources || entry.resources.cancelled) {
      const shared = new Shared(async signal => {
        try {
          return await paginate(async (cursor, local) => {
            const batch = await client.listResources({ cursor }, { signal: local });
            return { items: batch.resources, nextCursor: batch.nextCursor };
          }, signal);
        } catch (error) {
          const code = (error as { code?: number })?.code;
          if (code === -32601) return { items: [], incomplete: false };
          throw error;
        }
      });
      entry.resources = shared;
      void shared.promise.catch(() => { if (entry.resources === shared) entry.resources = undefined; });
    }
    return entry.resources;
  }

  private async lookupTool(
    entry: Connection,
    client: Client,
    server: HostServer,
    tools: Tool[],
    initial: Shared<PageResult<Tool>>,
    toolName: string,
    signal: AbortSignal,
  ): Promise<{ found?: Schema; tools: Tool[] }> {
    let found: Schema | undefined = tools.find(t => t.name === toolName);
    if (!found && server.name === "t3-code" && tools.some(t => t.name === "tool_search")) {
      let search = entry.searches.get(toolName);
      if (!search || search.cancelled) {
        const created = new Shared(async s => {
          const result = await client.callTool({ name: "tool_search", arguments: { query: toolName } }, undefined, { signal: s });
          const data = result.structuredContent as { tools?: Schema[] } | undefined;
          const hit = data?.tools?.find(t => t.name === toolName);
          if (hit?.inputSchema) {
            entry.cachedSearches.set(toolName, hit);
            return hit;
          }
          // Some T3 versions expose the tool only on the next list.
          if (entry.list === initial) entry.list = undefined;
          const refreshed = await this.listTools(entry, client).wait(s);
          tools = refreshed.items;
          const next = tools.find(t => t.name === toolName);
          if (next) entry.cachedSearches.set(toolName, next);
          return next;
        });
        search = created;
        entry.searches.set(toolName, search);
        void created.promise.catch(() => { if (entry.searches.get(toolName) === created) entry.searches.delete(toolName); });
      }
      found = await search.wait(signal);
      if (!found && entry.searches.get(toolName) === search) entry.searches.delete(toolName);
    }
    return { found, tools };
  }

  private async readResource(client: Client, server: HostServer, uri: string, signal: AbortSignal): Promise<Out> {
    const result = await scoped(signal, local => client.readResource({ uri }, { signal: local, timeout: 60000 }));
    const contents = Array.isArray(result.contents) ? result.contents : [];
    const texts: string[] = [];
    const imgs: { type: string; data: string }[] = [];
    for (const item of contents) {
      if ("text" in item && typeof item.text === "string") {
        texts.push(item.text);
      } else if ("blob" in item && typeof item.blob === "string") {
        if (item.mimeType?.startsWith("image/")) imgs.push({ type: item.mimeType, data: item.blob });
        else texts.push(`[binary resource ${item.mimeType || "application/octet-stream"}, ${Buffer.byteLength(item.blob, "base64")} bytes]`);
      }
    }
    const raw = texts.join("\n") || (imgs.length ? "" : "(empty resource)");
    if (utf8Bytes(raw) > MAX_HOST_BYTES) {
      return { text: "MCP " + safeLabel(server) + " · Response exceeded 8 MiB safety limit. Narrow the query or filter arguments.", fail: true };
    }
    return { text: redactMcp(server, raw, false), imgs, fail: false };
  }

  private async discover(entry: Connection, client: Client, server: HostServer, args: any, signal: AbortSignal): Promise<Out> {
    const resourceUri = typeof args.resource === "string" ? args.resource.trim() : "";
    if (resourceUri) return this.readResource(client, server, resourceUri, signal);

    const initial = this.listTools(entry, client);
    let listRes = await initial.wait(signal);
    let tools = listRes.items;

    const batchInput = Array.isArray(args.tools)
      ? args.tools.filter((t: unknown): t is string => typeof t === "string" && t.trim().length > 0).map((t: string) => t.trim())
      : [];
    const singleTool = typeof args.tool === "string" ? args.tool.trim() : "";

    if (batchInput.length) {
      const requested = [...new Set([...(singleTool ? [singleTool] : []), ...batchInput])];
      const toFetch = requested.slice(0, BATCH_TOOLS_MAX);
      const omitted = requested.slice(BATCH_TOOLS_MAX);
      const included: unknown[] = [];
      const missing: string[] = [];
      for (const name of toFetch) {
        const res = await this.lookupTool(entry, client, server, tools, initial, name, signal);
        tools = res.tools;
        if (!res.found) { missing.push(name); continue; }
        const redacted = redactJsonValue(server, res.found);
        const candidate = {
          server: server.name,
          tools: [...included, redacted],
          ...(omitted.length ? { omitted } : {}),
          ...(missing.length ? { missing } : {}),
        };
        if (included.length > 0 && utf8Bytes(JSON.stringify(candidate)) > BATCH_SCHEMA_MAX_BYTES) {
          omitted.push(name);
        } else {
          included.push(redacted);
        }
      }
      const payload = {
        server: server.name,
        tools: included,
        ...(omitted.length ? { omitted } : {}),
        ...(missing.length ? { missing } : {}),
      };
      return { text: JSON.stringify(payload), fail: included.length === 0 };
    }

    if (singleTool) {
      const res = await this.lookupTool(entry, client, server, tools, initial, singleTool, signal);
      tools = res.tools;
      const out = res.found
        ? redactJsonValue(server, res.found)
        : { error: "Tool unavailable", available: tools.map(t => t.name) };
      return { text: JSON.stringify(out), fail: !res.found };
    }

    // Server-level catalog: instructions (<=2 KiB), resources (if advertised),
    // and tiered tool list (full <=6 KiB, compact <=12 KiB, else names-only).
    const rawInstructions = client.getInstructions();
    const instructions = typeof rawInstructions === "string" && rawInstructions.trim()
      ? clipUtf8(redactMcp(server, rawInstructions.trim(), false), INSTRUCTIONS_MAX_BYTES)
      : undefined;
    const resList = client.getServerCapabilities()?.resources
      ? await this.listResources(entry, client).wait(signal)
      : { items: [] as Resource[], incomplete: false };
    const resources = resList.items.map(r => ({
      uri: redactMcp(server, r.uri, false),
      ...(r.name ? { name: redactMcp(server, r.name, false) } : {}),
      ...(r.description ? { description: clipChars(redactMcp(server, r.description, false), RESOURCE_DESC_CHARS) } : {}),
    }));
    const more = listRes.incomplete || resList.incomplete;
    const base = {
      server: server.name,
      ...(instructions ? { instructions } : {}),
      ...(resources.length ? { resources } : {}),
      ...(more ? { more: true } : {}),
    };
    const full = JSON.stringify({ ...base, tools: tools.map(t => redactJsonValue(server, t)) });
    if (utf8Bytes(full) <= CATALOG_FULL_MAX_BYTES) return { text: full, fail: false };
    const compact = JSON.stringify({
      ...base,
      tools: tools.map(t => ({
        name: t.name,
        ...(t.description ? { description: clipChars(redactMcp(server, t.description, false), COMPACT_DESC_CHARS) } : {}),
      })),
    });
    if (utf8Bytes(compact) <= CATALOG_COMPACT_MAX_BYTES) return { text: compact, fail: false };
    const namesOnly = JSON.stringify({ ...base, tools: tools.map(t => t.name) });
    return { text: namesOnly, fail: false };
  }

  async call(name: string, args: any, signal: AbortSignal): Promise<Out> {
    const server = this.servers.find(s => s.name === args.server);
    if (!server) return { text: "Unknown T3 server", fail: true };
    if (!this.extended && name === "mcp_list" && (args.tools != null || args.resource != null)) {
      return { text: "Batch schema lookup and MCP resource reads require an updated Mac relay.", fail: true };
    }
    const generation = this.generation;
    let permit: Approval = false;
    let out: Out = { text: "MCP request cancelled.", fail: true };
    try {
      if (signal.aborted) return out;
      if (this.clientCall) return await this.clientCall(name, args, signal);
      const op = mcpOperation(name, args);
      permit = await this.permit(op.title, args, signal, op.discovery);
      if (signal.aborted || generation !== this.generation) return out;
      if (!permit) return { text: "Declined by T3 Code.", fail: true };
      if (this.forward) out = await this.forward(name, args, signal);
      else out = await this.request(server, name, args, op, signal, generation);
    } catch (error) {
      if (!signal.aborted) out = { text: diagnostic(server, error).text, fail: true };
    } finally {
      if (typeof permit === "function") permit(out);
    }
    return out;
  }

  private async request(server: HostServer, name: string, args: any, op: McpOp, signal: AbortSignal, generation: number): Promise<Out> {
    for (let attempt = 0; ; attempt++) {
      const entry = this.connection(server);
      let connected = false;
      try {
        const client = await entry.opening.wait(signal);
        connected = true;
        if (generation !== this.generation) return { text: "MCP request cancelled.", fail: true };
        signal.throwIfAborted();
        if (name === "mcp_list") return await this.discover(entry, client, server, args, signal);
        const result = await scoped(signal, local =>
          client.callTool({ name: args.tool, arguments: args.arguments }, undefined, { signal: local, timeout: 600000 }));
        const parts = Array.isArray(result.content) ? result.content : [];
        const text = server.name === "t3-code" && result.structuredContent != null
          ? JSON.stringify(result.structuredContent)
          : parts.filter(p => p.type === "text").map(p => p.text).join("\n");
        const output = text || JSON.stringify(result.structuredContent ?? "(no text)");
        if (utf8Bytes(output) > MAX_HOST_BYTES) {
          return { text: "MCP " + safeLabel(server) + " · Response exceeded 8 MiB safety limit. Narrow the query or filter arguments.", fail: true };
        }
        const safe = redactMcp(server, output, !!result.isError);
        if (result.isError) {
          const hint = typeof args.tool === "string" && VALIDATION_ERROR.test(safe)
            ? selfHealHint(entry, server, args.tool, /unknown tool|tool .* not found/i.test(safe))
            : "";
          return { text: safe + hint, fail: true };
        }
        const imgs = parts.filter(p => p.type === "image").map(p => ({ type: p.mimeType, data: p.data }));
        return { text: safe, imgs, fail: false };
      } catch (error) {
        if (signal.aborted || generation !== this.generation) {
          if (entry.opening.cancelled) void this.evict(server.name, entry);
          return { text: "MCP request cancelled.", fail: true };
        }
        const d = diagnostic(server, entry.error ?? error, entry.stderr);
        if (!connected || d.evict || entry.error) void this.evict(server.name, entry);
        if (connected && op.retryable && !attempt && d.retry) continue;
        const code = (error as { code?: number })?.code;
        const hint = connected && !entry.error && name === "mcp_call" && typeof args.tool === "string" && (code === -32602 || code === -32601)
          ? selfHealHint(entry, server, args.tool, code === -32601)
          : "";
        return { text: d.text + hint, fail: true };
      }
    }
  }

  async close() {
    this.generation++;
    await Promise.allSettled(Array.from(this.clients, ([name, entry]) => this.evict(name, entry)));
  }
}
