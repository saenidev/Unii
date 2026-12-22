import { afterAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { redact } from "../shared/Privacy.ts";
import { validateNote } from "./Note.ts";

const dir = process.env.UNII_DIR = fs.mkdtempSync(join(tmpdir(), "unii-durable-"));
const { Disk } = await import("../shared/Disk.ts");
const { Memory } = await import("./Memory.ts");
const { AskAI } = await import("../models/AskAI.ts");
const { focusBlock, snapshot } = await import("./MemoryFocus.ts");
afterAll(async () => {
  await Disk.synced();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("overlapping writes fail together, keep dirty files, and sync again on retry", async () => {
  const real = Disk.flush;
  const gate = Promise.withResolvers<void>();
  let seen: string[][] = [];
  try {
    Disk.flush = async files => { seen.push(files); await gate.promise; };
    const a = Disk.wrote("a");
    await Promise.resolve();
    const b = Disk.wrote("b");
    const c = Disk.synced();
    gate.reject(Error("synthetic"));
    const results = await Promise.allSettled([a,b,c]);
    expect(results.map(x=>x.status)).toEqual(["rejected","rejected","rejected"]);
    expect(Disk.health().dirty).toBe(2);
    Disk.flush = async files => { seen.push(files); };
    await Disk.synced();
    expect(seen[1].sort()).toEqual(["a","b"]);
    expect(Disk.health().dirty).toBe(0);
  } finally { Disk.flush = real; }
});

test("credentials are masked before pagination, summarization and agent persistence", async () => {
  const token = "sk-" + "F".repeat(30);
  const password = "A synthetic value!";
  for (const text of [token, "Authorization: Bearer " + "a".repeat(24),
    "https://user:example123@test.invalid/path", "-----BEGIN PRIVATE KEY-----\nsensitive\n-----END PRIVATE KEY-----",
    "DATABASE_PASSWORD='secret:three'", "https://test.invalid/auth?t="+"x".repeat(25),
    JSON.stringify({ client_secret:password }), "api_key = 'Secret1234'"]) {
    expect(redact(text)).toContain("[REDACTED]");
    expect(redact(redact(text))).toBe(redact(text));
    expect(() => validateNote(text)).toThrow();
  }
  for (const plain of ["CPU and token usage", "Use process.env.API_KEY", "api_key=$KEY", "foo@example.invalid", "repo/project", "unrelated ordinary prose"]) {
    expect(redact(plain)).toBe(plain);
  }
  // Services that aren't listed, by the shape of their keys.
  const body = "0c25ec797e01_dpdQqM_3UIK09GSRcD6GpGjtinNzVixa".split("").reverse().join("");
  for (const prefix of ["oc_sk_", "acme_live_", "gsk_", "nvapi-", "dop_v1_", "xx-api-"]) {
    expect(redact("use " + prefix + body + " please")).toBe("use [REDACTED] please");
    expect(redact(JSON.stringify({ x: prefix + body }))).toBe('{"x":"[REDACTED]"}');
    expect(() => validateNote("the key is " + prefix + body)).toThrow();
  }
  for (const plain of ["toolu_01UXDBQV49CmfPjYf1zwPRna", "msg_01UXDBQV49CmfPjYf1zwPRnaXyZ", "t3-thread://v2/e796971d-cbf1-4a31-aef7-b09e3da28aae",
    "acp-model-options-b8cd4e48bf7aaf059ce70a6ae4f30103f1d6c12faf61c696", "agent_a0d895b003187af57", "strict_50ms_flag_V2_some_long_name_ok", "from_AN_Interview_Transcript_12_December_2026", "ses_12a9kq03Ab7cQwErTyUiOpAsDf", "test_updatesTheUserProfileWithLongName2",
    "sha256:9af09446d9df47110cc5db388f5812900b07173632c89e85fabc7435e01e2121", "https://github.com/saenidev/t3code/actions/runs/51013908771"]) {
    expect(redact(plain)).toBe(plain);
  }
  // Tool calls are logged as JSON, so quotes inside a value are escaped.
  const quoted = JSON.stringify({ password, api_key:"abc123" });
  for (const input of [{ content:quoted }, { content:JSON.stringify({ nested:quoted }) },
    { command:"export PASSWORD=\"" + password + "\"; run" }, { command:"API_TOKEN='" + password + "'\nnext" },
    { command:"sh -c \"API_TOKEN=abcdef0123\"" }, { password:'quote " and ' + password }]) {
    const text = redact("shell " + JSON.stringify(input));
    expect(text).toContain("[REDACTED]");
    for (const secret of [password, "synthetic", "abc123", "abcdef0123"]) expect(text).not.toContain(secret);
    expect(() => JSON.parse(text.slice(6))).not.toThrow();
    expect(redact(text)).toBe(text);
  }
  const start = performance.now();
  for (const long of ["a-", "ab.cd_", "aB3_", "ab_C1", "\\", "token=\\\""]) redact("token " + long.repeat(40000));
  expect(performance.now() - start).toBeLessThan(2000);
  const mem = Memory.load(dir, () => { throw Error("no model"); });
  Memory.stop(mem);
  Memory.push(mem, [{ kind: "echo", text: "x".repeat(29994) + " " + token }, { kind: "user", text: token }]);
  Memory.store(mem, [{ l: 0, i: 0, text: "secret=" + token }]);
  const name = Memory.agent_new(mem);
  Memory.agent_push(mem, name, "unii", 'the data ' + JSON.stringify({password}));
  await Disk.synced();
  for (const file of fs.readdirSync(dir,{recursive:true,withFileTypes:true}).filter(f=>f.name.endsWith(".jsonl"))) {
    const body = fs.readFileSync(join(file.parentPath,file.name),"utf8");
    expect(body).not.toContain("F".repeat(12));
    expect(body).not.toContain(password);
  }
  Memory.stop(mem);
});

// A full disk: writes of lines holding `part` stop halfway and throw.
function full(part: string) {
  const real = fs.writeFileSync;
  return spyOn(fs, "writeFileSync").mockImplementation(((file: any, data: any, ...rest: any[]) => {
    if (typeof file !== "number" || !String(data).includes(part)) return real(file, data, ...rest);
    fs.writeSync(file, String(data).slice(0, String(data).length / 2));
    throw Object.assign(Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  }) as any);
}
const quiet = (name: string) => {
  const mem = Memory.load(join(dir, name), () => { throw Error("no model"); });
  Memory.stop(mem);
  return mem;
};
const log = (name: string, stream = "main") => {
  const folder = join(dir, name, stream);
  return fs.readdirSync(folder).map(file => join(folder, file));
};

test("a summary the disk refuses is written later, never paid for twice", async () => {
  const [ask, error] = [AskAI.ask, console.error];
  let calls = 0;
  AskAI.ask = (() => ({ done: Promise.resolve({ ok: true, text: "line " + ++calls }), stop() {} })) as any;
  console.error = () => {};
  const spy = full('{"l":');
  try {
    const mem = Memory.load(join(dir, "full"), () => ({}) as never);
    Memory.push(mem, [{ kind: "user", text: "x".repeat(900) }]);
    await Bun.sleep(300);
    expect(calls).toBe(1);
    expect(log("full", "tree").map(file => fs.statSync(file).size)).toEqual([0]);
    spy.mockRestore();
    for (let k = 0; k < 100 && mem.busy.size; k++) await Bun.sleep(50);
    expect(Memory.node(mem, { l: 0, i: 0 })).toBe("line 1");
    expect(calls).toBe(1);
    // A stop ends the wait, and nothing is written after it.
    const again = full('{"l":');
    Memory.push(mem, [{ kind: "user", text: "y".repeat(900) }]);
    await Bun.sleep(50);
    Memory.stop(mem);
    again.mockRestore();
    for (let k = 0; k < 20 && mem.busy.size; k++) await Bun.sleep(50);
    expect(mem.busy.size).toBe(0);
    expect(Memory.node(mem, { l: 0, i: 1 })).toBeNull();
    Memory.stop(mem);
  } finally {
    spy.mockRestore();
    [AskAI.ask, console.error] = [ask, error];
  }
});

test("a message the disk cut short leaves nothing for the next one to join", () => {
  const mem = quiet("torn");
  Memory.push(mem, [{ kind: "user", text: "first" }]);
  const before = fs.readFileSync(log("torn")[0]);
  const spy = full("second");
  try { expect(() => Memory.push(mem, [{ kind: "user", text: "second" }])).toThrow("ENOSPC"); }
  finally { spy.mockRestore(); }
  expect(fs.readFileSync(log("torn")[0])).toEqual(before);
  Memory.push(mem, [{ kind: "user", text: "third" }]);
  Memory.stop(mem);
  fs.rmSync(join(dir, "torn", "main.index"));
  const again = quiet("torn");
  expect([0, 1].map(i => Memory.message(again, i)?.text)).toEqual(["first", "third"]);
});

test("a log shorter than its saved position opens, indexed anew", () => {
  const mem = quiet("short");
  Memory.push(mem, [{ kind: "user", text: "one" }, { kind: "user", text: "two" }]);
  Memory.save(mem);
  const [file] = log("short");
  fs.truncateSync(file, fs.statSync(file).size - 20);
  const error = console.error;
  console.error = () => {};
  try {
    const again = quiet("short");
    expect([again.count, Memory.message(again, 0)?.text]).toEqual([1, "one"]);
    Memory.push(again, [{ kind: "user", text: "three" }]);
    Memory.stop(again);
    const last = quiet("short");
    expect([last.count, Memory.message(last, 1)?.text]).toEqual([2, "three"]);
  } finally { console.error = error; }
});

test("a message lost before this fix costs only itself", async () => {
  const mem = quiet("hole");
  Memory.push(mem, [{ kind: "user", text: "Traefik ends TLS here" }]);
  fs.appendFileSync(log("hole")[0], '{"kind":"user","text":"cut sho');
  Memory.push(mem, [{ kind: "user", text: "joined to it" }, { kind: "user", text: "Traefik restarts on Sunday" }]);
  await Memory.manage(mem, { action: "pin", id: 1 });
  await Memory.manage(mem, { action: "correct", id: 1, text: "corrected" });
  Memory.stop(mem);
  fs.rmSync(join(dir, "hole", "main.index"));
  const error = console.error;
  console.error = () => {};
  try {
    const again = quiet("hole");
    expect([again.count, Memory.message(again, 1)]).toEqual([3, null]);
    expect(Memory.whole(again, 0)).toBe(0);
    expect(JSON.stringify(focusBlock(again, "Traefik restarts Sunday", {}))).toContain("on Sunday");
    expect(snapshot(again).find("Traefik", 5).hits.map(h => h.id).sort()).toEqual([0, 2]);
    const out = JSON.parse([...Memory.dump(again, {})].join(""));
    expect(out.messages.map((m: any) => m.id)).toEqual([0, 2]);
    expect([...Memory.page(again)].join("")).toContain("on Sunday");
    Memory.stop(again);
  } finally { console.error = error; }
});
