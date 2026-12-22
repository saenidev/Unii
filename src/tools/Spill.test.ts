// Spill test
// ==========
// `bun test Spill.test.ts`. Long command output is kept whole, privately.

import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { Machine } from "./Machine.ts";
import { spill } from "./Spill.ts";

const DIR = fs.mkdtempSync(os.tmpdir() + "/unii-spill-");

test("a command's long output is kept whole in a private file, a short one is not", async () => {
  const live = new AbortController().signal;
  expect((await Machine.shell(DIR, "echo short", live)).text).toStartWith("short\n(exit 0 in ");
  const { text } = await Machine.shell(DIR, "seq 1 20000; echo é", live);
  const file = text.match(/\n\[all \d+ characters in (.+)\]\n\(exit 0 in /)?.[1] ?? "";
  try {
    const lines = Array.from({ length: 20000 }, (_, i) => i + 1 + "\n").join("");
    expect(fs.readFileSync(file, "utf8")).toBe(lines + "é\n");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test("a kept output stops at its limit, and only week-old outputs go", () => {
  const dir = fs.mkdtempSync(DIR + "/limit-");
  const old = dir + "/" + crypto.randomUUID() + ".log";
  const mine = dir + "/mine.log";
  for (const file of [old, mine]) {
    fs.writeFileSync(file, "x");
    fs.utimesSync(file, 0, 0);
  }
  const out = spill(dir, 40000);
  for (const [char, n] of [["a", 29000], ["b", 10000], ["c", 10000], ["d", 1]] as const) {
    out.add(char.repeat(n));
  }
  const file = out.end().match(/^\[the first 40000 characters in (.+)\]$/)?.[1] ?? "";
  expect(fs.readFileSync(file, "utf8")).toBe("a".repeat(29000) + "b".repeat(10000) + "c".repeat(1000));
  expect([fs.existsSync(old), fs.existsSync(mine)]).toEqual([false, true]);
});

test("a folder that cannot be made loses the file, not the command", () => {
  const file = DIR + "/plain";
  fs.writeFileSync(file, "x");
  const out = spill(file + "/under");
  out.add("a".repeat(40000));
  out.add("b");
  expect(out.end()).toBe("");
});
