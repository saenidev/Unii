import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const root = (process.env.UNII_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "native-workers-")));
process.env.UNII_VENDORS = "codex,claude-api,antigravity";
process.env.UNII_PICK = "codex:gpt-6.3-astra:medium:slow";
process.env.UNII_COMPACTOR = "claude-api:opus-5.6:low:slow";
const { Provider } = await import("./Acp.ts");
const { AskAI } = await import("../models/AskAI.ts");
const { Tools } = await import("../tools/Tools.ts");
const { Memory } = await import("../memory/Memory.ts");

const original = AskAI.ask;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  AskAI.ask = original;
});

const destinations = [
  ["gpt-6.3-astra", "codex", "gpt-6.3-astra", "reasoningEffort"],
  ["gpt-6.2-sol", "codex", "gpt-6.2-sol", "reasoningEffort"],
  ["opus-5.6", "claudeAgent", "claude-opus-5-6", "effort"],
  ["sonnet-5.6", "claudeAgent", "claude-sonnet-5-6", "effort"],
  ["fable-5.2", "claudeAgent", "claude-fable-5-2", "effort"],
  ["gemini-4-neon", "antigravity", "gemini-4-neon", "thought_level"],
  ["gemini-4-carbon", "antigravity", "gemini-4-carbon", "thought_level"],
  ["gemini-helium", "antigravity", "gemini-helium", "thought_level"],
  ["gemini-4-hydrogen", "antigravity", "gemini-4-hydrogen", "thought_level"],
  ["opencode-go/deepseek-v4.1-flash", "opencode", "opencode-go/deepseek-v4.1-flash", "effort"],
  ["opencode-go/muse-ember-1.1", "opencode", "opencode-go/muse-ember-1.1", "effort"],
];

