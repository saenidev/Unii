// Spill
// =====
// A command's output, kept whole in a private file once it is too long to
// answer with (Clip.ts), so what was cut can be read or searched without
// running the command again. A file goes a week after its last write. A
// full disk or an unwritable folder only loses the file, never the answer.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CAP } from "../shared/Clip.ts";

// Constants
// =========

const DIR = path.join(os.homedir(), ".cache", "unii", "output");

// the most of one output kept, in characters
const MOST = 50e6;

const WEEK = 7 * 86400e3;
const NAME = /^[0-9a-f-]{36}\.log$/;

// Spill
// =====

// a text taken in pieces; end() answers where it is, "" if it was short
export function spill(dir = DIR, most = MOST): { add: (str: string) => void; end: () => string } {
  let held = "";
  let size = 0;
  let file = "";
  let fd: number | undefined;
  let lost = false;
  const add = (str: string) => {
    const room = most - size;
    size += str.length;
    if (lost || room <= 0) {
      return;
    }
    if (size <= CAP) {
      held += str;
      return;
    }
    try {
      if (fd === undefined) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        prune(dir);
        file = path.join(dir, crypto.randomUUID() + ".log");
        fd = fs.openSync(file, "wx", 0o600);
      }
      fs.writeFileSync(fd, held + str.slice(0, room));
      held = "";
    } catch {
      held = "";
      lost = true;
    }
  };
  const end = () => {
    if (fd === undefined) {
      return "";
    }
    fs.closeSync(fd);
    fd = undefined;
    const what = lost ? "part of the output" : size > most ? "the first " + most + " characters" : "all " + size + " characters";
    return "[" + what + " in " + file + "]";
  };
  return { add, end };
}

// drops the files no command wrote to for a week, and only files named here
function prune(dir: string): void {
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (NAME.test(name) && Date.now() - fs.statSync(file).mtimeMs > WEEK) {
      fs.rmSync(file, { force: true });
    }
  }
}
