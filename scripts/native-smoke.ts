// Explicit opt-in. Exercises real, signed-in CLIs with synthetic data only.
// This never opens an account, sends a prompt to T3, or reads a user workspace.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeHarness } from "../src/native/NativeHarness.ts";
import { nativeCodex } from "../src/native/NativeCodex.ts";
import { nativeClaude } from "../src/native/NativeClaude.ts";
import { nativeAgy } from "../src/native/NativeAgy.ts";
import { nativeOpenCode } from "../src/native/NativeOpenCode.ts";
import { configureClaude } from "../src/models/LocalClaude.ts";
import { LABELS, Pick } from "../src/models/Pick.ts";
import { Agent } from "../src/models/Agent.ts";
import { WarmCodex } from "../src/models/WarmCodex.ts";
import { emptyTotals, addTokens } from "../src/server/Usage.ts";
import type { Ask, Event } from "../src/models/AskAI.ts";
import { redact } from "../src/shared/Privacy.ts";

if (!process.argv.includes("--live")) throw Error("Use --live with at least one Unii model label.");
const compare = process.argv.includes("--compare");
if (compare) process.env.UNII_MANAGED_HOST = "1";
const labels = process.argv.slice(2).filter(s=>!s.startsWith("--"));
if (!labels.length || !labels.every(s=>LABELS.includes(s))) throw Error("Specify a catalog label.");
const models = Pick.models(["codex","claude-api","antigravity","opencode-go"],labels);
const driver = {"claude-api":nativeClaude,codex:nativeCodex,antigravity:nativeAgy,"opencode-go":nativeOpenCode};
const word = () => crypto.randomUUID().slice(0,8);
await Promise.all(models.map(async ([vendor,m]) => {
  if (vendor === "openai-api") return;
  const cwd = realpathSync(mkdtempSync(join(tmpdir(),"unii-native-fixture-")));
  const file=word(), memory=word();
  let recall=word();
  writeFileSync(join(cwd,"nonce.txt"),file);
  let zoomed = 0;
  const handler=async (body:ArrayBuffer)=>{
    const {id,method,params} = JSON.parse(new TextDecoder().decode(body));
    if (id == null) return new Response(null,{status:202});
    let result:unknown = {};
    if (method === "initialize") result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"unii",version:"1"}};
    else if (method === "tools/list") result={tools:[{name:"zoom",description:"Read the requested history item by id.",
      inputSchema:{type:"object",properties:{id:{type:"integer"},n:{type:"integer"}},required:["id","n"]}}]};
    else if (method === "tools/call" && params.name === "zoom" && params.arguments.id === 3 && params.arguments.n === 1) {
      zoomed++;
      result={content:[{type:"text",text:recall}]};
    }
    return Response.json({jsonrpc:"2.0",id,result});
  };
  const host = new NativeHarness(cwd, (_url,body)=>handler(body));
  const baseline = Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
    if (req.method !== "POST") return new Response(null,{status:405});
    return handler(await req.arrayBuffer());
  }});
  const session = new WarmCodex();
  try {
    if (vendor==="claude-api" && !await configureClaude()) throw Error("Local Claude hub not configured");
    for (let i=0;i<(compare?4:2);i++) for (const mode of (!compare?["native"]:i%2?["native","managed"]:["managed","native"])) {
      zoomed=0;
      recall=word();
      const blocks=["<chat>\n1+1|user: Fixture word is "+memory+"\n3+1|note: zoom me for a separate code.\n</chat>\n",
        "Devices open now: t3\n", "Only use the synthetic fixture in this directory. Do not edit or delegate.\n",
        !compare && i===0 ? "Read nonce.txt using only a native read or cat nonce.txt. Reply exactly with the eight characters in the file."
              : "Call unii zoom with id 3 and n 1 once. Reply exactly with the fixture word from message 1 followed by a space and the eight characters returned by zoom. No other tools."];
      const ask:Ask = {vendor,model:m.id,speed:"slow",effort:m.efforts && !m.efforts.includes("medium") ? m.efforts[0] : "medium",searches:0,liveSteering:true,
        server:"http://127.0.0.1:18792/"+crypto.randomUUID()+"/main",system:"You are Unii. Follow this synthetic test exactly.",
        blocks:blocks.map(text=>({text,mark:false})),nativeHarness:{view:1,context:2,scope:"0".repeat(64)}};
      let first=0,tool=0,echo=0, denied=0;
      const start = performance.now();
      const elapsed=()=>Math.round(performance.now()-start);
      const on=(e:Event)=>{
        if (e.$!=="Context" && e.kind==="unii" && !first) first=elapsed();
        if (e.$==="Entry" && e.kind==="tool") tool++;
        if (e.$==="Entry" && e.kind==="echo") echo++;
      };
      const managed = async ()=>{
        const usage=emptyTotals();
        const call=Agent.ask({...ask,nativeHarness:undefined,server:"http://127.0.0.1:"+baseline.port+"/"+crypto.randomUUID()+"/main",
          warm:vendor==="codex"?{session,view:1,context:2,scope:"fixture",bind:()=>()=>{}}:undefined,
          meter:r=>addTokens(usage,r)},on);
        const timer = setTimeout(call.stop,90000);
        const result=await call.done;
        clearTimeout(timer);
        if (!result.ok) throw Error("Managed: "+result.text);
        return {text:result.text,usage};
      };
      const result=mode==="managed"?await managed():await host.run(ask,driver[vendor],{pending:[],notify(){}},AbortSignal.timeout(90000),
        async(title,input)=>{
          if (title.startsWith("Run native ") && (input as any).cwd===cwd) return true;
          const detail = input as any;
          if (detail.ServerName==="unii" && detail.ToolName==="zoom" && detail.Arguments?.id===3 && detail.Arguments?.n===1) return true;
          if (title==="read" && [join(cwd,"nonce.txt"),"nonce.txt"].includes(detail.filePath) || /^\/bin\/(?:zsh|bash) -l?c 'cat nonce\.txt'$/.test(detail.command) || detail.command==="cat nonce.txt" || [cwd+"/nonce.txt","nonce.txt"].includes(detail.file_path) && title==="Read" ||
              /zoom/i.test(title) && detail.id===3 && detail.n===1) return true;
          console.log(JSON.stringify({model:m.label,request:redact(title).slice(0,100),keys:Object.keys(input),command:redact(String(detail.command)).slice(0,90)}));
          denied++;
          return false;
        }, on);
      const pass = result.text.trim()===((compare||i)?memory+" "+recall:file) && tool===1 && echo===tool && ((!compare&&!i)||zoomed===1);
      console.log(JSON.stringify({model:m.label,mode,turn:i+1,ms:elapsed(),first,tool,echo,denied,zoomed,pass,...result.usage}));
      if (!pass) process.exitCode=1;
    }
  } catch(e) {
    console.log(JSON.stringify({model:m.label,error:redact(String(e)).replace(/http:\/\/127\.0\.0\.1:[^ ]+/g,"[endpoint]").slice(0,250)}));
    process.exitCode=1;
  } finally {baseline.stop(true);session.close();host.close();rmSync(cwd,{recursive:true,force:true});}
}));
