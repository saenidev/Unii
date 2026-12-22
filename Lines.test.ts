import { expect, test } from "bun:test";
import { join } from "node:path";

// In its own process: the failure is an uncaught error that ends it.
async function drop(reader: string) {
  const code = `
    const { PassThrough } = await import("node:stream");
    const { createInterface } = await import("node:readline");
    const { readLines } = await import(${JSON.stringify(join(import.meta.dir, "Lines.ts"))});
    const stream = new PassThrough();
    stream.on("error", () => stream.destroy());
    stream.once("close", () => console.log("closed"));
    (${reader})(stream).on("line", line => console.log(line));
    stream.write("hello\\n");
    await Bun.sleep(5);
    stream.destroy(Object.assign(Error("read ECONNRESET"), { code: "ECONNRESET" }));
    await Bun.sleep(20);
    console.log("alive");`;
  const child = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exit: await child.exited, out: out.trim().split("\n"), err };
}

test("a client that drops its connection closes its own stream and leaves the host running", async () => {
  expect(await drop("readLines")).toEqual({ exit: 0, out: ["hello", "closed", "alive"], err: "" });
  // The plain reader repeats the error with nobody listening.
  const plain = await drop("input => createInterface({ input })");
  expect(plain.exit).not.toBe(0);
  expect(plain.err).toContain("ECONNRESET");
});
