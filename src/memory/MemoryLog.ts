// The read-only log format, shared by the host and memory connector.
// Loading this module must never open a chat, read model config or start jobs.
import * as fs from "node:fs";
import { redact } from "../shared/Privacy.ts";

type Part = { l: number; i: number };
export type Stream = "main" | "tree";
export type LogReader = { dir: string; fds: Map<string, number> };

export const SLOT  = 16;
export const DAY   = 864e5;

// the files a chat keeps open to read: its two indexes and the day files
// read lately (mostly its last days), so a chat however old holds a few
const FDS   = 8;

export namespace Log {
  export function slot(l: number, i: number): number {
    return (2 * i + 1) * 2 ** l - 1;
  }

  // the record at a slot of a log; null: none
  export function read(mem: LogReader, stream: Stream, slot: number): any {
    const rec = Log.pread(Log.fd(mem, mem.dir + "/" + stream + ".index"), slot * SLOT, SLOT);
    const day = rec.length < SLOT ? 0 : rec.readUInt32LE(8);
    if (day === 0) {
      return null;
    }
    const line = Log.pread(Log.fd(mem, Log.path(mem, stream, day)), rec.readDoubleLE(0), rec.readUInt32LE(12));
    const row = JSON.parse(line.toString("utf8"));
    if (typeof row.text === "string") row.text = redact(row.text);
    if (typeof row.line === "string") row.line = redact(row.line);
    return row;
  }

  // Unlike load(), this count does not rebuild or repair any files.
  export function countIndexed(mem: LogReader): number {
    return Math.floor(fs.fstatSync(Log.fd(mem, mem.dir + "/main.index")).size / SLOT);
  }

  // a file of the chat to read, kept open (the FDS read last) while the
  // chat is in memory
  export function fd(mem: LogReader, file: string): number {
    const fd = mem.fds.get(file) ?? fs.openSync(file, "r");
    mem.fds.delete(file);
    mem.fds.set(file, fd);
    for (const [old, gone] of mem.fds) {
      if (mem.fds.size <= FDS) {
        break;
      }
      fs.closeSync(gone);
      mem.fds.delete(old);
    }
    return fd;
  }

  // up to n bytes of an open file, from byte `at`
  export function pread(fd: number, at: number, n: number): Buffer {
    const buf = Buffer.alloc(n);
    return buf.subarray(0, fs.readSync(fd, buf, 0, n, at));
  }

  export function path(mem: LogReader, stream: Stream, day: number): string {
    return mem.dir + "/" + stream + "/" + new Date(day * DAY).toISOString().slice(0, 10) + ".jsonl";
  }

  // the tree's roots: a node per power of two in the count, largest first
  export function roots(count: number): Part[] {
    const out: Part[] = [];
    for (let l = 30, id = 0; l >= 0; l--) {
      if (id + 2 ** l <= count) {
        out.push({ l, i: id / 2 ** l });
        id += 2 ** l;
      }
    }
    return out;
  }

  export function halves(part: Part): Part[] {
    return part.l === 0 ? [] : [{ l: part.l - 1, i: 2 * part.i }, { l: part.l - 1, i: 2 * part.i + 1 }];
  }

  export function span(part: Part): [number, number] {
    const a = part.i * 2 ** part.l;
    return [a, a + 2 ** part.l - 1];
  }
}
