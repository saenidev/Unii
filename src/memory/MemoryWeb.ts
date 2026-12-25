// Read-only memory over HTTPS for apps that run elsewhere. Cloudflare Access
// is the OAuth server: it signs the owner in and adds a short-lived token to
// each request. This server trusts only that token, never the network path,
// a client's own Authorization header or an unverified email header.
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { memoryTools } from "./MemoryMcp.ts";
import { AccountReader } from "./MemoryReader.ts";

export type WebConfig = { listen: string; port: number; host: string; emails: string[]; team: string; audience: string };

// Every setting is required. A missing one stops the start, so a mistake in
// the settings can't leave an open door.
export function webConfig(env: Record<string, string | undefined>): WebConfig {
  const need = (name: string, shape: RegExp) => {
    const value = (env[name] ?? "").trim().toLowerCase();
    if (!shape.test(value)) throw Error("Set " + name + " before serving memory over the web.");
    return value;
  };
  return {
    listen: need("UNII_WEB_LISTEN", /^[0-9a-f.:]+$/),
    port: Number(need("UNII_WEB_PORT", /^[1-9]\d{3,4}$/)),
    host: need("UNII_WEB_HOST", /^[a-z0-9-]+(\.[a-z0-9-]+)+$/),
    emails: need("UNII_WEB_EMAILS", /^[^\s@,]+@[^\s@,]+(\s*,\s*[^\s@,]+@[^\s@,]+)*$/).split(",").map(e => e.trim()),
    team: need("CF_ACCESS_TEAM_DOMAIN", /^[a-z0-9-]+\.cloudflareaccess\.com$/),
    audience: need("CF_ACCESS_AUD", /^[0-9a-f]{64}$/),
  };
}

const PER_MINUTE = 60;
const refuse = (status: number, text: string, headers = {}) =>
  new Response(text, { status, headers: { "Cache-Control": "no-store", ...headers } });

export function webHandler(source: { home: string; account: string }, config: WebConfig,
  keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(`https://${config.team}/cdn-cgi/access/certs`)),
  log: (line: object) => void = line => console.log(JSON.stringify(line))) {
  // One reader for all requests. It keeps the search index warm and checks
  // the account again on every read.
  const reader = new AccountReader(source.home, source.account);
  let recent: number[] = [];

  async function owner(req: Request) {
    const token = req.headers.get("cf-access-jwt-assertion");
    if (!token) return;
    try {
      const { payload } = await jwtVerify(token, keys, { algorithms: ["RS256"], audience: config.audience,
        issuer: "https://" + config.team, requiredClaims: ["exp", "email"], clockTolerance: 30 });
      const email = String(payload.email).toLowerCase();
      return config.emails.includes(email) ? email : undefined;
    } catch (e) {
      log({ at: new Date().toISOString(), refused: (e as { code?: string }).code ?? "token" });
    }
  }

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname !== "/mcp") return refuse(404, "Not found");
    // A page can't reach this by rebinding its own name to our address.
    if ((req.headers.get("host") ?? "").toLowerCase().replace(/:\d+$/, "") !== config.host) return refuse(403, "Forbidden");
    const email = await owner(req);
    if (!email) return refuse(403, "Forbidden");
    // No sessions and nothing to push, so there is no stream to open or end.
    if (req.method !== "POST") return refuse(405, "Method not allowed", { Allow: "POST" });
    const now = Date.now();
    recent = recent.filter(at => at > now - 60000);
    if (recent.length >= PER_MINUTE) return refuse(429, "Too many requests", { "Retry-After": "60" });
    recent.push(now);

    const server = memoryTools({ ...source, reader }, false, true,
      (tool, ok) => log({ at: new Date(now).toISOString(), email, tool, ok, ms: Date.now() - now }));
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: 65536 });
    try {
      await server.connect(transport);
      const res = await transport.handleRequest(req);
      const body = await res.arrayBuffer();
      const headers = new Headers(res.headers);
      headers.set("Cache-Control", "no-store");
      return new Response(body.byteLength ? body : null, { status: res.status, headers });
    } finally {
      await server.close();
    }
  };
}

export function serveWeb(home: string, account: string, env = process.env) {
  const config = webConfig(env);
  const fetch = webHandler({ home, account }, config);
  const server = Bun.serve({ hostname: config.listen, port: config.port, maxRequestBodySize: 65536, development: false,
    fetch, error: () => refuse(500, "Internal error") });
  console.log(`Read-only memory for https://${config.host}/mcp on ${config.listen}:${server.port}`);
  return server;
}
