import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { redact } from "./Privacy.ts";
import { validateNote } from "./Note.ts";

const dir = process.env.UNII_DIR = fs.mkdtempSync(join(tmpdir(), "unii-durable-"));
const { Disk } = await import("./Disk.ts");
const { Memory } = await import("./Memory.ts");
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
  for (const long of ["a-", "ab.cd_", "\\", "token=\\\""]) redact("token " + long.repeat(40000));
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
