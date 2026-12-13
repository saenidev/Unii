import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const root = (process.env.UNII_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "native-workers-")));
process.env.UNII_VENDORS = "codex,claude-api,antigravity";
process.env.UNII_PICK = "codex:gpt-6.3-astra:medium:slow";
process.env.UNII_COMPACTOR = "claude-api:opus-5.5:low:slow";
const { Provider } = await import("./Acp.ts");
const { AskAI } = await import("./AskAI.ts");
const { Tools } = await import("./Tools.ts");
const { Memory } = await import("./Memory.ts");

const original = AskAI.ask;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  AskAI.ask = original;
});

const destinations = [
  ["gpt-6.3-astra", "codex", "gpt-6.3-astra", "reasoningEffort"],
  ["gpt-6.2-sol", "codex", "gpt-6.2-sol", "reasoningEffort"],
  ["opus-5.5", "claudeAgent", "claude-opus-5-5", "effort"],
  ["fable-5.2", "claudeAgent", "claude-fable-5-2", "effort"],
  ["gemini-4-neon", "antigravity", "gemini-4-neon", "thought_level"],
  ["agy-opus-5.5", "antigravity", "claude-opus-5-5", "thought_level"],
];

async function fixture(parentThreadId: string, account = crypto.randomUUID() + "@test.invalid") {
  let loseDispatch = false;
  let loseReport = false;
  let finalState = "completed";
  const calls: { tool: string; input: any }[] = [];
  const events: any[] = [];
  const endpoint = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const msg = await request.json();
      if (msg.id == null) return new Response(null, { status: 202 });
      const reply = (result: object) => Response.json({ jsonrpc: "2.0", id: msg.id, result });
      if (msg.method === "initialize")
        return reply({
          protocolVersion: msg.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        });
      const { name: tool, arguments: input } = msg.params;
      calls.push({ tool, input });
      if (tool === "delegate_task" && loseDispatch) {
        loseDispatch = false;
        return reply({ isError:true, content:[{type:"text",text:"Confirmation lost"}] });
      }
      if (tool === "task_status" && loseReport) {
        loseReport = false;
        return reply({ isError:true, content:[{type:"text",text:"Status unavailable"}] });
      }
      let result: any;
      if (tool === "orchestrator_capabilities") {
        result = {
          parentThreadId,
          runtimeMode: "full-access",
          features: { appOwnedSubagents: true },
          providers: ["codex", "claudeAgent", "antigravity"].map((providerInstanceId) => ({
            providerInstanceId,
            canRunChildTask: true,
            canRunCrossProviderChildTask: true,
            models: destinations
              .filter((r) => r[1] === providerInstanceId)
              .map((r) => ({ id: r[2], options: [{ id: r[3], values: ["low", "medium", "high"] }] })),
          })),
        };
      } else if (tool === "delegate_task") {
        const n = calls.filter((c) => c.tool === tool).length;
        result = {
          taskId: "task" + n,
          childThreadId: "thread" + n,
          link: "[child](t3-thread://example/" + n + ")",
          status: "running",
          next: "Completion wakes this thread.",
        };
      } else if (tool === "task_status") {
        result = {
          taskId: input.taskId,
          childThreadId: "thread1",
          status: finalState,
          summary: "confirmed result " + input.taskId,
        };
      } else if (tool === "task_cancel") result = { taskId: input.taskId, status: "cancel_requested" };
      else if (tool === "t3_thread_send")
        result = { threadId: input.threadId, taskId: "followup", delivery: "started", status: "running" };
      else return new Response(null, { status: 400 });
      return reply({ content: [{ type: "text", text: "display only" }], structuredContent: result });
    },
  });
  let allow = true;
  const api = new Provider((msg: any) => {
    events.push(msg);
    if (msg.method === "session/request_permission")
      queueMicrotask(() =>
        api.receive({ id: msg.id, result: { outcome: { outcome: "selected", optionId: allow ? "allow" : "deny" } } }),
      );
  }, account);
  cleanup.push(async () => {
    await api.close();
    endpoint.stop(true);
  });
  const session = (await api.handle("session/new", {
    cwd: root,
    mcpServers: [{ name: "t3-code", type: "http", url: endpoint.url.href, headers: [] }],
  })) as { sessionId: string };
  const s = api.sessions.get(session.sessionId)!;
  const use = (name: string, args: any, key: string = crypto.randomUUID()) =>
    Tools.call(s.open().tools, "main", name, args, s.abort.signal, key);
  const prompt = (text: string) => s.prompt([{ type: "text", text }]);
  AskAI.ask = (_ask, on) => {
    const [call, feed] = AskAI.tie(
      on,
      undefined,
      () => {},
      () => {},
    );
    queueMicrotask(() => {
      feed.on({ $: "Entry", kind: "unii", text: "done" });
      feed.end({ ok: true, text: "done", left: [] });
    });
    return call;
  };
  return {
    s,
    calls,
    events,
    use,
    prompt,
    account,
    loseDispatch: () => { loseDispatch = true; },
    loseReport: () => { loseReport = true; },
    interrupted: () => { finalState = "interrupted"; },
    deny: () => {
      allow = false;
    },
  };
}

