// The account owns the append-only log. A T3 turn reads a stable prefix
// of finished work plus its own subsequent entries. IDs never get remapped.
import { Memory } from "./Memory.ts";
import type { Block } from "../models/AskAI.ts";

type Part = { l: number; i: number };
type Line = { part: Part; text: string };

export class TurnView {
  readonly own = new Set<number>();
  readonly before: number;
  private readonly hidden = new Set<number>();
  private readonly prefix: Line[] = [];

  constructor(readonly mem: Memory, readonly session: string, peers: Iterable<TurnView>) {
    this.before = mem.count;
    for (const peer of peers) for (const id of peer.own) this.hidden.add(id);
    const visit = (part: Part) => {
      const [a,b] = Memory.span(part);
      if (a === b && this.hidden.has(a)) return;
      // A precomputed summary may cover both finished and still-open work.
      // Only open mixed nodes, leaving the rest of the tree compact.
      if (part.l > 0 && (this.overlaps(a,b) || mem.rules.affects(part))) {
        Memory.halves(part).forEach(visit);
        return;
      }
      this.prefix.push(this.line(part));
    };
    mem.view.parts.forEach(visit);
  }

  private overlaps(a: number, b: number) {
    for (const id of this.hidden) if (a <= id && id <= b) return true;
    return false;
  }

  visible = (id: number) => id < this.before ? !this.hidden.has(id) : this.own.has(id);

  contains(id: number, n: number) {
    if (!Memory.part(this.mem, id, n)) return false;
    if (this.overlaps(id, id + n - 1)) return false;
    for (let k = Math.max(this.before, id); k < id + n; k++) if (!this.own.has(k)) return false;
    return true;
  }

  private line(part: Part) {
    let text = Memory.node(this.mem, part);
    // Compaction runs independently. A slow summarizer must never hold up
    // a new thread. An unbuilt leaf still has an exact zoomable original.
    if (!text && part.l === 0) {
      const item = Memory.message(this.mem, part.i)!;
      const original = Memory.flat(Memory.show(item));
      text = Memory.bytes(original) <= 512 ? original : Memory.cut(original) + "… (zoom for full text)";
    }
    return { part, text: Memory.line(part, text ?? "(summary pending: zoom for details)") + "\n" };
  }

  blocks(end = this.mem.count, skip?: ReadonlySet<number>): Block[] {
    const lines = this.prefix.flatMap(line => this.mem.rules.affects(line.part)
      ? this.mem.rules.expand(line.part).map(p => this.line(p)) : [line]);
    for (const i of this.own) if (i < end && !skip?.has(i)) lines.push(this.line({ l:0, i }));
    // Compress the oldest complete siblings first if pending leaves or
    // tool output pushed this view over budget. Never merge across a gap
    // left by another active thread, or lose the route to earlier messages.
    let bytes = lines.reduce((sum,line) => sum + Memory.bytes(line.text), 0);
    if (bytes <= this.mem.view.high) return Memory.blocks(lines.map(line => line.text));
    const stack: Line[] = [];
    for (const next of lines) {
      stack.push(next);
      while (bytes > this.mem.view.high && stack.length > 1) {
        const a = stack[stack.length - 2], b = stack[stack.length - 1];
        if (a.part.l !== b.part.l || a.part.i % 2 || a.part.i + 1 !== b.part.i) break;
        if (this.mem.rules.affects(a.part) || this.mem.rules.affects(b.part)) break;
        const up = { l: a.part.l + 1, i: a.part.i / 2 };
        // The compactor may be behind. Keep what these say until their summary
        // exists, unless that would take twice the room.
        if (bytes <= 2 * this.mem.view.high && Memory.node(this.mem, up) === null) break;
        const parent = this.line(up);
        bytes += Memory.bytes(parent.text) - Memory.bytes(a.text) - Memory.bytes(b.text);
        stack.splice(-2, 2, parent);
      }
    }
    return Memory.blocks(stack.map(line => line.text));
  }
}
