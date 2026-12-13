// A missing or malformed Mac proxy is a Claude health problem. It cannot
// disable other routes or redirect a credential to a different endpoint.
import { parseEnv } from "node:util";
import { join } from "node:path";
import { homedir } from "node:os";
import { Anthropic } from "./Anthropic.ts";
import { KEYS } from "./Config.ts";

export async function configureClaude(file = join(homedir(), ".cli-proxy-api/hub-keys.env")) {
  let key = "";
  try {
    const { HUB_URL, HUB_API_KEY } = parseEnv(await Bun.file(file).text());
    if (HUB_URL === "http://127.0.0.1:8317" && HUB_API_KEY?.trim()) key = HUB_API_KEY.trim();
  } catch { /* Provider health reports the missing configuration. */ }
  Anthropic.wire.url = "http://127.0.0.1:8317/v1/messages";
  Anthropic.wire.count = async () => null;
  KEYS.anthropic = key;
  return !!key;
}
