// A passage index over the original messages, held in memory and rebuilt from
// the log at any time. Tool calls and their output are left out. Long messages
// compete passage by passage, so one long reply can't win on length alone.
import * as fs from "node:fs";
import { Log, SLOT, type LogReader } from "./MemoryLog.ts";
import { checked, type Message } from "./MemoryScan.ts";

const PASSAGE = 420;
// BM25: how fast repeats of a word stop counting, and the penalty for length.
const K1 = 1.2;
const B = 0.6;

export type Passage = { id: number; at: number; text: string; terms: number };
export type Doc = Omit<Message, "text" | "i"> & { id: number; first: number; passages: number; relayed: boolean };
type Block = {
  sig: string; index: Buffer; bytes: number; hash: number | bigint;
  docs: Doc[]; passages: Passage[]; postings: Map<string, number[]>; terms: number;
};

// Accents go, so café is cafe. Korean syllables are put back together, and a
// kana keeps the mark that makes か into が.
export const fold = (s: string) => /[^\x00-\x7f]/.test(s)
  ? s.normalize("NFKD").replace(/(?![\u3099\u309a])\p{M}/gu, "").normalize("NFC").toLowerCase()
  : s.toLowerCase();

// Words with no topic of their own. A query made of nothing else keeps them.
const common = new Set(("a an the and or but if then than that this these those it its is am are was were be been being " +
  "do does did done doing have has had having i im me my mine we us our you your he him his she her they them their " +
  "of to in on at by for from with about into over after before up down out off as so no not only just very too also " +
  "what which who whom whose when where why how can could should would will shall may might must " +
  "there here now again ever any some all both each more most other such own same s t d ll m re ve dont didnt wasnt isnt " +
  "please want need get got go going make made use used using really actually").split(" "));

const word = /(?<![\p{L}\p{N}])v?\p{N}+(?:[.,:]\p{N}+)+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]+|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー])[\p{L}\p{N}])+/gu;
const unspaced = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]/u;

// Enough English to join plurals, tenses and -ing forms. Never touches
// numbers, identifiers or other languages.
export function stem(w: string) {
  if (w.length < 4 || !/^[a-z]+$/.test(w)) return w;
  let s = w;
  if (/ie[sd]$/.test(s) && s.length > 4) s = s.slice(0, -3) + "y";
  else if (/(?:ss|x|zz|ch|sh)es$/.test(s)) s = s.slice(0, -2);
  else if (s.endsWith("s") && !/(?:ss|us|is)$/.test(s)) s = s.slice(0, -1);
  const cut = s.length > 5 && s.endsWith("ing") ? 3 : s.length > 4 && /[^e]ed$/.test(s) ? 2 : 0;
  if (cut && /[aeiouy]/.test(s.slice(0, -cut))) {
    s = s.slice(0, -cut);
    // planned is plan, but add keeps both. saved is save: sav would have
    // doubled its v.
    if (s.length > 3 && /([^aeiouls])\1$/.test(s)) s = s.slice(0, -1);
    else if (/^[^aeiouy]+[aeiouy][^aeiouywx]$/.test(s)) s += "e";
  }
  // release and releas(ed) meet without the e. plane keeps it, or it is plan.
  if (s.length > 4 && s.endsWith("e") && !/^[^aeiouy]+[aeiouy][^aeiouy]e$/.test(s)) s = s.slice(0, -1);
  if (s.length > 3 && s.endsWith("y")) s = s.slice(0, -1) + "i";
  return s;
}

// A text without spaces is indexed by character and by pair. Asked for, a word
// is its pairs: single characters turn up in unrelated words.
export function tokens(text: string, asked = false): string[] {
  const out: string[] = [];
  // Split camelCase before folding away its capitals.
  for (const w of fold(text.replace(/([\p{Ll}\p{N}])(?=\p{Lu}\p{Ll})/gu, "$1 ")).match(word) ?? []) {
    if (unspaced.test(w)) {
      const chars = [...w];
      if (!asked || chars.length === 1) out.push(...chars);
      for (let i = 1; i < chars.length; i++) out.push(chars[i - 1] + chars[i]);
    } else out.push(stem(w.replace(/^v(?=\p{N}+[.,:])/u, "")));
  }
  return out;
}

