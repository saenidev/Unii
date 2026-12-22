// How a tool call looks in T3 Code: the names, inputs and file changes of
// its own Claude Code rows, whichever CLI or Unii tool did the work. Display
// only. Memory keeps the text each provider reported.
import * as fs from "node:fs";
import { resolve } from "node:path";
import { redact } from "../shared/Privacy.ts";

type Kind = "execute" | "read" | "edit" | "search" | "fetch" | "other";
type Located = { kind?: string; locations?: { path: string }[] };
export type Row = { title: string; kind: Kind; rawInput: Record<string, unknown>; locations?: { path: string }[]; _meta?: object };

const known: [name: string, kind: Kind, aliases: string[]][] = [
  ["Bash", "execute", ["bash", "shell", "run_command"]],
  ["Read", "read", ["read", "read_file", "view_file", "view_image"]],
  ["Edit", "edit", ["edit", "edit_file", "apply_patch", "replace_file_content", "multi_replace_file_content"]],
  ["Write", "edit", ["write", "write_file", "write_to_file", "create_file"]],
  ["NotebookEdit", "edit", ["notebookedit"]],
  ["Grep", "search", ["grep", "grep_search"]],
  ["Glob", "search", ["glob", "find_by_name", "list_dir", "list_directory"]],
  ["WebSearch", "search", ["websearch", "web_search", "search_web"]],
  ["WebFetch", "fetch", ["webfetch", "read_url_content"]],
];
const names = new Map(known.flatMap(([name, kind, aliases]) => aliases.map(a => [a, { name, kind }] as const)));

const PATHS = ["file_path", "filePath", "path", "Path", "AbsolutePath", "TargetFile", "notebook_path", "DirectoryPath", "SearchPath"];
const COMMANDS = ["command", "CommandLine"];
const QUERIES = ["query", "Query", "pattern", "Pattern"];
const URLS = ["url", "Url"];

function parse(json: string): any {
  try { return JSON.parse(json); }
  catch { return undefined; }
}

// A long input is cut before it gets here, so it may not parse.
function field(input: any, json: string, keys: string[]): string | undefined {
  if (input) return keys.map(k => input[k]).find(v => typeof v === "string" && v);
  const found = json.match(new RegExp('"(?:' + keys.join("|") + ')":"((?:[^"\\\\]|\\\\.)*)'));
  return found ? parse('"' + found[1] + '"') ?? found[1] : undefined;
}

function command(text: string, description?: unknown): Row {
  return { title: text.split("\n")[0].slice(0, 200), kind: "execute",
    rawInput: { command: text, ...(typeof description === "string" ? { description } : {}) } };
}

// Codex wraps each command as /bin/zsh -lc '...', in either kind of quotes.
export function unwrapped(text: string): string | undefined {
  const shell = text.match(/^\/\S*sh -l?c ([\s\S]+)$/)?.[1];
  return shell?.replace(/'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])/g, (_, single, double, bare) =>
    single ?? bare ?? double.replace(/\\([\\"$`])/g, "$1"));
}

// "Name {input}" as providers report a call. Codex reports a bare command.
export function toolRow(text: string): Row {
  const shell = unwrapped(text);
  if (shell !== undefined) return command(shell);
  const [head] = text.split(/\s/, 1);
  const json = text.slice(head.length + 1);
  const tool = names.get(head.toLowerCase());
  const parsed = parse(json);
  const input = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  // A plugin's MCP tool, which Codex reports as server.tool.
  const mcp = !tool && json.startsWith("{") && head.match(/^([\w-]+)\.([\w-]+)$/);
  if (mcp) return mcpRow(mcp[1], mcp[2], input);
  if (!tool) return { title: (input ? head : text.split("\n")[0]).slice(0, 200), kind: "other", rawInput: input ?? {} };
  const { name, kind } = tool;
  if (kind === "execute") return command(field(input, json, COMMANDS) ?? json, input?.description ?? input?.toolSummary);
  // The variant is how T3 tells a web search from a file search.
  if (name === "WebSearch")
    return { title: name, kind, rawInput: { variant: "websearch", query: field(input, json, QUERIES) ?? json } };
  if (kind === "fetch") return { title: name, kind, rawInput: { url: field(input, json, URLS) ?? "" } };
  const paths: string[] = (Array.isArray(parsed) ? parsed.map(c => c?.path) : [field(input, json, PATHS)])
    .filter(p => typeof p === "string");
  if (kind === "search") return { title: name, kind, rawInput: { pattern: field(input, json, QUERIES), path: paths[0] } };
  // Codex creates files with the tool it edits them with. The diff carries an
  // edit's text.
  const added = Array.isArray(parsed) && parsed.length > 0 && parsed.every(c => c?.kind?.type === "add");
  return { title: [added ? "Write" : name, ...paths].join(" ").slice(0, 200), kind, locations: paths.map(path => ({ path })),
    rawInput: { ...(kind === "edit" ? {} : input), file_path: paths[0] } };
}

// T3 names an MCP row from its server and tool, as it does for Claude Code.
export function mcpRow(server: string, tool: string, input: unknown): Row {
  return { title: server + " · " + tool, kind: "other", rawInput: { server, tool, arguments: input ?? {} },
    _meta: { is_mcp_tool_call: true } };
}

// Files as they were before an edit and after it, for T3's diff. Calls that
// overlap on one file each show only what changed since the last.
const MAX = 200_000;
type Text = string | null | undefined; // null: no file; undefined: none to show
function read(file: string): Text {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX) return;
    const text = fs.readFileSync(file, "utf8");
    return text.includes("\0") ? undefined : text;
  } catch (e) { return (e as { code?: string }).code === "ENOENT" ? null : undefined; }
}

export type Diff = { path: string; oldText?: string; newText: string };

// The diffs in a provider's own result. Antigravity can report a file only
// once it is written, too late to read what was there before.
export function reported(content: unknown): Diff[] {
  return (Array.isArray(content) ? content : []).flatMap(part => {
    const { type, path, oldText, newText } = part ?? {};
    return type === "diff" && typeof path === "string" && typeof newText === "string" && newText.length + (oldText?.length ?? 0) <= 2 * MAX
      ? [{ path, ...(typeof oldText === "string" ? { oldText } : {}), newText }] : [];
  });
}

export class Changes {
  private files = new Map<string, { open: number; text: Text }>();
  constructor(private cwd: string) {}

  private paths(row: Located) {
    return row.kind === "edit" ? (row.locations ?? []).map(({ path }) => ({ path, file: resolve(this.cwd, path) })) : [];
  }

  before(row: Located) {
    for (const { file } of this.paths(row)) {
      const seen = this.files.get(file);
      if (seen?.open) seen.open++;
      else this.files.set(file, { open: 1, text: read(file) });
    }
  }

  after(row: Located, given: Diff[] = []) {
    const seen = this.changed(row);
    return given.length ? given.map(({ path, oldText, newText }) => ({ type: "diff", path,
      ...(oldText === undefined ? {} : { oldText: redact(oldText) }), newText: redact(newText) })) : seen;
  }

  private changed(row: Located) {
    return this.paths(row).flatMap(({ path, file }) => {
      const seen = this.files.get(file);
      if (!seen) return [];
      const old = seen.text, now = read(file);
      seen.open--;
      seen.text = now;
      if (old === undefined || now === undefined || old === now) return [];
      return [{ type: "diff", path, ...(old === null ? {} : { oldText: redact(old) }), newText: redact(now ?? "") }];
    });
  }
}
