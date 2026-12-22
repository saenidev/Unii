// Install a complete build at a stable path without editing T3's settings.
// The current symlink switches atomically. Older builds remain for rollback.
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";

process.umask(0o077);
const root = process.env.UNII_INSTALL_DIR ?? path.join(os.homedir(), ".config", "uniichat");
const bins = ["uniichat-t3", "unii", "uniichat-memory"];
const memoryOnly = process.argv.includes("--memory-only");
const retained = (name: string) => memoryOnly && name !== "uniichat-memory";
const source = (name: string) => retained(name) ? path.join(root, "current", name) : path.join(import.meta.dir, "..", "dist", name);
const digest = createHash("sha256");
for (const name of bins) {
  for await (const data of fs.createReadStream(source(name))) digest.update(data);
}
const version = digest.digest("hex").slice(0, 16);
const dest = path.join(root, "releases", version);
fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
for (const name of bins) {
  const target = path.join(dest, name);
  if (fs.existsSync(target)) continue;
  if (retained(name)) {
    // Reuse the existing immutable ACP and terminal binaries unchanged.
    fs.linkSync(source(name), target);
    continue;
  }
  fs.copyFileSync(source(name), target + ".new", fs.constants.COPYFILE_EXCL);
  fs.chmodSync(target + ".new", 0o700);
  fs.renameSync(target + ".new", target);
}

// The CLI check runs this build's own code (scripts/cli-check.ts).
for (const name of memoryOnly ? [] : ["cli-check.js", "native-smoke.js"]) {
  const built = path.join(import.meta.dir, "..", "dist", name);
  if (fs.existsSync(built)) fs.copyFileSync(built, path.join(dest, name));
}

const current = path.join(root, "current");
if (fs.lstatSync(current, { throwIfNoEntry: false }) && !fs.lstatSync(current).isSymbolicLink()) {
  throw Error("Expected a symlink for " + current);
}
const launcher = '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\n';
const wrappers: Record<string, string> = {
  "uniichat-acp": launcher + 'if [ "${1-}" != --local-relay ] && [ -s remote ]; then exec ./current/uniichat-t3 --remote "$(cat remote)"; fi\nexec ./current/uniichat-t3 --acp "$@"\n',
  "control": launcher + `if [ -s remote ]; then
  host=$(cat remote)
  case "$host" in ""|-*|*[!A-Za-z0-9.-]*) exit 2 ;; esac
  case "$1" in
    status|start|stop) exec ssh -T -o BatchMode=yes "$host" "systemctl --user $1 uniichat.service" ;;
    login) exec ssh -T -o BatchMode=yes "$host" 'set -a; . ~/.config/uniichat/host.env; UNII_MANAGED_HOST=1 ~/.local/bin/uniichat-t3 --login' ;;
    *) exit 2 ;;
  esac
fi
case "$1" in
  start|login|stop|status) exec ./current/uniichat-t3 "--$1" ;;
  *) echo "Usage: control start|login|stop|status" >&2; exit 2 ;;
esac
`,
};
for (const [name, content] of Object.entries(memoryOnly ? {} : wrappers)) {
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
if (memoryOnly) console.log("Memory connector", path.join(current, "uniichat-memory"));
else console.log("Local ACP command", path.join(root, "uniichat-acp"));
