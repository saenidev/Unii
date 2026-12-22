# Feature credits

[Victor Taelin](https://github.com/VictorTaelin)’s [original UniiChat commit](https://github.com/saenidev/Unii/tree/0500bf6a8ea4bf0ce047488562022b1b6532cc30) is the starting point for this fork. The table compares that snapshot with [saenidev’s Unii](https://github.com/saenidev/Unii).

| Area | Victor’s work | What saenidev added in Unii |
| --- | --- | --- |
| Memory | UniiChat builds a binary tree of summaries in the background. The agent can zoom from a 128 KB view back to any original message. | [Memory controls](using-unii.md) to pin, correct, supersede, hide, and restore entries, plus project-aware recall. |
| External agents | [OptMem](https://github.com/VictorTaelin/OptMem) gives agents a standalone memory log with `wake`, `note`, `recall`, and `zoom`. | A [migration tool](../src/memory/MigrateMemory.ts) for existing OptMem notes and an [MCP server](hosting.md#tool-surface) so other agents can work with the same Unii account. |
| Clients | One continuous conversation shared live between the browser and terminal, with Claude and ChatGPT history imports. | A [T3 Code provider](t3-code.md) that lets multiple threads run concurrently and contribute to the same memory tree. |
| Models | A self-hosted server with Anthropic and OpenAI API support. | [Subscription access](t3-code.md#models-and-controls) through Codex, Claude, and Antigravity, with login checks and usage reports. |
| Tools and delegation | Shell, file editing, Mac screen control, and background subagents. | [Native T3 workers](t3-code.md#native-t3-workers), local tool approvals, live steering, and [recovery for interrupted work](using-unii.md#reconnect-and-recover). |

## How the projects fit together

[UniiChat](https://github.com/VictorTaelin/uniichat) supplies the conversation engine. Its [original README](https://github.com/saenidev/Unii/blob/0500bf6a8ea4bf0ce047488562022b1b6532cc30/README.md) explains how one conversation can outgrow a model’s context window. Unii keeps that design and gives concurrent T3 turns their own views of the same log.

[OptMem](https://github.com/VictorTaelin/OptMem) is Victor’s separate memory project. If you have an existing archive, [the offline migration tool](../src/memory/MigrateMemory.ts) reads the source into a new account directory. For ongoing access from another agent, [connect it to the Unii account](hosting.md#tool-surface). The running assistant can serve that history without a separate OptMem process.

## Where the T3 changes live

The [Unii provider](../src/t3/Acp.ts) connects the assistant to T3 Code through the Agent Client Protocol. The companion [T3 Code fork](https://github.com/saenidev/t3code) carries the client changes.

- [Desktop integration](https://github.com/saenidev/t3code/tree/jun/unii-release) lets you redirect work in progress and track commands attached to the original turn.
- [Mobile integration](https://github.com/saenidev/t3code/tree/jun/unii-mobile) adds inline SVG previews in replies.

[Read the architecture guide](architecture.md) · [Return to Unii](../README.md)

[Watch Victor’s original announcement](https://x.com/VictorTaelin/status/2108200878553588091) · [Explore my T3 Code fork](https://github.com/saenidev/t3code)
