import { test, expect } from "bun:test";
import { Continuity, type Dial } from "./Continuity.ts";

test("restore confirmed sessions after a drop, ignore stale replies and never replay dispatched work", async () => {
  const connections: { receive: (r:any)=>void; lost:()=>void; messages: any[] }[] = [];
  const out:any[] = [];
  const recovered = Promise.withResolvers<void>();
  const dial: Dial = async (receive,lost) => {
    const messages:any[] = [];
    connections.push({receive, lost, messages});
    return {close(){}, send(msg) {
      messages.push(structuredClone(msg));
      if (msg.method === "initialize") receive({id:msg.id,result:{protocolVersion:1}});
      if (msg.method === "session/new" || msg.method === "session/resume") {
        const current = msg.params._meta?.uniiResume?.settings ?? {model:"m"};
        receive({id:msg.id, result:{sessionId:"s", configOptions:Object.entries(current).map(([id,currentValue])=>({id,currentValue}))}});
        // A transport is allowed to remove credentials before sending a session.
        msg.params.mcpServers = [];
      }
      if (msg.method === "session/set_model")
        receive({id:msg.id,result:{configOptions:[{id:"model",currentValue:"opus-5.6"},{id:"thought_level",currentValue:"high"},
          {id:"harness",currentValue:"unii"}]}});
      if (msg.id === 5) { receive({id:msg.id,result:{stopReason:"end_turn"}}); recovered.resolve(); }
    }};
  };
  const link = new Continuity(dial,msg=>out.push(msg),1);
  try {
    await link.start();
    link.input({id:1,method:"initialize",params:{}});
    link.input({id:2,method:"session/new",params:{cwd:"/local",mcpServers:[{name:"test",command:"fixture"}]}});
    link.input({id:3,method:"session/set_model",params:{sessionId:"s",modelId:"opus-5.6"}});
    link.input({id:4,method:"session/prompt",params:{sessionId:"s",prompt:[
      {text:"<t3_code_instructions>rules</t3_code_instructions><user_request>never-replay</user_request>"},
      {type:"text",text:"<runtime_info>context</runtime_info>"}]}});
    connections[0].lost();
    connections[0].receive({id:4,result:{stopReason:"end_turn"}});
    link.input({id:"old-approval",result:{outcome:"allowed"}});
    link.input({id:5,method:"session/prompt",params:{sessionId:"s",prompt:[{text:"fresh"}]}});
    await recovered.promise;
    expect(out.filter(m=>m.id===4)).toHaveLength(1);
    expect(out.find(m=>m.id===4).error.message).toContain("may already have run");
    expect(connections[1].messages.map(m=>m.method)).toEqual(["initialize","session/resume","session/prompt"]);
    const p = connections[1].messages[1].params;
    expect(p._meta.uniiResume.settings).toEqual({model:"opus-5.6",thought_level:"high",
      harness:"unii"});
    expect(p._meta.uniiResume.instructions).toBe("rules");
    expect(p._meta.uniiResume.runtime).toContain("context");
    expect(p.sessionId).toBe("s");
    expect(p.cwd).toBe("/local");
    expect(p.mcpServers).toHaveLength(1);
    expect(JSON.stringify(connections[1].messages)).not.toContain("never-replay");
  } finally { link.close(); }
});

test("a cancelled request cannot run when the connection returns", async () => {
  const out:any[] = [];
  const sent:any[] = [];
  const link = new Continuity(async()=>({send:m=>sent.push(m),close(){}}), m=>out.push(m));
  link.input({method:"session/prompt",id:1,params:{sessionId:"a"}});
  link.input({method:"session/cancel",id:2,params:{sessionId:"a"}});
  await link.start();
  expect(sent).toHaveLength(0);
  expect(out[0].error.message).toContain("before sending");
  expect(out[1].result).toEqual({});
  link.close();
});