test("one validated native target per model, separate worktrees and no parent history or polling", async () => {
  const { s, calls, use } = await fixture("models");
  const chat = s.open();
  Memory.push(chat.mem, [{ kind: "user", text: "private-context-42" }]);
  const jobs = {
    tasks: destinations.map(([model]) => ({ task: "build", model, effort: "low", isolation: "worktree" })),
  };
  const result = await use("spawn", jobs, "same");
  expect(result.fail).toBe(false);
  expect(chat.tools.agents.size).toBe(0);
  await use("spawn", jobs, "same");
  expect(calls.filter((r) => r.tool === "orchestrator_capabilities")).toHaveLength(1);
  const launches = calls.filter((r) => r.tool === "delegate_task");
  expect(launches).toHaveLength(6);
  for (const [, providerInstanceId, model, option] of destinations) {
    const job = launches.find(
      (r) => r.input.target.providerInstanceId === providerInstanceId && r.input.target.model === model,
    )!.input;
    expect(job.target).toEqual({ providerInstanceId, model, options: { [option]: "low" } });
    expect(job.task).not.toContain("private-context-42");
    expect(job.task).toContain("Do not access shared memory");
    expect(job.isolation).toBe("worktree");
    expect(job.mode).toBe("async");
    expect(job.runtimeMode).toBeUndefined();
  }
  await use("list_agents", {});
  expect(calls.some((r) => r.tool === "task_status")).toBe(false);
});

test("only a T3-confirmed report enters memory, once, even after reconnect and follow-up", async () => {
  const x = await fixture("owner");
  const spawned = await x.use("spawn", { tasks: ["read marker"] });
  const name = spawned.text.split(" ")[0];
  x.s.detach();
  const notice = "Delegated task task1 (Read) in child thread thread1 [completed]:\ninline text is not authoritative";
  await x.prompt(notice);
  await x.prompt(notice);
  expect(x.calls.filter((r) => r.tool === "task_status")).toHaveLength(1);
  const y = await fixture("owner", x.account);
  expect((await y.use("tell", { name, message: "verify" })).fail).toBe(false);
  expect(y.calls.at(-1)?.input.threadId).toBe("thread1");
  y.s.detach();
  await y.prompt("Delegated task followup in child thread thread1 [completed]. Use task_status to read the result.");
  const mem = y.s.open().mem;
  const rows = Array.from({ length: mem.count }, (_, i) => Memory.message(mem, i)!);
  const reports = rows.filter((r) => r.kind === "work");
  expect(reports).toHaveLength(2);
  expect(reports[0].text).toContain("confirmed result task1");
  expect(reports[1].text).toContain("confirmed result followup");
  expect(rows.some((r) => r.text.includes("inline text"))).toBe(false);
  expect(Memory.agent_show(mem, name)).toContain("confirmed result followup");
  y.s.detach();
  const z = await fixture("different-parent", x.account);
  expect((await z.use("tell", { name, message: "wrong owner" })).fail).toBe(true);
  expect(z.calls.some((r) => r.tool === "t3_thread_send")).toBe(false);
});

test("stopping is scoped and idempotent, and does not wait on a disposed completion", async () => {
  const { s, calls, use } = await fixture("stop");
  const job = await use("spawn", { tasks: ["fixture"] });
  expect(s.native!.busy()).toBe(true);
  expect((await use("stop_agent", {})).fail).toBe(true);
  expect((await use("stop_agent", { name: "unknown" })).fail).toBe(true);
  const name = job.text.split(" ")[0];
  expect((await use("stop_agent", { name })).text).toContain("stop requested");
  await use("stop_agent", { name });
  expect(s.native!.busy()).toBe(false);
  expect(calls.filter((c) => c.tool === "task_cancel")).toHaveLength(1);
});

