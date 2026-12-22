// Account-local metadata only. No prompts, API keys, tool parameters,
// provider messages or account identifiers are written to the usage log.
import * as fs from "node:fs";
import { join } from "node:path";
import { Price, type Usage } from "../models/Price.ts";
import type { Served } from "../models/AskAI.ts";
import type { Pick } from "../models/Pick.ts";

export type Totals = { input: number; output: number; cached: number; write: number; samples: number; microUsd?: number };
export type RecordUsage = Totals & {
  at: number; ms: number; vendor: string; model: string; service: Served; ok: boolean;
  inputBytes: number; outputBytes: number; sourceBytes?: number;
  // the reply it served (TurnRecord), or the summary: its node, and its
  // instructions by hash
  turn?: string; node?: [number, number]; prompt?: string;
};
// What a reply was given and how it ended, by message ID, so a forgotten
// memory can be explained. Kept beside the log, never in it or in a prompt.
export type TurnRecord = {
  turn: string; at: number; ms: number; model: string; effort: string; mode: "native" | "unii" | "web";
  thread?: string; folder?: string; asked: number[]; software: number[]; shown: number[];
  from: number; to: number; end: "finished" | "stopped" | "failed";
};
export const emptyTotals = (): Totals => ({ input: 0, output: 0, cached: 0, write: 0, samples: 0 });
const amount = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0 ? Number(n) : 0;
export function addTokens(totals: Totals, sample?: Partial<Totals>) {
  if (!sample || !sample.samples) return;
  for (const name of ["input", "output", "cached", "write", "samples"] as const) totals[name] += amount(sample[name]);
  if (sample.microUsd != null) totals.microUsd = (totals.microUsd ?? 0) + amount(sample.microUsd);
}
export function providerTokens(u: any): Totals {
  const input = u?.input_tokens ?? u?.inputTokens;
  const output = u?.output_tokens ?? u?.outputTokens;
  if (!Number.isFinite(input) && !Number.isFinite(output)) return emptyTotals();
  const cached = amount(u?.cached_input_tokens ?? u?.cache_read_tokens ?? u?.cachedReadTokens);
  return { input: Math.max(0, amount(input) - cached), cached, output: amount(output), write: 0, samples: 1 };
}
// Antigravity 1.5+ excludes cache hits from inputTokens. Codex includes
// them. Keeping both paths on the same convention avoids subtracting twice.
export function antigravityTokens(u: any): Totals {
  const values = providerTokens(u);
  const write = Math.min(amount(u?.cachedWriteTokens), amount(u?.inputTokens));
  return values.samples && Number.isFinite(u?.inputTokens)
    ? {...values, input:amount(u.inputTokens) - write, write}
    : values;
}
export function apiTokens(pick: Pick, u: Usage): Totals {
  if (!(u.input + u.output + u.read + u.write)) return emptyTotals();
  const microUsd = Price.rate(pick.model) ? Price.cost(pick.model, u) : undefined;
  return {input:u.input, output:u.output, cached:u.read, write:u.write, samples:1, microUsd};
}

export const recordUsage = (dir: string, row: RecordUsage) => record(dir, "usage", row);
export const recordTurn = (dir: string, row: TurnRecord) => record(dir, "turns", row);

// Best effort. A counter that can't be written never fails a turn.
function record(dir: string, name: string, row: { at: number }) {
  try {
    const folder = join(dir, name);
    fs.mkdirSync(folder, {recursive:true, mode:0o700});
    const file = join(folder, new Date(row.at).toISOString().slice(0,10) + ".jsonl");
    fs.appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 });
  } catch { console.error("Unii could not update its " + name + " records."); }
}

type Group = Totals & { calls: number; failures: number; unmetered: number; ms: number; bytes: number; outputBytes: number };
const group = (): Group => ({ ...emptyTotals(), calls:0, failures:0, unmetered:0, ms:0, bytes:0, outputBytes:0 });

export function summarizeUsage(dir: string, days = 7, now = Date.now()) {
  const folder = join(dir,"usage");
  const since = now - days * 86400000;
  const cutoff = new Date(since).toISOString().slice(0,10);
  const models = new Map<string, Group>();
  const total = group(), summaries = group();
  let incomplete = 0;
  const files = fs.existsSync(folder) ? fs.readdirSync(folder) : [];
  for (const file of files.filter(f => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f) && f >= cutoff)) {
    for (const line of fs.readFileSync(join(folder,file),"utf8").split("\n")) {
      if (!line) continue;
      let row: RecordUsage;
      try { row = JSON.parse(line); } catch { incomplete++; continue; }
      if (!row || !Number.isFinite(row.at) || row.at < since || row.at > now) continue;
      const key = row.vendor + " / " + row.model;
      const model = models.get(key) ?? group();
      models.set(key, model);
      const compress = row.service === "compactor" || row.service === "import";
      for (const g of compress ? [total,model,summaries] : [total,model]) {
        g.calls++;
        if (!row.ok) g.failures++;
        if (!row.samples) g.unmetered++;
        g.ms += amount(row.ms);
        g.bytes += amount(compress ? row.sourceBytes : row.inputBytes);
        g.outputBytes += amount(row.outputBytes);
        addTokens(g, row);
      }
    }
  }
  return { total, summaries, models: Object.fromEntries(models), incomplete };
}

export function usageText(dir: string, arg: string, active = 0) {
  if (arg && !/^(1|7|30)d?$/.test(arg)) throw Error("Use /unii usage 1d, 7d or 30d.");
  const days = parseInt(arg || "7",10);
  const { total, summaries, models, incomplete } = summarizeUsage(dir, days);
  const line = (g: Group) => [
    g.calls + (g.calls === 1 ? " call" : " calls"), g.failures + " failed",
    ...(g.samples ? [g.input + " input", g.cached + " cached", g.write + " cache writes", g.output + " output tokens"] : []),
    ...(g.calls ? [(g.ms / g.calls / 1000).toFixed(2) + "s mean wall time"] : []),
    ...(g.unmetered ? [g.unmetered + " without token data"] : []),
    ...(g.microUsd !== undefined ? ["~$" + (g.microUsd/1e6).toFixed(4) + " API equivalent where priced"] : []),
  ].join(" · ");
  return ["Unii usage · last " + days + " days", line(total), ...Object.entries(models).map(([k,g]) => k + "\n" + line(g)),
    "Compression (included above)\n" + line(summaries) + " · " + summaries.bytes + " source bytes → " + summaries.outputBytes + " response bytes" +
      (active ? "\n" + active + " in progress. Recheck after compression finishes." : ""),
    "Counts start at installation. Pricing uses bundled API rates where available. Subscription balances come from the provider. Native T3 workers report their own usage in T3.",
    ...(incomplete ? ["Skipped incomplete usage records · " + incomplete] : [])].join("\n\n");
}
