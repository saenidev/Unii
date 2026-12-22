// A line reader for a connection. Readline repeats its input's error as its
// own event, and an error event nobody hears ends the process. So one client
// that hung up with output unread used to take the whole host down. Whoever
// owns the stream handles its errors and close there.
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";

export function readLines(input: Readable) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("error", () => {});
  return lines;
}
