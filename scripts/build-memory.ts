import { $ } from "bun";
import { mkdirSync } from "node:fs";

mkdirSync("dist", { recursive: true });
const binary = "dist/uniichat-memory";
await $`bun build --compile --bytecode --format=esm --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig MemoryCli.ts --outfile ${binary}`;
await sign(binary, "dev.uniichat.memory");
if (process.argv.includes("--t3")) {
  await $`bun build --compile --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig T3.ts --outfile dist/uniichat-t3`;
  await sign("dist/uniichat-t3", "dev.uniichat.t3");
  await $`bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig Term.ts --outfile dist/unii`;
  await sign("dist/unii", "dev.uniichat.terminal");
}

// Sign the final Mach-O, including the embedded bytecode. Some Bun versions
// leave the linker's original signature on the patched standalone executable.
async function sign(file: string, identifier: string) {
  if (process.platform !== "darwin") return;
  await $`/usr/bin/codesign --force --sign - --identifier ${identifier} --preserve-metadata=entitlements ${file}`;
  await $`/usr/bin/codesign --verify --strict ${file}`;
}
