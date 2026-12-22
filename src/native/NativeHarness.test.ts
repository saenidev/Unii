import { test, expect } from "bun:test";
import type { Ask, Inbox, Event } from "../models/AskAI.ts";
import type { NativeDriver } from "./NativeProtocol.ts";
import { NativeHarness, nativeRoute } from "./NativeHarness.ts";
import { ClientTools } from "../t3/ClientTools.ts";

function input(): Ask {
  return {vendor:"codex",model:"gpt-6.3-astra",effort:"medium",speed:"slow",liveSteering:true,
    server:"http://127.0.0.1:18792/"+crypto.randomUUID()+"/main",searches:0,system:"Primary session",
    nativeHarness:{view:1,context:2,scope:"1".repeat(64)},
    blocks:["<chat>\n1+1|pine\n</chat>\n","t3 device\n","t3 instructions\n","read pine"].map(text=>({text,mark:false}))};
}
const inbox = ():Inbox => ({pending:[],notify(){}});
const ctrl = () => new AbortController().signal;
const yes = async () => true;
const command = () => ["/bin/cat"];

test("native Mac CLI has scoped history, fresh devices, redaction and a tool URL valid only while active", async () => {
  const paths:string[] = [], urls:string[] = [], prompts:string[] = [], events: Event[] = [];
  const host = new NativeHarness("/tmp",async url=>{paths.push(url.pathname); return new Response("mock");});
  const driver: NativeDriver = {command,run:async t=>{
    urls.push(t.server);
    prompts.push(t.text);
    expect(await (await fetch(t.server,{method:"POST"})).text()).toBe("mock");
    expect((await fetch(t.server+"-other",{method:"POST"})).status).toBe(403);
    expect((await fetch(t.server,{method:"POST",headers:{origin:"http://example.invalid"}})).status).toBe(403);
    t.on({$:"Entry",kind:"echo",text:"Bearer abcdefghijklmnopqrst "+t.server});
    t.on({$:"Entry",kind:"mind",text:"private"});
    t.usage({input:10,output:2,write:0,cached:4,samples:1});
    await t.send({id:42});
    expect(JSON.parse((await t.lines[Symbol.asyncIterator]().next()).value)).toEqual({id:42});
    return "done";
  }};
  const run = (ask:Ask) => host.run(ask,driver,inbox(),ctrl(),yes,e=>events.push(e));
  try {
    const a=input(), b=input();
    const result = await run(a);
    expect(result.usage.cached).toBe(4);
    expect(events).toHaveLength(1);
    expect((events[0] as any).text).toBe("Bearer [REDACTED] [Unii endpoint]");
    expect((await fetch(urls[0],{method:"POST"})).status).toBe(403);
    b.blocks[1].text="fresh device\n";
    await run(b);
    expect(urls[1]).toBe(urls[0]);
    expect(paths).toEqual([new URL(a.server).pathname,new URL(b.server).pathname]);
    expect(prompts[1]).toContain("fresh device");
    expect(prompts[1]).not.toContain("t3 instructions");
    expect(prompts[1]).not.toContain("1+1|pine");
    b.nativeHarness!.scope="2".repeat(64);
    await run(b);
    expect(urls[2]).not.toBe(urls[0]);
    expect(prompts[2]).toContain("1+1|pine");
    b.nativeHarness!.scope="3".repeat(64);
    b.blocks[0].text="<chat>\n1+1|forgotten\n</chat>\n";
    await run(b);
    expect(prompts[3]).not.toContain("1+1|pine");
    expect(prompts[3]).toContain("t3 instructions");
  } finally {host.close();}
});

