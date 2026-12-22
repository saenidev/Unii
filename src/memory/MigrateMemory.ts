// Offline, one-time migration. Source files are opened read-only. Create
// a new, unused home; never merge into or rewrite a running account.
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values: v } = parseArgs({args: process.argv.slice(2), options: {
  source: { type: "string" }, chat: { type: "string" }, home: { type: "string" }, account: { type: "string" },
}});
if (!v.home || !v.source || !v.chat || !v.account) throw Error("Specify --source, --chat, --home and --account.");
process.umask(0o077);
const [home, source, chat] = [v.home, v.source, v.chat].map(x => resolve(x));
if (fs.existsSync(home)) throw Error("Destination must be a new directory.");
const log = fs.readFileSync(join(source, "LOG.txt"));
if (log.length === 0 || log.length % 320) throw Error("Invalid OptMem source size");
const notes = Array.from({length: log.length / 320}, (_, i) => {
  const raw = new TextDecoder("utf-8", {fatal:true}).decode(log.subarray(i*320, (i+1)*320));
  const match = /^#(\d+) (\d{4}-\d\d-\d\d) (.+)$/.exec(raw.trimEnd());
  if (!raw.endsWith("\n") || !match || Number(match[1]) !== i) throw Error("Invalid note " + i);
  return { date: match[2]+"T00:00:00.000Z", text: match[3] };
});
fs.mkdirSync(home,{mode:0o700});
process.env.UNII_DIR = home;
const { Memory } = await import("./Memory.ts");
const { Cloud } = await import("../server/Cloud.ts");
const { Billing } = await import("../server/Billing.ts");
const { Disk } = await import("../shared/Disk.ts");
const refuse = (): never => { throw Error("No inference during migration"); };
const cloud = Cloud.open(() => {}, () => {}, async () => null);
const user = Billing.here(cloud, v.account);
const dest = join(home, "users", user.id);
const old = { dir: chat, fds: new Map<string,number>() };
const count = Memory.countIndexed(old);
const saved = Memory.saved(chat);
if (!saved || saved.work?.length || saved.goal || fs.existsSync(join(chat, "import.json"))) throw Error("Quiesce the source first");
const original = Array.from({ length: count }, (_, i) => Memory.read(old, "main", i));
if (original.at(-1)?.more || original.some((r,i) => r?.i !== i)) throw Error("Incomplete source chat.");
const mem = Memory.load(dest, refuse, (id,ans) => Cloud.act_put({cloud, user:user.id},id,ans));
const rows = notes.map((n,i) => ({...Memory.root(i, {...n,kind:"note"}), source:"optmem", sourceId:i}));
const records = [...rows, ...original.map((r,i) => ({...r, i:i+notes.length, previousMessageId:i}))];
Memory.log(mem, "main", records);
const nodes: { l:number; i:number; text:string; size:number }[] = [];
function node(l:number,i:number,text:string) {
  if (!text || Memory.bytes(text)>512) throw Error("Invalid summary at " + l + "/" + i);
  nodes.push({l,i,text,size:Memory.bytes(text)});
}
for (const [i,n] of notes.entries()) node(0,i,"note: ["+n.date.slice(0,10)+"] "+n.text);
for (let l=1; 2**l<=notes.length;l++) {
  const n=2**l;
  const path=join(source,"TREE",String(n));
  if (!fs.existsSync(path)) continue;
  const data=fs.readFileSync(path);
  if (data.length%288 || data.length/288>Math.floor(notes.length/n)) throw Error("Invalid summary file " + n);
  for(let i=0;i<data.length/288;i++) {
    const text=new TextDecoder("utf-8",{fatal:true}).decode(data.subarray(i*288,(i+1)*288)).trimEnd();
    if (text) node(l,i,text);
  }
}
const importedSummaries=nodes.length-notes.length;
for (let i=0;i<count;i++) {
  const summary=Memory.read(old,"tree",Memory.slot(0,i));
  if (summary) node(0,i+notes.length,summary.text);
}
Memory.log(mem,"tree",nodes);
for(const name of ["docs"]) if(fs.existsSync(join(chat,name))) fs.cpSync(join(chat,name), join(dest,name), {recursive:true,errorOnExist:true,force:false});
for(const fd of old.fds.values()) fs.closeSync(fd);
Memory.stop(mem);
await Disk.synced();
const check=Memory.load(dest,refuse);
check.pick=saved.pick;
Memory.save(check);
await Disk.synced();
if(check.count!==records.length) throw Error("Count mismatch");
for (const [i, r] of records.entries()) {
  const item=Memory.message(check,i);
  if (JSON.stringify(item)!==JSON.stringify(r)) throw Error("Message mismatch " + i);
}
for(const n of nodes) if(Memory.node(check,n)!==n.text) throw Error("Summary mismatch " + n.i);
Memory.stop(check);
cloud.db.close();
const result={notes:notes.length, importedSummaries, previousMessages:count, previousOffset:notes.length, total:records.length,
  sourceSha256:new Bun.CryptoHasher("sha256").update(log).digest("hex"), verified:true};
fs.writeFileSync(join(home,"migration.json"),JSON.stringify(result,null,2)+"\n",{flag:"wx",mode:0o600});
console.log(JSON.stringify(result));
// Disk's Linux sync helper keeps stdin open for the long-lived server.
process.exit(0);
