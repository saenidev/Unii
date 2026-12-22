import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { ClientTools, guardCommand } from "./ClientTools.ts";
import { remoteSocket, shareStartup, uniiSsh } from "./UniiSsh.ts";

const root = fs.mkdtempSync("/tmp/uc-");
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function workspace(name: string) {
  const sent: any[] = [];
  const cwd = join(root, name);
  fs.mkdirSync(cwd);
  const client = new ClientTools(name, cwd, [], m => sent.push(m));
  const write = (text: string) => client.run("clientJob", {
    id: text, job: { name: "write", cwd: "ignore-this", input: { path: "local.txt", content: text } },
  }, new AbortController().signal);
  const pending = () => sent.findLast(m => m.method === "session/request_permission");
  const reply = (id: string, choice = "allow") =>
    client.reply({ id, result: { outcome: { outcome: "selected", optionId: choice } } });
  return { client, sent, file: join(cwd, "local.txt"), write, pending, reply };
}

test("approval is bound to one exact action and workspace with no intermediate VPS grant", async () => {
  const a = workspace("a"), b = workspace("b");
  await expect(a.write("before-prompt")).rejects.toThrow("No active T3 prompt");
  a.client.begin(1);
  b.client.begin(1);
  const wa = a.write("alpha"), wb = b.write("beta");
  expect(a.pending().params.toolCall.rawInput).toEqual({ path: "local.txt", content: "alpha" });
  expect(a.pending().params.sessionId).toBe("a");
  expect(a.reply(b.pending().id)).toBe(false);
  expect(a.reply("unknown")).toBe(false);
  expect(fs.existsSync(a.file)).toBe(false);
  expect(b.reply(b.pending().id, "deny")).toBe(true);
  expect((await wb).fail).toBe(true);
  expect(fs.existsSync(b.file)).toBe(false);
  expect(a.reply(a.pending().id)).toBe(true);
  expect(a.reply(a.pending().id)).toBe(false);
  expect((await wa).fail).toBe(false);
  expect(fs.readFileSync(a.file, "utf8")).toBe("alpha");
  expect(a.sent.flatMap(m => m.params.update?.status ?? [])).toEqual(["pending", "in_progress", "completed"]);
  expect(a.sent[0].params.update).toMatchObject({ title: "Write local.txt", rawInput: { file_path: "local.txt" } });
  expect(b.sent.flatMap(m => m.params.update?.status ?? [])).toEqual(["pending", "failed"]);
  await Promise.all([a.client.close(), b.client.close()]);
});

test("a cancelled action, late approval and a finished turn cannot write", async () => {
  const a = workspace("c");
  a.client.begin(1);
  a.client.begin(2); // a concurrent /unii status command
  a.client.finish(2);
  const write = a.write("old");
  const old = a.pending().id;
  a.client.cancel();
  expect(a.reply(old)).toBe(false);
  await expect(write).rejects.toThrow();
  a.client.finish(1);
  await expect(a.write("late")).rejects.toThrow();
  a.client.begin(3);
  const next = a.write("new");
  expect(a.reply(old)).toBe(false);
  expect(a.reply(a.pending().id)).toBe(true);
  a.client.finish(3);
  await expect(next).rejects.toThrow();
  expect(fs.existsSync(a.file)).toBe(false);
  await a.client.close();
});

test("MCP discovery uses the local T3 permission channel before connecting or disclosing credentials", async () => {
  const sent: any[] = [];
  const client = new ClientTools("discovery", root, [{
    name: "t3-code", type: "http", url: "http://127.0.0.1:1/fixture-only", headers: [],
  }], m => sent.push(m));
  client.begin("turn");
  const ctrl = new AbortController();
  const list = client.run("clientMcp", { name: "mcp_list", args: { server: "t3-code" } }, ctrl.signal);
  const request = sent.find(m => m.method === "session/request_permission");
  expect(request.params.toolCall.kind).toBe("read");
  expect(JSON.stringify(sent)).not.toContain("fixture-only");
  client.reply({ id: request.id, result: { outcome: { outcome: "cancelled" } } });
  expect(await list).toEqual({ text: "Declined by T3 Code.", fail: true });
  await expect(client.run("clientMcp", { name: "unknown" }, ctrl.signal)).rejects.toThrow("Unsupported");
  await expect(client.run("clientJob", { job: { name: "computer" } }, ctrl.signal)).rejects.toThrow("Unsupported");
  await client.close();
});

