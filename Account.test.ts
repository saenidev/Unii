// Real chat, files, import, memory, and agent lifecycle. No provider credentials.
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Ask } from "./AskAI.ts";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "unii-account-"));
const root = process.env.UNII_DIR = path.join(temp, "data");
const { Provider } = await import("./Acp.ts");
const { AskAI } = await import("./AskAI.ts");
const { Memory } = await import("./Memory.ts");
const { Tools } = await import("./Tools.ts");
const { Chat } = await import("./Server.ts");
const original = AskAI.ask;
const clients: InstanceType<typeof Provider>[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map(c => c.close()));
  AskAI.ask = original;
});

async function client(account: string, cwd = temp) {
  const sent: any[] = [];
  const api = new Provider((msg: any) => {
    sent.push(msg);
    if (msg.method === "session/request_permission") {
      queueMicrotask(() => api.receive({ id: msg.id, result: { outcome: { outcome: "selected", optionId: "allow" } } }));
    }
  }, account);
  clients.push(api);
  const { sessionId } = await api.handle("session/new", { cwd }) as { sessionId: string };
  const s = api.sessions.get(sessionId)!;
  const prompt = async (text: string) => {
    sent.length = 0;
    await s.prompt([{ type: "text", text }]);
    return sent.flatMap(m => m.params?.update?.sessionUpdate === "agent_message_chunk" ? [m.params.update.content.text] : []).join("");
  };
  return { s, prompt, sent };
}

function model(reply: (ask: Ask) => Promise<string>) {
  AskAI.ask = (ask, on) => {
    const [call, feed] = AskAI.tie(on, undefined, () => {}, () => feed.end(AskAI.end("stopped")));
    Promise.resolve().then(() => reply(ask)).then(text => {
      feed.on({ $: "Entry", kind: "unii", text });
      feed.end({ ok: true, text, left: [] });
    }, e => feed.end(AskAI.end(String(e))));
    return call;
  };
}

test("a second client waits, sees the first answer, and uses its own workspace", async () => {
  const a = await client("one@local.invalid", "/tmp/a");
  const b = await client("one@local.invalid", "/tmp/b");
  const calls: string[] = [];
  const release = Promise.withResolvers<void>();
  model(async ask => {
    if (!ask.server) return "summary";
    calls.push(ask.blocks.map(p => p.text).join(""));
    if (calls.length === 1) await release.promise;
    return "reply-" + calls.length;
  });
  const first = a.prompt("<t3_code_instructions>session-local-rules</t3_code_instructions>\n<user_request>alpha</user_request>");
  const second = b.prompt("beta");
  await Bun.sleep(20);
  expect(calls.length).toBe(1);
  const conflict = await Chat.act(a.s.chat!, "cross-view", { $:"say", req:new Request("http://localhost/", { method:"POST",body:"outside" }), sizes:"" }, "");
  expect(conflict.status).toBe(409);
  expect((await Chat.act(a.s.chat!, "cross-goal", { $:"goal", text:"outside" }, "")).status).toBe(409);
  release.resolve();
  expect(await first).toBe("reply-1");
  expect(await second).toBe("reply-2");
  expect(calls[0]).toContain("session-local-rules");
  expect(calls[1]).not.toContain("session-local-rules");
  expect(calls[1]).toContain("alpha");
  expect(calls[1]).toContain("reply-1");
  expect(calls[1]).toContain("/tmp/b");
  expect(calls[1]).not.toContain("/tmp/a");
  expect(await a.prompt("/unii history")).toContain("beta");
  expect(await b.prompt("/unii open #0")).toContain("alpha");
  expect(await b.prompt("/unii fold")).toContain("0+4");
  expect(await b.prompt("/unii date 0")).toMatch(/\d{4}-\d\d-\d\d/);
});

test("the native importer previews, deduplicates and exports to private files", async () => {
  model(async () => "summary");
  const x = await client("import@local.invalid");
  fs.writeFileSync(path.join(temp, "test log.jsonl"), JSON.stringify({ type: "user", timestamp: "2026-06-01T00:00:00Z", message: { content: "history-check" } }) + "\n");
  const preview = '/unii import "test log.jsonl"';
  expect(await x.prompt(preview)).toContain("Nothing imported");
  expect(await x.prompt("/unii history")).not.toContain("history-check");
  expect(await x.prompt(preview + " go")).toContain("Imported");
  expect(await x.prompt(preview + " go")).toContain("No new messages");
  expect(await x.prompt("/unii open #1")).toContain("history-check");
  for (const cmd of ["export", "tree"]) {
    const result = await x.prompt("/unii " + cmd);
    const name = result.match(/\]\(([^)]+)\)/)![1];
    expect(name.startsWith(root)).toBe(true);
    expect(fs.statSync(name).mode & 0o777).toBe(0o600);
    const body = fs.readFileSync(name, "utf8");
    expect(body).toContain("history-check");
    if (cmd === "export") expect(JSON.parse(body).messages.length).toBe(2);
  }
});

test("goals are checked and cleared and agent reports finish inside the turn", async () => {
  const x = await client("agent@local.invalid");
  let starts = 0;
  model(async ask => {
    if (!ask.server) return ask.system.startsWith("You check a goal") ? "yes" : "summary";
    if (!ask.server.endsWith("/main")) {
      await Bun.sleep(50);
      return "agent-result";
    }
    if (++starts === 1) {
      const tools = x.s.chat!.tools;
      const result = await Tools.call(tools, "main", "spawn", { tasks: ["unit fixture"] }, new AbortController().signal, "fixture");
      expect(result.fail).toBe(false);
      return "started";
    }
    return "done";
  });
  const out = await x.prompt("/unii goal verify a test fixture");
  expect(out).toContain("Goal met.");
  expect(out).toContain("agent-result");
  expect(out).toContain("done");
  expect(await x.prompt("/unii goal")).toContain("none");
  const name = (await x.prompt("/unii agents")).split(": ")[1];
  expect(await x.prompt("/unii tab " + name)).toContain("agent-result");
  const live = x.s.open();
  expect(Tools.list(live.tools, "main").map(t => t.name)).toContain("tell");
  expect(Tools.list(live.tools, name).map(t => t.name)).not.toContain("spawn");
  expect(Chat.running(live)).toEqual([]);
  expect(Memory.agent(live.mem, name)?.length).toBeGreaterThan(1);
});

test("a denied or cancelled session never enables desktop control implicitly", async () => {
  const x = await client("desktop@local.invalid");
  const tools = x.s.open().tools;
  expect(Tools.list(tools, "main").some(t => t.name === "computer")).toBe(false);
  const ctrl = new AbortController();
  const pending = x.s.api.desktop({ action: "permissions" }, ctrl.signal);
  ctrl.abort();
  expect((await pending).fail).toBe(true);
  expect(x.s.api.screens.size).toBe(0);
});
