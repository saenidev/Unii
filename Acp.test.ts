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

test("only capable Mac relays receive a combined request and old relays still need a separate approval", async () => {
  const remote = async (fast: boolean) => {
    const data = await api.handle("session/new", { cwd, _meta: { uniiRemote: true, uniiClientTools: fast },
      mcpServers: [{ name: "fixture" }] }) as { sessionId: string };
    return api.sessions.get(data.sessionId)!;
  };
  const legacy = await remote(false);
  const modern = await remote(true);
  const args = { server: "fixture" };
  const ctrl = new AbortController();
  const a = legacy.host.call("mcp_list", args, ctrl.signal);
  const permission = sent.at(-1);
  expect(permission.method).toBe("session/request_permission");
  await api.receive({ id: permission.id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
  await new Promise<void>(done => setImmediate(done));
  const operation = sent.findLast(m => m.local === "operation");
  expect(operation.op).toBe("mcp");
  await api.receive({ local: "operationResult", id: operation.id, value: { text: "legacy" } });
  expect((await a).text).toBe("legacy");
  sent.length = 0;
  const b = modern.host.call("mcp_call", { ...args, tool: "fixtureTool", arguments: {} }, ctrl.signal);
  expect(sent).toHaveLength(1);
  const call = sent[0];
  expect(call.op).toBe("clientMcp");
  expect(call.sessionId).toBe(modern.id);
  await api.receive({ local: "operationResult", id: call.id, value: { text: "modern" } });
  expect((await b).text).toBe("modern");
  modern.active = true;
  const { tools } = modern.open();
  const work = Tools.job(tools, "t3", { name: "read", input: { path: "README.md" }, cwd: "main" }, ctrl.signal, "job-1");
  const job = sent.at(-1);
  expect(job.op).toBe("clientJob");
  expect(job.input.job.input.path).toBe("README.md");
  await api.receive({ local: "operationResult", id: job.id, value: { text: "client file" } });
  expect((await work).text).toBe("client file");
  modern.active = false;
});

test("steering preserves the active turn and its pending tool, Stop still aborts it", async () => {
  const started = Promise.withResolvers<void>();
  const received: string[] = [];
  let stopped = false;
  AskAI.ask = (_, on) => {
    const [call, feed] = AskAI.tie(on, undefined, say => received.push(say.text), () => {
      stopped = true;
      feed.end({ ok:false, text:"stopped", left:[] });
    });
    started.resolve();
    return call;
  };
  const s = await create();
  const sessionId = s.id;
  const steer = (message: string) => api.handle("_session/steer", {sessionId, message, images:[]});
  await expect(steer("idle")).rejects.toThrow("no active");
  const turn = api.handle("session/prompt", {sessionId, prompt:[{type:"text", text:"start"}]});
  await started.promise;
  const work = Tools.job(s.chat!.tools, "t3", {name:"read", input:{path:"waiting.txt"}, cwd:"main"},
    new AbortController().signal, "waiting");
  const pending = s.jobs.get("waiting")!;
  await Promise.all([steer("one"), steer("two")]);
  expect(received).toEqual(["one", "two"]);
  expect(stopped).toBe(false);
  expect(pending.signal.aborted).toBe(false);
  expect(s.chat!.sent.length).toBe(3);
  const dir = s.chat!.mem.dir;
  await api.handle("session/cancel", {sessionId});
  expect((await work).fail).toBe(true);
  expect(stopped).toBe(true);
  expect(pending.signal.aborted).toBe(true);
  expect(await turn).toEqual({stopReason:"cancelled"});
  const { checkpoints } = await import("./Recovery.ts");
  expect(checkpoints(dir).find(r=>r.session===sessionId)?.state).toBe("interrupted");
  await expect(steer("late")).rejects.toThrow("no active");
});

test("an unconsumed steer sees work finished after it arrived on the same prompt", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const inputs: string[] = [];
  AskAI.ask = (ask, on) => {
    inputs.push(ask.blocks.map(b=>b.text).join(""));
    const left: import("./AskAI.ts").Say[] = [];
    const [call, feed] = AskAI.tie(on, undefined, say => left.push(say), () => {});
    const first = inputs.length === 1;
    started.resolve();
    void finish.promise.then(() => {
      const text = first ? "the marker is cedar-492" : "confirmed";
      feed.on({ $:"Entry",kind:"unii",text });
      feed.end({ok:true,text,left});
    });
    return call;
  };
  const sessionId = (await create()).id;
  const prompt = api.handle("session/prompt", {sessionId,prompt:[{type:"text",text:"begin"}]});
  await started.promise;
  await api.handle("_session/steer", {sessionId,message:"check the marker once"});
  finish.resolve();
  expect(await prompt).toEqual({stopReason:"end_turn"});
  expect(inputs).toHaveLength(2);
  expect(inputs[1]).toContain("cedar-492");
  expect(inputs[1].split("check the marker once")).toHaveLength(2);
});

test("the Mac Claude relay only consumes steering acknowledged for its active model call", async () => {
  const {sessionId} = await api.handle("session/new", {cwd,_meta:{uniiRemote:true}}) as {sessionId:string};
  const session = api.sessions.get(sessionId)!;
  const chat = session.open();
  const say = {text:"new direction",imgs:[]};
  const inbox = { pending: [say], notify: () => {} };
  const ask = { ...session.pick, vendor:"claude-api" as const, model:"opus-5.5", system:"", blocks:[],
    server:"", searches:0, liveSteering:true };
  const response = chat.tools.clientModel!(ask,()=>{},new AbortController().signal,inbox);
  const id = sent.at(-1).id;
  inbox.notify();
  expect(sent.at(-1)).toEqual({local:"modelSteer",id,say});
  await api.receive({local:"operationResult",id,value:{text:"done",consumed:1}});
  expect(await response).toEqual({text:"done",consumed:1});
  const count = sent.length;
  inbox.notify();
  expect(sent).toHaveLength(count);
  session.detach();
});

test("only a T3 relay with background lifecycle support offers tracked shell jobs", async () => {
  for (const enabled of [false, true]) {
    const {sessionId} = await api.handle("session/new", {cwd, _meta:{
      uniiRemote:true, uniiClientTools:true, uniiBackgroundCommands:enabled,
    }}) as {sessionId:string};
    const session = api.sessions.get(sessionId)!;
    const chat = session.open();
    const shell = Tools.list(chat.tools,"main").find(t=>t.name==="shell")!;
    expect(JSON.stringify(shell.schema).includes('"background"')).toBe(enabled);
    session.detach();
    expect(chat.tools.backgroundCommands).toBe(false);
  }
});

test("failed T3 call preserves pending input without starting another prompt", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let attempts = 0;
  AskAI.ask = (ask, on) => {
    if (!ask.liveSteering) {
      const [call, feed] = AskAI.tie(on, undefined, () => {}, () => {});
      feed.end({ok:true,text:"fixture summary",left:[]});
      return call;
    }
    attempts++;
    const left: import("./AskAI.ts").Say[] = [];
    const [call, feed] = AskAI.tie(on, undefined, say => left.push(say), () => {});
    call.pendingInput = () => left.length;
    started.resolve();
    void finish.promise.then(() => feed.end({ok:false, text:"lost connection", left}));
    return call;
  };
  const s = await create();
  const sessionId = s.id;
  const prompt = api.handle("session/prompt", {sessionId,prompt:[{type:"text",text:"begin"}]});
  await started.promise;
  await s.steer("apply once");
  await s.steer("/unii status");
  expect(JSON.stringify(sent)).toContain("pending input 1");
  const mem = s.chat!.mem;
  finish.resolve();
  await expect(prompt).rejects.toThrow("Pending input saved");
  expect(attempts).toBe(1);
  expect(s.active).toBe(false);
  const {checkpoints} = await import("./Recovery.ts");
  expect(checkpoints(mem.dir).find(row=>row.session===sessionId)?.state).toBe("failed");
});
