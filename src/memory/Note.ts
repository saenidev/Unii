import * as net from "node:net";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { containsSecret } from "../shared/Privacy.ts";

export const accountSocket = (home: string, account: string) => join(home, "acp-" + Bun.hash(account).toString(16) + ".sock");
export const noteId = (s: string) => "durable:" + createHash("sha256").update(s).digest("hex");

// Reject common credentials on every write path, before asking the host to
// append. This is a backstop, not a substitute for choosing safe note text.
const secret = /-----BEGIN [A-Z ]*PRIVATE KEY|(?:https?|ssh):\/\/[^/\s:@]+:[^\s/@]+@|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|tskey-|glpat-|sb_secret_|lin_api_|hf_|shpat_|whsec_|AGE-SECRET-KEY-|ya29\.|npm_|AIza|[rs]k_live_|[rs]k_test_|SG\.|eyJ)[\w+/.=-]{14,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}|\b(?:api[_ -]?key|token|secret|password)\s*[:=]\s*\S{6,}|Bearer\s+\S{12,}/i;
export function validateNote(value: unknown) {
  if (typeof value !== "string" || !value.trim() || /[\r\n\0\u2028\u2029]/.test(value) || Buffer.byteLength(value) > 480)
    throw Error("A note must be a single non-empty line of at most 480 bytes.");
  if (secret.test(value) || containsSecret(value)) throw Error("Possible credential. Record only the location of the secret.");
  return value.trim();
}

export async function saveNote(home: string, account: string, value: string, project?: string) {
  const memory = validateNote(value);
  return writeMemory(home, account, "uniichat/note", { memory, project });
}

export async function writeMemory(home: string, account: string, method: "uniichat/note" | "uniichat/manage", params: object) {
  return new Promise<object>((resolve, reject) => {
    const conn = net.createConnection(accountSocket(home,account));
    const id = crypto.randomUUID();
    let data = "";
    const failed = () => { conn.destroy(); reject(Error("No acknowledgement. Check the account host and retry with the same text.")); };
    conn.setTimeout(15000, failed);
    conn.on("error", failed);
    conn.on("close", () => reject(Error("Account host disconnected.")));
    conn.on("connect", () => conn.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
    conn.on("data", chunk => {
      data += chunk;
      if (!data.includes("\n")) return;
      try {
        const result = JSON.parse(data.split("\n")[0]);
        if (method === "uniichat/manage" && result.id === id && result.error) {
          conn.end();
          return reject(Error(result.error.message || "Memory update failed."));
        }
        if (result.id !== id || !result.result?.saved) return failed();
        resolve(result.result);
        conn.end();
      } catch { failed(); }
    });
  });
}
