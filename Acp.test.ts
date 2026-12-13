import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "unii-acp-test-"));
const root = process.env.UNII_DIR = path.join(cwd, "data");
process.env.UNII_VENDORS = "codex,claude-api,antigravity";
process.env.UNII_PICK = "codex:gpt-6.3-astra:medium:slow";
process.env.UNII_COMPACTOR = "claude-api:opus-5.5:low:slow";
const { Provider } = await import("./Acp.ts");
const { AskAI } = await import("./AskAI.ts");
const { Memory } = await import("./Memory.ts");
const { Tools } = await import("./Tools.ts");
const original = AskAI.ask;
const sent: any[] = [];
const api = new Provider(msg => sent.push(msg));
async function create() {
  const setup = await api.handle("session/new", { cwd }) as { sessionId: string };
  return api.sessions.get(setup.sessionId)!;
}

afterEach(async () => {
  for (const sessionId of api.sessions.keys()) await api.handle("session/close", { sessionId });
  AskAI.ask = original;
  sent.length = 0;
});

test("discovery and effort changes do not create a chat", async () => {
  const session = await create();
  const change = (configId: string, value: string) =>
    api.handle("session/set_config_option", { sessionId: session.id, configId, value });
  await change("thought_level", "max");
  await change("model", "gemini-4-neon");
  expect(session.pick.effort).toBe("xhigh");
  await expect(change("thought_level", "max")).rejects.toThrow("Unsupported");
  await expect(change("model", "unknown")).rejects.toThrow("Unsupported");
  expect(fs.existsSync(path.join(root, "users", session.id))).toBe(false);
  await expect(api.handle("session/resume", { sessionId: "../other", cwd })).rejects.toThrow("Invalid session ID");
});

test("text appears once, memory follows the account across clients and stays separate from other accounts", async () => {
  AskAI.ask = (_ask, on) => {
    const [call, feed] = AskAI.tie(on, undefined, () => {}, () => {});
    queueMicrotask(() => {
      feed.on({ $: "Delta", kind: "unii", text: "hello" });
      feed.on({ $: "Entry", kind: "unii", text: "hello" });
      feed.on({ $: "Entry", kind: "unii", text: "again" });
      feed.end({ ok: true, text: "again", left: [] });
    });
    return call;
  };
  const sessionId = (await create()).id;
  await api.handle("session/set_model", { sessionId, modelId: "fable-5.2" });
  const result = await api.handle("session/prompt", { sessionId, prompt: [{ type: "text", text: "fruit" }] });
  expect(result).toEqual({ stopReason: "end_turn" });
  expect(sent.map(m => m.params.update.content?.text).join("")).toBe("hello\n\nagain");
  await api.handle("session/close", { sessionId });
  await api.handle("session/resume", { cwd, sessionId });
  const restored = api.sessions.get(sessionId)!;
  expect(restored.pick.model).toBe("fable-5.2");
  expect(Memory.zoom(restored.open().mem, 0, 1, 0)).toContain("fruit");
  restored.detach();
  const another = await create();
  expect(Memory.zoom(another.open().mem, 0, 1, 0)).toContain("fruit");
  another.detach();
  const other = new Provider(() => {}, "other@example.invalid");
  const second = await other.handle("session/new", { cwd }) as { sessionId: string };
  expect(other.sessions.get(second.sessionId)!.open().mem.count).toBe(0);
  await other.close();
});

test("only a matching approval releases a workspace job, and cancellation unblocks it", async () => {
  const session = await create();
  const { tools } = session.open();
  session.active = true;
  const file = path.join(cwd, "result.txt");
  const write = (id: string) => Tools.job(tools, "t3",
    { name: "write", input: { path: "result.txt", content: id }, cwd: "main" }, new AbortController().signal, id);
  const approve = (optionId: string) => api.receive({
    id: sent.findLast(m => m.method === "session/request_permission").id,
    result: { outcome: { outcome: "selected", optionId } },
  });
  const first = write("one");
  await approve("deny");
  expect((await first).fail).toBe(true);
  expect(fs.existsSync(file)).toBe(false);
  const second = write("two");
  await approve("allow");
  expect((await second).fail).toBe(false);
  expect(fs.readFileSync(file, "utf8")).toBe("two");
  const third = write("three");
  await api.handle("session/cancel", { sessionId: session.id });
  expect((await third).fail).toBe(true);
  await approve("allow");
  expect(api.pending.size).toBe(0);
  expect(fs.readFileSync(file, "utf8")).toBe("two");
});
