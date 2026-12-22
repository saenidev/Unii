// TurnView test
// =============
// `bun test TurnView.test.ts`. A view over budget while the compactor is
// behind.

import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";

const { Memory } = await import("./Memory.ts");
const { TurnView } = await import("./TurnView.ts");

// 16 messages, all summarized; of their parents, only 0+2 is built
test("siblings merge only into a summary that is built", () => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/unii-turnview-");
  try {
    const load = () => {
      const mem = Memory.load(dir, () => { throw Error("No model"); });
      Memory.stop(mem);
      return mem;
    };
    const ids = Array.from({ length: 16 }, (_, i) => i);
    const old = load();
    Memory.log(old, "main", ids.map((i) => ({ i, kind: "user", date: "2026-01-05", text: "message " + i })));
    Memory.log(old, "tree", ids.map((i) => ({ i, l: 0, text: "user: message " + i })));
    const mem  = load();
    const view = new TurnView(mem, "s", []);
    Memory.log(mem, "tree", [{ i: 0, l: 1, text: "user: messages 0 and 1" }]);
    mem.view.high = 300;
    const text = view.blocks().map((b) => b.text).join("");
    expect(text).not.toContain("summary pending");
    expect(text).toContain("0+2|user: messages 0 and 1");
    for (const i of ids.slice(2)) {
      expect(text).toContain(i + "+1|user: message " + i);
    }
    // Far behind, room comes first: twice the budget is the most it takes.
    mem.view.high = 100;
    const tight = view.blocks().map((b) => b.text).join("");
    expect(tight).toContain("summary pending");
    expect(Memory.bytes(tight)).toBeLessThanOrEqual(230);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A thread's second turn. Its CLI has 0-3 and its own work, 4 and 6. It has
// not seen 5, from a thread then still running, or 7 from one started since.
test("a running CLI is told only what it has not seen, whatever was summed up since", () => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/unii-fresh-");
  try {
    const load = () => {
      const mem = Memory.load(dir, () => { throw Error("No model"); });
      Memory.stop(mem);
      return mem;
    };
    const add = (mem: ReturnType<typeof load>, a: number, b: number) => {
      const ids = Array.from({ length: b - a }, (_, k) => a + k);
      Memory.log(mem, "main", ids.map((i) => ({ i, kind: i === 8 ? "note" : "user", date: "2026-01-05", text: "message " + i })));
      Memory.log(mem, "tree", ids.map((i) => ({ i, l: 0, text: "user: message " + i })));
    };
    const start = load();
    add(start, 0, 4);
    const then = load();
    const first = new TurnView(then, "s", []);
    add(then, 4, 10);
    const now = load();
    Object.assign(first, { mem: now });
    for (const i of [4, 6, 8]) first.own.add(i);
    const known = first.known();
    first.own.add(9); // recorded once the call had ended
    expect([0, 3, 4, 5, 6, 7, 8, 9].map(known)).toEqual([true, true, true, false, true, false, false, false]);

    Memory.log(now, "tree", [{ i: 0, l: 1, text: "SUMMARY 0-1" }, { i: 0, l: 2, text: "SUMMARY 0-3" }, { i: 1, l: 2, text: "SUMMARY 4-7" }]);
    now.view.parts = [{ l: 2, i: 0 }, { l: 2, i: 1 }, { l: 0, i: 8 }, { l: 0, i: 9 }];
    const second = new TurnView(now, "s", []);
    // The summary of what it has stays out, and the mixed one is opened.
    expect(second.fresh(known)).toBe("5+1|user: message 5\n7+1|user: message 7\n8+1|user: message 8\n9+1|user: message 9\n");
    // One that has seen nothing gets the summaries.
    expect(second.fresh(() => false)).toContain("4+4|SUMMARY 4-7");
    expect(second.fresh(second.known())).toBe("");

    // What a thread still at work writes stays its own until it is done,
    // then reaches the others, though its ids are older than their turn.
    const busy = new TurnView(now, "busy", []);
    busy.own.add(7);
    const third = new TurnView(now, "s", [busy]);
    expect(third.fresh(known)).not.toContain("message 7");
    expect(new TurnView(now, "s", []).fresh(third.known())).toBe("7+1|user: message 7\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
