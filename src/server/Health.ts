import { antigravityId } from "../models/Pick.ts";
// Read-only diagnostics. Use the currently signed-in CLI or the configured
// loopback proxy. Return only allowlisted health fields across the relay.
import { stream_lines } from "../shared/Clip.ts";
import * as fs from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { Pick, type Model } from "../models/Pick.ts";
import type { Vendor } from "../models/AskAI.ts";

type Window = { label: string; left: number; reset?: string };
type State = "ready" | "listed" | "login" | "quota" | "unavailable" | "unknown" | "needs Mac";
export type Health = { model: string; state: State; windows: Window[]; detail?: string };
type Catalog = { ids?: string[]; state: State; detail?: string; groups?: Record<string, Window[]> };
type Local = { proxy?: string; key?: string; openai?: boolean };
export type ProbeClient = (picks: Pick[], refresh: boolean) => Promise<Health[]>;
const cache = new Map<string, { until: number; data: Promise<Catalog> }>();
const recent = new Map<string, { until: number; state: State }>();
const percent = (f: number) => f <= 0 ? 0 : Math.min(100, Math.max(0.01, Math.round(f * 100) / 100));
const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

export function classifyFailure(error: string): State | undefined {
  if (/expired (?:login|token|session)|unauthori[sz]ed|authentication (?:failed|required)|not logged in|login required|invalid[_ ]grant|HTTP 401\b|sign in again/i.test(error)) return "login";
  if (/quota (?:reached|exhausted|exceeded)|usage limit|no credits|insufficient_quota/i.test(error)) return "quota";
  if (/model (?:unavailable|not found|not supported)|model_not_found|unsupported model/i.test(error)) return "unavailable";
}

export function observed(pick: Pick, ok: boolean, error: string) {
  const id = pick.vendor + "/" + pick.model;
  const state = classifyFailure(error);
  if (ok) recent.delete(id);
  else if (state) recent.set(id, { until: Date.now()+60000, state });
}

export function codexCatalog(account: any, list: any, limits: any): Catalog {
  if (account?.account === null) return { state: "login" };
  const ids = list?.data?.flatMap((m:any) => typeof m.id === "string" ? [m.id] : []);
  const windows: Window[] = [];
  const r = limits?.rateLimits;
  for (const b of [r?.primary,r?.secondary]) {
    if (!valid(b?.usedPercent)) continue;
    const minutes = b.windowDurationMins;
    const reset = valid(b.resetsAt) && b.resetsAt > 0 && b.resetsAt < 1e11 ? new Date(b.resetsAt * 1000).toISOString() : undefined;
    windows.push({ label: minutes === 10080 ? "weekly" : minutes ? minutes / 60 + "h" : "plan",
      left: percent(100 - b.usedPercent), reset });
  }
  const denied = (limits?.ordinaryUsageAllowed === false && !r?.credits?.hasCredits) || r?.spendControlReached === true;
  const state = denied ? "quota" : account?.account?.type && ids?.length ? "ready" : "unknown";
  return { ids: list?.nextCursor ? undefined : ids, state, groups: { default: windows } };
}

async function codex(): Promise<Catalog> {
  // T3 prepends the pinned CLI directory after Bun has started. An
  // implicit Bun.which lookup otherwise uses the original process PATH.
  const cmd = Bun.which("codex", { PATH: process.env.PATH });
  if (!cmd) return { state: "unavailable", detail: "Codex CLI missing" };
  const p = Bun.spawn([cmd,"app-server","--listen","stdio://"], {
    stdin: "pipe", stdout: "pipe", stderr: "ignore", timeout: 8000, cwd: process.env.HOME,
  });
  const send = (method: string, params: object, id?: number) => {
    p.stdin.write(JSON.stringify({jsonrpc:"2.0",method,params,id})+"\n");
    return p.stdin.flush();
  };
  const results = new Map<number,any>();
  let blocked: State | undefined;
  try {
    await send("initialize", {clientInfo:{name:"unii-health",version:"1.0"},capabilities:{}}, 1);
    outer: for await (const chunk of stream_lines(p.stdout)) for (const line of chunk) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (!Number.isInteger(msg.id) || msg.method) continue;
      if (msg.error) blocked ??= classifyFailure(String(msg.error.message || ""));
      if (msg.id === 1) {
        if (msg.error) break outer;
        await send("initialized",{});
        await send("account/read",{refreshToken:false},2);
        await send("model/list",{limit:100},3);
        await send("account/rateLimits/read",{},4);
      } else {
        results.set(msg.id, msg.result);
        if (results.size === 3) break outer;
      }
    }
  } finally {
    p.stdin.end();
    p.kill();
    await p.exited;
  }
  const c = codexCatalog(results.get(2), results.get(3), results.get(4));
  if (blocked) c.state = blocked;
  return c;
}

