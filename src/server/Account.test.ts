// Real chat, files, import, memory, and agent lifecycle. No provider credentials.
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Ask } from "../models/AskAI.ts";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "unii-account-"));
const root = process.env.UNII_DIR = path.join(temp, "data");
const { Provider } = await import("../t3/Acp.ts");
const { AskAI } = await import("../models/AskAI.ts");
const { Memory } = await import("../memory/Memory.ts");
const { Tools } = await import("../tools/Tools.ts");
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

test("a second thread finishes and shares its answer while the first remains blocked", async () => {
  const a = await client("one@local.invalid", "/tmp/a");
  const b = await client("one@local.invalid", "/tmp/b");
  const c = await client("one@local.invalid", "/tmp/c");
  const calls: string[] = [];
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  model(async ask => {
    if (!ask.server) return "summary";
    const text = ask.blocks.map(p => p.text).join("");
    calls.push(text);
    if (text.includes("session-local-rules")) {
      entered.resolve();
      await release.promise;
      return "answer-A";
    }
    return "answer-" + (text.includes("/tmp/b") ? "B" : "C");
  });
  const first = a.prompt("<t3_code_instructions>session-local-rules</t3_code_instructions>\n<user_request>alpha</user_request>");
  await entered.promise;
  try {
    const root = a.s.chat!.parent!;
    expect(await b.prompt("beta")).toBe("answer-B");
    expect(a.s.active).toBe(true);
    expect(calls[1]).not.toContain("session-local-rules");
    expect(calls[1]).not.toContain("alpha");
    expect(calls[1]).not.toContain("/tmp/a");
    expect(calls[1]).toContain("/tmp/b");
    // The web client never gets the active thread's tools.
    const conflict = await Chat.act(root,"cross-view",{ $:"say", req:new Request("http://localhost/",{method:"POST",body:"outside"}),sizes:"" },"");
    expect(conflict.status).toBe(409);
    expect((await Chat.act(root,"cross-goal",{ $:"goal", text:"outside" },"")).status).toBe(409);
    expect(await c.prompt("gamma")).toBe("answer-C");
    expect(calls[2]).toContain("answer-B");
    expect(calls[2]).not.toContain("alpha");
    expect(root.sessions.size).toBe(1);
  } finally { release.resolve(); }
  expect(await first).toBe("answer-A");
  await b.prompt("follow-up");
  expect(calls[3]).toContain("answer-A");
  expect(calls[3]).toContain("answer-B");
  expect(calls[3]).toContain("answer-C");
  expect(calls[3]).not.toContain("session-local-rules");
  expect(await a.prompt("/unii history")).toContain("beta");
  expect(await b.prompt("/unii open #0")).toContain("alpha");
  expect(await b.prompt("/unii fold")).toContain("0+8");
  const {mem} = a.s.open();
  const rows = Array.from({length:mem.count},(_,i)=>Memory.message(mem,i)!);
  expect(rows.map(x=>x.i)).toEqual([0,1,2,3,4,5,6,7]);
  expect(rows.map(x=>x.thread)).toEqual([a.s.id,b.s.id,b.s.id,c.s.id,c.s.id,a.s.id,b.s.id,b.s.id]);
});

test("simultaneous runs keep workspace grants, model, cancellation and goals local to their thread", async () => {
  const provider = new Provider(m => events.push(m), "jobs@local.invalid");
  const events:any[] = [];
  clients.push(provider);
  const setup = async (name:string) => {
    const dir = path.join(temp,name);
    fs.mkdirSync(dir);
    const { sessionId } = await provider.handle("session/new",{cwd:dir}) as {sessionId:string};
    return provider.sessions.get(sessionId)!;
  };
  const a = await setup("a"), b = await setup("b");
  await provider.handle("session/set_model",{sessionId:b.id,modelId:"opus-5.6"});
  const started = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const seen = new Map<string,string>();
  model(async ask => {
    if (!ask.server) return "summary";
    const s = ask.server === Tools.at(a.chat!.tools,"main") ? a : b;
    seen.set(s.id,ask.model);
    const pending = Tools.job(s.chat!.tools, "t3",
      {name:"write",cwd:"main",input:{path:"same.txt",content:path.basename(s.cwd)}}, new AbortController().signal,"same-job-id");
    (s === a ? started : ready).resolve();
    const result = await pending;
    return result.fail ? "declined" : "saved";
  });
  const first = a.prompt([{type:"text",text:"/unii goal task A"}]);
  await started.promise;
  const second = b.prompt([{type:"text",text:"task B"}]);
  await ready.promise;
  const requests = events.filter(m => m.method === "session/request_permission");
  expect(requests).toHaveLength(2);
  expect(Chat.goal(a.chat!)).toBe("task A");
  expect(Chat.goal(b.chat!)).toBeNull();
  expect(a.chat!.mem).toBe(b.chat!.mem);
  expect(a.chat!.tools).not.toBe(b.chat!.tools);
  expect(seen.get(b.id)).toBe("claude-opus-5-6");
  expect(seen.get(b.id)).not.toBe(seen.get(a.id));
  const blocked = await Tools.call(b.chat!.tools,"main","zoom",{id:0,n:1},new AbortController().signal,"zoom");
  expect(blocked.fail).toBe(true);
  await provider.handle("session/cancel",{sessionId:a.id});
  expect((await first).stopReason).toBe("cancelled");
  for(const req of requests) await provider.receive({id:req.id,result:{outcome:{outcome:"selected",optionId:"allow"}}});
  expect((await second).stopReason).toBe("end_turn");
  expect(provider.pending.size).toBe(0);
  expect(fs.existsSync(path.join(a.cwd,"same.txt"))).toBe(false);
  expect(fs.readFileSync(path.join(b.cwd,"same.txt"),"utf8")).toBe("b");
  expect(events.filter(m=>m.params?.update?.sessionUpdate==="agent_message_chunk").map(m=>m.params.sessionId)).toEqual([b.id]);
});

test("a paused compactor and an agent report cannot block or steer another session", async () => {
  const a = await client("agent-race@local.invalid");
  const b = await client("agent-race@local.invalid");
  const agent = Promise.withResolvers<void>();
  const summary = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const summaryStarted = Promise.withResolvers<void>();
  let aCalls = 0;
  model(async ask => {
    if (!ask.server) {
      summaryStarted.resolve();
      await summary.promise;
      return "summary";
    }
    if (!ask.server.endsWith("/main")) {
      started.resolve();
      await agent.promise;
      return "agent answer";
    }
    if (ask.server === Tools.at(a.s.chat!.tools, "main")) {
      if (aCalls++ === 0) {
        await Tools.spawn(a.s.chat!.tools, ["work"], null);
        return "agent running";
      }
      expect(ask.blocks.map(b=>b.text).join("")).not.toContain("foreign-prompt");
      return "agent done";
    }
    expect(ask.blocks.map(b=>b.text).join("")).not.toContain("long-prompt");
    return "independent";
  });
  const first = a.prompt("long-prompt " + "abc ".repeat(250));
  await Promise.all([started.promise, summaryStarted.promise]);
  try {
    expect(await b.prompt("foreign-prompt")).toBe("independent");
    const name = Tools.working(a.s.chat!.tools)[0].name;
    expect(Tools.agent(b.s.open().tools, name)).toBeNull();
    b.s.detach();
    expect(a.s.active).toBe(true);
    expect(b.sent.some(e=>e.params?.update?.title?.includes(name))).toBe(false);
  } finally {
    agent.resolve();
    summary.resolve();
  }
  expect(await first).toContain("agent done");
  expect(aCalls).toBe(2);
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
