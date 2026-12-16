<h1 align="center"><img src="docs/unii.svg" alt="Unii — One continuous conversation across T3 Code, web and terminal" width="100%"></h1>

<p align="center">
  <strong>A self-hosted AI assistant that can trace a decision back to the message where you made it.</strong>
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#how-memory-works">Memory</a> ·
  <a href="T3.md">T3 Code</a> ·
  <a href="HOSTING.md">Hosting &amp; MCP</a> ·
  <a href="HARNESS.md">Commands</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="Apache 2.0 license" src="https://img.shields.io/badge/license-Apache_2.0-88eed8?style=flat-square&amp;labelColor=192338"></a>
  <a href="https://bun.sh"><img alt="Runs on Bun" src="https://img.shields.io/badge/runtime-Bun-f5ddc8?style=flat-square&amp;labelColor=192338"></a>
  <a href="HOSTING.md"><img alt="MCP over stdio" src="https://img.shields.io/badge/MCP-stdio-b5b8ff?style=flat-square&amp;labelColor=192338"></a>
</p>

Unii is based on [UniiChat](https://github.com/VictorTaelin/uniichat) and [OptMem](https://github.com/VictorTaelin/OptMem), both by [Victor Taelin](https://github.com/VictorTaelin).

Decide how exports should handle time zones in a browser chat. A week later, open a fresh T3 thread and ask, *“Why did we choose UTC?”* Unii can find the discussion, open the original exchange, and use it while you work on the exporter.

**I personally use Unii through [my fork of T3 Code](https://github.com/saenidev/t3code).** The desktop branch lets me steer a running task and keep long commands attached to their original turn. My [mobile branch](https://github.com/saenidev/t3code/tree/jun/unii-mobile) adds inline SVG previews. You can also run Unii entirely from a browser or terminal.

## Quickstart

Install [Bun](https://bun.sh) and set `ANTHROPIC_API_KEY` in your shell. The default configuration uses Anthropic for both replies and background summaries. Both can incur API charges. For OpenAI, see [provider configuration](docs/configuration.md).

```sh
git clone https://github.com/saenidev/Unii.git
cd Unii
bun install --frozen-lockfile
bun Server.ts
```

Open **[127.0.0.1:8788](http://127.0.0.1:8788)** and enter your email. With no mail service configured, the server prints a private sign-in link. Open it in your browser.

### Try it across two clients

1. In the browser, send *“For the demo, keep exports in UTC so daylight saving changes never shift the report.”*
2. In a second terminal in the repo, run `bun Term.ts http://127.0.0.1:8788`. Use the same email, open the new link from the server log, and enter the code shown by the terminal.
3. Type `/unii recall exports` to find the original entry. Then ask *“Why UTC?”* to try a model reply.

| To use Unii with… | Start here |
| --- | --- |
| T3 Code | [Build and register the Mac ACP provider](T3.md#build-and-install-the-mac-client) |
| Codex, Claude Code or another MCP client | [Connect to memory over stdio](HOSTING.md#tool-surface). Omit `--write` for read-only access. |
| A private server | [Run a single account host](HOSTING.md) and [plan backups](HARNESS.md) |
| Your past conversations | [Import Claude or ChatGPT history](T3.md#import) |

## How memory works

Unii stores original messages in an account log. A background model summarizes each message, then merges neighboring summaries in pairs. A model call gets a view of up to **128 KB** with more space for recent messages. Older conversations can fit into a few lines.

![Eight messages form a binary tree. The highlighted path follows messages 0–7, then 4–7, then 4–5 to the original message 5, “Keep exports in UTC.”](docs/zoom.svg)

In this example, the assistant can open the summary for messages 0–7, follow the highlighted branch, and read message 5 verbatim. It can also search the originals directly. Summaries can miss details, so ask for the original wording when a decision matters.

### Keep the record useful

| Command | What it does |
| --- | --- |
| `/unii recall exports` | Find matching entries and their IDs |
| `/unii memory pin #5` | Give a decision more weight in future recall |
| `/unii memory correct #5 Export UTC with an explicit Z suffix` | Correct the wording while keeping the ID |
| `/unii memory forget #5` | Hide the entry from future recall and zoom |
| `/unii recover` | Inspect interrupted work before resuming it |

Use IDs from your own recall results. [All controls and their limits →](HARNESS.md)

> [!IMPORTANT]
> **One account shares history across projects.** Use separate accounts for work that must stay separate. Forgetting is reversible and leaves the original on disk. Protect `~/.unii`, backups, and sign-in links. Only connect trusted clients. Selected context goes to your configured model providers. [Terminal update checks and opt-out](docs/configuration.md#the-unii-terminal)

## Development

```sh
bun run check
```

This runs TypeScript checks, isolated tests, the web build, and the compiled clients. For a smaller change, run `bun test --isolate` or rebuild the web bundle with `bun run web`.

| If you want to understand… | Read |
| --- | --- |
| How messages become a bounded view | [Memory.ts](Memory.ts) · [TurnView.ts](TurnView.ts) |
| How the host coordinates clients and models | [Server.ts](Server.ts) · [AskAI.ts](AskAI.ts) |
| Where T3 permissions are checked | [Acp.ts](Acp.ts) · [ClientTools.ts](ClientTools.ts) |
| How external clients query the archive | [MemoryMcp.ts](MemoryMcp.ts) · [MemoryReader.ts](MemoryReader.ts) |

For a bug report, include your OS, Bun version, client, and a minimal reproduction with synthetic data. Keep transcripts, credentials, and account logs out of public issues.

## Origins and license

This fork adds the T3 Code provider, shared memory connector, and controls for parallel sessions and recovery. [Watch the original announcement](https://x.com/VictorTaelin/status/2108200878553588091).

Much of this code was written and reviewed by AI agents. Review device permissions before granting access to your shell, files, or screen.

[Apache License 2.0](LICENSE) · Original work copyright 2026 Higher Order Company.
