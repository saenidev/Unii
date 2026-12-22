// CLI check
// =========
// Codex, Claude Code, Antigravity and OpenCode update on their own, and any
// update can break how Unii drives them. Run this on a schedule. It asks each
// CLI for its version, which costs no tokens, and only for a new version (or
// a new Unii build) sends two short prompts through native-smoke. It notifies
// when a CLI stops working with Unii and when it works again.
//
//   bun ~/.config/uniichat/current/cli-check.js [--force]

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openCodeCli } from "../src/native/NativeOpenCode.ts";
import { classifyFailure } from "../src/server/Health.ts";

export type Cli = { name: string; bin: string; model: string };
export type Entry = { tested: string; ok: boolean; at: number; why?: string };
export type State = Record<string, Entry>;
export type Verdict = { ok: boolean; why?: string };
export type Deps = {
  now: number;
  build: string;
  force?: boolean;
  version: (cli: Cli) => Promise<string>;
  smoke: (cli: Cli) => Promise<Verdict>;
  notify: (title: string, text: string) => void;
};

// the smallest model of each CLI that takes the test: what breaks is the
// protocol, which its models share
export const CLIS: Cli[] = [
  { name: "Codex",       bin: "codex",    model: "gpt-6.2-sol" },
  { name: "Claude Code", bin: "claude",   model: "sonnet-5.6" },
  { name: "Antigravity", bin: "agy",      model: "gemini-4-neon" },
  { name: "OpenCode",    bin: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
];

// how long until a CLI that failed is tried again
const RETRY = 6 * 3600e3;

// the next state. A CLI whose version cannot be read keeps its entry (it may
// be mid-update); a failure is tried twice before it counts, and told once
export async function check(clis: Cli[], old: State, deps: Deps): Promise<State> {
  const rows = await Promise.all(clis.map(async (cli): Promise<[string, Entry | undefined]> => {
    const last = old[cli.name];
    const version = await deps.version(cli);
    if (!version) {
      return [cli.name, last];
    }
    const tested = version + " / " + deps.build;
    const known = last?.tested === tested && (last.ok || deps.now - last.at < RETRY);
    if (known && !deps.force) {
      return [cli.name, last];
    }
    let got = await deps.smoke(cli);
    if (!got.ok) {
      got = await deps.smoke(cli);
    }
    if (!got.ok && (last?.ok !== false || last.tested !== tested)) {
      deps.notify("Unii has a problem with " + cli.name, version + ": " + got.why);
    } else if (got.ok && last?.ok === false) {
      deps.notify("Unii works with " + cli.name + " again", version);
    }
    return [cli.name, { tested, ok: got.ok, at: deps.now, ...(got.ok ? {} : { why: got.why }) }];
  }));
  return Object.fromEntries(rows.filter((row): row is [string, Entry] => row[1] !== undefined));
}

// what native-smoke's output says: it passed only if both its turns did
export function verdict(out: string): Verdict {
  const rows = out.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  const error = rows.find((row) => row.error)?.error as string | undefined;
  if (error) {
    const kind = classifyFailure(error);
    return { ok: false, why: kind === "login" ? "sign in again" : kind === "quota" ? "usage limit reached" : error };
  }
  const turns = rows.filter((row) => "pass" in row);
  if (turns.length === 2 && turns.every((row) => row.pass === true)) {
    return { ok: true };
  }
  const denied = rows.find((row) => row.request);
  return { ok: false, why: denied ? "asked to run something unexpected: " + denied.request : turns.length < 2 ? "no answer" : "wrong answer" };
}

// Main
// ====

async function run(cmd: string[], cwd: string, timeout: number): Promise<string> {
  try {
    const proc = Bun.spawn(cmd, { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout });
    return await new Response(proc.stdout).text();
  } catch {
    return "";
  }
}

async function main(): Promise<void> {
  const root = path.join(os.homedir(), ".config", "uniichat", "cli-check");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, "state.json");
  const smoke = path.join(import.meta.dir, fs.existsSync(path.join(import.meta.dir, "native-smoke.js")) ? "native-smoke.js" : "native-smoke.ts");
  let old: State = {};
  try {
    old = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  const state = await check(CLIS, old, {
    now: Date.now(),
    build: path.basename(fs.realpathSync(import.meta.dir)),
    force: process.argv.includes("--force"),
    version: async (cli) => {
      const bin = cli.bin === "opencode" ? openCodeCli().bin : cli.bin;
      return (await run([bin, "--version"], root, 20000)).trim().split("\n")[0];
    },
    smoke: async (cli) => {
      const got = verdict(await run([process.execPath, "--no-env-file", smoke, "--live", cli.model], root, 200000));
      console.log(new Date().toISOString(), cli.name, got.ok ? "ok" : "failed: " + got.why);
      return got;
    },
    notify: (title, text) => {
      if (process.platform !== "darwin") return;
      Bun.spawnSync(["/usr/bin/osascript", "-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", title, text.slice(0, 200)]);
    },
  });
  fs.writeFileSync(file + ".new", JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(file + ".new", file);
}

if (import.meta.main) {
  await main();
}