test("cancel, denied access, invalid target and failure never replay or silently start a CLI", async ()=>{
  let launched = 0;
  const host = new NativeHarness("/tmp",async()=>new Response());
  const ask=input();
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const driver: NativeDriver = {command:()=>{launched++; return command();},run:async t=>{
    started.resolve();
    await t.lines[Symbol.asyncIterator]().next();
    throw Error("ended");
  }};
  try {
    const run = (a:Ask, approve=yes)=>host.run(a,driver,inbox(),controller.signal,approve,()=>{});
    await expect(run({...ask,server:"http://localhost:1234"})).rejects.toThrow("endpoint");
    await expect(run(ask,async()=>false)).rejects.toThrow("declined");
    expect(launched).toBe(0);
    const pending = run(ask);
    await started.promise;
    await expect(run(ask)).rejects.toThrow("Concurrent");
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(launched).toBe(1);
  } finally {host.close();}
});

test("a CLI killed by a signal while idle is replaced on the next turn",async()=>{
  const host = new NativeHarness("/tmp",async()=>new Response());
  let launched = 0, pid = 0;
  const driver: NativeDriver = {command:()=>{launched++; return ["/bin/sh","-c","echo $$; exec cat"];},run:async t=>{
    const lines = t.lines[Symbol.asyncIterator]();
    if (!t.state.pid) t.state.pid = pid = Number((await lines.next()).value);
    await t.send({id:1});
    return (await lines.next()).value;
  }};
  const run = () => host.run(input(),driver,inbox(),ctrl(),yes,()=>{});
  try {
    await run();
    await run();
    expect(launched).toBe(1);
    process.kill(pid,"SIGKILL");
    await Bun.sleep(100);
    expect((await run()).text).toBe('{"id":1}');
    expect(launched).toBe(2);
  } finally {host.close();}
});

test("commands a CLI started end with it, when it exits by itself or is closed",async()=>{
  const alive = (pid:number) => { try { process.kill(pid,0); return true; } catch { return false; } };
  for (const exits of [true,false]) {
    const host = new NativeHarness("/tmp",async()=>new Response());
    let child = 0;
    // The child ignores SIGTERM, so only the later SIGKILL ends it.
    const script = "(trap '' TERM; while :; do sleep 0.1; done) & echo $!; read x; " + (exits ? "exit 1" : "echo done; read y");
    const driver: NativeDriver = {command:()=>["/bin/sh","-c",script],run:async t=>{
      const lines = t.lines[Symbol.asyncIterator]();
      child = Number((await lines.next()).value);
      await t.send({});
      return (await lines.next()).value;
    }};
    try {
      const turn = host.run(input(),driver,inbox(),ctrl(),yes,()=>{});
      if (exits) await expect(turn).rejects.toThrow("exited during the turn");
      else expect((await turn).text).toBe("done");
      expect(alive(child)).toBe(true);
      if (!exits) host.close();
      await Bun.sleep(2400);
      expect(alive(child)).toBe(false);
    } finally {
      host.close();
      if (alive(child)) process.kill(child,"SIGKILL");
    }
  }
},10000);

test("only catalog models and effort levels enter the native route",()=>{
  const ask = input();
  expect(nativeRoute(ask)).toBe("codex");
  expect(nativeRoute({...ask,vendor:"antigravity",model:"gemini-pro-orchestrator-neon"})).toBe("antigravity");
  expect(nativeRoute({...ask,vendor:"claude-api",model:"claude-fable-5-2"})).toBe("claude-api");
  for (const change of [{effort:"unsupported"},{model:"--override"},{speed:"fast"},{liveSteering:false},{nativeHarness:undefined}])
    expect(()=>nativeRoute({...ask,...change})).toThrow();
});

test("Mac permission replies cannot cross a prompt, Stop or a session",async()=>{
  const sent:any[]=[];
  const c = new ClientTools("a","/tmp",[],m=>sent.push(m));
  expect(()=>c.nativeTurn(ctrl())).toThrow("active T3 prompt");
  c.begin(1);
  const channel = c.nativeTurn(ctrl());
  const pending = channel.permit("workspace",{}, "execute");
  const frame = sent.at(-1);
  expect(frame.method).toBe("session/request_permission");
  c.finish(1);
  expect(await pending).toBe(false);
  c.begin(2);
  expect(c.reply({id:frame.id,result:{outcome:{outcome:"selected",optionId:"allow"}}})).toBe(false);
  const next = c.nativeTurn(ctrl()).permit("app",{});
  c.cancel();
  expect(await next).toBe(false);
  await c.close();
});

