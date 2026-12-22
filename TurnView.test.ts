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
