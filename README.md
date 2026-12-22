<h1 align="center"><img src="docs/unii.svg" alt="Unii — One continuous conversation across T3 Code, web and terminal" width="100%"></h1>

<p align="center">
  <strong>A self-hosted AI assistant that can trace a decision back to the message where you made it.</strong>
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#what-i-changed">What I changed</a> ·
  <a href="#how-memory-works">Memory</a> ·
  <a href="T3.md">T3 Code</a> ·
  <a href="T3.md#choose-the-execution-mode">MCP only or Native?</a> ·
  <a href="HOSTING.md">Hosting &amp; MCP</a> ·
  <a href="HARNESS.md">Commands</a> ·
  <a href="#feature-credits">Credits</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="Apache 2.0 license" src="https://img.shields.io/badge/license-Apache_2.0-88eed8?style=flat-square&amp;labelColor=192338"></a>
  <a href="https://bun.sh"><img alt="Runs on Bun" src="https://img.shields.io/badge/runtime-Bun-f5ddc8?style=flat-square&amp;labelColor=192338"></a>
  <a href="HOSTING.md"><img alt="MCP over stdio" src="https://img.shields.io/badge/MCP-stdio-b5b8ff?style=flat-square&amp;labelColor=192338"></a>
</p>

Unii keeps one conversation going across your browser, terminal, and T3 Code. You host the server and choose the model. When you switch clients, you can pick up where you left off.

Say you agreed in a browser chat to export timestamps in UTC. A week later, open a T3 thread and ask *“Why did we choose UTC?”* Unii can trace the decision to the original exchange and use it while you work on the exporter.

**I personally use Unii through [my fork of T3 Code](https://github.com/saenidev/t3code).** It lets me steer running tasks on desktop and [preview SVGs inline on mobile](https://github.com/saenidev/t3code/tree/jun/unii-mobile).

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

## Use Unii in T3 Code

[Register the Mac launcher](T3.md#build-and-install-the-mac-client), choose **Unii** in the provider picker, then select a model. Send `/unii harness status` to see which mode each provider uses.

- **MCP only** is the default. Unii provides the tools for reading files, editing and running commands.
- **Native** runs Codex, Claude Code or Antigravity in the Mac project. The CLI supplies local workspace tools. Unii still supplies shared memory, connected services and [tracked jobs](T3.md#live-work-in-t3-code-unii).

You can use Native for Claude Code and MCP only for Codex in the same conversation. Switching modes leaves the account history intact. For a coding task that should receive only its assignment, use [Pi Builder](T3.md#pi-builder).

[Compare tools and permissions](T3.md#choose-the-execution-mode) · [See the 84-turn benchmark](docs/harness-paired.md) · [Set up the T3 fork](https://github.com/saenidev/t3code/blob/jun/unii-release/docs/user/unii.md)

## What I changed

I added concurrent T3 sessions, project-aware recall, and recovery for interrupted work. Each session sees completed history and its own work in progress. Other threads’ results appear on the next prompt.

[How sessions share memory, handle approvals, and recover](docs/architecture.md)

## How memory works

Unii stores original messages in an account log. A background model summarizes long messages, then merges neighboring summaries in pairs. Tool calls and their output are summarized eight messages at a time, with the originals kept. The chronological view uses up to **128 KB** with more space for recent messages. Older conversations can fit into a few lines.

![Eight messages form a binary tree. The highlighted path follows messages 0–7, then 4–7, then 4–5 to the original message 5, “Keep exports in UTC.”](docs/zoom.svg)

In this example, the assistant can open the summary for messages 0–7, follow the highlighted branch, and read message 5 verbatim. Unii also [automatically selects excerpts](docs/architecture.md#what-reaches-the-model) using keywords, pins, and corrections. Summaries can miss details, so ask for the original wording when a decision matters.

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

## Feature credits

Unii is based on [Victor Taelin](https://github.com/VictorTaelin)’s [UniiChat](https://github.com/VictorTaelin/uniichat) and draws on his [OptMem](https://github.com/VictorTaelin/OptMem). Victor built the continuous chat and memory tree. I added the T3 Code integration and shared memory over MCP.

[Compare contributions by feature](docs/credits.md)

## License

Much of this code was written and reviewed by AI agents. Review device permissions before granting access to your shell, files, or screen.

[Apache License 2.0](LICENSE) · Original work copyright 2026 Higher Order Company.
