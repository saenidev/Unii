// Each local connection has its own MCP server, request IDs and cancellation
// scope. Only validated tool calls go over the shared backend. SDK Client
// assigns distinct upstream IDs, including for simultaneous requests.
import * as fs from "node:fs";
import * as net from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { memoryTools, type Forward } from "./MemoryMcp.ts";
import { uniiSsh } from "../t3/UniiSsh.ts";

export function sshBackend(host: string, writable: boolean) {
  const { options } = uniiSsh(host);
  return new Backend(() => new StdioClientTransport({
    command: "/usr/bin/ssh",
    args: [...options, "-o", "ConnectTimeout=12", "-o", "ClearAllForwardings=yes",
      host, "~/.local/bin/uniichat-memory" + (writable ? " --write" : "")],
    env: process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {},
    stderr: "ignore",
  }));
}

export class Backend {
  private link?: { client: Client; ready: Promise<Client> };

  constructor(private transport: () => Transport) {}

  connect() {
    if (this.link) return this.link.ready;
    const client = new Client({ name: "uniichat-relay", version: "1.0" });
    const reset = () => { if (this.link?.client === client) this.link = undefined; };
    client.onclose = reset;
    const ready = client.connect(this.transport(), { timeout: 20000 }).then(() => client, error => {
      reset();
      void client.close().catch(() => {});
      throw error;
    });
    this.link = { client, ready };
    return ready;
  }

  call: Forward = async (name, args, signal) => {
    const write = name === "uniichat_note" || name === "uniichat_manage";
    for (let attempt = 0; ; attempt++) {
      try {
        const client = await this.connect();
        signal.throwIfAborted();
        return await client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema, { signal });
      } catch {
        if (!write && !signal.aborted && !attempt && !this.link) continue;
        // No automatic replay on a lost acknowledgement. The host deduplicates
        // explicit retries of the same note. Don't echo SSH errors or arguments.
        const error = name === "uniichat_manage" ? "No acknowledgement. Check uniichat_memories before trying again." : name === "uniichat_note"
          ? "No acknowledgement. Check the account host and retry with the same text."
          : "Unii memory unavailable. Check the private connection and retry.";
        return { content: [{ type: "text", text: JSON.stringify({ error }) }], isError: true };
      }
    }
  };

  async close() {
    const link = this.link;
    this.link = undefined;
    await link?.client.close();
  }
}

export function listen(path: string, backend: Backend, writable: boolean, idleMs = 180000) {
  const peers = new Set<net.Socket>();
  let timer: ReturnType<typeof setTimeout>;
  const listener = net.createServer(socket => {
    clearTimeout(timer);
    peers.add(socket);
    // Begin SSH setup during local discovery. No history is prefetched.
    void backend.connect().catch(() => {});
    const server = memoryTools(backend.call, writable);
    const transport = new StdioServerTransport(socket, socket);
    transport.onclose = () => socket.destroy();
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      void server.close().catch(() => {});
      peers.delete(socket);
      if (listener.listening && !peers.size) timer = setTimeout(stop, idleMs);
    });
    void server.connect(transport).catch(() => socket.destroy());
  });
  function stop() {
    clearTimeout(timer);
    listener.close();
    for (const socket of peers) socket.destroy();
    void backend.close().catch(() => {});
  }
  listener.once("close", () => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  });
  listener.once("error", (error: NodeJS.ErrnoException) => {
    // Another client may have launched its own relay at the same instant.
    if (error.code !== "EADDRINUSE") throw error;
  });
  listener.listen(path, () => {
    fs.chmodSync(path, 0o600);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    timer = setTimeout(stop, idleMs);
  });
  return listener;
}
