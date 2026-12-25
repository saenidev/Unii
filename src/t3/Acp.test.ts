import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "unii-acp-test-"));
const root = process.env.UNII_DIR = path.join(cwd, "data");
process.env.UNII_VENDORS = "codex,claude-api,antigravity";
process.env.UNII_PICK = "codex:gpt-6.3-astra:medium:slow";
process.env.UNII_COMPACTOR = "claude-api:opus-5.6:low:slow";
const { Provider } = await import("./Acp.ts");
const { AskAI } = await import("../models/AskAI.ts");
const { Memory } = await import("../memory/Memory.ts");
const { Tools } = await import("../tools/Tools.ts");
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
  const { checkpoints } = await import("../server/Recovery.ts");
  expect(checkpoints(dir).find(r=>r.session===sessionId)?.state).toBe("interrupted");
  await expect(steer("late")).rejects.toThrow("no active");
});

test("an unconsumed steer sees work finished after it arrived on the same prompt", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const inputs: string[] = [];
  AskAI.ask = (ask, on) => {
    inputs.push(ask.blocks.map(b=>b.text).join(""));
    const left: import("../models/AskAI.ts").Say[] = [];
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
  const ask = { ...session.pick, vendor:"claude-api" as const, model:"opus-5.6", system:"", blocks:[],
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
    const left: import("../models/AskAI.ts").Say[] = [];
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
  const {checkpoints} = await import("../server/Recovery.ts");
  expect(checkpoints(mem.dir).find(row=>row.session===sessionId)?.state).toBe("failed");
});

test("context is a session usage update without transcript output", async () => {
  AskAI.ask = (_ask, on) => {
    const [call, feed] = AskAI.tie(on, undefined, () => {}, () => {});
    queueMicrotask(() => {
      for (let i=0;i<3;i++) feed.on({ $: "Context", used: 42000, size: 200000 });
      feed.on({ $: "Entry", kind: "unii", text: "done" });
      feed.end({ ok: true, text: "done", left: [] });
    });
    return call;
  };
  const sessionId = (await create()).id;
  await api.handle("session/prompt", { sessionId, prompt: [{ type: "text", text: "hello" }] });
  const updates = sent.map(m => m.params).filter(p => p.update.sessionUpdate === "usage_update");
  expect(updates).toEqual([{ sessionId, update: { sessionUpdate: "usage_update", used: 42000, size: 200000 } }]);
  expect(sent.map(m => m.params.update.content?.text).join("")).toBe("done");
});

test("an unrelated success cannot erase interrupted work, and recovery keeps the original anchor", async () => {
  const { checkpoints } = await import("../server/Recovery.ts");
  const s = await create();
  const dir = s.open().mem.dir;
  s.detach();
  let fail = true;
  let latest = "";
  AskAI.ask = (ask,on) => {
    const [call,feed] = AskAI.tie(on,undefined,()=>{},()=>{});
    if (ask.liveSteering) latest = ask.blocks.at(-1)!.text;
    queueMicrotask(() => {
      if (ask.liveSteering) feed.on({$:"Entry",kind:"echo",text:"operation already ran"});
      feed.end({ok:!ask.liveSteering || !fail,text:"fixture",left:[]});
    });
    return call;
  };
  const rows = () => checkpoints(dir).filter(r=>r.session===s.id);
  const run = (text:string) => s.prompt([{type:"text",text}]);
  await expect(run("first task")).rejects.toThrow("No reply");
  const original = rows()[0];
  expect(original.lastResult).toBeGreaterThan(original.anchor!);
  fail = false;
  await run("second independent task");
  expect(rows()).toEqual([original]);
  fail = true;
  await expect(run("/unii recover resume turn")).rejects.toThrow("No reply");
  expect(latest).toContain("Last result #" + original.lastResult);
  expect(rows()[0].anchor).toBe(original.anchor);
  expect(JSON.stringify(rows())).not.toContain("operation already ran");
  await expect(run("third independent task")).rejects.toThrow();
  expect(rows()).toHaveLength(2);
  fail = false;
  await run("/unii recover resume turn #" + original.anchor);
  expect(latest).toContain("starts at #" + original.anchor);
  expect(rows()).toHaveLength(1);
  expect(rows()[0].anchor).not.toBe(original.anchor);
});

test("a followed job wakes its own open prompt exactly once and ignores stale completions", async () => {
  const {sessionId} = await api.handle("session/new",{cwd,_meta:{
    uniiRemote:true,uniiClientTools:true,uniiBackgroundCommands:true,uniiJobEvents:true,
  }}) as {sessionId:string};
  const s = api.sessions.get(sessionId)!;
  await s.prompt([{type:"text",text:"/unii events on"}]);
  expect(s.followJobs).toBe(true);
  const finish = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const calls:string[] = [];
  AskAI.ask = (ask,on) => {
    const [call,feed] = AskAI.tie(on,undefined,()=>{},()=>{});
    if (!ask.liveSteering) { feed.end({ok:true,text:"fixture",left:[]}); return call; }
    calls.push(ask.blocks.at(-1)!.text);
    started.resolve();
    void finish.promise.then(()=> feed.end({ok:true,text:"done",left:[]}));
    return call;
  };
  const turn = s.prompt([{type:"text",text:"initial task"}]);
  await started.promise;
  const job = Tools.job(s.chat!.tools,"t3",{name:"shell",input:{command:"echo result",background:"generic source"},cwd:"main"},
    new AbortController().signal,"job");
  const op = sent.findLast(m=>m.op==="clientJob");
  expect(typeof op.input.token).toBe("string");
  await api.receive({local:"operationResult",id:op.id,value:{text:"started",fail:false,token:op.input.token}});
  expect((await job).text).toContain("automatically");
  finish.resolve();
  await new Promise<void>(resolve=>setImmediate(resolve));
  expect(s.workStatus()).toContain("followed commands 1");
  const event = {local:"jobEvent",sessionId,token:op.input.token,out:{text:"sample output",fail:false}};
  await api.receive({...event,sessionId:"another-session"});
  await api.receive({...event,token:"stale"});
  expect(s.workStatus()).toContain("followed commands 1");
  await api.receive(event);
  await api.receive(event);
  expect(await turn).toEqual({stopReason:"end_turn"});
  await api.receive(event);
  expect(calls).toHaveLength(2);
  expect(calls[1]).toContain("Review tool output #");
  expect(calls[1]).not.toContain("sample output");
});

// A relay that can start turns, and a model that launches one followed command.
async function resting(able = true) {
  const meta = {uniiRemote:true,uniiClientTools:true,uniiBackgroundCommands:true,uniiJobEvents:true,uniiStartTurn:true};
  const {sessionId} = await api.handle("session/new",{cwd,_meta:meta}) as {sessionId:string};
  const calls:string[] = [];
  let launch = true;
  AskAI.ask = (ask,on) => {
    const [call,feed] = AskAI.tie(on,undefined,()=>{},()=>{});
    if (!ask.liveSteering) { feed.end({ok:true,text:"fixture",left:[]}); return call; }
    calls.push(ask.blocks.at(-1)!.text);
    void (async () => {
      if (launch) {
        launch = false;
        await Tools.job(api.sessions.get(sessionId)!.chat!.tools,"t3",{name:"shell",input:{command:"sleep 999",background:"Long watch",wake:true},cwd:"main"},
          new AbortController().signal,"job");
      }
      feed.on({$:"Entry",kind:"unii",text:"reply"});
      feed.end({ok:true,text:"done",left:[]});
    })();
    return call;
  };
  const wakes = () => sent.filter(m=>m.op==="wake" && !m.input.check);
  const answered = new Set<string>();
  const relay = setInterval(() => {
    for (const m of sent) if (m.local==="operation" && !answered.has(m.id)) {
      answered.add(m.id);
      void api.receive({local:"operationResult",id:m.id,value:m.op==="wake" ? able : {text:"started",fail:false,token:m.input.token}});
    }
  }, 1);
  const say = (text:string) => api.sessions.get(sessionId)!.prompt([{type:"text",text}]);
  const token = () => sent.find(m=>m.op==="clientJob").input.token as string;
  const end = (text="sample output") => api.receive({local:"jobEvent",sessionId,token:token(),out:{text,fail:false}});
  return {sessionId,meta,calls,wakes,say,token,end,stop:()=>clearInterval(relay)};
}
const until = async (ok:()=>boolean) => { for (let i=0;i<500 && !ok();i++) await Bun.sleep(2); expect(ok()).toBe(true); };

test("a turn ends while its command runs, and the result starts one new turn", async () => {
  const x = await resting();
  try {
    expect(await x.say("watch it")).toEqual({stopReason:"end_turn"});
    expect(x.wakes()).toHaveLength(0);
    await x.end();
    await x.end();
    await until(() => x.wakes().length > 0);
    const {key,text} = x.wakes()[0].input;
    expect(key).toBe(x.token());
    expect(text).toBe("Background command finished: Long watch (job " + key.slice(0,8) + ")");
    expect(await x.say(text)).toEqual({stopReason:"end_turn"});
    expect(x.calls).toHaveLength(2);
    expect(x.calls[1]).toContain("Review tool output #");
    expect(x.calls[1]).not.toContain("sample output");
    // A repeated notice has nothing left to report, so no model runs.
    expect(await x.say(text)).toEqual({stopReason:"end_turn"});
    expect(x.calls).toHaveLength(2);
    expect(x.wakes()).toHaveLength(1);
  } finally { x.stop(); }
});

test("a user message gets a finished result first, and the late notice does nothing", async () => {
  const x = await resting();
  try {
    await x.say("watch it");
    await x.end();
    await until(() => x.wakes().length > 0);
    await x.say("how is it going");
    expect(x.calls[1]).toContain("Review tool output #");
    expect(x.calls[1]).toContain("how is it going");
    await x.say(x.wakes()[0].input.text);
    expect(x.calls).toHaveLength(2);
  } finally { x.stop(); }
});

test("Stop between turns drops a running command, and T3 without thread messages keeps the turn open", async () => {
  const x = await resting();
  try {
    await x.say("watch it");
    await api.handle("session/cancel",{sessionId:x.sessionId});
    await x.end();
    await Bun.sleep(20);
    expect(x.wakes()).toHaveLength(0);
    await x.say("next");
    expect(x.calls[1]).not.toContain("Background command");
  } finally { x.stop(); }
  sent.length = 0;
  const y = await resting(false);
  try {
    let over = false;
    const turn = y.say("watch it").finally(() => { over = true; });
    await until(() => y.calls.length === 1);
    await Bun.sleep(50);
    expect(over).toBe(false);
    await y.end();
    await turn;
    expect(y.calls).toHaveLength(2);
    expect(y.wakes()).toHaveLength(0);
  } finally { y.stop(); }
});

test("a command lost with its connection is reported once after the session resumes", async () => {
  const x = await resting();
  try {
    await x.say("watch it");
    await api.sessions.get(x.sessionId)!.close("Connection lost.");
    api.sessions.delete(x.sessionId);
    await api.handle("session/resume",{sessionId:x.sessionId,cwd,_meta:{...x.meta,uniiResume:{settings:{}}}});
    await until(() => x.wakes().length > 0);
    const {text} = x.wakes()[0].input;
    expect(text).toContain("Background command failed: Long watch");
    await x.say(text);
    expect(x.calls[1]).toContain("[T3] Background command failed. Review tool output #");
    await x.say(text);
    expect(x.calls).toHaveLength(2);
  } finally { x.stop(); }
});

test("a message sent while a command runs moves it to the background and its result returns once", async () => {
  const {sessionId} = await api.handle("session/new",{cwd,_meta:{
    uniiRemote:true,uniiClientTools:true,uniiBackgroundCommands:true,uniiJobEvents:true,uniiMoveJobs:true,
  }}) as {sessionId:string};
  const s = api.sessions.get(sessionId)!;
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const calls:string[] = [];
  AskAI.ask = (ask,on) => {
    const [call,feed] = AskAI.tie(on,undefined,()=>{},()=>{});
    if (!ask.liveSteering) { feed.end({ok:true,text:"fixture",left:[]}); return call; }
    calls.push(ask.blocks.at(-1)!.text);
    started.resolve();
    void finish.promise.then(()=> {
      feed.on({$:"Entry",kind:"unii",text:"reply " + calls.length});
      feed.end({ok:true,text:"done",left:[]});
    });
    return call;
  };
  const turn = s.prompt([{type:"text",text:"initial task"}]);
  await started.promise;
  const run = (id:string) => Tools.job(s.chat!.tools,"t3",{name:"shell",input:{command:"sleep 999"},cwd:"main"},new AbortController().signal,id);
  // One command ends before the message, one right as it is asked to move.
  const early = run("early");
  const first = sent.findLast(m=>m.op==="clientJob");
  await api.receive({local:"operationResult",id:first.id,value:{text:"quick",fail:false}});
  expect(await early).toEqual({text:"quick",fail:false});
  const moved = run("moved"), close = run("close");
  const [slow, quick] = sent.filter(m=>m.op==="clientJob").slice(-2);
  expect(sent.some(m=>m.local==="moveJobs")).toBe(false);
  await s.steer("is it done");
  expect(sent.filter(m=>m.local==="moveJobs")).toEqual([{local:"moveJobs",sessionId}]);
  await api.receive({local:"operationResult",id:quick.id,value:{text:"ended",fail:false}});
  expect((await close).text).toBe("ended");
  // The result may reach the host in the same read as the command's reply.
  void api.receive({local:"operationResult",id:slow.id,value:{text:"moved",fail:false,token:slow.input.move}});
  expect(await moved).toEqual({text:"moved",fail:false});
  finish.resolve();
  await new Promise<void>(resolve=>setImmediate(resolve));
  expect(s.workStatus()).toContain("followed commands 1");
  const event = {local:"jobEvent",sessionId,token:slow.input.move,out:{text:"late output",fail:false}};
  await api.receive(event);
  await api.receive(event);
  expect(await turn).toEqual({stopReason:"end_turn"});
  expect(calls).toHaveLength(2);
  expect(calls[1]).toContain("Background command completed");
  // Each reply is a message of its own, or T3 shows it above the user's.
  const ids = sent.filter(m=>m.params?.update?.sessionUpdate==="agent_message_chunk").map(m=>m.params.update.messageId);
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
  expect(ids.every(id=>typeof id==="string" && id)).toBe(true);
});

test("a relay that can't move commands is never asked to", async () => {
  const {sessionId} = await api.handle("session/new",{cwd,_meta:{
    uniiRemote:true,uniiClientTools:true,uniiBackgroundCommands:true,uniiJobEvents:true,
  }}) as {sessionId:string};
  const s = api.sessions.get(sessionId)!;
  const started = Promise.withResolvers<void>();
  AskAI.ask = (ask,on) => {
    const [call,feed] = AskAI.tie(on,undefined,()=>{},()=>feed.end({ok:false,text:"stopped",left:[]}));
    if (!ask.liveSteering) feed.end({ok:true,text:"fixture",left:[]});
    else started.resolve();
    return call;
  };
  const turn = s.prompt([{type:"text",text:"task"}]);
  await started.promise;
  void Tools.job(s.chat!.tools,"t3",{name:"shell",input:{command:"sleep 999"},cwd:"main"},new AbortController().signal,"job");
  expect(sent.findLast(m=>m.op==="clientJob").input.move).toBeUndefined();
  await s.steer("hello");
  expect(sent.some(m=>m.local==="moveJobs")).toBe(false);
  s.cancel();
  await turn;
});

test("all chat routes fence new side effects while a correction is pending and Stop releases them", async () => {
  for (const modelId of ["gpt-6.3-astra","gpt-6.2-sol","opus-5.6","sonnet-5.6","fable-5.2","gemini-4-neon","gemini-4-carbon","gemini-helium","gemini-4-hydrogen","gemini-pro-orchestrator-neon","gemini-pro-orchestrator"]) {
    const s = await create();
    await api.handle("session/set_model",{sessionId:s.id,modelId});
    let pending = 0;
    const ready = Promise.withResolvers<void>();
    AskAI.ask = (ask,on) => {
      const [call,feed] = AskAI.tie(on,undefined,()=>pending++,()=>feed.end({ok:false,text:"stopped",left:[]}));
      if (!ask.liveSteering) feed.end({ok:true,text:"fixture",left:[]});
      else ready.resolve();
      call.pendingInput = () => pending;
      return call;
    };
    const prompt = s.prompt([{type:"text",text:"begin"}]);
    await ready.promise;
    await s.steer("change the plan");
    const result = await Tools.call(s.chat!.tools,"main","shell",{device:"t3",command:"exit 1"},new AbortController().signal,"job");
    expect(result.fail).toBe(true);
    expect(result.text).toContain("did not run");
    expect(s.jobs.size).toBe(0);
    s.cancel();
    expect(await prompt).toEqual({stopReason:"cancelled"});
  }
});

test("T3 lists model names without service prefixes and preserves route IDs", async () => {
  const setup = await api.handle("session/new", { cwd }) as any;
  const names = new Map(setup.models.availableModels.map((m: any) => [m.modelId, m.name]));
  for (const [id, name] of Object.entries({
    "gpt-6.3-astra": "GPT-6.3 Astra", "gpt-6.2-sol": "GPT-6.2 Sol",
    "opus-5.6": "Claude Opus 5.6", "sonnet-5.6": "Claude Sonnet 5.6", "fable-5.2": "Claude Fable 5.2",
    "gemini-4-neon": "Gemini 4 Neon", "gemini-4-carbon": "Gemini 4 Carbon", "gemini-helium": "Gemini Helium",
    "gemini-4-hydrogen": "Gemini 4 Hydrogen", "gemini-pro-orchestrator-neon": "Orchestrator (Neon)", "gemini-pro-orchestrator": "Orchestrator (Carbon)",
  })) {
    expect(names.get(id)).toBe(name);
    expect(setup.configOptions[0].options).toContainEqual({ value: id, name });
  }
  const carbon = await api.handle("session/set_model", { sessionId: setup.sessionId, modelId: "gemini-4-carbon" }) as any;
  expect(carbon.configOptions.find((o: any) => o.id === "thought_level")?.options.map((o: any) => o.value)).toEqual(["low", "medium", "high"]);
  const orch = await api.handle("session/set_model", { sessionId: setup.sessionId, modelId: "gemini-pro-orchestrator" }) as any;
  expect(orch.configOptions.find((o: any) => o.id === "thought_level")).toBeUndefined();
  // A retired label fails closed. It never selects its successor.
  for (const modelId of ["opus-5.5", "sonnet-5.5", "agy-opus-5.5"]) {
    expect(names.has(modelId)).toBe(false);
    await expect(api.handle("session/set_model", { sessionId: setup.sessionId, modelId })).rejects.toThrow("Unsupported model");
  }
});

test("streaming sends the first text immediately and preserves order across tools and sessions", async () => {
  const { streamUpdates } = await import("./Acp.ts");
  const frames: any[] = [];
  const send = streamUpdates(frame => frames.push(frame));
  const chunk = (sessionId:string, text:string) => send({method:"session/update", params:{
    sessionId, update:{sessionUpdate:"agent_message_chunk", content:{type:"text", text}}}});
  chunk("a","first");
  expect(frames).toHaveLength(1);
  for (let i=0;i<500;i++) chunk("a","x");
  send({method:"session/request_permission"});
  expect(frames.length).toBeLessThan(20);
  expect(frames.at(-1).method).toBe("session/request_permission");
  chunk("b","next");
  chunk("b"," more");
  const before = frames.length;
  for (const messageId of ["one","two"]) for (const text of [messageId,"!"]) send({method:"session/update", params:{
    sessionId:"c", update:{sessionUpdate:"agent_message_chunk", messageId, content:{type:"text", text}}}});
  chunk("a","again");
  chunk("a"," last");
  await Bun.sleep(25);
  const text = (id:string) => frames.filter(m=>m.params?.sessionId===id).map(m=>m.params.update.content.text).join("");
  expect(text("a")).toBe("first"+"x".repeat(500)+"again last");
  expect(text("b")).toBe("next more");
  const replies: Record<string,string> = {};
  for (const { params } of frames.slice(before)) if (params?.sessionId === "c")
    replies[params.update.messageId] = (replies[params.update.messageId] ?? "") + params.update.content.text;
  expect(replies).toEqual({ one: "one!", two: "two!" });
  expect(frames.at(-1).params.sessionId).toBe("a");
});

test("Pi Builder is a Mac-only selection and leaves the chat model intact", async () => {
  const local = await create();
  const select = (sessionId:string, modelId:string) => api.handle("session/set_model",{sessionId,modelId});
  await expect(select(local.id,"pi-builder")).rejects.toThrow("Mac relay");
  const setup:any = await api.handle("session/new",{cwd,_meta:{uniiRemote:true,uniiClientTools:true,uniiMac:true,uniiPiBuilder:true}});
  const id = setup.sessionId;
  expect(setup.configOptions[0].options).toContainEqual({value:"pi-builder",name:"Pi Builder · Opus 5.6"});
  const session = api.sessions.get(id)!;
  const before = session.pick;
  await select(id,"pi-builder");
  expect(session.pick).toEqual(before);
  await expect(session.prompt([{type:"image"}])).rejects.toThrow("text assignment");
  await select(id,"gemini-pro-orchestrator-neon");
  expect(session.builderSelected).toBe(false);
  expect(session.pick.model).toBe("gemini-pro-orchestrator-neon");
});

test("mixed-version relays gate batch tools and resource reads off older relays", async () => {
  const make = async (meta: object) => {
    const data = await api.handle("session/new", { cwd, _meta: meta, mcpServers: [{ name: "fixture" }] }) as { sessionId: string };
    return api.sessions.get(data.sessionId)!;
  };
  const legacy = await make({ uniiRemote: true, uniiClientTools: false });
  const oldClient = await make({ uniiRemote: true, uniiClientTools: true });
  const v2 = await make({ uniiRemote: true, uniiClientTools: true, uniiMcpV2: true });

  expect((legacy.host.specs()[0].schema as any).properties.tools).toBeUndefined();
  expect((legacy.host.specs()[0].schema as any).properties.resource).toBeUndefined();
  expect((oldClient.host.specs()[0].schema as any).properties.tools).toBeUndefined();
  expect((v2.host.specs()[0].schema as any).properties.tools).toBeDefined();
  expect((v2.host.specs()[0].schema as any).properties.resource).toBeDefined();

  sent.length = 0;
  const ctrl = new AbortController();
  const r1 = await legacy.host.call("mcp_list", { server: "fixture", tools: ["a"] }, ctrl.signal);
  const r2 = await oldClient.host.call("mcp_list", { server: "fixture", resource: "fixture://guide" }, ctrl.signal);
  expect(r1.fail).toBe(true);
  expect(r1.text).toContain("updated Mac relay");
  expect(r2.fail).toBe(true);
  expect(r2.text).toContain("updated Mac relay");
  expect(sent).toHaveLength(0);
});

test("pending steering allows mcp_list discovery but blocks MCP resource reads", async () => {
  const data = await api.handle("session/new", { cwd, mcpServers: [{ name: "fixture" }] }) as { sessionId: string };
  const s = api.sessions.get(data.sessionId)!;
  const { tools } = s.open();
  tools.steeringPending = () => true;
  const ctrl = new AbortController();
  const res = await Tools.call(tools, "main", "mcp_list", { server: "fixture", resource: "fixture://guide" }, ctrl.signal, "r1");
  expect(res.fail).toBe(true);
  expect(res.text).toContain("A correction is queued");
});

test("a resumed session takes over from a dead connection and from its own failed setup", async () => {
  AskAI.ask = (_ask, on) => {
    const [call, feed] = AskAI.tie(on, undefined, () => {}, () => feed.end({ ok:false, text:"stopped", left:[] }));
    return call;
  };
  const session = await create();
  const stuck = api.handle("session/prompt", { sessionId:session.id, prompt:[{type:"text",text:"long task"}] });
  while (!session.chat?.call) await Bun.sleep(2);
  const next = new Provider(() => {});
  try {
    await next.handle("session/resume", { sessionId:session.id, cwd });
    expect(await stuck).toEqual({ stopReason:"cancelled" });
    expect(api.sessions.has(session.id)).toBe(false);
    const { mem } = next.sessions.get(session.id)!.open();
    expect(Memory.zoom(mem, mem.count - 1, 1, 0)).toContain("The user did not cancel it");
    const status = [{type:"text",text:"/unii status"}];
    expect(await next.handle("session/prompt", { sessionId:session.id, prompt:status })).toEqual({ stopReason:"end_turn" });
    // T3 resumes again on one connection when setting the model failed.
    await next.handle("session/resume", { sessionId:session.id, cwd });
    expect(await next.handle("session/prompt", { sessionId:session.id, prompt:status })).toEqual({ stopReason:"end_turn" });
  } finally { await next.close(); }
});

test("each reply leaves a record of what it was shown and how it ended, outside the memory", async () => {
  let fail = false;
  AskAI.ask = (ask, on) => {
    const [call, feed] = AskAI.tie(on, undefined, () => {}, () => {});
    queueMicrotask(() => {
      ask.meter?.({ at:Date.now(), ms:1, vendor:ask.vendor, model:ask.model, service:"chat", ok:!fail, inputBytes:1, outputBytes:1, input:5, output:1, cached:0, write:0, samples:1 });
      if (!fail) feed.on({ $:"Entry", kind:"unii", text:"noted" });
      feed.end({ ok:!fail, text:fail ? "down" : "noted", left:[] });
    });
    return call;
  };
  const session = await create();
  const say = (text:string) => api.handle("session/prompt", { sessionId:session.id, prompt:[{type:"text",text}] });
  await say("The zebra launch code word is quartz");
  await say("What is the zebra launch code word?");
  fail = true;
  await say("Delegated task node zebra").catch(() => {});
  const { dir } = session.open().mem;
  const rows = (name:string) => fs.readdirSync(path.join(dir,name)).flatMap(f => fs.readFileSync(path.join(dir,name,f),"utf8").trim().split("\n").map(l => JSON.parse(l)));
  const turns = rows("turns").filter(t => t.thread === session.id);
  expect(turns.map(t => t.end)).toEqual(["finished","finished","failed"]);
  expect(turns[1].shown).toContain(turns[0].asked[0]);
  expect(turns[1]).toMatchObject({ model:session.pick.model, effort:session.pick.effort, mode:"unii", folder:path.basename(cwd), software:[] });
  expect(Memory.message(session.open().mem, turns[1].from)!.text).toBe("noted");
  expect(turns[2].software).toEqual(turns[2].asked);
  expect(rows("usage").filter(u => u.turn === turns[1].turn)).toHaveLength(1);
  // Ids only: no words of the conversation, and nothing new in the log itself.
  expect(JSON.stringify(turns)).not.toContain("quartz");
  expect(rows("main").every(r => !("turn" in r) && !("model" in r))).toBe(true);
  session.detach();
});

test("memory tells a lost connection from a stop by the user", async () => {
  AskAI.ask = (_ask, on) => {
    const [call, feed] = AskAI.tie(on, undefined, () => {}, () => feed.end({ ok:false, text:"stopped", left:[] }));
    return call;
  };
  const ending = async (end: (link: InstanceType<typeof Provider>, sessionId: string) => Promise<unknown>) => {
    const link = new Provider(() => {});
    const { sessionId } = await link.handle("session/new", { cwd }) as { sessionId: string };
    const session = link.sessions.get(sessionId)!;
    const turn = link.handle("session/prompt", { sessionId, prompt:[{type:"text",text:"long task"}] });
    while (!session.chat?.call) await Bun.sleep(2);
    const { mem } = session.chat;
    await end(link, sessionId);
    expect(await turn).toEqual({ stopReason:"cancelled" });
    const note = Memory.zoom(mem, mem.count - 1, 1, 0);
    await link.close();
    return note;
  };
  expect(await ending((link, sessionId) => link.handle("session/cancel", { sessionId }))).toContain("Cancelled from T3 Code.");
  const lost = await ending(link => link.close());
  expect(lost).toContain("Connection to T3 Code lost");
  expect(lost).not.toContain("Cancelled from T3 Code.");
});

test("the relay can continue the exact turn a lost connection interrupted", async () => {
  const frames: any[] = [], asked: string[] = [];
  let finish = false;
  AskAI.ask = (ask, on) => {
    const [call, feed] = AskAI.tie(on, undefined, () => {}, () => feed.end({ ok:false, text:"stopped", left:[] }));
    if (ask.liveSteering) asked.push(ask.blocks.at(-1)!.text);
    if (finish) queueMicrotask(() => feed.end({ ok:true, text:"done", left:[] }));
    return call;
  };
  const _meta = { uniiTurns:true };
  const first = new Provider(m => { frames.push(m); });
  const { sessionId } = await first.handle("session/new", { cwd, _meta }) as { sessionId: string };
  const turn = first.handle("session/prompt", { sessionId, prompt:[{type:"text",text:"ship it"}] });
  while (!first.sessions.get(sessionId)!.chat?.call) await Bun.sleep(2);
  const { anchor } = frames.find(m => m.local === "turn");
  await first.close();
  expect(await turn).toEqual({ stopReason:"cancelled" });
  finish = true;
  const second = new Provider(m => { frames.push(m); });
  try {
    await second.handle("session/resume", { sessionId, cwd, _meta });
    expect(await second.handle("session/prompt", { sessionId,
      prompt:[{type:"text",text:"/unii recover resume turn #" + anchor}] })).toEqual({ stopReason:"end_turn" });
    expect(asked.at(-1)).toContain("starts at #" + anchor);
    // Another drop must lead back to the same request.
    expect(frames.filter(m => m.local === "turn").map(m => m.anchor)).toEqual([anchor, anchor]);
  } finally { await second.close(); }
});
