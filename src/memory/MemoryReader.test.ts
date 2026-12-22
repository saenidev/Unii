import { afterAll, afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RE2JS } from "re2js";
import { AccountReader } from "./MemoryReader.ts";
import { stem } from "./MemoryIndex.ts";
import { Log, SLOT, DAY } from "./MemoryLog.ts";

const root = process.env.UNII_DIR = fs.mkdtempSync(join(tmpdir(), "unii-scan-"));
const { Memory } = await import("./Memory.ts");
const email = "a@fixture.invalid";
const reader = new AccountReader(root, email);
const dbPath = join(root, "cloud.db");
function makeDb(id: number) {
  const db = new Database(dbPath + ".new", { create: true });
  db.exec("create table users(id integer primary key, email text)");
  db.run("insert into users values(?,?)", [id, email]);
  db.close();
  fs.renameSync(dbPath + ".new", dbPath);
}
function account(id: number) {
  makeDb(id);
  const mem = Memory.load(join(root, "users", String(id)), () => { throw Error("No model allowed"); });
  Memory.stop(mem);
  return mem;
}
const row = (i: number, text: string) => ({ i, text, kind: "user", date: "2026-01-01" });
const search = (query: string, before?: number, includeTools = false) =>
  reader.read(s => s.search({ query, before, limit: 20, includeTools }));
afterEach(() => reader.close());
afterAll(async () => {
  const { Disk } = await import("../shared/Disk.ts");
  await Disk.synced();
  fs.rmSync(root, { recursive: true, force: true });
});

test("an open reader rechecks membership, replaced databases and rebuilt logs", () => {
  const mem = account(1);
  Memory.log(mem, "main", [row(0, "alpha")]);
  expect(search("alpha").hits[0].id).toBe(0);
  expect(reader.read(s => s.find("alpha", 1)).hits).toHaveLength(1);
  const file = Log.path(mem, "main", mem.ends.main[0]);
  const old = fs.statSync(file);
  // Same ID, inode, size and restored mtime.
  fs.writeFileSync(file, JSON.stringify(row(0, "bravo")) + "\n");
  fs.utimesSync(file, old.atime, old.mtime);
  expect(search("alpha").hits).toEqual([]);
  expect(reader.read(s => s.find("bravo", 1)).hits[0].excerpt).toBe("bravo");
  // Same number of rows, new offset in the index.
  Memory.log(mem, "main", [row(0, "charlie")]);
  expect(search("bravo").hits).toEqual([]);
  expect(search("charlie").hits).toHaveLength(1);
  const db = new Database(dbPath);
  db.run("update users set email='other@fixture.invalid'");
  expect(() => search("charlie")).toThrow("Unknown account");
  db.run("update users set email=?", [email]);
  db.close();
  expect(search("charlie").hits).toHaveLength(1);
  Memory.log(account(2), "main", [row(0, "different account")]);
  expect(search("charlie").hits).toEqual([]);
  expect(search("different").hits).toHaveLength(1);
});

test("new appends, incomplete tails, summary fills and same-count tree changes stay live", () => {
  const mem = account(3);
  Memory.log(mem, "main", [row(0, "one"), row(1, "two")]);
  expect(reader.read(v => v.status(true)).pendingRoots).toBe(1);
  expect(reader.read(v => v.wake(36)).lines[1].summary).toBeNull();
  Memory.log(mem, "tree", [{ l: 1, i: 0, text: "root" }, { l: 0, i: 1, text: "old" }]);
  expect(reader.read(v => v.status(true)).pendingRoots).toBe(0);
  expect(reader.read(v => v.wake(36)).lines[1].summary).toBe("old");
  Memory.log(mem, "tree", [{ l: 0, i: 1, text: "new" }]);
  expect(reader.read(v => v.wake(36)).lines[1].summary).toBe("new");
  Memory.log(mem, "main", [{ ...row(2, "hidden"), more: true }, { ...row(3, "hidden"), more: true }]);
  expect(search("hidden").hits).toEqual([]);
  expect(reader.read(s => s.count)).toBe(2);
  Memory.log(mem, "main", [row(4, "complete")]);
  expect(search("hidden").hits.map(h => h.id)).toEqual([3, 2]);
  expect(reader.read(s => s.count)).toBe(5);
});

