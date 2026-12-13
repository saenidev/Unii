// T3 profile: transcribe offline with an existing Parakeet MLX installation.
// A private directory per request avoids mixing audio across clients.
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

export async function voice(data: Buffer, _type: string, stop: AbortSignal) {
  const cached = path.join(os.homedir(), ".cache/huggingface/hub/models--mlx-community--parakeet-tdt-0.6b-v2/snapshots");
  const local = fs.existsSync(cached) && fs.readdirSync(cached).find(d => fs.existsSync(path.join(cached, d, "model.safetensors")));
  const model = process.env.UNII_PARAKEET_MODEL || (local && path.join(cached, local));
  if (!model) throw Error("Install Parakeet MLX and set UNII_PARAKEET_MODEL to a downloaded model folder.");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "unii-speech-"));
  const signal = AbortSignal.any([stop, AbortSignal.timeout(300000)]);
  async function step(args: string[]) {
    signal.throwIfAborted();
    const job = Bun.spawn(args, { cwd, env: { PATH: process.env.PATH, HOME: os.homedir(), HF_HUB_OFFLINE: "1" },
      stdin: "ignore", stdout: "ignore", stderr: "ignore", signal });
    if (await job.exited) throw Error(args[0] + " could not transcribe the audio.");
  }
  try {
    fs.writeFileSync(path.join(cwd, "source"), data, { mode: 0o600 });
    await step(["ffmpeg", "-nostdin", "-protocol_whitelist", "file,pipe", "-i", "source", "-vn", "-ac", "1", "-ar", "16000", "speech.wav"]);
    await step(["parakeet-mlx", "--model", model, "--output-format", "txt", "--output-dir", cwd, "speech.wav"]);
    const text = fs.readFileSync(path.join(cwd, "speech.txt"), "utf8").trim();
    if (!text) throw Error("No speech recognized.");
    return text;
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}
