// User edits are an overlay, never destructive log rewrites. Every line on
// the path from an edited leaf to a root must be hidden or expanded. Its old
// summary may still quote the original, even after many further compactions.
import * as fs from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Log } from "./MemoryLog.ts";
import { validateNote } from "./Note.ts";

export type Action = "pin" | "unpin" | "forget" | "restore" | "correct" | "supersede";
export type Edit = { action: Action; id: number; text?: string; replacement?: number };
export type Rule = { pinned?: true; hidden?: true; correction?: string; replacement?: number; updated: number;
  // where the summaries ended (day, byte) as the first edit in force was made
  since?: [number, number] };
type Stored = { version: 1; rules: Record<number, Rule> };
type Part = { l: number; i: number };

export function projectKey(path?: string) {
  if (!path?.trim()) return undefined;
  return createHash("sha256").update(path.trim().replace(/\/+$/, "") || "/").digest("hex").slice(0, 24);
}

export class MemoryRules {
  private rules = new Map<number, Rule>();
  private changed = new Set<number>();
  private file: string;
  constructor(dir: string) {
    this.file = join(dir, "memory-rules.json");
    let data: Stored;
    try { data = JSON.parse(fs.readFileSync(this.file, "utf8")); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw Error("Memory controls unreadable. Restore the account snapshot before using recall.");
    }
    if (data.version !== 1 || !data.rules || typeof data.rules !== "object" || Array.isArray(data.rules))
      throw Error("Invalid memory control file.");
    for (const [key, rule] of Object.entries(data.rules)) {
      const id = Number(key);
      if (String(id) !== key || id < 0 || !Number.isSafeInteger(id) || !rule ||
        !Number.isFinite(rule.updated) || (rule.correction !== undefined && typeof rule.correction !== "string") ||
        (rule.hidden !== undefined && rule.hidden !== true) ||
        (rule.replacement !== undefined && (!Number.isSafeInteger(rule.replacement) || rule.replacement <= id)))
        throw Error("Invalid memory control entry.");
      this.rules.set(id, rule);
    }
    this.index();
  }

  private index() {
    this.changed.clear();
    for (const [id, r] of this.rules) {
      if (!r.hidden && r.replacement === undefined && !r.correction) continue;
      for (let l = 0; l <= 30; l++) this.changed.add(Log.slot(l, Math.floor(id / (2 ** l))));
    }
  }

  // Include corrections even if two edits share a timestamp.
  fingerprint() { return createHash("sha256").update(JSON.stringify([...this.rules])).digest("hex"); }

  get size() { return this.rules.size; }
  get(id: number) { return this.rules.get(id); }
  hidden(id: number) { const r = this.get(id); return !!r?.hidden || r?.replacement !== undefined; }
  affects(part: Part) { return this.changed.size > 0 && this.changed.has(Log.slot(part.l, part.i)); }

  describe() {
    return [...this.rules].sort((a,b) => b[1].updated - a[1].updated || b[0] - a[0]).map(([id,r]) =>
      ({ id, pinned: !!r.pinned, forgotten: !!r.hidden, corrected: !!r.correction, supersededBy: r.replacement, updated: r.updated }));
  }

  summary(part: Part, raw: string | null): string | null {
    if (!this.affects(part)) return raw;
    if (part.l) return "[Memory changed. Zoom into this block for current entries.]";
    const r = this.get(part.i)!;
    if (r.hidden) return "[Forgotten]";
    if (r.replacement !== undefined) return "[Superseded by #" + r.replacement + "]";
    return "note: [corrected] " + r.correction;
  }

  // Suppress images, cached lines and metadata containing original material.
  apply<T extends { i: number; text: string; kind: string }>(row: T): T {
    const r = this.rules.get(row.i);
    if (!r || (!r.correction && !this.hidden(row.i))) return row;
    const text = r.correction ?? this.summary({ l: 0, i: row.i }, null)!;
    return { ...row, kind: "note", text, line: undefined, images: undefined, size: Buffer.byteLength(text) + 8 };
  }

  expand(part: Part): Part[] {
    return part.l && this.affects(part) ? Log.halves(part).flatMap(p => this.expand(p)) : [part];
  }

  edit(input: Edit, count: number, end?: [number, number]) {
    const { action, id, replacement } = input;
    const valid = (i: unknown): i is number => Number.isSafeInteger(i) && Number(i) >= 0 && Number(i) < count;
    if (!valid(id)) throw Error("No such memory ID.");
    const prior = this.rules.get(id);
    let rule: Rule | undefined = { ...prior, updated: Date.now() };
    switch (action) {
      case "pin":
        if (this.hidden(id)) throw Error("Restore the entry before pinning it.");
        rule.pinned = true;
        break;
      case "unpin":
        delete rule.pinned;
        if (!rule.correction && !this.hidden(id)) rule = undefined;
        break;
      case "forget": rule = { hidden: true, updated: Date.now() }; break;
      case "restore": rule = undefined; break;
      case "correct":
        if (this.hidden(id)) throw Error("Restore the entry before correcting it.");
        rule.correction = validateNote(input.text);
        break;
      case "supersede":
        if (!valid(replacement) || replacement <= id || this.hidden(replacement))
          throw Error("Supply a newer visible replacement ID.");
        rule = { replacement, updated: Date.now() };
        break;
      default: throw Error("Unsupported memory action.");
    }
    // Pins change no text. Edits in force together share the earliest start,
    // so whichever is restored last still covers them all.
    if (rule && (rule.hidden || rule.correction || rule.replacement !== undefined)) {
      const first = [...this.rules.values()].find(r => r.since)?.since;
      rule.since = prior?.since ?? first ?? (end && [...end]);
    } else if (rule) delete rule.since;
    const next = new Map(this.rules);
    if (rule) next.set(id, rule); else next.delete(id);
    const data: Stored = { version: 1, rules: Object.fromEntries(next) };
    const tmp = this.file + "." + crypto.randomUUID() + ".new";
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(data));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.file);
    this.rules = next;
    this.index();
    return { id, action, replacement: rule?.replacement, pinned: !!rule?.pinned, hidden: this.hidden(id), corrected: !!rule?.correction };
  }
}

export function parseEdit(arg: string): Edit {
  const m = /^(pin|unpin|forget|restore|correct|supersede)\s+#?(\d+)(?:\s+([\s\S]+))?$/.exec(arg.trim());
  if (!m) throw Error("Use pin, unpin, correct, forget, restore or supersede followed by a memory ID.");
  const action = m[1] as Action, id = Number(m[2]);
  if (action === "correct") return { action, id, text: validateNote(m[3]) };
  if (action === "supersede" && /^#?\d+$/.test(m[3] ?? "")) return { action, id, replacement: Number(m[3].replace("#","")) };
  if (m[3] || action === "supersede") throw Error("Only supersede takes a second ID. Use correct #id text to update a fact.");
  return { action, id };
}