test("a running CLI gets only new messages after its own last call, else the whole change", async () => {
  const prompts:string[] = [], cuts:(number[]|undefined)[] = [];
  let compact = false;
  const urls:string[] = [];
  const host = new NativeHarness("/tmp",async()=>new Response());
  const driver: NativeDriver = {command,run:async t=>{
    prompts.push(t.text);
    cuts.push(t.stable);
    urls.push(t.server);
    if (compact) t.state.compacted = true;
    // However full, when to compact is the CLI's to say.
    t.on({$:"Context",used:900_000,size:1_000_000});
    return "done";
  }};
  const run = (warm:object, history="<chat>\n1+1|pine\n2+1|oak\n</chat>\n") => {
    const ask=input();
    ask.blocks[0].text=history;
    Object.assign(ask.nativeHarness!,warm);
    return host.run(ask,driver,inbox(),ctrl(),yes,()=>{});
  };
  try {
    await run({id:"a"});
    expect(prompts[0]).toContain("2+1|oak");
    await run({id:"b",since:"a",fresh:"3+1|elm\n"},"<chat>\n1+2|trees\n3+1|elm\n</chat>\n");
    expect(prompts[1]).toContain("3+1|elm");
    expect(prompts[1]).not.toContain("trees");
    await run({id:"c",since:"b",fresh:""});
    expect(prompts[2]).toContain("No other messages since your last reply.");
    // Another model answered in between, so this CLI has not seen call x.
    compact = true;
    await run({id:"d",since:"x",fresh:"9+1|ash\n"},"<chat>\n1+4|forest\n9+1|ash\n</chat>\n");
    expect(prompts[3]).toContain("1+4|forest");
    expect(prompts[3]).not.toContain("t3 instructions");
    // It compacted itself. The same CLI gets the rules and view again, once.
    compact = false;
    await run({id:"e",since:"d",fresh:""});
    expect(prompts[4]).toStartWith("This conversation was compacted.");
    for (const text of ["Primary session","2+1|oak","t3 instructions"]) expect(prompts[4]).toContain(text);
    await run({id:"f",since:"e",fresh:""});
    expect(prompts[5]).not.toContain("Primary session");
    expect(new Set(urls).size).toBe(1);
    expect(cuts).toEqual(Array(6).fill([]));
  } finally {host.close();}
});

test("a new CLI's prompt is cut at fixed places in the view, not in the newest lines", async () => {
  let text="", cuts:number[] = [];
  const host = new NativeHarness("/tmp",async()=>new Response());
  const driver: NativeDriver = {command,run:async t=>{ text=t.text; cuts=t.stable!; return "done"; }};
  const run = async (n:number) => {
    const ask=input();
    ask.blocks.splice(0,1,...["<chat>\n",...Array.from({length:n},(_,i)=>i+"+1|line\n"),"</chat>\n"].map(text=>({text,mark:false})));
    Object.assign(ask.nativeHarness!,{view:n+2,context:n+3,scope:crypto.randomUUID().replaceAll("-","").repeat(2)});
    await host.run(ask,driver,inbox(),ctrl(),yes,()=>{});
    return cuts.map(c=>text.slice(0,c));
  };
  try {
    const a=await run(40), b=await run(60);
    expect(a).toHaveLength(2);
    expect(a[1]).toEndWith("\n31+1|line\n");
    expect(b.slice(0,2)).toEqual(a);
    expect(await run(10)).toEqual([]);
  } finally {host.close();}
});