test("SSH reuse is private, scoped by host and optional for long paths", () => {
  expect(uniiSsh("my-vps", root).control).toBeTruthy();
  expect(uniiSsh("my-vps", root).control).not.toBe(uniiSsh("other-vps", root).control);
  expect(uniiSsh("my-vps", root + "/very-long-directory".repeat(5)).control).toBeNull();
  expect(() => uniiSsh("-X", root)).toThrow();
  const dir = join(root, ".config/uniichat/mux");
  fs.chmodSync(dir, 0o755);
  expect(() => uniiSsh("my-vps", root)).toThrow();
});

test("other launches share an in-flight login and a failed starter releases the next client", async () => {
  const dir = join(root, "mux");
  fs.mkdirSync(dir, { mode: 0o700 });
  const opening = { dir, key: "fixture" };
  const release = await shareStartup(opening);
  expect(release).toBeFunction();
  const second = shareStartup(opening);
  release!();
  const retry = await second;
  expect(retry).toBeFunction();
  const waiting = shareStartup(opening);
  fs.writeFileSync(join(dir, "fixture-" + "d".repeat(40)), "");
  expect(await waiting).toBeUndefined();
  retry!();
  expect(fs.existsSync(join(dir, "fixture.starting"))).toBe(false);
});

function shellSession(name: string, supported = true) {
  const events: any[] = [];
  const cwd = join(root, name);
  fs.mkdirSync(cwd);
  let approval = "";
  const progress = Promise.withResolvers<void>();
  const terminal = Promise.withResolvers<any>();
  const client = new ClientTools(name, cwd, [], m => {
    const { update } = (m as any).params;
    if (!update) { approval = (m as any).id; return; }
    events.push(update);
    if (update.status === "in_progress" && update.content) progress.resolve();
    if (["completed", "failed"].includes(update.status)) terminal.resolve(update);
  }, supported);
  const request = (command: string, background?: string) => {
    client.begin(1);
    return client.run("clientJob", {
      id: name, job: { name: "shell", input: { command, background } },
    }, new AbortController().signal);
  };
  const reply = (optionId = "allow") => client.reply({ id: approval, result: { outcome: { outcome: "selected", optionId } } });
  return { client, request, reply, events, cwd, terminal: terminal.promise, progress: progress.promise };
}

test("approved command stays visible after the reply, with redacted progress and one final result", async () => {
  const s = shellSession("render");
  const pending = s.request("printf 'frame 1\\npassword=hidden-value\\n'; sleep 1.3; echo 'frame 2'", "Render frames");
  expect(s.events[0]).toMatchObject({ title: "Render frames", status: "pending", kind: "execute" });
  expect(s.reply()).toBe(true);
  expect((await pending).text).toContain("Started in T3");
  s.client.finish(1);
  s.client.begin(2);
  await s.progress;
  expect(JSON.stringify(s.events.at(-1))).toContain("frame 1");
  expect(JSON.stringify(s.events.at(-1))).not.toContain("hidden-value");
  expect(s.events.at(-1).status).toBe("in_progress");
  s.client.finish(2);
  const end = await s.terminal;
  expect(end.status).toBe("completed");
  expect(end.content[0].content.text).toContain("frame 2");
  expect(end.content[0].content.text).not.toContain("hidden-value");
  expect([...new Set(s.events.map(e => e.toolCallId))]).toEqual(["unii-background:render"]);
  await s.client.close();
  expect(s.events.filter(e => e.status === "completed" || e.status === "failed")).toHaveLength(1);
});

test("normal shell commands stream without detaching, including a failed exit", async () => {
  const s = shellSession("regular");
  const pending = s.request("echo building; sleep 1.3; exit 7");
  s.reply();
  await s.progress;
  expect(s.events.at(-1)).toMatchObject({ status: "in_progress", toolCallId: "regular" });
  expect((await pending).text).toContain("exit 7");
  expect((await s.terminal).status).toBe("failed");
  await s.client.close();
});

test("background work is opt-in and approval and Stop still control execution", async () => {
  const old = shellSession("old", false);
  await expect(old.request("exit 0", "test")).rejects.toThrow("supported launcher");
  await old.client.close();
  const denied = shellSession("denied");
  const request = denied.request("touch forbidden", "test");
  denied.reply("deny");
  expect((await request).fail).toBe(true);
  expect(fs.existsSync(join(denied.cwd, "forbidden"))).toBe(false);
  await denied.client.close();
  const s = shellSession("cancel");
  const pending = s.request("echo starting; sleep 1.2; touch forbidden", "test");
  s.reply();
  await pending;
  s.client.finish(1);
  await s.progress;
  s.client.cancel();
  expect((await s.terminal).status).toBe("failed");
  await Bun.sleep(550);
  expect(fs.existsSync(join(s.cwd, "forbidden"))).toBe(false);
  await s.client.close();
});