async function fixture(parentThreadId: string, account = crypto.randomUUID() + "@test.invalid", sessionId?: string) {
  let loseDispatch = false;
  let loseReport = false;
  let finalState = "completed";
  let immediate = false;
  let loseTell = false;
  let pause: { tool: string; started: ReturnType<typeof Promise.withResolvers<void>>; release: ReturnType<typeof Promise.withResolvers<void>> } | undefined;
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
      if (pause && pause.tool === tool) {
        pause.started.resolve();
        await pause.release.promise;
      }
      if (tool === "t3_thread_send" && loseTell) {
        loseTell = false;
        return reply({ isError:true, content:[{type:"text",text:"Lost steering response"}] });
      }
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
          providers: ["codex", "claudeAgent", "antigravity", "opencode"].map((providerInstanceId) => ({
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
        const envId = input.target?.environmentId;
        result = {
          taskId: "task" + n,
          childThreadId: envId ? null : "thread" + n,
          ...(envId ? { remoteChild: { environmentId: envId, threadId: "remote-thread-" + n, label: "vps" } } : {}),
          link: "[child](t3-thread://example/" + n + ")",
          status: immediate ? "completed" : "running",
          summary: immediate ? "immediate report" : undefined,
          next: "Completion wakes this thread.",
        };
      } else if (tool === "task_status") {
        result = {
          taskId: input.taskId,
          childThreadId: input.taskId === "task2" ? "thread2" : "thread1",
          status: finalState,
          summary: "confirmed result " + input.taskId,
        };
      } else if (tool === "task_cancel") result = { taskId: input.taskId, status: "cancel_requested" };
      else if (tool === "t3_thread_send")
        result = input.mode === "steer"
          ? { threadId: input.threadId, delivery: "steered", status: "running" }
          : { threadId: input.threadId, taskId: "followup", delivery: "started", status: "running" };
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
  const session = (await api.handle(sessionId ? "session/resume" : "session/new", { sessionId,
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
    immediate: () => { immediate = true; },
    loseTell: () => { loseTell = true; },
    pause(tool: string) {
      pause = { tool, started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
      return pause;
    },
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
  expect(launches).toHaveLength(destinations.length);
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
    await x.s.api.handle("session/set_model", {sessionId:x.s.id,modelId:"opus-5.6"});
    await expect(x.prompt("Delegated task task1 in child thread thread1 [completed].")).rejects.toThrow("Quota exhausted");
    const mem = x.s.open().mem;
    const rows = Array.from({length:mem.count},(_,i)=>Memory.message(mem,i)!);
    expect(rows.filter(r=>r.kind==="work" && r.text.includes("confirmed result task1"))).toHaveLength(1);
    expect(rows.some(r=>r.text.includes("Delegated task task1"))).toBe(false);
  } finally {
    if (was === undefined) delete process.env.UNII_PREFLIGHT; else process.env.UNII_PREFLIGHT = was;
  }
});

const notice = "Delegated task task1 in child thread thread1 [completed].";
function workRows(x: Awaited<ReturnType<typeof fixture>>) {
  const mem = x.s.open().mem;
  return Array.from({length:mem.count}, (_, i) => Memory.message(mem,i)!).filter(r => r.kind === "work");
}

test("active ACP commands reach the worker, verified reports and ordinary corrections reach the parent in order", async () => {
  const x = await fixture("active");
  const name = (await x.use("spawn", { tasks:["review"] })).text.split(" ")[0];
  const ready = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const inbox: string[] = [];
  AskAI.ask = (ask,on) => {
    const [call,feed] = AskAI.tie(on,undefined,say => inbox.push(say.text),() => finish.resolve());
    if (!ask.liveSteering) feed.end({ok:true,text:"fixture",left:[]});
    else {
      ready.resolve();
      void finish.promise.then(() => feed.end({ok:true,text:"done",left:[]}));
    }
    return call;
  };
  const turn = x.prompt("work");
  try {
    await ready.promise;
    await x.s.steer("/unii tell " + name + " revise");
    await x.prompt("/unii agents");
    expect(x.calls.filter(c=>c.tool==="t3_thread_send").map(c=>c.input.message)).toEqual(["revise"]);
    expect(inbox).toEqual([]);
    await x.s.steer(notice);
    await x.s.steer("keep going");
    expect(inbox).toHaveLength(2);
    expect(inbox[0]).toContain("confirmed result task1");
    expect(inbox[1]).toBe("keep going");
    expect(x.s.native!.busy()).toBe(true);
  } finally { finish.resolve(); await turn; }
});

test("reconnect restores worker visibility without polling or replaying an action", async () => {
  const x = await fixture("bound");
  const name = (await x.use("spawn",{tasks:["review"]})).text.split(" ")[0];
  x.s.detach();
  const y = await fixture("bound",x.account,x.s.id);
  await y.prompt("/unii status");
  expect(JSON.stringify(y.events)).toContain(name);
  await y.prompt("continue");
  expect(y.calls.map(c=>c.tool)).toEqual(["orchestrator_capabilities"]);
  expect(y.s.native!.activeNames()).toEqual([name]);
  const z = await fixture("other-parent",x.account,x.s.id);
  await z.prompt("/unii status");
  expect(z.s.native!.activeNames()).toEqual([]);
});

test("the immediate terminal result is durable without a second wake", async () => {
  const x = await fixture("immediate");
  x.immediate();
  await x.prompt("/unii spawn quick");
  expect(workRows(x).map(r=>r.text).join("")).toContain("immediate report");
  await x.prompt(notice);
  expect(workRows(x)).toHaveLength(1);
  expect(x.calls.some(c=>c.tool==="task_status")).toBe(false);
});

test("lost steering response retries the original mode and request once after reconnect", async () => {
  const x = await fixture("steering");
  const name = (await x.use("spawn",{tasks:["review"]})).text.split(" ")[0];
  const args = { server:"t3-code", tool:"tool_call", arguments:{name:"t3_thread_send",
    arguments:{threadId:"thread1", message:"revise", mode:"steer", clientRequestId:"steer-1"}} };
  x.loseTell();
  expect((await x.use("mcp_call",args)).fail).toBe(true);
  const first = x.calls.at(-1)!.input;
  expect(first.mode).toBe("steer");
  x.s.detach();
  const y = await fixture("steering",x.account);
  await y.prompt("/unii recover retry " + name);
  expect(y.calls.at(-1)!.input).toEqual(first);
  expect((await y.use("mcp_call",args)).text).toContain("already delivered");
  expect(y.calls.filter(c=>c.tool==="t3_thread_send")).toHaveLength(1);
});

test("a terminal wake racing a launch or steer cannot disappear or revive a finished worker", async () => {
  const x = await fixture("races");
  const launch = x.pause("delegate_task");
  const job = x.use("spawn",{tasks:["quick"]});
  await launch.started.promise;
  const early = x.s.native!.completion(notice,x.s.abort.signal);
  launch.release.resolve();
  const name = (await job).text.split(" ")[0];
  expect(await early).toEqual({deferred:false});
  await x.s.receiveReports(x.s.open(),false);
  expect(workRows(x)).toHaveLength(1);
  const y = await fixture("late-steer");
  const other = (await y.use("spawn",{tasks:["quick"]})).text.split(" ")[0];
  const gate = y.pause("t3_thread_send");
  const tell = y.use("tell",{name:other,message:"finish",mode:"steer"});
  await gate.started.promise;
  await y.s.native!.completion(notice,y.s.abort.signal);
  gate.release.resolve();
  await tell;
  expect(y.s.native!.busy()).toBe(false);
  expect(x.s.native!.activeNames()).not.toContain(name);
});

test("one unavailable result does not block a sibling, and recovery never refetches delivered reports", async () => {
  const x = await fixture("batched");
  await x.use("spawn",{tasks:["a","b"]});
  x.loseReport();
  await x.prompt(notice + "\nDelegated task task2 in child thread thread2 [completed].");
  expect(workRows(x)).toHaveLength(1);
  expect(JSON.stringify(x.events)).toContain("still need verification");
  await x.prompt("/unii recover");
  await x.prompt("/unii recover");
  expect(workRows(x)).toHaveLength(2);
  expect(x.calls.filter(c=>c.tool==="task_status")).toHaveLength(3);
});

test("internal delegates use live input and block new actions only for the worker with pending corrections", async () => {
  const x = await fixture("internal");
  const tools = x.s.open().tools;
  for (const role of [{ $:"sub", effort:"medium" },{ $:"hands",device:"t3" }] as const) {
    const name = "Fixture";
    const [call,feed] = AskAI.tie(()=>{},undefined,()=>{},()=>{});
    let pending = 0;
    call.pendingInput = () => pending;
    const worker = {name,role,view:[],live:[],stop:false,calls:{},replies:[],call};
    tools.agents.set(name,worker);
    expect(Tools.ask(tools,worker).liveSteering).toBe(true);
    pending = 1;
    const blocked = await Tools.call(tools,name,"shell",{device:"t3",command:"exit 1"},x.s.abort.signal,"blocked");
    expect(blocked.text).toContain("did not run");
    expect(x.s.jobs.size).toBe(0);
    expect((await x.use("list_agents",{})).fail).toBe(false);
    feed.end({ok:true,text:"done",left:[]});
    tools.agents.delete(name);
  }
});

test("a mismatched child cannot supply a report or inject the notice as user input", async () => {
  const x = await fixture("invalid-result");
  await x.use("spawn",{tasks:["check"]});
  const host = x.s.host;
  const call = host.call.bind(host);
  host.call = async (name,args,signal) => args.tool === "task_status"
    ? {fail:false,text:JSON.stringify({taskId:"task1",childThreadId:"wrong",status:"completed",summary:"unverified"})}
    : call(name,args,signal);
  await expect(x.prompt(notice + "\nunverified")).rejects.toThrow("did not verify");
  expect(workRows(x)).toHaveLength(0);
  const mem = x.s.open().mem;
  expect(Array.from({length:mem.count},(_,i)=>Memory.message(mem,i)!.text).join("")).not.toContain("unverified");
  host.call = call;
  await x.prompt("/unii recover");
  expect(workRows(x)).toHaveLength(1);
});

test("a verified report survives disconnect between verification and publishing to the account", async () => {
  const x = await fixture("durable");
  await x.use("spawn",{tasks:["check"]});
  await x.s.native!.completion(notice,x.s.abort.signal);
  x.s.detach();
  const y = await fixture("durable", x.account, x.s.id);
  await y.prompt("continue");
  await y.prompt(notice);
  expect(workRows(y)).toHaveLength(1);
  expect(y.calls.map(c=>c.tool)).toEqual(["orchestrator_capabilities"]);
});

test("cross-project and cross-environment delegate_task stays nested and forwards target routing", async () => {
  const x = await fixture("cross-target");
  const localCross = await x.use("mcp_call", {
    server: "t3-code",
    tool: "delegate_task",
    arguments: {
      task: "optimize the search index",
      isolation: "worktree",
      target: { providerInstanceId: "codex", model: "gpt-6.3-astra", projectId: "proj-search" },
    },
  });
  expect(localCross.fail).toBe(false);
  const firstLaunch = x.calls.filter((c) => c.tool === "delegate_task")[0].input;
  expect(firstLaunch.target.projectId).toBe("proj-search");
  expect(firstLaunch.target.environmentId).toBeUndefined();

  const remoteCross = await x.use("mcp_call", {
    server: "t3-code",
    tool: "delegate_task",
    arguments: {
      task: "upgrade the staging server",
      isolation: "worktree",
      target: {
        providerInstanceId: "codex",
        model: "gpt-6.3-astra",
        environmentId: "env-vps-1",
        projectId: "proj-staging",
      },
    },
  });
  expect(remoteCross.fail).toBe(false);
  expect(x.calls.some((c) => c.tool === "orchestrator_capabilities" && c.input?.environmentId === "env-vps-1")).toBe(true);
  const secondLaunch = x.calls.filter((c) => c.tool === "delegate_task")[1].input;
  expect(secondLaunch.target.environmentId).toBe("env-vps-1");
  expect(secondLaunch.target.projectId).toBe("proj-staging");

  const workerName = remoteCross.text.split(" ")[0];
  const sent = await x.use("tell", { name: workerName, message: "run final tests" });
  expect(sent.fail).toBe(false);
  const followUp = x.calls.filter((c) => c.tool === "t3_thread_send").at(-1)!.input;
  expect(followUp.environmentId).toBe("env-vps-1");
  expect(followUp.threadId).toBe("remote-thread-2");
});

test("T3Workers.rpc parses >24 KiB JSON intact while model-facing Tools.call bounds MCP outputs", async () => {
  const bigProviders = Array.from({ length: 120 }, (_, i) => ({
    providerInstanceId: i === 0 ? "codex" : "prov-" + i,
    driverKind: i === 0 ? "codex" : "other",
    displayName: "Provider " + i + " " + "x".repeat(260),
    canRunChildTask: true,
    canRunCrossProviderChildTask: true,
    models: [{ id: i === 0 ? "gpt-6.3-astra" : "m-" + i, options: [{ id: "reasoningEffort", values: ["medium", "high"], default: "medium" }] }],
  }));
  const x = await fixture("big-caps");
  const origCall = x.s.host.call.bind(x.s.host);
  x.s.host.call = async (name, args, signal) => {
    if (name === "mcp_call" && args.server === "t3-code") {
      if (args.tool === "orchestrator_capabilities") {
        return {
          fail: false,
          text: JSON.stringify({
            parentThreadId: "parent-big",
            runtimeMode: "full-access",
            features: { appOwnedSubagents: true },
            providers: bigProviders,
          }),
        };
      }
      if (args.tool === "big_output") return { fail: false, text: JSON.stringify({ blob: "y".repeat(40000) }) };
    }
    return origCall(name, args, signal);
  };
  // Direct T3Workers.rpc via capabilities succeeds with >24 KiB JSON
  x.s.open();
  const caps = await x.s.native!.capabilities(new AbortController().signal);
  expect(Buffer.byteLength(JSON.stringify(caps), "utf8")).toBeGreaterThan(24576);
  expect(caps.providers).toHaveLength(120);

  // Model-facing intercept and direct mcp_call are bounded to <= 24576 bytes
  const intercepted = await x.use("mcp_call", { server: "t3-code", tool: "orchestrator_capabilities", arguments: {} });
  expect(intercepted.fail).toBe(false);
  expect(Buffer.byteLength(intercepted.text, "utf8")).toBeLessThanOrEqual(24576);
  expect(intercepted.text).toContain("omitted");

  const direct = await x.use("mcp_call", { server: "t3-code", tool: "big_output", arguments: {} });
  expect(direct.fail).toBe(false);
  expect(Buffer.byteLength(direct.text, "utf8")).toBeLessThanOrEqual(24576);
  expect(direct.text).toContain("omitted");
});

test("Orchestrator Antigravity workers spawn with empty options, including as the default parent model", async () => {
  const x = await fixture("orchestrator-workers");
  const origCall = x.s.host.call.bind(x.s.host);
  x.s.host.call = async (name, args, signal) => {
    if (name === "mcp_call" && args.server === "t3-code" && args.tool === "orchestrator_capabilities") {
      return {
        fail: false,
        text: JSON.stringify({
          parentThreadId: "orchestrator-workers",
          runtimeMode: "full-access",
          features: { appOwnedSubagents: true },
          providers: [{
            providerInstanceId: "antigravity",
            canRunChildTask: true,
            canRunCrossProviderChildTask: true,
            models: [
              { id: "gemini-pro-orchestrator-neon" },
              { id: "gemini-pro-orchestrator" },
            ],
          }],
        }),
      };
    }
    return origCall(name, args, signal);
  };
  await x.s.api.handle("session/set_model", { sessionId: x.s.id, modelId: "gemini-pro-orchestrator-neon" });
  expect((await x.use("spawn", { tasks: ["default child", { task: "carbon child", model: "gemini-pro-orchestrator" }] })).fail).toBe(false);
  const targets = x.calls.filter((c) => c.tool === "delegate_task").map((c) => c.input.target);
  expect(targets).toEqual([
    { providerInstanceId: "antigravity", model: "gemini-pro-orchestrator-neon", options: {} },
    { providerInstanceId: "antigravity", model: "gemini-pro-orchestrator", options: {} },
  ]);
});

test("T3Workers refreshes a stale catalog once on miss and surfaces provider constraints", async () => {
  const x = await fixture("stale-caps");
  const origCall = x.s.host.call.bind(x.s.host);
  let capsCalls = 0;
  let signedIn = false;
  x.s.host.call = async (name, args, signal) => {
    if (name === "mcp_call" && args.server === "t3-code" && args.tool === "orchestrator_capabilities") {
      capsCalls++;
      return {
        fail: false,
        text: JSON.stringify({
          parentThreadId: "stale-caps",
          runtimeMode: "full-access",
          features: { appOwnedSubagents: true },
          providers: [{
            providerInstanceId: "antigravity",
            canRunChildTask: signedIn,
            canRunCrossProviderChildTask: signedIn,
            constraints: signedIn ? [] : ["Provider is not authenticated."],
            models: signedIn ? [{ id: "gemini-4-hydrogen", options: [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"] }] }] : [],
          }],
        }),
      };
    }
    return origCall(name, args, signal);
  };
  // Prime cache while unauthenticated via first failed spawn (no extra refresh on uncached miss).
  const first = await x.use("spawn", { tasks: [{ task: "one", model: "gemini-4-hydrogen", effort: "high" }] });
  expect(first.fail).toBe(true);
  expect(first.text).toContain("Provider is not authenticated.");
  expect(capsCalls).toBe(1);
  // Prime cache again, then simulate signing in mid-session: next spawn refreshes once and succeeds.
  await x.use("list_agents", {});
  expect(capsCalls).toBe(2);
  signedIn = true;
  const second = await x.use("spawn", { tasks: [{ task: "two", model: "gemini-4-hydrogen", effort: "high" }] });
  expect(second.fail).toBe(false);
  expect(capsCalls).toBe(3);
  expect(x.calls.filter((c) => c.tool === "delegate_task").at(-1)?.input.target).toEqual({
    providerInstanceId: "antigravity",
    model: "gemini-4-hydrogen",
    options: { thought_level: "high" },
  });
});

test("T3Workers searches omitted models via orchestrator_capabilities", async () => {
  const x = await fixture("omitted-caps");
  const origCall = x.s.host.call.bind(x.s.host);
  const searches: Array<string | undefined> = [];
  x.s.host.call = async (name, args, signal) => {
    if (name === "mcp_call" && args.server === "t3-code" && args.tool === "orchestrator_capabilities") {
      searches.push(args.arguments?.search);
      const found = args.arguments?.search === "gemini-4-carbon";
      return {
        fail: false,
        text: JSON.stringify({
          parentThreadId: "omitted-caps",
          runtimeMode: "full-access",
          features: { appOwnedSubagents: true },
          providers: [{
            providerInstanceId: "antigravity",
            canRunChildTask: true,
            canRunCrossProviderChildTask: true,
            omittedModels: found ? 0 : 1,
            models: found ? [{ id: "gemini-4-carbon", options: [{ id: "thought_level", values: ["low", "medium", "high"] }] }] : [],
          }],
        }),
      };
    }
    return origCall(name, args, signal);
  };
  const spawned = await x.use("spawn", { tasks: [{ task: "check", model: "gemini-4-carbon", effort: "high" }] });
  expect(spawned.fail).toBe(false);
  expect(searches).toEqual([undefined, "gemini-4-carbon"]);
  expect(x.calls.filter((c) => c.tool === "delegate_task").at(-1)?.input.target).toEqual({
    providerInstanceId: "antigravity",
    model: "gemini-4-carbon",
    options: { thought_level: "high" },
  });
});
