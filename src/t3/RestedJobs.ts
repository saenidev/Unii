// Followed commands that outlive their turn. The turn ends, so T3 shows the
// thread as done, and the result starts a new one. The file lets a result
// survive a lost connection or a host restart until a turn has read it.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import * as config from "../shared/Config.ts";
import { replacePrivate } from "../server/Recovery.ts";
import type { Out } from "../models/Agent.ts";

type Row = { label: string; out?: Out };
const LOST = "Stopped before it finished, because the connection to T3 Code closed. Part of it may already have run. Check before running it again.";

// The message T3 shows when a finished command starts a turn. It names the
// command only. Its output comes from the record, never from the message.
export const jobNotice = (token: string, { label, out }: Row) =>
  "Background command " + (out?.fail ? "failed" : "finished") + ": " + label.replace(/\s+/g, " ") + " (job " + token.slice(0, 8) + ")";
export const isJobNotice = (text: string) =>
  /^Background command (finished|failed): .{1,100} \(job [0-9a-f]{8}\)$/.test(text.trim());

export class RestedJobs {
  private rows = new Map<string, Row>();
  private file: string;

  constructor(account: string, session: string) {
    this.file = path.join(config.DIR, "t3-jobs", createHash("sha256").update(account + "\n" + session).digest("hex") + ".json");
    try { this.rows = new Map(JSON.parse(fs.readFileSync(this.file, "utf8"))); }
    catch { /* No commands outlived a turn here. */ }
    // Commands end with their connection, so an old record is not running.
    for (const row of this.rows.values()) row.out ??= { text: LOST, fail: true };
  }

  private save() {
    if (!this.rows.size) return fs.rmSync(this.file, { force: true });
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    replacePrivate(this.file, [...this.rows]);
  }

  has(token: string) { return this.rows.has(token); }
  get(token: string) { return this.rows.get(token); }
  finished() { return [...this.rows].filter(([, row]) => row.out) as [string, Required<Row>][]; }

  add(jobs: Iterable<[string, string]>) {
    let added = false;
    for (const [token, label] of jobs) if (!this.rows.has(token)) {
      this.rows.set(token, { label });
      added = true;
    }
    if (added) this.save();
  }

  finish(token: string, out: Out) {
    const row = this.rows.get(token);
    if (!row) return;
    row.out = { text: out.text, fail: out.fail };
    this.save();
  }

  remove(tokens: string[]) {
    if (tokens.filter(token => this.rows.delete(token)).length) this.save();
  }

  // Stop ends the running ones. A finished result still waits for a turn.
  stop() { this.remove([...this.rows].filter(([, row]) => !row.out).map(([token]) => token)); }
}