test("a quiet model can outlive heartbeats, but a silent host fails work once and reconnects", async () => {
  const out:any[] = [], requests:any[] = [];
  let probes = 0, connections = 0;
  const restored = Promise.withResolvers<void>();
  const link = new Continuity(async receive => {
    const hop = ++connections;
    return { close(){}, send(m) {
      requests.push(m);
      if (m.method === "initialize") {
        if (typeof m.id === "string" && hop === 1 && ++probes === 3) return;
        receive({id:m.id,result:{protocolVersion:1}});
      } else if (m.method === "session/new" || m.method === "session/resume") {
        receive({id:m.id,result:{sessionId:"s",configOptions:[]}});
        if (hop === 2) restored.resolve();
        else receive({method:"session/update",params:{sessionId:"s",update:{
          sessionUpdate:"config_option_update",configOptions:[],_meta:{uniiFollowJobs:true}}}});
      }
    }};
  },m=>out.push(m),1,8,18);
  try {
    await link.start();
    link.input({id:1,method:"initialize",params:{}});
    link.input({id:2,method:"session/new",params:{cwd:"/test"}});
    link.input({id:3,method:"session/prompt",params:{sessionId:"s",prompt:[{text:"only once"}]}});
    await restored.promise;
    expect(probes).toBe(3);
    expect(requests.filter(r=>r.method==="session/prompt")).toHaveLength(1);
    expect(out.filter(r=>r.id===3)).toHaveLength(1);
    expect(out.find(r=>r.id===3).error.message).toContain("/unii recover");
    expect(out.filter(r=>typeof r.id==="string")).toHaveLength(0);
    expect(requests.find(r=>r.method==="session/resume").params._meta.uniiResume.followJobs).toBe(true);
  } finally { link.close(); }
});

test("idle tabs skip active-turn probes and still probe when work begins", async () => {
  let probes = 0;
  const checked = Promise.withResolvers<void>();
  const link = new Continuity(async receive => ({close(){},send(m){
    if (m.method === "initialize") {
      if (typeof m.id === "string") { probes++; checked.resolve(); }
      receive({id:m.id,result:{protocolVersion:1}});
    }
    if (m.method === "session/new") receive({id:m.id,result:{sessionId:"s"}});
  }}),()=>{},1,5,50);
  try {
    await link.start();
    link.input({id:1,method:"initialize",params:{}});
    link.input({id:2,method:"session/new",params:{cwd:"/test"}});
    await Bun.sleep(25);
    expect(probes).toBe(0);
    link.input({id:3,method:"session/prompt",params:{sessionId:"s",prompt:[]}});
    await checked.promise;
    expect(probes).toBe(1);
  } finally { link.close(); }
});

test("one session the host refuses neither redials nor blocks the others", async () => {
  const out:any[] = [], sent:any[] = [];
  let connections = 0, drop = () => {};
  const link = new Continuity(async (receive,lost) => {
    connections++;
    drop = lost;
    return { close(){}, send(m) {
      sent.push(structuredClone(m));
      const { id, method, params } = m;
      if (method === "initialize") receive({id,result:{protocolVersion:1}});
      if (method === "session/new") receive({id,result:{sessionId:params.name,configOptions:[{id:"model",currentValue:"old"}]}});
      if (method === "session/resume") receive(params.sessionId === "bad"
        ? {id,error:{message:"Session store unavailable."}}
        : {id,result:{sessionId:params.sessionId,configOptions:[{id:"model",currentValue:"default"}]}});
      if (method === "session/set_config_option") receive({id,error:{message:"Unsupported model: old"}});
      if (method === "session/prompt") receive({id,result:{stopReason:"end_turn"}});
    }};
  },m=>out.push(m),1);
  try {
    await link.start();
    link.input({id:1,method:"initialize",params:{}});
    link.input({id:2,method:"session/new",params:{name:"bad"}});
    link.input({id:3,method:"session/new",params:{name:"good"}});
    for (const hop of [2,3]) {
      drop();
      await Bun.sleep(30);
      expect(connections).toBe(hop);
      // The refused pick is asked for again, never replaced by the default.
      expect(sent.findLast(m=>m.method==="session/resume" && m.params.sessionId==="good").params._meta.uniiResume.settings).toEqual({model:"old"});
      link.input({id:hop*10,method:"session/prompt",params:{sessionId:"good",prompt:[]}});
      link.input({id:hop*10+1,method:"session/prompt",params:{sessionId:"bad",prompt:[]}});
      expect(out.find(m=>m.id===hop*10).result).toEqual({stopReason:"end_turn"});
      expect(out.find(m=>m.id===hop*10+1).error.message).toContain("Session store unavailable.");
    }
  } finally { link.close(); }
});

test("a silent host's last job rows are shown before the reconnect", async () => {
  const out:any[] = [];
  let connections = 0;
  const link = new Continuity(async receive => {
    const hop = ++connections;
    return {
      close() { receive({method:"session/update",params:{sessionId:"s",update:{toolCallId:"job"+hop,status:"failed"}}}); },
      send(m) {
        if (hop === 1 && typeof m.id === "string") return;
        if (m.method === "initialize") receive({id:m.id,result:{protocolVersion:1}});
        if (m.method === "session/new" || m.method === "session/resume") receive({id:m.id,result:{sessionId:"s",configOptions:[]}});
      },
    };
  },m=>out.push(m),1,5,10);
  try {
    await link.start();
    link.input({id:1,method:"initialize",params:{}});
    link.input({id:2,method:"session/new",params:{cwd:"/test"}});
    link.input({id:3,method:"session/prompt",params:{sessionId:"s",prompt:[]}});
    await Bun.sleep(60);
    expect(connections).toBe(2);
    expect(out.filter(m=>m.params?.update?.toolCallId==="job1")).toHaveLength(1);
    expect(out.filter(m=>m.id===3)).toHaveLength(1);
  } finally { link.close(); }
});

