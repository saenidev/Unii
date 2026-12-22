// Disk
// ====
// Durability by group commit. What the server writes under config.DIR
// goes at once to the OS's cache, so no chat waits on the disk; flushes
// run one at a time, each making durable every write before it began: on
// Linux one syncfs of the disk, as cheap for one file as for thousands,
// by a shell kept for it (Bun has no syncfs); elsewhere an fsync per
// file. A process crash loses nothing; a machine's, about the last
// flush. An act is answered, and a charge sent, only once flushed.

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import type { FileSink } from "bun";
import * as config from "./Config.ts";

// Types
// =====

// the shell that flushes: what it reads, what it answered not yet read
type Shell = { stdin: FileSink; out: ReadableStreamDefaultReader<Uint8Array>; got: string };

// Globals
// =======

// A write joins the next batch. A sync waits for the exact batch covering
// its files, even if another flush is in progress. Failed files stay dirty.
const DIRTY = new Set<string>();
let RUN: Promise<void> | null = null;
let QUEUED = false;
let failedAt: number | undefined;
let SHELL: Shell | null = null;

// Disk
// ====

export namespace Disk {

  // a db the processes share, each waiting its turn to write (the wait
  // set first: the switch to WAL locks too)
  export function db(file: string): Database {
    const db = new Database(file, { create: true });
    db.exec("pragma busy_timeout = 10000; pragma journal_mode = wal; pragma synchronous = normal;");
    return db;
  }

  // a file written: flushed soon; answers once it is
  export function wrote(file: string): Promise<void> {
    DIRTY.add(file);
    return Disk.synced();
  }

  export function health() {
    return { failedAt, dirty: DIRTY.size, syncing: !!RUN };
  }

  export function synced(): Promise<void> {
    if (!DIRTY.size || QUEUED) return RUN ?? Promise.resolve();
    QUEUED = true;
    const previous = RUN ?? Promise.resolve();
    const batch = previous.then(async () => {
      QUEUED = false;
      const files = [...DIRTY];
      DIRTY.clear();
      try {
        await Disk.flush(files);
        failedAt = undefined;
      } catch {
        for (const file of files) DIRTY.add(file);
        if (!failedAt) console.error("disk: a flush failed, durability unconfirmed");
        failedAt = Date.now();
        throw Error("Storage sync failed. The write may have occurred. Retry with the same request.");
      }
    }, error => { QUEUED = false; throw error; });
    RUN = batch;
    // Internal write notifications can be fire-and-forget. Observe their
    // rejection without swallowing it for the callers awaiting this batch.
    const clear = () => { if (RUN === batch) RUN = null; };
    void batch.then(clear, clear);
    return batch;
  }

  export async function flush(files: string[]): Promise<void> {
    if (process.platform !== "linux") {
      await Promise.all(files.map(Disk.fsync));
      return;
    }
    const shell = (SHELL ??= Disk.shell());
    try {
      shell.stdin.write("\n");
      await shell.stdin.flush();
    } catch (error) {
      SHELL = null;
      throw error;
    }
    while (!shell.got.includes("\n")) {
      const got = await shell.out.read();
      // the shell ended (a stop's signal): each file by itself
      if (got.done) {
        SHELL = null;
        await Promise.all(files.map(Disk.fsync));
        return;
      }
      shell.got += new TextDecoder().decode(got.value);
    }
    const code = shell.got.slice(0, shell.got.indexOf("\n"));
    shell.got = shell.got.slice(code.length + 1);
    if (code !== "0") {
      throw new Error("sync -f " + config.DIR + " exited " + code);
    }
  }

  export function shell(): Shell {
    const run = 'while read _; do sync -f "$0"; echo $?; done';
    const proc = Bun.spawn(["sh", "-c", run, config.DIR], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    return { stdin: proc.stdin, out: proc.stdout.getReader(), got: "" };
  }

  // a file gone since needs none
  export async function fsync(file: string): Promise<void> {
    const handle = await fs.promises.open(file, "r").catch((err) => {
      if (err.code !== "ENOENT") {
        throw err;
      }
      return null;
    });
    try {
      await handle?.sync();
    } finally {
      await handle?.close();
    }
  }

}
