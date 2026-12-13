// End-to-end verification using the exact executable and args supplied.
// Results include counts and pass/fail only, never memory contents.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { strict as assert } from "node:assert";
const [command,...args] = process.argv.slice(2);
if (!command) throw Error("Pass the registered MCP command and arguments");
const c = new Client({name:"memory-check",version:"1"});
const transport = new StdioClientTransport({command,args,stderr:"inherit"});
await c.connect(transport);
async function call(name:string, params:Record<string,unknown>={}) {
  const result = await c.callTool({name:"uniichat_"+name,arguments:params});
  if (result.isError) throw Error(name + " failed");
  return JSON.parse((result.content as {text:string}[])[0].text);
}
try {
  const tools = (await c.listTools()).tools.map(x=>x.name).sort();
  const first = await call("status");
  const wake = await call("wake");
  assert(first.messages===wake.count && wake.lines.reduce((n:number,row:any)=>n+row.n,0)===wake.count);
  if (wake.count) {
    const last = await call("zoom",{id:wake.count-1});
    assert(last.id===wake.count-1);
    const word = last.text.match(/[\p{L}\p{N}]+/u)?.[0];
    if (word) {
      for (const [method,key] of [["search","query"],["recall","pattern"],["brief","topic"],["find","words"]]) {
        const hit = await call(method,{[key]:word});
        assert(Array.isArray(hit.hits));
      }
    }
  }
  if (process.env.VERIFY_MIGRATION === "1") {
    for (let i=0;i<289;i++) {
      const original=await call("zoom",{id:i});
      assert(original.id===i && original.sourceId===i && original.source==="optmem" && original.kind==="note" && original.text.length);
    }
    console.log("All 289 migrated sources addressable by their original ID");
  }
  if (process.env.UNII_NEW_NOTE) {
    const memory=process.env.UNII_NEW_NOTE;
    const write=await call("note",{memory});
    const retry=await call("note",{memory});
    assert(write.saved && retry.duplicate);
    assert((await call("search",{query:memory.slice(0,64)})).hits.length>0);
  }
  const after=await call("status");
  assert(process.env.UNII_NEW_NOTE || first.messages===after.messages);
  console.log({tools,count:after.messages,writeEnabled:after.writable,pending:after.pendingRoots});
} finally { await c.close(); }
