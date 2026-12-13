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
        receive({id:msg.id,result:{configOptions:[{id:"model",currentValue:"opus-5.5"},{id:"thought_level",currentValue:"high"}]}});
      if (msg.id === 5) { receive({id:msg.id,result:{stopReason:"end_turn"}}); recovered.resolve(); }
    }};
  };
  const link = new Continuity(dial,msg=>out.push(msg),1);
  try {
    await link.start();
    link.input({id:1,method:"initialize",params:{}});
    link.input({id:2,method:"session/new",params:{cwd:"/local",mcpServers:[{name:"test",command:"fixture"}]}});
    link.input({id:3,method:"session/set_model",params:{sessionId:"s",modelId:"opus-5.5"}});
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
    expect(p._meta.uniiResume.settings).toEqual({model:"opus-5.5",thought_level:"high"});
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
