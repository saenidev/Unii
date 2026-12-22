// Scan the original indexed rows in reverse order. Only the account host writes
// them. Gaps (act-only records), day boundaries and oversized rows split a run.
import { Log, SLOT, type LogReader } from "./MemoryLog.ts";
import type { RE2JS } from "re2js";
import { redact } from "../shared/Privacy.ts";
import { PassageIndex } from "./MemoryIndex.ts";

export type Message = { i: number; text: string; date: string; kind: string; source?: string; sourceId?: number; more?: boolean; imported?: boolean; thread?: string; project?: string };
export function checked(row: Message | null, id: number): Message {
  if (row?.i !== id || typeof row.text !== "string") throw Error("Index changed during read");
  row.text = redact(row.text);
  return row;
}

const ROWS = 128;
const RUN = 128 * 1024;
const BUDGET = 4 * 1024 * 1024;

type Entry = { msg: Message; lower?: string; match?: { key: symbol; at: number } };
type Block = { index: Buffer; data: Buffer; entries: Entry[]; cost: number };

export class SearchCache {
  // Ranked search keeps its own index. This cache serves literal search.
  readonly index = new PassageIndex();
  private blocks = new Map<number, Block>();
  private used = 0;
  private previous?: { pattern: RE2JS; key: symbol };

  // Retain one RE2 program. Cached offsets carry only an opaque identity,
  // never a reference that could pin old programs or their input strings.
  regex(pattern: RE2JS) {
    if (this.previous?.pattern !== pattern) this.previous = { pattern, key: Symbol() };
    return this.previous;
  }

  private block(end: number, index: Buffer, data: Buffer, cost: number) {
    const prior = this.blocks.get(end);
    // Validate both byte ranges, even if the count and file sizes match.
    // A rebuild, restore or edit in place can change an already indexed row.
    if (prior) {
      this.blocks.delete(end);
      this.used -= prior.cost;
      if (prior.data.equals(data) && prior.index.equals(index)) {
        this.used += prior.cost;
        this.blocks.set(end, prior);
        return prior.entries;
      }
    }
    const entries: Entry[] = [];
    while (this.used + cost > BUDGET && this.blocks.size) {
      const oldest = this.blocks.keys().next().value!;
      this.used -= this.blocks.get(oldest)!.cost;
      this.blocks.delete(oldest);
    }
    if (cost <= BUDGET) {
      // Copy the small index slice so a one-line run can't pin a whole page.
      this.blocks.set(end, { index: Buffer.from(index), data, entries, cost });
      this.used += cost;
    }
    return entries;
  }

  *scan(log: LogReader, end: number, floor: number): Generator<Entry> {
    let scanned = 0;
    while (end > floor) {
      const base = Math.max(floor, Math.floor((end - 1) / ROWS) * ROWS);
      const fd = Log.fd(log, log.dir + "/main.index");
      const page = Log.pread(fd, base * SLOT, (end - base) * SLOT);
      if (page.length !== (end - base) * SLOT) throw Error("Index changed during read");
      while (end > base) {
        const last = (end - base - 1) * SLOT;
        const day = page.readUInt32LE(last + 8);
        if (!day) throw Error("Index changed during read");
        let first = last;
        let start = page.readDoubleLE(last);
        const stop = start + page.readUInt32LE(last + 12);
        while (first > 0) {
          const prev = first - SLOT;
          const at = page.readDoubleLE(prev);
          if (page.readUInt32LE(prev + 8) !== day || at + page.readUInt32LE(prev + 12) + 1 !== start || stop - at > RUN) break;
          start = at;
          first = prev;
        }
        const data = Log.pread(Log.fd(log, Log.path(log, "main", day)), start, stop - start);
        if (data.length !== stop - start) throw Error("Log changed during read");
        const cost = data.length + (1 + (last - first) / SLOT) * 256;
        scanned += cost;
        // A long scan still visits every row. Don't evict the newest pages
        // with a stream of older entries that won't fit in this cache.
        const entries = scanned <= BUDGET ? this.block(end, page.subarray(first, last + SLOT), data, cost) : [];
        for (let k = last; k >= first; k -= SLOT) {
          const slot = (k - first) / SLOT;
          const id = --end;
          if (!entries[slot]) {
            const at = page.readDoubleLE(k) - start;
            const line = data.toString("utf8", at, at + page.readUInt32LE(k + 12));
            entries[slot] = { msg: checked(JSON.parse(line), id) };
          }
          yield entries[slot];
        }
      }
    }
  }
}
