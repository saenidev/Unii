import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientTools } from "./ClientTools.ts";
import { Changes, mcpRow, toolRow } from "./ToolRows.ts";

const root = mkdtempSync(join(tmpdir(), "unii-rows-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("one kind of work has one name and input, whichever CLI reports it", () => {
  for (const text of ['Bash {"command":"ls -la","timeout":5}', 'Shell {"command":"ls -la"}',
    'run_command {"BypassSandbox":true,"CommandLine":"ls -la","WaitMsBeforeAsync":5}', "/bin/zsh -lc 'ls -la'"])
    expect(toolRow(text)).toMatchObject({ title: "ls -la", kind: "execute", rawInput: { command: "ls -la" } });
  expect(toolRow("/bin/zsh -lc 'echo '\\''a'\\'''").rawInput.command).toBe("echo 'a'");
  for (const text of ['Read {"file_path":"/a.ts"}', 'read_file {"Path":"/a.ts","StartLine":1}', 'Read {"path":"/a.ts"}'])
    expect(toolRow(text)).toMatchObject({ title: "Read /a.ts", kind: "read", rawInput: { file_path: "/a.ts" } });
  for (const text of ['WebSearch {"query":"bun"}', 'search_web {"query":"bun"}', "web_search bun"])
    expect(toolRow(text)).toMatchObject({ title: "WebSearch", kind: "search", rawInput: { query: "bun" } });
  expect(toolRow('WebFetch {"url":"https://a.test","prompt":"x"}')).toMatchObject({ kind: "fetch", rawInput: { url: "https://a.test" } });
  expect(toolRow('apply_patch [{"path":"a.ts"},{"path":"b.ts"}]').locations).toEqual([{ path: "a.ts" }, { path: "b.ts" }]);
  expect(toolRow('apply_patch [{"path":"a.ts","kind":{"type":"add"}}]').title).toBe("Write a.ts");
  expect(toolRow(`/bin/zsh -lc "echo 'a' \\"\\$HOME\\""`).rawInput.command).toBe(`echo 'a' "$HOME"`);
  expect(toolRow('notes.search {"q":"x"}')).toEqual(mcpRow("notes", "search", { q: "x" }));
  expect(toolRow('code_execution {"code":"1"}')).toEqual({ title: "code_execution", kind: "other", rawInput: { code: "1" } });
});

test("an input cut short still shows its command or file", () => {
  expect(toolRow('Bash {"command":"echo \\"hi\\"; cat big').rawInput.command).toBe('echo "hi"; cat big');
  expect(toolRow('Write {"file_path":"/a.ts","content":"long').rawInput.file_path).toBe("/a.ts");
});

test("an MCP row names its server and tool",() => {
  expect(mcpRow("agenda", "get_sleep", { days: 2 })).toMatchObject({ _meta: { is_mcp_tool_call: true },
    rawInput: { server: "agenda", tool: "get_sleep", arguments: { days: 2 } } });
});

test("overlapping edits of one file each show only their own change", () => {
  const file = join(root, "a.ts"), row = { kind: "edit", locations: [{ path: "a.ts" }] };
  const changes = new Changes(root);
  changes.before(row);
  changes.before(row);
  writeFileSync(file, "one\n");
  expect(changes.after(row)).toEqual([{ type: "diff", path: "a.ts", newText: "one\n" }]);
  writeFileSync(file, "two\n");
  expect(changes.after(row)).toEqual([{ type: "diff", path: "a.ts", oldText: "one\n", newText: "two\n" }]);
  // Another tool may write between edits. That is not the next edit's change.
  writeFileSync(file, "three\n");
  changes.before(row);
  expect(changes.after(row)).toEqual([]);
});

test("a native turn shows no startup row, and a failed command as failed", async () => {
  const sent: any[] = [];
  const client = new ClientTools("abc", root, [], m => sent.push(m));
  client.begin(1);
  const turn = client.nativeTurn(new AbortController().signal);
  const access = turn.permit("Run native claude", {}, "access");
  const request = sent.at(-1);
  expect(request).toMatchObject({ method: "session/request_permission", params: { toolCall: { kind: "execute" } } });
  client.reply({ id: request.id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
  expect(await access).toBe(true);
  expect(sent).toHaveLength(1);
  turn.display({ $: "Entry", kind: "tool", of: "a", text: 'Bash {"command":"false"}' });
  turn.display({ $: "Entry", kind: "echo", of: "a", text: "Exit code 1", fail: true });
  expect(sent.slice(1).map(m => m.params.update.status)).toEqual(["in_progress", "failed"]);
  await client.close();
});
