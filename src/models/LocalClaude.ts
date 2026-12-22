// A missing or malformed Mac proxy is a Claude health problem. It cannot
// disable other routes or redirect a credential to a different endpoint.
import { parseEnv } from "node:util";
import { join } from "node:path";
import { homedir } from "node:os";
import { Anthropic } from "./Anthropic.ts";
import { KEYS } from "../shared/Config.ts";

export async function configureClaude(file = join(homedir(), ".cli-proxy-api/hub-keys.env")) {
  let key = "";
  try {
    const { HUB_URL, HUB_API_KEY } = parseEnv(await Bun.file(file).text());
    if (HUB_URL === "http://127.0.0.1:8317" && HUB_API_KEY?.trim()) key = HUB_API_KEY.trim();
  } catch { /* Provider health reports the missing configuration. */ }
  Anthropic.wire.url = "http://127.0.0.1:8317/v1/messages";
  Anthropic.wire.count = async () => null;
  KEYS.anthropic = key;
  Anthropic.limits.clear();
  if (key) {
    // Verified local catalog defaults keep the meter available during a
    // transient catalog outage. Refresh without delaying relay startup.
    Anthropic.limits.set("claude-opus-5-6", 1_000_000);
    Anthropic.limits.set("claude-sonnet-5-6", 1_000_000);
    Anthropic.limits.set("claude-fable-5-2", 1_000_000);
    void refreshLimits(key);
  }
  return !!key;
}

async function refreshLimits(key: string) {
  try {
    const response = await fetch("http://127.0.0.1:8317/v1/models", {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      redirect: "error", signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return;
    const { data } = await response.json() as { data: { id: string; max_input_tokens: number }[] };
    if (KEYS.anthropic !== key) return;
    for (const { id, max_input_tokens: size } of data)
      if (Number.isSafeInteger(size) && size > 0) Anthropic.limits.set(id, size);
  } catch { /* The catalog is optional. */ }
}
