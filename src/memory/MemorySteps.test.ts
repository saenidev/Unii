import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = process.env.UNII_DIR = fs.mkdtempSync(join(tmpdir(), "unii-steps-"));
const { Memory } = await import("./Memory.ts");
const { AskAI } = await import("../models/AskAI.ts");
const { Disk } = await import("../shared/Disk.ts");
const real = AskAI.ask;
afterAll(async () => {
  AskAI.ask = real;
  await Disk.synced();
  fs.rmSync(root, { recursive: true, force: true });
});

function chat(name: string) {
  const asked: string[] = [];
  AskAI.ask = ((ask: { blocks: { text: string }[] }) => {
    asked.push(ask.blocks.at(-1)!.text);
    return { done: Promise.resolve({ ok: true, text: "summary " + "s".repeat(400) }), stop() {} };
  }) as unknown as typeof AskAI.ask;
  const mem = Memory.load(join(root, name), () => ({}) as never);
  return { mem, asked };
}
const settled = async (mem: ReturnType<typeof chat>["mem"]) => {
  for (let k = 0; k < 200 && (mem.busy.size || mem.ready.some(side => side.some(q => q?.length))); k++) await Bun.sleep(5);
  expect(mem.busy.size).toBe(0);
};
const line = (mem: ReturnType<typeof chat>["mem"], l: number, i: number) => Memory.node(mem, { l, i })!;

test("eight tool steps cost one call, which reads the start and end of each", async () => {
  const { mem, asked } = chat("steps");
  Memory.push(mem, Array.from({ length: 16 }, (_, k) => k % 2
    ? { kind: "echo" as const, thread: "0123456789", text: "🦋 out " + k + " " + "x\n".repeat(1500) + " exit code " + k }
    : { kind: "tool" as const, thread: "0123456789", text: "shell run-" + k + " " + "y".repeat(3000) }));
  await settled(mem);
  // One for each eight, one to join the two.
  expect(asked).toHaveLength(3);
  expect(asked[0]).toContain("compress messages 0 to 7");
  for (let k = 0; k < 8; k++) expect(asked[0]).toContain(k % 2 ? "exit code " + k : "run-" + k);
  expect(Memory.bytes(asked[0])).toBeLessThan(6500);
  expect(asked[2]).toContain("merge lines 0+8 and 8+8");
  expect(line(mem, 0, 0)).toStartWith("tool [T3 01234567]: shell run-0");
  expect(line(mem, 0, 1)).toEndWith("exit code 1");
  for (let l = 0; l < 3; l++) for (let i = 0; i < 16 >> l; i++) {
    expect(Memory.bytes(line(mem, l, i))).toBeLessThanOrEqual(l ? 200 : 512);
    expect(line(mem, l, i)).not.toContain("\uFFFD");
    if (l) expect(line(mem, l, i)).toStartWith("[steps] ");
  }
  expect(line(mem, 2, 0)).toContain("run-0");
  expect(line(mem, 2, 0).match(/\[steps\]/g)).toHaveLength(1);
  expect(line(mem, 2, 0).match(/\[T3 /g)).toHaveLength(1);
  // The originals are whole.
  expect(Memory.message(mem, 1)!.text).toHaveLength(3000 + "🦋 out 1  exit code 1".length);
  Memory.stop(mem);
});

test("words beside tool steps survive whole until their eight are summarized", async () => {
  const { mem, asked } = chat("mixed");
  const order = "Never deploy on Fridays. " + "d".repeat(440);
  Memory.push(mem, [
    { kind: "user", text: order }, { kind: "tool", text: "shell " + "a".repeat(900) },
    { kind: "echo", text: "b".repeat(900) }, { kind: "echo", text: "c".repeat(900) },
    { kind: "unii", text: "Short reply." }, { kind: "tool", text: "read file" },
    { kind: "unii", text: "Long reply. " + "e".repeat(900) }, { kind: "echo", text: "ok" },
  ]);
  await settled(mem);
  expect(line(mem, 1, 0)).toContain(order);
  expect(line(mem, 2, 0)).toContain(order);
  expect(Memory.bytes(line(mem, 2, 0))).toBeLessThanOrEqual(512);
  expect(line(mem, 1, 2)).toContain("Short reply.");
  // The long reply, then all eight, with the order still word for word.
  expect(asked).toHaveLength(2);
  expect(asked[0]).toContain("Long reply.");
  expect(asked[1]).toContain(order);
  Memory.stop(mem);
  // A reload finds everything built and asks nothing.
  const again = Memory.load(join(root, "mixed"), () => ({}) as never);
  expect(again.ready.every(side => side.every(q => !q?.length))).toBe(true);
  expect(asked).toHaveLength(2);
  Memory.stop(again);
});

test("a chat without tools is summarized as before", async () => {
  const { mem, asked } = chat("words");
  Memory.push(mem, Array.from({ length: 8 }, (_, k) => ({ kind: "user" as const, text: "point " + k + " " + "w".repeat(700) })));
  await settled(mem);
  expect(asked).toHaveLength(15);
  expect(asked.filter(text => text.includes("compress messages"))).toEqual([]);
  expect(asked.at(-1)).toContain("merge lines 0+4 and 4+4");
  Memory.stop(mem);
});

test("a restore writes again only the summaries made while its message was hidden", async () => {
  const { mem } = chat("restore");
  const asked: string[] = [];
  AskAI.ask = ((ask: { blocks: { text: string }[] }) => {
    const text = ask.blocks.at(-1)!.text;
    asked.push(text);
    const facts = [...new Set(text.match(/fact\d+/g) ?? [])].join(" ");
    return { done: Promise.resolve({ ok: true, text: facts + (text.includes("Memory changed") ? " BLIND" : "") }), stop() {} };
  }) as unknown as typeof AskAI.ask;
  const say = (n: number) => ({ kind: "user" as const, text: "fact" + n + " " + "w".repeat(600) });
  const mended = async () => { await Bun.sleep(30); await settled(mem); };
  Memory.push(mem, [0, 1, 2, 3].map(say));
  await settled(mem);
  const before = line(mem, 2, 0);
  await Memory.manage(mem, { action: "forget", id: 1 });
  Memory.push(mem, [4, 5, 6, 7].map(say));
  await settled(mem);
  await Memory.manage(mem, { action: "forget", id: 6 });
  asked.length = 0;
  // The block of eight still holds another hidden message.
  await Memory.manage(mem, { action: "restore", id: 1 });
  await mended();
  expect(asked).toHaveLength(0);
  await Memory.manage(mem, { action: "restore", id: 6 });
  await mended();
  // 0+4 is older than the edits. Of the rest over #6, only 0+8 was written blind.
  expect(line(mem, 2, 0)).toBe(before);
  expect(line(mem, 3, 0)).toContain("fact1");
  expect(line(mem, 3, 0)).toContain("fact6");
  expect(line(mem, 3, 0)).not.toContain("BLIND");
  expect(asked.length).toBeLessThanOrEqual(3);
  expect(mem.ready.flat().filter(q => (q as unknown as number[])?.length)).toHaveLength(0);
  Memory.stop(mem);
  const again = Memory.load(mem.dir, () => ({}) as never);
  expect(line(again, 3, 0)).toBe(line(mem, 3, 0));
  Memory.stop(again);
});