// A host that records each turn as request #7 and never finishes it.
function outage(patience?: number) {
  const out:any[] = [], hops: { lost:()=>void; receive:(m:any)=>void; sent:any[] }[] = [];
  let up = true;
  const link = new Continuity(async (receive,lost) => {
    if (!up) throw Error("offline");
    const sent:any[] = [];
    hops.push({lost,receive,sent});
    return { close(){}, send(m) {
      sent.push(structuredClone(m));
      if (m.method === "initialize") receive({id:m.id,result:{protocolVersion:1}});
      if (m.method === "session/new" || m.method === "session/resume") receive({id:m.id,result:{sessionId:"s",configOptions:[]}});
      if (m.method === "session/prompt") receive({local:"turn",anchor:7,params:{sessionId:"s"}});
    }};
  },m=>out.push(m),1,15000,10000,patience);
  return { link, out, hops,
    async begin() {
      await link.start();
      link.input({id:1,method:"initialize",params:{}});
      link.input({id:2,method:"session/new",params:{cwd:"/test"}});
      link.input({id:3,method:"session/prompt",params:{sessionId:"s",prompt:[{type:"text",text:"deploy once"}]}});
    },
    online(value:boolean) { up = value; },
    prompts: () => hops.flatMap(h => h.sent).filter(m => m.method === "session/prompt"),
    answers: () => out.filter(m => m.id === 3),
    async until(done:()=>boolean) {
      for (let i = 0; i < 500 && !done(); i++) await Bun.sleep(2);
      expect(done()).toBe(true);
    },
  };
}

test("a recorded turn is checked and continued after a drop, without sending the message again", async () => {
  const t = outage();
  try {
    await t.begin();
    t.hops[0].lost();
    expect(t.answers()).toHaveLength(0);
    await t.until(() => t.prompts().length === 2);
    expect(t.prompts()[1]).toMatchObject({id:3,params:{sessionId:"s",prompt:[{text:"/unii recover resume turn #7"}]}});
    expect(JSON.stringify(t.hops[1].sent)).not.toContain("deploy once");
    // The turn marker stays between the relay and the host.
    expect(t.out.some(m => m.local)).toBe(false);
    t.hops[1].receive({id:3,result:{stopReason:"end_turn"}});
    expect(t.answers()).toEqual([{id:3,result:{stopReason:"end_turn"}}]);
    t.hops[1].lost();
    await t.until(() => t.hops.length === 3);
    await Bun.sleep(10);
    expect(t.prompts()).toHaveLength(2);
  } finally { t.link.close(); }
});

test("Stop during an outage, or just before it, ends the turn for good", async () => {
  for (const before of [true, false]) {
    const t = outage();
    try {
      await t.begin();
      t.online(false);
      if (before) t.link.input({method:"session/cancel",params:{sessionId:"s"}});
      t.hops[0].lost();
      if (!before) t.link.input({method:"session/cancel",params:{sessionId:"s"}});
      expect(t.answers()).toMatchObject([{result:{stopReason:"cancelled"}}]);
      t.online(true);
      await t.until(() => t.hops.length === 2);
      await Bun.sleep(10);
      expect(t.prompts()).toHaveLength(1);
      expect(t.answers()).toHaveLength(1);
    } finally { t.link.close(); }
  }
});

test("a turn that keeps losing its link, or stays offline too long, reports it once", async () => {
  const looping = outage();
  try {
    await looping.begin();
    for (let i = 0; i < 4; i++) {
      await looping.until(() => looping.prompts().length === i + 1);
      looping.hops[i].lost();
    }
    expect(looping.answers()).toHaveLength(1);
    expect(looping.answers()[0].error.message).toContain("/unii recover");
    expect(looping.prompts()).toHaveLength(4);
  } finally { looping.link.close(); }
  const offline = outage(20);
  try {
    await offline.begin();
    offline.online(false);
    offline.hops[0].lost();
    await offline.until(() => offline.answers().length === 1);
    offline.online(true);
    await offline.until(() => offline.hops.length === 2);
    await Bun.sleep(10);
    expect(offline.prompts()).toHaveLength(1);
    expect(offline.answers()).toHaveLength(1);
  } finally { offline.link.close(); }
});
