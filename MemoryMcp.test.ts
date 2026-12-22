import { test, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const home = process.env.UNII_DIR = fs.mkdtempSync(join(os.tmpdir(), "unii-reader-"));
const { Memory } = await import("./Memory.ts");
const { memoryServer } = await import("./MemoryMcp.ts");
const { AccountReader } = await import("./MemoryReader.ts");

test("MCP reads exact past text without loading a chat, starting a turn, or exposing other accounts", async () => {
  const db = new Database(join(home, "cloud.db"), { create: true });
  db.exec("create table users(id integer primary key,email text);insert into users values (1,'first@test.invalid'),(2,'second@test.invalid');");
  db.close();
  for (const id of [1, 2]) {
    const dir = join(home, "users", String(id));
    fs.mkdirSync(dir, { recursive: true });
    const mem = Memory.load(dir, () => { throw Error("No model allowed in reader test"); });
    Memory.stop(mem);
    Memory.log(mem, "main", [
      {i:0,kind:"user",date:"2026-01-01",text:"exact-needle-" + id},
      {i:1,kind:"unii",date:"2026-01-02",text:"prefix " + "a".repeat(6001) + " end-of-page"},
      {i:2,kind:"echo",date:"2026-01-03",text:"needle in tool"},
      {i:3,kind:"note",date:"2026-01-04",text:"later needle"},
      {i:4,kind:"user",date:"2026-01-05",text:"incomplete",more:true},
    ]);
    Memory.log(mem, "tree", [{l:2,i:0,text:"root"},{l:1,i:0,text:"first part"},{l:1,i:1,text:"second part"}]);
  }
  const inventory = () => fs.readdirSync(join(home,"users"), { recursive:true, withFileTypes:true })
    .filter(x=>x.isFile()).map(x=>Bun.hash(fs.readFileSync(join(x.parentPath,x.name))));
  const before = inventory();
  const server = memoryServer(home, "first@test.invalid");
  const client = new Client({name:"fixture",version:"1"});
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  const call = async (name: string, args: object = {}) => {
    const res = await client.callTool({ name: "uniichat_" + name, arguments: {...args} });
    return JSON.parse((res.content as {text:string}[])[0].text);
  };
  try {
    expect((await client.listTools()).tools.map(t=>t.name).sort()).toEqual(["uniichat_brief","uniichat_find","uniichat_memories","uniichat_recall","uniichat_search","uniichat_status","uniichat_wake","uniichat_zoom"]);
    expect((await call("recall",{pattern:"^exact-needle-\\d$"})).hits[0].id).toBe(0);
    expect((await call("find",{words:"later needle"})).hits[0].id).toBe(3);
    expect((await call("brief",{topic:"needle"})).hits.map((m:any)=>m.id)).toEqual([3,0]);
    expect((await call("wake")).count).toBe(4);
    const page = await call("search", {query:"NEEDLE",limit:1});
    expect(page.hits[0].id).toBe(3);
    const next = await call("search",{query:"needle",before:page.nextBefore});
    expect(next.hits.map((m:any)=>m.excerpt)).toEqual(["exact-needle-1"]);
    expect((await call("search",{query:"needle",includeTools:true})).hits).toHaveLength(3);
    expect((await call("zoom",{id:0,n:4})).lines.map((p:any)=>p.summary)).toEqual(["first part","second part"]);
    expect((await call("zoom",{id:1,at:6000})).text).toContain("end-of-page");
    expect((await call("zoom",{id:4})).error).toBeDefined();
    expect((await call("zoom",{id:1,n:2})).error).toBeDefined();
    // The request is at fault, so it says how. The account is fine.
    expect((await call("zoom",{id:1,n:2})).error).toStartWith("No block 1+2. n must be a power of 2");
    expect((await call("zoom",{id:0,n:3})).error).toStartWith("No block 0+3.");
    expect((await call("find",{words:"???"})).error).toBe("Supply at least one search term.");
    for (const pattern of ["(?=needle)", "(?<!a)b", "("]) {
      const { error } = await call("recall",{pattern});
      expect(error).toContain("error parsing regexp");
      expect(error).toContain("no lookahead");
    }
    expect(inventory()).toEqual(before);
  } finally { await client.close(); await server.close(); }
});

test("a bad request keeps the search index, a broken account drops it", () => {
  const reader = new AccountReader(home, "first@test.invalid");
  const scope = () => (reader as any).scope;
  reader.read(s => s.find("needle", 1));
  const kept = scope();
  expect(() => reader.read(s => s.zoom(1, 2, 0))).toThrow("No block 1+2");
  expect(() => reader.read(s => s.find("???", 1))).toThrow("at least one search term");
  expect(scope()).toBe(kept);
  expect(() => reader.read(() => { throw Error("Index changed during read"); })).toThrow();
  expect(scope()).toBeUndefined();
});

test("no binary loads .env or bunfig.toml from the folder it starts in", () => {
  const builds = fs.readFileSync(join(import.meta.dir, "scripts/build-memory.ts"), "utf8").match(/bun build --compile.*/g)!;
  expect(builds).toHaveLength(3);
  for (const line of builds) expect(line).toMatch(/--no-compile-autoload-dotenv --no-compile-autoload-bunfig /);
});
