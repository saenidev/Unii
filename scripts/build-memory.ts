import { $ } from "bun";
import { mkdirSync } from "node:fs";

mkdirSync("dist", { recursive: true });
const binary = "dist/uniichat-memory";
await $`bun build --compile --bytecode --format=esm --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig MemoryCli.ts --outfile ${binary}`;

// Sign the final Mach-O, including the embedded bytecode. Some Bun versions
// leave the linker's original signature on the patched standalone executable.
if (process.platform === "darwin") {
  await $`/usr/bin/codesign --force --sign - --identifier dev.uniichat.memory --preserve-metadata=entitlements ${binary}`;
  await $`/usr/bin/codesign --verify --strict ${binary}`;
}
