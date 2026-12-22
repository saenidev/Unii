import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { projectKey } from "../memory/MemoryRules.ts";
import { focusBlock, snapshot } from "../memory/MemoryFocus.ts";
import { view_act, view_new } from "../view/View.ts";

const root = process.env.UNII_DIR = fs.mkdtempSync(join(tmpdir(),"unii-harness-"));
const { TurnView } = await import("../memory/TurnView.ts");
const { checkpoint } = await import("./Recovery.ts");
const { DIR } = await import("../shared/Config.ts");
if (DIR !== root) throw Error("Refusing to use a non-fixture account.");
const { Memory } = await import("../memory/Memory.ts");
const { Provider } = await import("../t3/Acp.ts");
const { Chat } = await import("./Server.ts");
const { Disk } = await import("../shared/Disk.ts");
const { AskAI } = await import("../models/AskAI.ts");
afterAll(async () => { await Disk.synced(); fs.rmSync(root,{recursive:true,force:true}); });

test("the current project ranks above a newer conflicting fact, while pinned and corrected facts survive folding", async () => {
  const dir = join(root,"curated");
  const mem = Memory.load(dir, () => { throw Error("Need no model"); });
  const a = projectKey("/one"), b = projectKey("/two");
  Memory.push(mem, [
    {kind:"note", text:"Orchid run old-A", project:a},
    {kind:"note", text:"Orchid run new-B", project:b},
    {kind:"note", text:"Orchid unrelated", project:b},
    {kind:"note", text:"Keep this nearby"},
  ]);
  const v = snapshot(mem);
  expect(v.find("Orchid run",1,false,{project:a}).hits[0].id).toBe(0);
  expect(v.find("Orchid run",1,false,{project:b}).hits[0].id).toBe(1);
  await Memory.manage(mem,{ action:"pin",id:3 });
  await Memory.manage(mem,{ action:"correct",id:0,text:"Orchid run fixed-A" });
  expect(v.search({query:"old-A",limit:10,includeTools:true}).hits).toHaveLength(0);
  expect(v.find("fixed-A",2).hits[0].id).toBe(0);
  const focus = JSON.stringify(focusBlock(mem,"orchid", {project:a, visible:i=>i!==1}));
  expect(focus).toContain("Keep this nearby");
  expect(focus).toContain("fixed-A");
  expect(focus).not.toContain("new-B");
  expect(focus).not.toContain("old-A");
  const view = new TurnView(mem,"scope",[]);
  await Memory.manage(mem,{ action:"forget",id:1 });
  expect(JSON.stringify(view.blocks())).not.toContain("new-B");
  expect(JSON.stringify(v.wake(8))).not.toContain("new-B");
  expect(Memory.zoom(mem,0,4,0)).not.toContain("old-A");
  expect(Memory.zoom(mem,0,4,0)).not.toContain("new-B");
  expect(JSON.stringify(Memory.view(mem))).toContain("fixed-A");
  expect(JSON.stringify(Memory.view(mem))).not.toContain("old-A");
  expect([...Memory.dump(mem,{})].join("")).not.toContain("new-B");
  await expect(Memory.manage(mem,{action:"supersede",id:2,replacement:0})).rejects.toThrow();
  await Memory.manage(mem,{ action:"supersede",id:0,replacement:2 });
  expect(v.find("fixed",3).hits).toHaveLength(0);
  expect(v.find("fixed-A",3).hits.some(h=>h.id===0)).toBe(false);
  expect(Memory.zoom(mem,0,1,0)).toContain("Superseded by #2");
  await expect(Memory.manage(mem,{action:"correct",id:3,text:"password=unsafe-example"})).rejects.toThrow();
  Memory.stop(mem);
  const reopened = Memory.load(dir,()=>{throw Error("No model");});
  try {
    expect(JSON.stringify(snapshot(reopened).wake(8))).not.toContain("old-A");
    expect(snapshot(reopened).priority()[0].id).toBe(3);
    await Memory.manage(reopened,{action:"restore",id:0});
    await Memory.manage(reopened,{action:"restore",id:1});
    expect(Memory.zoom(reopened,0,1,0)).toContain("old-A");
    expect(Memory.zoom(reopened,1,1,0)).toContain("new-B");
  } finally { Memory.stop(reopened); }
});

test("web, terminal and ACP control requests share one account without logging commands", async () => {
  const sent:any[] = [];
  const api = new Provider(m=>sent.push(m),"shared@fixture.invalid");
  const { sessionId } = await api.handle("session/new",{cwd:root}) as {sessionId:string};
  const s = api.sessions.get(sessionId)!;
  const chat = s.open();
  Memory.push(chat.mem, [{kind:"note",text:"Flight uses port 7711."}]);
  const view = view_new();
  expect(view_act(view,{ $:"Send",text:"/unii memory pin #0" })).toEqual([{ $:"harness",text:"memory pin #0" }]);
  const run = (text:string) => Chat.apply(chat.parent!,{ $:"harness", id: crypto.randomUUID(), text },"");
  expect((await run("memory pin #0")).text).toContain("pinned");
  expect((await run("memory correct #0 Flight uses port 7733.")).text).toContain("corrected");
  expect((await run("recall Flight")).text).toContain("7733");
  expect((await run("usage 1d")).text).toContain("Compression");
  const dir = chat.mem.dir;
  checkpoint(dir,"turn",s.id,"interrupted",0,chat.project);
  expect((await run("recover")).text).toContain("No interrupted assignments");
  s.detach();
  await s.prompt([{type:"text",text:"<t3_code_instructions>fixture rules</t3_code_instructions>\n<user_request>/unii recall Flight</user_request>"}]);
  expect(sent.some(m=>m.params?.update?.content?.text?.includes("7733"))).toBe(true);
  const { Tools } = await import("../tools/Tools.ts");
  const { tools } = s.open();
  expect(Tools.list(tools,"main").some(t=>t.name==="recall")).toBe(true);
  const recall = () => Tools.call(tools,"main","recall",{query:"Flight"},s.abort.signal,crypto.randomUUID());
  expect((await recall()).text).toContain("7733");
  expect((await recall()).text).not.toContain("7711");
  await s.prompt([{type:"text",text:"/unii recover"}]);
  expect(sent.some(m=>m.params?.update?.content?.text?.includes("interrupted"))).toBe(true);
  expect(s.open().mem.count).toBe(1);
  await api.close();
});

test("a known exhausted subscription stops a turn before the request enters memory", async () => {
  const api = new Provider(()=>{},"capped@fixture.invalid");
  const {sessionId} = await api.handle("session/new",{cwd:root}) as {sessionId:string};
  const s = api.sessions.get(sessionId)!;
  const old = process.env.UNII_PREFLIGHT;
  const ask = AskAI.ask;
  let calls = 0;
  try {
    AskAI.ask = () => { calls++; throw Error("No model"); };
    process.env.UNII_PREFLIGHT = "1";
    s.probe = async picks => [{ model:picks[0].model,state:"quota",windows:[] }];
    await expect(s.prompt([{type:"text",text:"Do work."}])).rejects.toThrow("Quota exhausted");
    expect(calls).toBe(0);
    expect(s.open().mem.count).toBe(0);
  } finally {
    if (old === undefined) delete process.env.UNII_PREFLIGHT; else process.env.UNII_PREFLIGHT=old;
    AskAI.ask = ask;
    await api.close();
  }
});