test("reverse scans cross day files, unindexed acts, byte limits and the 2500-row cursor exactly", () => {
  const mem = account(4);
  const size = 5273;
  const index = fs.openSync(join(mem.dir, "main.index"), "r+");
  try {
    for (let base = 0; base < size; base += 333) {
      const day = Date.parse("2026-01-01") / DAY + Math.floor(base / 333);
      const lines = [];
      let offset = 0;
      for (let i = base; i < Math.min(size, base + 333); i++) {
        if (i % 73 === 0) {
          const act = JSON.stringify({ act: "unindexed " + i }) + "\n";
          lines.push(act);
          offset += Buffer.byteLength(act);
        }
        const text = (i % 601 === 0 ? "🦋".repeat(36000) : "") + " Café 한글 TeSt " + i;
        const rec = { ...row(i, text), kind: i % 9 === 0 ? "tool" : i % 7 === 0 ? "echo" : "user" };
        const line = JSON.stringify(rec);
        Memory.place(mem, index, "main", rec, day, offset, Buffer.byteLength(line));
        lines.push(line + "\n");
        offset += Buffer.byteLength(line) + 1;
      }
      fs.writeFileSync(Log.path(mem, "main", day), lines.join(""));
    }
  } finally { fs.closeSync(index); }
  for (const before of [0, 1, 127, 128, 129, 2500, 2501, size, size + 300]) {
    const end = Math.min(before, size);
    expect(search("absent", before).nextBefore).toBe(Math.max(0, end - 2500) || null);
    const expected = [];
    for (let i = end - 1; i >= 0 && expected.length < 20; i--)
      if (i % 9 && i % 7) expected.push(i);
    const hit = search("한글 TEST", before);
    expect(hit.hits.map(h => h.id)).toEqual(expected);
    expect(hit.nextBefore).toBe(expected.at(-1) || null);
  }
  const regex = RE2JS.compile("TEST (12|2500|3606)$", RE2JS.CASE_INSENSITIVE);
  const recall = (before: number) => reader.read(v => v.search({ query: "", before, limit: 2, includeTools: true }, regex));
  expect(recall(4000).hits.map(h => h.id)).toEqual([3606, 2500]);
  expect(recall(4000).hits[0].at).toBe(72000 + " Café 한글 ".length - 100);
  expect(recall(2500).hits.map(h => h.id)).toEqual([12]);
  expect(recall(4000)).toEqual(recall(4000));
  expect(search("test 0", 1, true).hits[0].id).toBe(0);
  expect(reader.read(v => v.find("CAFE 한글", 40)).hits[0].coverage).toBe(1);
});

test("ranking prefers exact phrases, notes and recent ties, and never tool output", () => {
  const mem = account(5);
  Memory.log(mem, "main", [
    { ...row(0, "Café SQL"), kind: "note" }, row(1, "SQL then CAFE"), row(2, "cafe sql"),
    { ...row(3, "SQL"), kind: "note" }, row(4, "sql"), row(5, "cafe sql"),
    { ...row(6, "cafe sql"), kind: "echo" }, { ...row(7, "cafe sql"), kind: "tool" },
  ]);
  const ranked = reader.read(s => s.find("café sql", 4));
  expect(ranked.hits.map(h => h.id)).toEqual([0, 5, 2, 1]);
  expect(ranked.hits.every(h => h.coverage === 1)).toBe(true);
  expect(reader.read(s => s.find("café sql", 4, true)).hits.map(h => h.id)).toEqual([5, 2, 1, 0]);
  expect(reader.read(s => s.find("sql SQL", 1)).hits).toEqual(reader.read(s => s.find("sql", 1)).hits);
  expect(() => reader.read(s => s.find("...", 4))).toThrow();
});

test("a short answer beats a long message that happens to contain every word", () => {
  const mem = account(7);
  const filler = "it was with the server and out of the way that we ran some storage of that sort. ";
  Memory.log(mem, "main", [
    row(0, "The lease ends on 4 May."), row(1, filler.repeat(120)),
    row(2, "Start. " + "Unrelated words here. ".repeat(60) + "The deposit comes back when a new tenant signs. " + "More unrelated words. ".repeat(60)),
    row(3, "within wither withhold"),
  ]);
  const find = (q: string) => reader.read(s => s.find(q, 4)).hits;
  expect(find("when does it end, the leases?")[0].id).toBe(0);
  // Whole words only. "it" used to match "with".
  expect(find("it with").some(h => h.id === 3)).toBe(false);
  const [hit] = find("tenants signing for the deposit");
  expect([hit.id, hit.excerpt.includes("deposit comes back")]).toEqual([2, true]);
  expect(hit.at).toBeGreaterThan(1000);
  expect(find("zebra")).toEqual([]);
});