test("MCP approval leaves the row running until the actual server result", async () => {
  const events: any[] = [];
  const client = new ClientTools("mcp", root, [{
    name: "t3-code", type: "http", url: "http://127.0.0.1:1/fixture-only", headers: [],
  }], m => events.push(m));
  client.begin(1);
  const call = client.run("clientMcp", { name: "mcp_list", args: { server: "t3-code" } }, new AbortController().signal);
  const { id } = events.find(m => m.method === "session/request_permission");
  client.reply({ id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
  expect((await call).fail).toBe(true);
  expect(events.flatMap(m => m.params.update?.status ?? [])).toEqual(["pending", "in_progress", "failed"]);
  await client.close();
});

test("prompt loss closes pending approval once without starting a background job", async () => {
  const s = shellSession("approval");
  const work = s.request("touch forbidden", "test");
  s.client.finish(1);
  await expect(work).rejects.toThrow();
  expect(s.reply()).toBe(false);
  expect(s.events.map(e => e.status)).toEqual(["pending", "failed"]);
  expect(fs.existsSync(join(s.cwd, "forbidden"))).toBe(false);
  await s.client.close();
});

test("an approved background source delivers one redacted completion with its private correlation ID", async () => {
  const events:any[] = [];
  const completed = Promise.withResolvers<void>();
  const out:any[] = [];
  const client = new ClientTools("session",root,[],m=>events.push(m),true,(key,result)=>{
    out.push({key,result});
    completed.resolve();
  });
  client.begin(1);
  try {
    const launch = client.run("clientJob",{id:"client-event",token:"private-fixture-id",job:{
      name:"shell",input:{command:"echo password=hidden-value; exit 2",background:"fixture",wake:true},
    }},new AbortController().signal);
    const {id} = events.find(m=>m.method==="session/request_permission");
    client.reply({id,result:{outcome:{outcome:"selected",optionId:"allow"}}});
    expect(await launch).toMatchObject({fail:false,token:"private-fixture-id"});
    await completed.promise;
    expect(out).toHaveLength(1);
    expect(out[0].key).toBe("private-fixture-id");
    expect(out[0].result.fail).toBe(true);
    expect(out[0].result.text).toContain("exit 2");
    expect(out[0].result.text).not.toContain("hidden-value");
    expect(JSON.stringify(events)).not.toContain("private-fixture-id");
  } finally { await client.close(); }
});

// Runs one command the model waits on, approved at once.
function waited(name: string, command: string) {
  const events: any[] = [], results: any[] = [];
  const running = Promise.withResolvers<void>(), completed = Promise.withResolvers<void>();
  const cwd = join(root, name);
  fs.mkdirSync(cwd);
  const client: ClientTools = new ClientTools(name, cwd, [], (m: any) => {
    if (m.method === "session/request_permission")
      return queueMicrotask(() => client.reply({ id: m.id, result: { outcome: { outcome: "selected", optionId: "allow" } } }));
    events.push(m.params.update);
    if (m.params.update.status === "in_progress") running.resolve();
  }, true, (token, out) => { results.push({ token, out }); completed.resolve(); });
  client.begin(1);
  const call = client.run("clientJob", { id: name, move: "private-token", job: { name: "shell", input: { command } } },
    new AbortController().signal);
  const ends = () => events.filter(e => ["completed", "failed"].includes(e.status));
  return { client, call, cwd, ends, results, running: running.promise, completed: completed.promise };
}

test("a waited command moves once, outlives its reply and reports on its own row", async () => {
  const s = waited("move", "sleep 0.6; echo password=hidden-value; touch done");
  await s.running;
  s.client.moveJobs(50);
  s.client.moveJobs(50);
  expect(await s.call).toMatchObject({ fail: false, token: "private-token", text: expect.stringContaining("moved to the background") });
  expect(s.ends()).toHaveLength(0);
  s.client.finish(1);
  await s.completed;
  expect(fs.existsSync(join(s.cwd, "done"))).toBe(true);
  expect(s.results).toHaveLength(1);
  expect(s.results[0]).toMatchObject({ token: "private-token", out: { fail: false } });
  expect(s.results[0].out.text).not.toContain("hidden-value");
  expect(s.ends()).toMatchObject([{ toolCallId: "move", status: "completed" }]);
  await s.client.close();
});

test("a short command ends in place, and Stop kills a waited or moved one", async () => {
  const short = waited("short", "sleep 0.2; echo quick");
  await short.running;
  short.client.moveJobs();
  const out: any = await short.call;
  expect(out.text).toContain("quick");
  expect(out.token).toBeUndefined();
  expect(short.results).toEqual([]);
  await short.client.close();

  const both = [waited("stop-waited", "sleep 0.8; touch bad"), waited("stop-moved", "sleep 0.8; touch bad")];
  await Promise.all(both.map(s => s.running));
  both[1].client.moveJobs(0);
  await both[1].call;
  both.forEach(s => s.client.cancel());
  await expect(both[0].call).rejects.toThrow();
  await Bun.sleep(1000);
  for (const s of both) {
    expect(fs.existsSync(join(s.cwd, "bad"))).toBe(false);
    expect(s.ends()).toMatchObject([{ status: "failed" }]);
    expect(s.results).toEqual([]);
    await s.client.close();
  }
});

test("a direct SSH socket is specific to the configured host and default account", () => {
  const host = "my-vps";
  expect(remoteSocket(host, "my-vps /home/example\n")).toBe(
    "/home/example/.unii/acp-" + Bun.hash("local@unii.invalid").toString(16) + ".sock");
  for (const bad of ["", "other /home/example", "my-vps relative", "my-vps /a/../b",
                     "my-vps /tmp:x", "my-vps /abc def"])
    expect(remoteSocket(host, bad)).toBeUndefined();
});

// A stand-in for the user's installed guard. Its home is set for a process
// of its own, as the path is read from there.
test("the local guard refuses a shell command before T3 is asked, in MCP-only mode too", async () => {
  const home = join(root, "guard-home");
  fs.mkdirSync(join(home, ".local/bin"), { recursive: true });
  const bin = join(home, ".local/bin/dcg");
  fs.writeFileSync(bin, "#!/bin/sh\nif grep -q forbidden; then echo '{\"hookSpecificOutput\":{\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"Destroys work.\\\\nApprove with: dcg allow-once 123\"}}'; fi\n", { mode: 0o700 });
  expect(guardCommand("forbidden", root, bin)).toBe(false);
  expect(guardCommand("echo fine", root, bin)).toBe(true);
  // The guard lets its own override through. A model may not run it.
  for (const command of ["dcg allow-once 123", "cd x && ~/.local/bin/dcg allow-once 123", "/bin/zsh -lc 'dcg allowlist add x'"])
    expect(guardCommand(command, root, bin)).toBe(false);
  expect(guardCommand("dcg explain ls", root, bin)).toBe(true);
  const script = join(home, "run.ts");
  fs.writeFileSync(script, `
    const { ClientTools } = await import(${JSON.stringify(import.meta.dir + "/ClientTools.ts")});
    const rows = [];
    let asked = 0;
    const client = new ClientTools("s", ${JSON.stringify(root)}, [], m => {
      if (m.method !== "session/request_permission") return void rows.push(m.params.update.status);
      asked++;
      queueMicrotask(() => client.reply({ id: m.id, result: { outcome: { outcome: "selected", optionId: "allow" } } }));
    }, true);
    client.begin(1);
    const run = (command, background) => client.run("clientJob", { id: crypto.randomUUID(), job: { name: "shell", input: { command, background } } }, new AbortController().signal);
    const refused = [await run("echo forbidden"), await run("echo forbidden", "job")];
    const before = asked;
    const fine = await run("echo fine");
    console.log(JSON.stringify({ refused, before, asked, fine: fine.text, rows }));
    await client.close();
    process.exit(0);
  `);
  const proc = Bun.spawn([process.execPath, script], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "inherit" });
  const out = JSON.parse(await new Response(proc.stdout).text());
  expect(out.refused).toEqual(Array(2).fill({ text: "Local command guard declined the command.\nDestroys work.", fail: true }));
  expect(out).toMatchObject({ before: 0, asked: 1, rows: ["pending", "failed", "pending", "failed", "pending", "in_progress", "completed"] });
  expect(out.fine).toContain("fine");
});
