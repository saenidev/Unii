import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = process.env.UNII_DIR = fs.mkdtempSync(join(tmpdir(), "unii-host-summary-"));
const config = await import("../shared/Config.ts");
const { AskAI } = await import("../models/AskAI.ts");
const required = process.env.UNII_REQUIRE_CLIENT_MODELS;
const fetched = globalThis.fetch;
afterAll(() => {
  if (required === undefined) delete process.env.UNII_REQUIRE_CLIENT_MODELS;
  else process.env.UNII_REQUIRE_CLIENT_MODELS = required;
  globalThis.fetch = fetched;
  fs.rmSync(root, { recursive: true, force: true });
});

test("without the Mac, the host's Claude proxy writes summaries and nothing else", async () => {
  process.env.UNII_REQUIRE_CLIENT_MODELS = "1";
  config.KEYS.anthropic = "test";
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "fixture" } }), { status: 400 });
  }) as unknown as typeof fetch;
  const ask = (vendor: "claude-api" | "antigravity", service?: "compactor" | "import") => AskAI.ask({
    vendor, model: "claude-opus-5-6", effort: "low", speed: "slow", system: "", searches: 0, server: "",
    blocks: [{ text: "Compaction: fixture", mark: false }], service,
  }, () => {}).done;
  for (const service of ["compactor", "import"] as const) {
    calls = 0;
    expect((await ask("claude-api", service)).text).not.toContain("Mac");
    expect(calls).toBeGreaterThan(0);
  }
  calls = 0;
  expect((await ask("claude-api")).text).toContain("needs the Mac");
  expect((await ask("antigravity", "compactor")).text).toContain("needs the Mac");
  expect(calls).toBe(0);
});