test("ranked search follows appends, edits in place, other scripts and numbers", () => {
  const mem = account(8);
  Memory.log(mem, "main", [row(0, "我想买一杯咖啡"), row(1, "Traefik v3.6.25 is live"), row(2, "toneScorer released")]);
  const ids = (q: string) => reader.read(s => s.find(q, 5)).hits.map(h => h.id);
  expect(ids("咖啡")).toEqual([0]);
  expect(ids("3.6.25")).toEqual([1]);
  expect(ids("tone scorer")).toEqual([2]);
  Memory.log(mem, "main", [{ ...row(3, "coffee output"), kind: "echo" }, row(4, "Coffee again")]);
  expect(ids("coffee")).toEqual([4]);
  // Same length, inode and mtime, before the append point.
  // Linux stamps a change by clock tick. Within one, it would look like the last.
  Bun.sleepSync(20);
  const file = Log.path(mem, "main", mem.ends.main[0]);
  const old = fs.statSync(file);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Traefik", "Caddy77"));
  fs.utimesSync(file, old.atime, old.mtime);
  expect(ids("traefik")).toEqual([]);
  expect(ids("caddy77")).toEqual([1]);
  expect(ids("coffee")).toEqual([4]);
});

test("a changed index cannot serve an old match or read past a corrupt slot", () => {
  const mem = account(6);
  Memory.log(mem, "main", [row(0, "first"), row(1, "second")]);
  expect(search("first").hits).toHaveLength(1);
  const index = fs.openSync(join(mem.dir, "main.index"), "r+");
  try { fs.writeSync(index, Buffer.alloc(SLOT), 0, SLOT, 0); }
  finally { fs.closeSync(index); }
  expect(() => search("first")).toThrow("Index changed");
  // A request satisfied by the newest message need not touch invalid older rows.
  expect(reader.read(s => s.search({ query: "second", limit: 1, includeTools: false })).hits[0].id).toBe(1);
});

test("Korean and Japanese match by word, never by a shared letter", () => {
  const mem = account(1);
  Memory.log(mem, "main", [
    "커피는 아침에만 마신다",
    "피곤해서 회의를 미뤘다. 코드 검토도 피했다",
    "서버 배포는 금요일에 하지 않는다",
    "고양이 사료는 매달 첫째 주에 주문한다",
    "データベースの移行は日曜日",
    "かきを食べた",
    "책 목록",
    "café in Seoul",
  ].map((text, i) => row(i, text)));
  const ids = (query: string) => reader.read(s => s.find(query, 8)).hits.map(h => h.id);
  expect(ids("커피")).toEqual([0]);
  expect(ids("배포 언제")).toEqual([2]);
  // As macOS writes it: every syllable in pieces.
  expect(ids("배포".normalize("NFD"))).toEqual([2]);
  expect(ids("바나나")).toEqual([]);
  expect(ids("책")).toEqual([6]);
  expect(ids("データベース")).toEqual([4]);
  expect(ids("がき")).toEqual([]);
  expect(ids("cafe")).toEqual([7]);
});

test("the forms of an English word match, and look-alikes don't", () => {
  const same = "save saved saves saving|code coded coding codes|move moved moving|make making makes|name named naming|size sized sizes|type typed typing|add added adding adds|try tried tries trying|plan planned planning|stop stopped|write writing writes|close closed closing|cache cached caching|study studied studies|visit visited|release released releasing|change changed changing|store stored storing|open opened opening|call called calling|fix fixed fixes fixing";
  for (const group of same.split("|")) expect(new Set(group.split(" ").map(stem)).size, group).toBe(1);
  const apart = "car care|win wine|plan plane|note not|site sit|hope hop|rate rat|need nee|speed spe|red reed|bed bee|sing sin|string str";
  for (const pair of apart.split("|")) expect(new Set(pair.split(" ").map(stem)).size, pair).toBe(2);
});
