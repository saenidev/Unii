// Checkpoints contain identifiers and a pointer to the original assignment.
// They never copy tool inputs or credentials. A lost acknowledgement for an
// action is not permission to repeat it.
import * as fs from "node:fs";
import { join, dirname } from "node:path";
import { Disk } from "../shared/Disk.ts";

export type Checkpoint = {
  name: string; session?: string; project?: string; anchor?: number;
  inputs?: number[]; lastResult?: number; lastReply?: number;
  state: "running" | "interrupted" | "failed"; updated: number;
};

export function replacePrivate(file: string, data: unknown) {
  const temp = file + "." + crypto.randomUUID() + ".new";
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
  const directory = fs.openSync(dirname(file), "r");
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  Disk.wrote(file);
}

export function checkpoints(dir: string): Checkpoint[] {
  try {
    const rows = JSON.parse(fs.readFileSync(join(dir, "recovery.json"),"utf8"));
    if (!Array.isArray(rows)) throw Error("Invalid worker recovery file");
    return rows;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

export function checkpoint(dir: string, name: string, session: string | undefined,
  state: Checkpoint["state"] | "complete", anchor?: number, project?: string,
  progress: Pick<Checkpoint,"inputs"|"lastResult"|"lastReply"> = {}) {
  // A new prompt can complete while an older assignment still needs review.
  const scoped = name === "turn" && session !== undefined && anchor !== undefined;
  const rows = checkpoints(dir).filter(x => x.name !== name || x.session !== session ||
    (scoped && (x.anchor !== anchor || x.project !== project)));
  if (state !== "complete") rows.push({name,session,state,anchor,project,...progress,updated:Date.now()});
  replacePrivate(join(dir, "recovery.json"), rows);
}

export const resumeTask = "Recover the unfinished assignment from this session. Check the last recorded result and current state before continuing. A side effect might already have happened. Never repeat an uncertain action. Ask about anything you cannot verify.";
