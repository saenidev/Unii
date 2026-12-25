import { test, expect } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codexCatalog, agyCatalog, assess, unavailable, classifyFailure, formatHealth } from "./Health.ts";
import { Pick } from "../models/Pick.ts";
import { apiTokens, providerTokens, recordUsage, summarizeUsage, usageText } from "./Usage.ts";
import { codex } from "../models/Subscription.ts";

test("health reports expiring quotas, missing models and missing login without returning account details", () => {
  const p:Pick = {vendor:"codex", model:"gpt-6.3-astra",effort:"high",speed:"slow"};
  const model = Pick.model(p.vendor,p.model)!;
  const a = {account:{type:"chatgpt",email:"private@fixture.invalid"}};
  const list = {data:[{id:p.model}]};
  const c = codexCatalog(a, list, {accountId:"private",rateLimits:{primary:{usedPercent:100,windowDurationMins:300}}});
  expect(assess(p,model,c).state).toBe("quota");
  expect(JSON.stringify(c)).not.toContain("private");
  expect(assess(p,model,codexCatalog({account:null},list,{})).state).toBe("login");
  expect(assess(p,model,codexCatalog(a,{data:[{id:"other"}]},{})).state).toBe("unavailable");
  expect(unavailable(assess(p,model,codexCatalog(undefined,undefined,{})))).toBeUndefined();
  expect(classifyFailure("HTTP 401: failed")).toBe("login");
  expect(classifyFailure("The usage limit is reached.")).toBe("quota");
  const agy = agyCatalog({command:{data:{groups:[{buckets:[
    {id:"gemini-weekly",remaining_fraction:0},{id:"3p-5h",remaining_fraction:0.95}]}]}}},
    "gemini-4-neon-high\tGemini\nclaude-opus-5-5-high\tClaude");
  const gem:Pick = {...p,vendor:"antigravity",model:"gemini-4-neon"};
  // Third-party models draw on their own quota bucket.
  const opus = {label:"agy-opus",id:"claude-opus-5-5",speeds:["slow"]};
  expect(assess(gem,Pick.model(gem.vendor,gem.model)!,agy).state).toBe("quota");
  const other = assess({...gem,model:opus.label},opus,agy);
  expect(other.state).toBe("ready");
  expect(formatHealth([other])).toContain("95% left");
  const agyReady = agyCatalog({command:{data:{groups:[{buckets:[
    {id:"gemini-weekly",remaining_fraction:0.9},{id:"gemini-5h",remaining_fraction:0.8}]}]}}},
    "gemini-4-carbon-high\tCarbon\ngemini-4-hydrogen-xhigh\tHydrogen\ngemini-pro-orchestrator\tOrchestrator (Carbon)");
  for (const [model, effort] of [["gemini-4-carbon", "high"], ["gemini-4-hydrogen", "xhigh"], ["gemini-pro-orchestrator", "medium"]] as const) {
    const pick: Pick = { vendor: "antigravity", model, effort, speed: "slow" };
    expect(assess(pick, Pick.model(pick.vendor, pick.model)!, agyReady).state).toBe("ready");
  }
});

test("usage separates measured tokens from unavailable counts and includes compaction in totals once", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(),"unii-usage-"));
  const row = {at:Date.now(),vendor:"codex",model:"gpt-6.2-sol",service:"chat" as const,ok:true,ms:7,inputBytes:100,outputBytes:7};
  try {
    async function* stream() {
      yield JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"sensitive fixture body"}});
      yield JSON.stringify({type:"turn.completed",usage:{input_tokens:100, cached_input_tokens:30,output_tokens:10}});
    }
    await codex(stream(),()=>{},usage=>recordUsage(dir,{...row,...usage}));
    recordUsage(dir,{...row,...providerTokens({input_tokens:20,output_tokens:3}),sourceBytes:300,service:"compactor"});
    recordUsage(dir,{...row,...providerTokens(undefined),ok:false});
    recordUsage(dir,{...row,...providerTokens({input_tokens:1}),at:row.at - 8*86400000});
    const d = summarizeUsage(dir);
    expect(d.total).toMatchObject({calls:3,failures:1,unmetered:1,input:90,cached:30,output:13});
    expect(d.summaries).toMatchObject({calls:1,input:20,bytes:300,outputBytes:7});
    const text = usageText(dir,"7d");
    expect(text).toContain("without token data");
    expect(text).not.toContain("$0");
    expect(text).not.toContain("sensitive");
    const usage = apiTokens({vendor:"claude-api", model:"claude-opus-5-6",effort:"medium",speed:"slow"},
      {input:10,output:5,read:0,write:0,speed:"slow",searches:0,seconds:0});
    expect(usage.microUsd).toBeGreaterThan(0);
  } finally { fs.rmSync(dir,{recursive:true}); }
});

test("an unavailable local Claude hub cannot block other providers or accept a remote endpoint", async () => {
  const { configureClaude } = await import("../models/LocalClaude.ts");
  const { KEYS } = await import("../shared/Config.ts");
  const { Anthropic } = await import("../models/Anthropic.ts");
  const { claudeProfiles } = await import("./Health.ts");
  const dir = fs.mkdtempSync(join(tmpdir(),"unii-hub-"));
  const file = join(dir,"hub-keys.env");
  try {
    expect(await configureClaude(file)).toBe(false);
    fs.writeFileSync(file,"HUB_URL=https://fixture.invalid\nHUB_API_KEY=synthetic-value");
    expect(await configureClaude(file)).toBe(false);
    expect(KEYS.anthropic).toBe("");
    expect(Anthropic.wire.url).toBe("http://127.0.0.1:8317/v1/messages");
    fs.writeFileSync(file,"HUB_URL=http://127.0.0.1:8317\nHUB_API_KEY=synthetic-value");
    expect(await configureClaude(file)).toBe(true);
    fs.writeFileSync(join(dir,"claude-hidden-test.json"),JSON.stringify({type:"claude",expired:"2020-01-01",email:"hidden"}));
    expect(claudeProfiles(dir)).toContain("1 expired");
    expect(claudeProfiles(dir)).not.toContain("hidden");
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
