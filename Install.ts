// Install a complete build at a stable path without editing T3's settings.
// The current symlink switches atomically. Older builds remain for rollback.
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";

process.umask(0o077);
const root = process.env.UNII_INSTALL_DIR ?? path.join(os.homedir(), ".config", "uniichat");
const bins = ["uniichat-t3", "unii"];
const digest = createHash("sha256");
for (const name of bins) {
  for await (const data of fs.createReadStream(path.join(import.meta.dir, "dist", name))) digest.update(data);
}
const version = digest.digest("hex").slice(0, 16);
const dest = path.join(root, "releases", version);
fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
for (const name of bins) {
  const target = path.join(dest, name);
  if (fs.existsSync(target)) continue;
  fs.copyFileSync(path.join(import.meta.dir, "dist", name), target + ".new", fs.constants.COPYFILE_EXCL);
  fs.chmodSync(target + ".new", 0o700);
  fs.renameSync(target + ".new", target);
}

const current = path.join(root, "current");
if (fs.lstatSync(current, { throwIfNoEntry: false }) && !fs.lstatSync(current).isSymbolicLink()) {
  throw Error("Expected a symlink for " + current);
}
const launcher = '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\n';
const wrappers: Record<string, string> = {
  "uniichat-acp": launcher + 'exec ./current/uniichat-t3 --acp "$@"\n',
  "control": launcher + 'case "$1" in\n  start|login|stop|status) exec ./current/uniichat-t3 "--$1" ;;\n  *) echo "Usage: control start|login|stop|status" >&2; exit 2 ;;\nesac\n',
};
for (const [name, content] of Object.entries(wrappers)) {
  const file = path.join(root, name);
  if (fs.existsSync(file)) {
    if (fs.readFileSync(file, "utf8") === content) continue;
    fs.copyFileSync(file, file + ".before-" + Date.now(), fs.constants.COPYFILE_EXCL);
  }
  fs.writeFileSync(file + ".new", content, { mode: 0o700, flag: "wx" });
  fs.renameSync(file + ".new", file);
}
const link = current + "." + process.pid;
fs.symlinkSync(path.relative(root, dest), link);
fs.renameSync(link, current);
console.log("Installed", version, "at", current);
console.log("Local ACP command", path.join(root, "uniichat-acp"));
