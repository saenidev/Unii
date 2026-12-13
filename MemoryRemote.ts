// Mac stdio front end. One short-lived, user-private relay per build, SSH
// alias and permission level. No account data or answers are stored here.
import * as fs from "node:fs";
import * as net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export function relayPath(host: string, writable: boolean, home = homedir()) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host)) throw Error("Use an SSH host alias.");
  const dir = join(home, ".config", "uniichat", "mcp");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077))
    throw Error("The Unii relay directory must be private and owned by you.");
  const exe = fs.statSync(process.execPath);
  const id = Bun.hash(JSON.stringify([host, writable, exe.dev, exe.ino, exe.mtimeMs, Bun.main])).toString(16);
  const path = join(dir, id + ".sock");
  if (Buffer.byteLength(path) > 103) throw Error("The Unii relay path is too long.");
  return path;
}

async function connect(path: string): Promise<net.Socket | null> {
  const old = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!old) return null;
  if (!old.isSocket() || old.uid !== process.getuid?.()) throw Error("Unexpected Unii relay file.");
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(path);
    socket.once("connect", () => resolve(socket));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") return reject(error);
      // A killed relay can leave its socket behind. Never remove a new
      // listener which won a concurrent startup race.
      try {
        const current = fs.lstatSync(path, { throwIfNoEntry: false });
        if (current?.isSocket() && current.ino === old.ino && current.dev === old.dev) fs.unlinkSync(path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") return reject(e);
      }
      resolve(null);
    });
  });
}

export async function remoteMemory(host: string, writable: boolean, relay: boolean) {
  process.umask(0o077);
  const path = relayPath(host, writable);
  if (relay) {
    const { listen, sshBackend } = await import("./MemoryRelay.ts");
    return listen(path, sshBackend(host, writable), writable);
  }

  let socket = await connect(path);
  if (!socket) {
    const source = Bun.main.startsWith("/$bunfs/") ? [] : ["--no-env-file", Bun.main];
    const child = Bun.spawn([process.execPath, ...source, "--remote", host, "--relay", ...(writable ? ["--write"] : [])], {
      cwd: homedir(), stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true,
      env: { HOME: homedir(), PATH: process.env.PATH, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK },
    });
    child.unref();
    const until = performance.now() + 5000;
    while (!(socket = await connect(path))) {
      if (performance.now() >= until) throw Error("Could not start the Unii memory relay.");
      await Bun.sleep(10);
    }
  }
  const conn = socket;
  // After proving that the private listener is live, replace the Mac shim
  // with the system's small Unix-socket pipe. This releases the JS runtime
  // for each long-lived client. A failed exec leaves our connection intact.
  if (process.platform === "darwin" && process.execve) {
    try { process.execve("/usr/bin/nc", ["nc", "-U", path], {}); }
    catch { /* Keep the portable pipe below. */ }
  }
  conn.on("error", () => conn.destroy());
  conn.on("close", () => process.stdin.destroy());
  conn.pipe(process.stdout, { end: false });
  process.stdin.pipe(conn);
}