export function agyCatalog(usage: any, list: string): Catalog {
  const groups: Record<string,Window[]> = {};
  const ids = list.split("\n").map(s => s.trim().split(/\s+/)[0]).filter(s => /^(gemini|claude)-/.test(s));
  for (const g of usage?.command?.data?.groups ?? []) {
    for (const b of g.buckets ?? []) {
      if (!valid(b?.remaining_fraction) || typeof b.id !== "string") continue;
      const [key, label] = b.id.split("-");
      if (!["3p","gemini"].includes(key) || !["weekly","5h"].includes(label)) continue;
      const reset = Number.isFinite(Date.parse(b.reset_time)) ? new Date(b.reset_time).toISOString() : undefined;
      (groups[key] ??= []).push({label, left:percent(100*b.remaining_fraction), reset});
    }
  }
  const state = classifyFailure(String(usage?.error?.message ?? usage?.response ?? "")) ??
    (ids.length && Object.keys(groups).length ? "ready" : "unknown");
  return { state, ids: ids.length ? ids : undefined, groups };
}

async function antigravity(): Promise<Catalog> {
  const cmd = Bun.which("agy", { PATH: process.env.PATH });
  if (!cmd) return { state:"unavailable", detail:"Antigravity CLI missing" };
  async function read(...args:string[]) {
    const p = Bun.spawn([cmd!,...args], { cwd: process.env.HOME, stdin:"ignore", stdout:"pipe", stderr:"pipe", timeout:7000 });
    const [out,err,code] = await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
    return { out, state: code ? classifyFailure(out + "\n" + err) ?? "unknown" : undefined };
  }
  const [usage, models] = await Promise.all([read("usage","--json"),read("models")]);
  if (usage.state || models.state) return {state:usage.state ?? models.state!};
  return agyCatalog(JSON.parse(usage.out), models.out);
}

