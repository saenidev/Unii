// Machine test
// ============
// `bun test Machine.test.ts`. The device tools' answers at their edges.

import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { Machine } from "./Machine.ts";

const DIR = fs.mkdtempSync(os.tmpdir() + "/unii-machine-");

test("a read past a file's end says so, never an empty range", () => {
  const file = DIR + "/three";
  fs.writeFileSync(file, "a\nb\nc\n");
  expect(Machine.read(file, 3, Infinity, 0)).toEqual({ text: "c\n[lines 3-3 of 3]", fail: false });
  expect(Machine.read(file, 9, Infinity, 0)).toEqual({ text: "No lines from line 9: the file has 3.", fail: true });
  expect(Machine.read(file, 2, 0, 0)).toEqual({ text: "No lines from line 2: the file has 3.", fail: true });
});

test("a shell's output is decoded whole: a char split over writes, a broken one at its end", async () => {
  const live = new AbortController().signal;
  const split = await Machine.shell(DIR, "printf 'a\\303'; sleep 0.1; printf '\\251b'", live);
  expect(split.text).toStartWith("aéb\n(exit 0 in ");
  const broken = await Machine.shell(DIR, "printf 'ab\\303'", live);
  expect(broken.text).toStartWith("ab�\n(exit 0 in ");
});

test("an edit or write with a missing field, or of a file that is no UTF-8, changes nothing", async () => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/unii-machine-");
  const run = (name: string, input: any) => Machine.run({ name, input, cwd: "." }, dir, new AbortController().signal);
  const read = (name: string) => fs.readFileSync(dir + "/" + name);
  try {
    fs.writeFileSync(dir + "/a.txt", "one two");
    const latin = Buffer.from([0x63, 0xe9, 0x0a, 0x78]);
    fs.writeFileSync(dir + "/latin.txt", latin);
    for (const [name, input] of [
      ["edit", { edits: [{ path: "a.txt", old: "one" }] }],
      ["edit", { edits: [{ path: "a.txt", old: "one", new: "1" }, { path: ["latin.txt"], old: "x", new: "y" }] }],
      ["edit", { edits: [{ path: "latin.txt", old: "x", new: "y" }] }],
      ["write", { path: "a.txt" }],
    ] as const) {
      expect((await run(name, input)).fail).toBe(true);
    }
    expect(read("a.txt").toString()).toBe("one two");
    expect(read("latin.txt").equals(latin)).toBe(true);
    expect((await run("edit", { edits: [{ path: "a.txt", old: "one", new: "" }] })).fail).toBe(false);
    expect((await run("write", { path: "b.txt", content: "" })).fail).toBe(false);
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual([" two", ""]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
