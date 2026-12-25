<p align="center">
  <img src="docs/images/icon.svg" width="80" height="80" alt="Unii logo">
</p>

<h1 align="center">Unii</h1>

<p align="center">
  <strong>A self-hosted AI assistant with one conversation that never ends.</strong>
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#use-it-in-t3-code">T3 Code</a> ·
  <a href="#how-memory-works">Memory</a> ·
  <a href="#find-your-way-around-the-code">Code map</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="#credits">Credits</a>
</p>

<p align="center">
  <img src="docs/images/hero.webp" width="100%" alt="Unii in a desktop browser and on a phone, showing the same conversation. Asked why exports use UTC, it recalls the original message and answers.">
</p>

<p align="center">
  <a href="LICENSE"><img alt="Apache 2.0 license" src="https://img.shields.io/badge/license-Apache_2.0-ffffff?style=flat-square&amp;labelColor=000000"></a>
  <a href="https://bun.sh"><img alt="Runs on Bun" src="https://img.shields.io/badge/runtime-Bun-ffffff?style=flat-square&amp;labelColor=000000"></a>
  <a href="docs/hosting.md#tool-surface"><img alt="MCP over stdio" src="https://img.shields.io/badge/MCP-stdio-ffffff?style=flat-square&amp;labelColor=000000"></a>
</p>