test("unsupported and declined targets never spawn an internal or recursive worker", async () => {
  const x = await fixture("decline");
  expect((await x.use("spawn", { tasks: ["a"], model: "not-available" })).fail).toBe(true);
  expect(
    (
      await x.use("mcp_call", {
        server: "t3-code",
        tool: "delegate_task",
        arguments: { task: "a", target: { providerInstanceId: "uniichat" } },
      })
    ).fail,
  ).toBe(true);
  x.deny();
  expect((await x.use("spawn", { tasks: ["a"] })).fail).toBe(true);
  expect(x.calls.some((c) => c.tool === "delegate_task")).toBe(false);
  expect(x.s.open().tools.agents.size).toBe(0);
});

test("unconfirmed native requests survive reconnect without automatic re-dispatch", async () => {
  const x = await fixture("unconfirmed");
  x.loseDispatch();
  expect((await x.use("spawn",{tasks:["implement work"]},"stable-key")).fail).toBe(true);
  const original = x.calls.find(c => c.tool==="delegate_task")!;
  x.s.detach();
  const y = await fixture("unconfirmed",x.account);
  const visible = await y.use("list_agents",{});
  const name = visible.text.split("retry ").at(-1)!;
  expect(visible.text).toContain("delivery uncertain");
  expect(y.calls.some(c=>c.tool==="delegate_task")).toBe(false);
  await y.prompt("/unii recover retry " + name);
  const retried = y.calls.filter(c=>c.tool==="delegate_task");
  expect(retried).toHaveLength(1);
  expect(retried[0].input).toEqual(original.input);
  await expect(y.prompt("/unii recover retry " + name)).rejects.toThrow();
  expect(y.calls.filter(c=>c.tool==="delegate_task")).toHaveLength(1);
});

test("a confirmed terminal wake survives a failed lookup, recovered report is delivered once", async () => {
  const x = await fixture("report-recovery");
  const name = (await x.use("spawn", { tasks:["check file"] })).text.split(" ")[0];
  x.loseReport();
  await expect(x.prompt("Delegated task task1 in child thread thread1 [interrupted].")).rejects.toThrow("Status unavailable");
  const y = await fixture("report-recovery", x.account);
  y.interrupted();
  await y.prompt("/unii recover");
  await y.prompt("/unii recover");
  const mem = y.s.open().mem;
  expect(Array.from({length:mem.count},(_,i)=>Memory.message(mem,i)!).filter(r=>r.kind==="work")).toHaveLength(1);
  expect(y.calls.filter(c=>c.tool==="task_status")).toHaveLength(1);
  expect(y.calls.some(c=>c.tool==="t3_thread_send")).toBe(false);
  await y.prompt("/unii recover resume " + name);
  expect(y.calls.filter(c=>c.tool==="t3_thread_send")).toHaveLength(1);
  expect(y.calls.at(-1)?.input.threadId).toBe("thread1");
});

test("a blocked parent model still retains its child's verified completion", async () => {
  const x = await fixture("blocked-parent");
  await x.use("spawn", {tasks:["verify docs"]});
  x.s.detach();
  const was = process.env.UNII_PREFLIGHT;
  try {
    x.s.probe = async picks => [{model:picks[0].model, state:"quota",windows:[]}];
    process.env.UNII_PREFLIGHT = "1";
    await x.s.api.handle("session/set_model", {sessionId:x.s.id,modelId:"opus-5.5"});
    await expect(x.prompt("Delegated task task1 in child thread thread1 [completed].")).rejects.toThrow("Quota exhausted");
    const mem = x.s.open().mem;
    const rows = Array.from({length:mem.count},(_,i)=>Memory.message(mem,i)!);
    expect(rows.filter(r=>r.kind==="work" && r.text.includes("confirmed result task1"))).toHaveLength(1);
    expect(rows.some(r=>r.text.includes("Delegated task task1"))).toBe(false);
  } finally {
    if (was === undefined) delete process.env.UNII_PREFLIGHT; else process.env.UNII_PREFLIGHT = was;
  }
});