async function openCode(): Promise<Catalog> {
  const { HOME, USER, TMPDIR, PATH } = process.env;
  const { openCodeEnv, openCodeCli } = await import("../native/NativeOpenCode.ts");
  const { bin, flag } = openCodeCli();
  const cmd = Bun.which(bin, {PATH});
  if (!cmd) return {state:"unavailable", detail:"OpenCode CLI missing"};
  const cwd = fs.mkdtempSync(join(tmpdir(), "unii-go-probe-"));
  try {
    const env = {HOME, USER, TMPDIR, PATH, ...openCodeEnv(cwd)};
    async function read(...args:string[]) {
      const p = Bun.spawn([cmd!, ...args, flag], {cwd, env, stdin:"ignore", stdout:"pipe", stderr:"pipe", timeout:7000});
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return code ? "" : (out + "\n" + err).replace(/\x1b\[[0-9;]*m/g, "");
    }
    const [auth, list] = await Promise.all([read("auth","list"), read("models","opencode-go")]);
    if (auth.trim() && !/\bOpenCode Go\b/i.test(auth)) return {state:"login"};
    const ids = list.split(/\s+/).filter(id => id.startsWith("opencode-go/"));
    return {state:auth.trim() && ids.length ? "listed" : "unknown", ids, detail:"OpenCode Go does not report remaining quota."};
  } finally { fs.rmSync(cwd, {recursive:true,force:true}); }
}

// A local proxy can continue to offer models with an expired account.
// Report only aggregate timestamps, never file names, emails or tokens.
export function claudeProfiles(dir = join(homedir(), ".cli-proxy-api"), now = Date.now()) {
  let active = 0, expired = 0, disabled = 0;
  try {
    for (const item of fs.readdirSync(dir,{withFileTypes:true})) {
      if (!item.isFile() || !/^claude.*\.json$/.test(item.name)) continue;
      try {
        const data = JSON.parse(fs.readFileSync(join(dir,item.name),"utf8"));
        if (data.type !== "claude") continue;
        if (data.disabled) { disabled++; continue; }
        const until = Date.parse(data.expired ?? data.expires_at);
        if (!Number.isFinite(until)) continue;
        if (until <= now) expired++; else active++;
      } catch { /* Ignore unpublished proxy updates. */ }
    }
  } catch { /* A proxy may keep its own credentials elsewhere. */ }
  if (!active && !expired && !disabled) return "Proxy catalog only.";
  return "Proxy profiles · " + active + " current · " + expired + " expired · " + disabled + " disabled." +
    (!active && expired ? " Refresh may be needed." : "");
}

async function catalog(vendor: Vendor, local: Local): Promise<Catalog> {
  if (vendor === "opencode-go") return openCode();
  if (vendor === "codex") return codex();
  if (vendor === "antigravity") return antigravity();
  if (vendor === "openai-api") return { state: local.openai ? "unknown" : "login" };
  if (!local.key) return {state:"login"};
  if (local.proxy !== "http://127.0.0.1:8317/v1/messages") return {state:"unknown", detail:"API key configured"};
  const res = await fetch("http://127.0.0.1:8317/v1/models", {
    headers:{ Authorization:"Bearer "+local.key }, redirect:"error", signal:AbortSignal.timeout(3000),
  });
  if (res.status === 401 || res.status === 403) return {state:"login"};
  if (res.status === 429) return {state:"quota"};
  if (!res.ok) return {state:"unknown",detail:"Proxy check failed"};
  const ids = (await res.json() as any).data?.map((m:any) => m.id);
  return {state: Array.isArray(ids) ? "listed" : "unknown", ids, detail:claudeProfiles() + " Upstream quota unavailable."};
}

export function assess(pick: Pick, model: Model, c: Catalog): Health {
  const id = pick.vendor === "antigravity" ? antigravityId(model.id, pick.effort) : model.id;
  const group = pick.vendor === "antigravity" ? (id.startsWith("gemini") ? "gemini" : "3p") : "default";
  const windows = c.groups?.[group] ?? [];
  let state = c.state;
  if ((state === "ready" || state === "listed") && c.ids && !c.ids.includes(id)) state = "unavailable";
  if (state === "ready" && windows.some(w => w.left <= 0 && (!w.reset || Date.parse(w.reset) > Date.now()))) state = "quota";
  if (state === "ready" && !windows.length) state = "listed";
  const seen = recent.get(pick.vendor + "/" + model.id);
  if (seen && seen.until > Date.now()) return { model:pick.model, state:seen.state, windows, detail:"Latest provider response. Use /unii health refresh after fixing it." };
  return { model:pick.model, state, windows, detail:c.detail };
}

export async function probe(picks: Pick[], local: Local, refresh = false): Promise<Health[]> {
  if (refresh) {
    for (const p of picks) {
      cache.delete(p.vendor);
      recent.delete(p.vendor + "/" + Pick.ask(p).model);
    }
  }
  return Promise.all(picks.map(async p => {
    const model = Pick.model(p.vendor, p.model);
    if (!model) return { model:p.model, state:"unavailable" as const, windows:[] };
    let c = cache.get(p.vendor);
    if (!c || Date.now() >= c.until) {
      c = {until:Date.now()+60000, data:catalog(p.vendor,local).catch(() => ({state:"unknown" as const,detail:"Status probe unavailable"}))};
      cache.set(p.vendor,c);
    }
    return assess(p, model, await c.data);
  }));
}

export function unavailable(h: Health): string | undefined {
  const reason = { login:"Sign in again", quota:"Quota exhausted", unavailable:"Model unavailable", "needs Mac":"Use the Mac T3 client" }[h.state as "login" | "quota" | "unavailable" | "needs Mac"];
  return reason && h.model + " · " + reason + ". Check /unii health refresh or choose a different model.";
}

export function formatHealth(rows: Health[]) {
  return rows.map(h => [h.model, h.state, ...h.windows.map(w => w.label + " " + w.left + "% left" +
    (w.reset ? " (resets " + w.reset.slice(0,16).replace("T"," ") + " UTC)" : "")), h.detail].filter(Boolean).join(" · ")).join("\n");
}