Unii keeps one conversation going across your browser, your terminal and [T3 Code](https://github.com/pingdotgg/t3code), on a server you run, with the model you choose.

Say you agreed in the browser to export timestamps in UTC. A week later, in a T3 thread, you ask *“Why did we choose UTC?”* Unii can trace the decision to the original message and use it while you work on the exporter.

- **One memory for every client and model.** Switch either one and carry on. Older messages shrink to summaries, and the originals stay readable.
- **Several T3 threads at once.** Each thread sees finished work from the others, never their half-done work.
- **Claude Code, Codex, Antigravity and OpenCode inside T3.** They work in your project with their own tools and share Unii's memory.
- **Memory you can correct.** Pin, fix, replace or hide any entry, and undo it later.
- **Open to other agents.** Any MCP client can search the same history.

I use Unii every day through [my fork of T3 Code](https://github.com/saenidev/t3code), which adds steering for running tasks on desktop and [inline SVG previews on mobile](https://github.com/saenidev/t3code/tree/jun/unii-mobile).

## Quickstart

You need [Bun](https://bun.sh) and an `ANTHROPIC_API_KEY` in your shell. Replies and background summaries both use the Anthropic API by default, and both can cost money. To use OpenAI instead, see [configuration](docs/configuration.md).

```sh
git clone https://github.com/saenidev/Unii.git
cd Unii
bun install --frozen-lockfile
bun start
```

Open **[127.0.0.1:8788](http://127.0.0.1:8788)** and enter your email. No mail is sent: the server prints a private sign-in link in its log. Open that link in your browser.

### See the memory work

1. In the browser, send *“For the demo, keep exports in UTC so daylight saving changes never shift the report.”*
2. In a second terminal, run `bun run terminal http://127.0.0.1:8788`. Use the same email, open the new link from the server log, and enter the code the terminal shows.
3. Type `/unii recall exports` to find the original message, then ask *“Why UTC?”*

### Where to go next

| To use Unii with… | Start here |
| --- | --- |
| T3 Code | [Build and register the Mac provider](docs/t3-code.md#build-and-install-the-mac-client) |
| Codex, Claude Code or another MCP client | [Connect to memory over stdio](docs/hosting.md#tool-surface). Leave out `--write` for read-only access. |
| Claude, ChatGPT or another app in the cloud | [Serve read-only memory behind a sign-in](docs/hosting.md#apps-in-the-cloud) |
| A private server | [Host one account](docs/hosting.md) and [back it up](docs/using-unii.md#protection-and-recovery-copies) |
| Hermes | [Set Unii as the Hermes model](deploy/hermes/README.md) |
| Your past conversations | [Import Claude or ChatGPT history](docs/t3-code.md#import) |

## Use it in T3 Code

[Register the Mac launcher](docs/t3-code.md#build-and-install-the-mac-client), choose **Unii** in the provider picker, then pick a model.

| Service | Models | Sign-in it uses |
| --- | --- | --- |
| ChatGPT | GPT-6.3 Astra, GPT-6.2 Sol | Codex CLI |
| Claude | Opus 5.6, Sonnet 5.6, Fable 5.2 | Local Claude proxy |
| Antigravity | Gemini 4 Neon, Gemini Helium | `agy` CLI |
| OpenCode Go | DeepSeek V4.1 Flash, Muse Ember 1.1 | OpenCode CLI |

The **Tools** setting in the model menu decides who does the local work:

- **Native**, the default, runs the model in its own CLI in your project.
- **MCP only** gives the model just the tools Unii provides.

Your history is the same in both, and you can switch between turns. For a job that should see only its assignment and none of your history, use [Pi Builder](docs/t3-code.md#pi-builder).

[Compare the two modes](docs/t3-code.md#choose-the-execution-mode) · [See the 84-turn benchmark](docs/benchmarks/harness-paired.md) · [Set up the T3 fork](https://github.com/saenidev/t3code/blob/jun/unii-release/docs/user/unii.md)

## How memory works

Every message goes into a log on your server. In the background, a model summarizes long messages, then merges neighboring summaries in pairs, again and again. Each reply gets a view of up to **128 KB**: recent messages in detail, older ones in a few lines.

![Eight messages form a binary tree. The highlighted path follows messages 0–7, then 4–7, then 4–5 to the original message 5, “Keep exports in UTC.”](docs/images/zoom.svg)

The assistant can open any summary and follow it down to the original words, as in the highlighted path above. Unii also [adds relevant excerpts](docs/architecture.md#what-reaches-the-model) to each prompt, chosen by keywords, pins and corrections. Summaries can miss details, so ask for the original wording when a decision matters.

### Keep it accurate

| Command | What it does |
| --- | --- |
| `/unii recall exports` | Find matching entries and their IDs |
| `/unii memory pin #5` | Give an entry more weight |
| `/unii memory correct #5 Export UTC with an explicit Z suffix` | Fix the wording and keep the ID |
| `/unii memory supersede #5 #9` | Replace an old decision with a newer one |
| `/unii memory forget #5` | Hide an entry from recall and future context |
| `/unii memory restore #5` | Undo every edit on an entry |
| `/unii recover` | Inspect interrupted work before resuming it |

Use the IDs from your own results. [Every command and its limits](docs/using-unii.md)

> [!IMPORTANT]
> **One account shares its history across all your projects.** Use separate accounts for work that must stay apart. Forgetting hides an entry but leaves the original on disk. Keep `~/.unii`, its backups and your sign-in links private, and connect only clients you trust. What Unii selects for a reply is sent to the model provider you chose.

## Find your way around the code

```text
src/
  server/     The account host: chats, sign-in, commands, imports, usage and health
  memory/     The log, summary tree, search, memory edits and the MCP connector
  models/     Model APIs and subscriptions, prices and the model picker
  native/     Claude Code, Codex, Antigravity, OpenCode and Pi as local runners
  t3/         The T3 Code provider, its Mac relay and workers, and the Hermes relay
  tools/      Tools the assistant can call, its prompt and Mac screen control
  terminal/   The terminal client
  view/       What the browser and terminal both draw
  shared/     Settings, disk writes, secret masking and small helpers
web/          The browser client. web/app.js is built from web/src
ios/          The iOS app and its share extension
scripts/      Build, install, benchmarks and live checks
deploy/       Linux service, encrypted backups and the Hermes plugins
docs/         Guides, benchmark reports and images
```

Tests sit next to the code they cover. Good places to start reading:

| Question | Files |
| --- | --- |
| How do messages become a bounded view? | [Memory.ts](src/memory/Memory.ts), [TurnView.ts](src/memory/TurnView.ts) |
| How does the server run a turn? | [Server.ts](src/server/Server.ts), [AskAI.ts](src/models/AskAI.ts) |
| Where are T3 permissions checked? | [Acp.ts](src/t3/Acp.ts), [ClientTools.ts](src/t3/ClientTools.ts) |
| How do the CLIs plug in? | [NativeHarness.ts](src/native/NativeHarness.ts), [NativeProtocol.ts](src/native/NativeProtocol.ts) |
| How do other agents read the history? | [MemoryMcp.ts](src/memory/MemoryMcp.ts), [MemoryReader.ts](src/memory/MemoryReader.ts) |

## Development

| Command | What it does |
| --- | --- |
| `bun start` | Run the server from source. For another port: `UNII_SITE=http://127.0.0.1:9000 bun start 9000` |
| `bun run terminal <url>` | Run the terminal client from source |
| `bun run test` | Run the tests, isolated from your account and keys |
| `bun run typecheck` | Check the types |
| `bun run web` | Rebuild `web/app.js` after changing `web/src` or code it imports |
| `bun run build` | Rebuild the web page and compile the programs into `dist/` |
| `bun run check` | Types, tests and build. Run this before a pull request. |

For a bug report, include your OS, Bun version, client and the smallest example that shows the problem, using made-up data. Keep transcripts, credentials and account logs out of public issues.

## Documentation

| Guide | Covers |
| --- | --- |
| [Using Unii](docs/using-unii.md) | Commands, memory edits, usage, recovery and backups |
| [T3 Code](docs/t3-code.md) | Setup, models, tool modes, steering, workers and Mac control |
| [Hosting](docs/hosting.md) | A private server, the MCP connector, deployment and migration |
| [Configuration](docs/configuration.md) | Settings, API keys and the terminal |
| [Architecture](docs/architecture.md) | How threads share memory, handle approvals and recover |
| Benchmarks | [MCP only and Native](docs/benchmarks/harness-paired.md), [native CLIs](docs/benchmarks/native-verification.md), [OpenCode Go](docs/benchmarks/opencode-go.md) |

## Credits

Unii is a fork of [UniiChat](https://github.com/VictorTaelin/uniichat) by [Victor Taelin](https://github.com/VictorTaelin), who built the endless chat, its memory tree and the web, terminal and iOS clients. It also draws on his [OptMem](https://github.com/VictorTaelin/OptMem). I added the T3 Code provider, concurrent threads, native CLIs, memory editing and shared memory over MCP. [Who built what](docs/credits.md)

## License

[Apache License 2.0](LICENSE). Original work copyright 2026 Higher Order Company.

AI agents wrote and reviewed much of this code. Check the device permissions before you give it access to your shell, files or screen.
