// Run before *any* test module is evaluated, including static imports.
// Tests may replace this with their own fixture directory. Never inherit a
// user's account, billing credentials or managed-host settings.
import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "unii-test-default-"));
for (const name of Object.keys(process.env)) {
  if (name.startsWith("UNII_") || ["OPENAI_API_KEY","ANTHROPIC_API_KEY","APNS_KEY","RESEND_API_KEY"].includes(name))
    delete process.env[name];
}
process.env.UNII_DIR = base;
process.env.UNII_TEST_ISOLATED = "1";
afterAll(() => rmSync(base, {recursive:true, force:true}));