export function queryTerms(text: string, limit = 24): string[] {
  const all = [...new Set(tokens(text, true))];
  const topical = all.filter(t => !stopped.has(t));
  return (topical.length ? topical : all).slice(0, limit);
}
const stopped = new Set([...common, ...[...common].map(stem)]);

// Break at a paragraph, a sentence or a space, whichever comes last in range.
export function passages(text: string): { at: number; text: string }[] {
  const out = [];
  let at = 0;
  while (at < text.length) {
    let end = Math.min(text.length, at + PASSAGE);
    if (end < text.length) {
      const part = text.slice(at, end);
      const breaks = [part.lastIndexOf("\n"), part.lastIndexOf(". "), part.lastIndexOf(" ")];
      const good = breaks.find(i => i > PASSAGE * 0.55);
      if (good !== undefined) end = at + good + 1;
      else if (/[\ud800-\udbff]/.test(text[end - 1])) end--;
    }
    const piece = text.slice(at, end);
    if (piece.trim()) out.push({ at, text: piece });
    at = end;
  }
  return out;
}

// Logged as the user, written by a client: handoffs, schedules, task wrappers.
export const relayed = /^\s*(?:<t3_code_instructions>|Context handoff|Delegated task node|\[T3 Code: |\[T3\] |\[Hermes\] )/;

function add(block: Block, msg: Message) {
  const { text, i, ...meta } = msg;
  const parts = passages(text);
  block.docs.push({ ...meta, id: i, first: block.passages.length, passages: parts.length, relayed: relayed.test(text) });
  for (const part of parts) {
    const n = block.passages.length;
    const counts = new Map<string, number>();
    const words = tokens(part.text);
    for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
    for (const [w, tf] of counts) {
      const list = block.postings.get(w);
      if (list) list.push(n, tf);
      else block.postings.set(w, [n, tf]);
    }
    block.passages.push({ id: i, at: part.at, text: part.text, terms: words.length });
    block.terms += words.length;
  }
}

export type Match = { id: number; score: number; coverage: number; passage: Passage; doc: Doc };
export type Weigh = (doc: Doc) => number;

export class PassageIndex {
  private blocks = new Map<string, Block>();
  private dir = "";

  // Bring every day up to date. An unchanged file costs one stat. A file that
  // only grew is checked byte for byte up to its old end, then read on.
  private refresh(log: LogReader, count: number) {
    if (this.dir !== log.dir) { this.blocks.clear(); this.dir = log.dir; }
    const index = Log.pread(Log.fd(log, log.dir + "/main.index"), 0, count * SLOT);
    if (index.length !== count * SLOT) throw Error("Index changed during read");
    const live: Block[] = [];
    const names = new Set<string>();
    for (let from = 0; from < count;) {
      const day = index.readUInt32LE(from * SLOT + 8);
      // A message whose line was lost. The others can still be found.
      if (!day) { from++; continue; }
      let to = from + 1;
      while (to < count && index.readUInt32LE(to * SLOT + 8) === day) to++;
      const name = day + ":" + from;
      names.add(name);
      live.push(this.day(log, name, day, from, index.subarray(from * SLOT, to * SLOT)));
      from = to;
    }
    for (const name of this.blocks.keys()) if (!names.has(name)) this.blocks.delete(name);
    return live;
  }

  private day(log: LogReader, name: string, day: number, first: number, index: Buffer): Block {
    const fd = Log.fd(log, Log.path(log, "main", day));
    const stat = fs.fstatSync(fd, { bigint: true });
    const sig = [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(":");
    const prior = this.blocks.get(name);
    if (prior?.sig === sig && prior.index.equals(index)) return prior;
    const rows = index.length / SLOT;
    const start = index.readDoubleLE(0);
    const last = (rows - 1) * SLOT;
    const bytes = index.readDoubleLE(last) + index.readUInt32LE(last + 12) - start;
    const data = Log.pread(fd, start, bytes);
    if (data.length !== bytes) throw Error("Log changed during read");
    let block: Block = { sig, index: Buffer.from(index), bytes, hash: 0, docs: [], passages: [], postings: new Map(), terms: 0 };
    let row = 0;
    if (prior && prior.index.length <= index.length && prior.bytes <= bytes &&
      prior.index.equals(index.subarray(0, prior.index.length)) &&
      prior.hash === Bun.hash(data.subarray(0, prior.bytes))) {
      row = prior.index.length / SLOT;
      block = { ...prior, sig, index: block.index, bytes };
    }
    for (; row < rows; row++) {
      const at = index.readDoubleLE(row * SLOT) - start;
      const line = data.subarray(at, at + index.readUInt32LE(row * SLOT + 12));
      // Most of a log is tool traffic. Its kind comes first in the row.
      const head = line.toString("latin1", 0, 15);
      if (head === '{"kind":"tool",' || head === '{"kind":"echo",') continue;
      const msg = checked(JSON.parse(line.toString("utf8")), first + row);
      if (msg.kind !== "tool" && msg.kind !== "echo") add(block, msg);
    }
    block.hash = Bun.hash(data);
    this.blocks.set(name, block);
    return block;
  }

  // `extra` holds corrected messages, which replace their originals.
  rank(log: LogReader, count: number, query: string, weigh: Weigh, extra: Message[] = []) {
    const terms = queryTerms(query);
    const blocks = this.refresh(log, count);
    if (extra.length) {
      const edited: Block = { sig: "", index: Buffer.alloc(0), bytes: 0, hash: 0, docs: [], passages: [], postings: new Map(), terms: 0 };
      for (const msg of extra) add(edited, msg);
      blocks.push(edited);
    }
    const total = blocks.reduce((n, b) => n + b.passages.length, 0);
    const mean = blocks.reduce((n, b) => n + b.terms, 0) / Math.max(1, total) || 1;
    const idf = terms.map(t => {
      const df = blocks.reduce((n, b) => n + (b.postings.get(t)?.length ?? 0) / 2, 0);
      return Math.log(1 + (total - df + 0.5) / (df + 0.5));
    });
    const whole = idf.reduce((a, b) => a + b, 0) || 1;
    const phrase = fold(query).trim();
    const out: Match[] = [];
    for (const block of blocks) {
      const scores = new Map<number, number>();
      const seen = new Map<number, number>();
      terms.forEach((term, bit) => {
        const list = block.postings.get(term);
        for (let k = 0; list && k < list.length; k += 2) {
          const n = list[k], tf = list[k + 1];
          const norm = K1 * (1 - B + B * block.passages[n].terms / mean);
          scores.set(n, (scores.get(n) ?? 0) + idf[bit] * tf * (K1 + 1) / (tf + norm));
          seen.set(n, (seen.get(n) ?? 0) | 1 << bit);
        }
      });
      for (const doc of block.docs) {
        let best = -1, top = 0, bits = 0;
        for (let n = doc.first; n < doc.first + doc.passages; n++) {
          const score = scores.get(n);
          if (score === undefined) continue;
          bits |= seen.get(n)!;
          const exact = phrase.length > 3 && terms.length > 1 && fold(block.passages[n].text).includes(phrase) ? whole / 2 : 0;
          if (score + exact > top) { top = score + exact; best = n; }
        }
        if (best < 0) continue;
        const weight = weigh(doc);
        if (!weight) continue;
        const covered = idf.reduce((sum, v, bit) => sum + (bits >> bit & 1 ? v : 0), 0) / whole;
        const here = idf.reduce((sum, v, bit) => sum + (seen.get(best)! >> bit & 1 ? v : 0), 0) / whole;
        // The best passage decides. Words elsewhere in the message add a little.
        out.push({ id: doc.id, score: top / whole * (0.7 + 0.3 * covered) * weight, coverage: here, passage: block.passages[best], doc });
      }
    }
    return out.sort((a, b) => b.score - a.score || b.id - a.id);
  }
}
