// Compile the standalone programs into dist/. Always the memory connector;
// --t3 adds the T3 provider and the terminal, --hermes the Hermes relay.
import { $ } from "bun";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
mkdirSync(dist, { recursive: true });
// Bun leaves a copy of its runtime in the working folder after each compile.
const scratch = mkdtempSync(join(dist, ".build-"));
$.cwd(scratch);
try {
  await $`bun build --compile --bytecode --format=esm --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig ${root}/src/memory/MemoryCli.ts --outfile ${dist}/uniichat-memory`;
  await sign("uniichat-memory", "dev.uniichat.memory");
  if (process.argv.includes("--t3")) {
    await $`bun build --compile --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig ${root}/src/t3/T3.ts --outfile ${dist}/uniichat-t3`;
    await sign("uniichat-t3", "dev.uniichat.t3");
    await $`bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig ${root}/src/terminal/Term.ts --outfile ${dist}/unii`;
    await sign("unii", "dev.uniichat.terminal");
    await $`bun build --target bun --outdir ${dist} ${root}/scripts/cli-check.ts ${root}/scripts/native-smoke.ts`;
  }
  if (process.argv.includes("--hermes")) {
    await $`bun build --compile --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig ${root}/src/t3/Hermes.ts --outfile ${dist}/uniichat-hermes`;
    await sign("uniichat-hermes", "dev.uniichat.hermes");
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

// Sign the final Mach-O, including the embedded bytecode. Some Bun versions
// leave the linker's original signature on the patched standalone executable.
async function sign(name: string, identifier: string) {
  const file = join(dist, name);
  if (process.platform !== "darwin") return;
  await $`/usr/bin/codesign --force --sign - --identifier ${identifier} --preserve-metadata=entitlements ${file}`;
  await $`/usr/bin/codesign --verify --strict ${file}`;
}
