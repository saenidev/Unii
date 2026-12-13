// Host tools are offered only to the active T3 turn. Keep transport secrets
// in memory and discover tool schemas on demand instead of filling the chat.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { STR, spec } from "./Machine.ts";
import type { Out } from "./Agent.ts";

type Pair = { name: string; value: string };
export type HostServer = { name: string } & (
  { type: "http"; url: string; headers: Pair[] } |
  { type?: "stdio"; command: string; args: string[]; env: Pair[] }
);
const record = (pairs: Pair[] = []) => Object.fromEntries(pairs.map(({ name, value }) => [name, value]));

export class HostTools {
  // The scoped client owns both the T3 approval prompt and the MCP client.
  // Older relays use forward only after the server receives an approval.
  clientCall?: (name: string, args: any, signal: AbortSignal) => Promise<Out>;
  forward?: (name: string, args: any, signal: AbortSignal) => Promise<Out>;
  clients = new Map<string, Promise<Client>>();
  constructor(readonly servers: HostServer[], readonly cwd: string,
    readonly permit: (title: string, input: object, signal: AbortSignal, discovery: boolean) => Promise<boolean>) {}

  specs() {
    const servers = this.servers.map(s => s.name);
    if (!servers.length) return [];
    const server = { type: "string", enum: servers };
    return [
      spec("mcp_list", "List available tools from a T3 Code MCP server. Provide a tool name to read its full schema.", { server, tool: STR }, ["server"]),
      spec("mcp_call", "Call a T3 Code MCP tool using the exact schema returned by mcp_list.", { server, tool: STR, arguments: { type: "object", additionalProperties: true } }, ["server", "tool", "arguments"]),
    ];
  }

  async connect(server: HostServer) {
    const client = new Client({ name: "Unii", version: "1.0.0" });
    const transport = server.type === "http"
      ? new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: record(server.headers) } })
      : new StdioClientTransport({ command: server.command, args: server.args, env: { PATH: process.env.PATH ?? "", ...record(server.env) },
          cwd: this.cwd, stderr: "ignore" });
    try {
      await client.connect(transport, { timeout: 15000 });
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  async call(name: string, args: any, signal: AbortSignal): Promise<Out> {
    const server = this.servers.find(s => s.name === args.server);
    if (!server) return { text: "Unknown T3 server", fail: true };
    if (this.clientCall) return this.clientCall(name, args, signal);
    const title = server.name + " · " + (args.tool || "list tools");
    const discovery = server.name === "t3-code" && (name === "mcp_list" || args.tool === "orchestrator_capabilities");
    if (!await this.permit(title, args, signal, discovery)) return { text: "Declined by T3 Code.", fail: true };
    signal.throwIfAborted();
    if (this.forward) return this.forward(name, args, signal);
    try {
      if (!this.clients.has(server.name)) this.clients.set(server.name, this.connect(server));
      const client = await this.clients.get(server.name)!;
      const list = async () => {
        const tools = [];
        let cursor: string | undefined;
        do {
          const batch = await client.listTools({ cursor }, { signal });
          tools.push(...batch.tools);
          cursor = batch.nextCursor;
        } while (cursor);
        return tools;
      };
      if (name === "mcp_list") {
        let tools = await list();
        if (server.name === "t3-code" && args.tool && !tools.some(t => t.name === args.tool) && tools.some(t => t.name === "tool_search")) {
          // Some T3 versions defer tools until a search exposes their schemas.
          const result = await client.callTool({ name: "tool_search", arguments: { query: args.tool } }, undefined, { signal });
          const data = result.structuredContent as {tools?: {name: string; inputSchema?: unknown}[]} | undefined;
          const hit = data?.tools?.find(t => t.name === args.tool);
          if (hit?.inputSchema) return { text: JSON.stringify(hit), fail: false };
          tools = await list();
        }
        const found = args.tool ? tools.find(t => t.name === args.tool) : tools.map(t => t.name);
        return { text: JSON.stringify(found ?? { error: "Tool unavailable", available: tools.map(t => t.name) }), fail: !found };
      }
      const result = await client.callTool({ name: args.tool, arguments: args.arguments }, undefined, { signal, timeout: 600000 });
      const parts = Array.isArray(result.content) ? result.content : [];
      const text = server.name === "t3-code" && result.structuredContent != null
        ? JSON.stringify(result.structuredContent)
        : parts.filter(p => p.type === "text").map(p => p.text).join("\n");
      const imgs = parts.filter(p => p.type === "image").map(p => ({ type: p.mimeType, data: p.data }));
      return { text: text || JSON.stringify(result.structuredContent ?? "(no text)"), imgs, fail: !!result.isError };
    } catch {
      // Transport errors can contain an endpoint or an authorization header.
      await this.close();
      return { text: "The T3 MCP request failed or was cancelled. Check the server connection in T3.", fail: true };
    }
  }

  async close() {
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(clients.map(async c => (await c).close()));
  }
}
