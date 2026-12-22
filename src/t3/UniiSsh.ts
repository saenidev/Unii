// A private OpenSSH multiplex socket reuses authentication between local Unii
// processes. Each ACP launcher still has its own session, tools and approvals.
import { accountSocket } from "../memory/Note.ts";
import * as fs from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export function uniiSsh(host: string, home = homedir()) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host)) throw Error("Use an SSH host alias.");
  const dir = join(home, ".config", "uniichat", "mux");
  const key = Bun.hash(host).toString(16).slice(0, 8);
  // %C distinguishes remote users, hosts, ports and jumps. OpenSSH creates
  // a random temporary suffix when binding the master. Leave room for it.
  const path = join(dir, key + "-%C");
  const options = ["-T", "-C", "-o", "BatchMode=yes", "-o", "ForwardAgent=no",
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"];
  if (Buffer.byteLength(path) + 38 + 17 > 103 || path.includes(" ") || home.includes("%"))
    return { options, control: null, opening: null };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077))
    throw Error("The Unii SSH directory must be private and owned by you.");
  const control = "ControlPath=" + path;
  return { options: [...options, "-o", "ControlMaster=auto", "-o", control, "-o", "ControlPersist=180"], control,
    opening: { dir, key } };
}

// Simultaneously restoring several T3 threads should authenticate once.
// Only wait for another launcher's initial connection. Never serialize
// established channels, prompts or tools. A failed starter can't hold a lock.
export async function shareStartup(opening: { dir: string; key: string } | null) {
  if (!opening) return;
  const { dir, key } = opening;
  const file = join(dir, key + ".starting");
  const ready = () => fs.readdirSync(dir).some(f => f.startsWith(key + "-") && f.length === key.length + 41);
  const deadline = performance.now() + 4500;
  while (!ready() && performance.now() < deadline) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
      return () => {
        try { if (fs.readFileSync(file, "utf8") === String(process.pid)) fs.unlinkSync(file); }
        catch { /* Another launcher may already have cleared an expired marker. */ }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (st?.isFile() && Date.now() - st.mtimeMs > 5000) {
        try { fs.unlinkSync(file); } catch { /* Already released. */ }
      }
      await Bun.sleep(40);
    }
  }
}

// An existing OpenSSH master can carry the ACP socket itself. Bind this
// optional path to the configured host and the launcher's default account.
export function remoteSocket(host: string, setting: string) {
  const [alias, home, ...extra] = setting.trim().split(/\s+/);
  if (alias !== host || extra.length || !home || !/^\/[A-Za-z0-9_./-]+$/.test(home) ||
      home.split("/").includes("..")) return;
  return accountSocket(join(home, ".unii"), "local@unii.invalid");
}
