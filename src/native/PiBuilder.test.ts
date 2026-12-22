import {afterEach, expect, test} from "bun:test";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
const cwd = process.env.UNII_DIR = mkdtempSync(join(tmpdir(), "builder-test-"));
process.env.UNII_VENDORS = "codex,claude-api,antigravity";
process.env.UNII_PICK = "codex:gpt-6.3-astra:medium:slow";
process.env.UNII_COMPACTOR = "claude-api:opus-5.6:low:slow";
const {Provider} = await import("../t3/Acp.ts");
const {Tools} = await import("../tools/Tools.ts");
const {Memory} = await import("../memory/Memory.ts");
const sent:any[] = [];
const api = new Provider(msg => sent.push(msg));
afterEach(async () => {
  for (const sessionId of api.sessions.keys()) await api.handle("session/close",{sessionId});
  sent.length = 0;
});
async function create(enabled: boolean) {
  const {sessionId} = await api.handle("session/new",{cwd,_meta:{
    uniiRemote:true, uniiClientTools:true, uniiMac:true, uniiPiBuilder:enabled,
    uniiBackgroundCommands:true, uniiJobEvents:true,
  }}) as {sessionId:string};
  return api.sessions.get(sessionId)!;
}
test("Pi Builder is only available to the orchestrator on a capable Mac", async () => {
  for (const enabled of [false,true]) {
    const s = await create(enabled);
    const tools = s.open().tools;
    expect(Tools.list(tools,"main").some(x=>x.name==="pi_builder")).toBe(enabled);
    expect(Tools.list(tools,"other").some(x=>x.name==="pi_builder")).toBe(false);
    const call = (who:string,task:string)=>Tools.call(tools,who,"pi_builder",{task},s.abort.signal,"job");
    expect((await call("other","build")).fail).toBe(true);
    expect((await call("main","  ")).fail).toBe(true);
    if (!enabled) expect((await call("main","build")).fail).toBe(true);
    expect(sent.some(x=>x.op==="clientJob")).toBe(false);
    s.detach();
  }
});
test("direct build sends only the redacted task, no history or T3 delegation", async () => {
  const s = await create(true);
  Memory.push(s.open().mem,[{kind:"user",text:"private-context-42"}]);
  const turn = s.prompt([{type:"text",text:"/unii build test module password=privatevalue"}]);
  await new Promise<void>(resolve=>setImmediate(resolve));
  const op = sent.find(m=>m.op==="clientJob");
  expect(op.input.job).toEqual({name:"pi_builder",cwd:"main",input:{task:"test module password=[REDACTED]"}});
  expect(op.input.token).toBeUndefined();
  expect(sent.some(m=>m.op==="clientMcp")).toBe(false);
  await api.receive({local:"operationResult",id:op.id,value:{text:"test complete",fail:false}});
  expect(await turn).toEqual({stopReason:"end_turn"});
  expect(JSON.stringify(sent)).toContain("test complete");
});
test("a builder uses a tracked background job and cannot smuggle job options", async () => {
  const s = await create(true);
  const tools = s.open().tools;
  s.active = true;
  const job = Tools.call(tools,"main","pi_builder",{task:"verify",command:"bad",wake:false},s.abort.signal,"job");
  const op = sent.find(m=>m.op==="clientJob");
  expect(op.input.job.input).toEqual({task:"verify",background:"Pi Builder · Opus 5.6",wake:true});
  expect(typeof op.input.token).toBe("string");
  await api.receive({local:"operationResult",id:op.id,value:{text:"started",fail:false,token:op.input.token}});
  expect((await job).text).toContain("automatically");
  s.active = false;
});
