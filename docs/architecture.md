# How Unii shares memory across sessions

I wanted to run two T3 Code threads at once without either one mistaking the other’s unfinished work for a decision. That shaped how I extended UniiChat.

## One shared history, a stable view for each turn

Suppose one thread is testing a switch from UTC to local time while another writes the export guide. The writing thread starts with the last completed discussion and sees its own work as it goes. If the experiment finishes halfway through the draft, its result becomes available on the writer’s next prompt.

[TurnView](../src/memory/TurnView.ts) makes this work even when a summary mixes completed and unfinished messages. It opens just the affected branches and keeps the original message IDs. Each thread also has its own model, goal, approvals, and stop control.

Only T3 Code supports simultaneous prompts. Threads still share account history and can edit the same files. [How sharing works →](t3-code.md#what-is-shared)

## What reaches the model

The [server](../src/server/Server.ts) combines a chronological view with selected excerpts. These serve different purposes.

1. **Chronological view.** [UniiChat’s memory tree](../src/memory/Memory.ts) represents recent messages in detail and older ranges as summaries. The assistant can follow a branch with `zoom` even if the prompt shares no keywords with the original discussion.
2. **Automatic keyword matching.** [MemoryFocus](../src/memory/MemoryFocus.ts) searches with the prompt's distinctive words. [MemoryIndex](../src/memory/MemoryIndex.ts) ranks passages of about 400 characters with BM25, so rare words count for more and a long message can't win on length. [MemoryReader](../src/memory/MemoryReader.ts) adds signals such as a shared project or thread. This step uses text matching and requires no embeddings.
3. **Selected excerpts.** Up to five priority entries, such as pinned decisions and corrections, get space first. Keyword matches can fill the remaining slots, up to seven entries in total. Each includes its original ID. If nothing qualifies, the server omits this block.

For example, asking about “exports” can surface a UTC decision from another session. Asking “Why did we do that?” may provide few useful search terms. The chronological view still gives the assistant a way to follow the discussion.

Project matches affect ranking. Other projects on the account can still contribute excerpts. Use separate accounts when people or projects need separate access.

## What the summarizer reads

Most of a coding account's log is tool calls and their output. A model call
for each one, and for each pair, cost more than the chat itself. Now they are
cut short in place, keeping the start and end, and a line starting `[steps]`
stands for up to four of them. The user's words and the replies beside them
stay as written. Then one call reads eight messages together and records what
was done and how it went. The originals are always a `zoom` away.

## What a mode switch preserves

The account host prepares the history and focused excerpts before the
[ACP session](../src/t3/Acp.ts) dispatches a model call. In **MCP only**, Unii
provides workspace tools. In **Native**, the [Mac runner](../src/native/NativeHarness.ts)
gives the CLI access to Unii tools for the active call. With only the
Mac attached, [tool selection](../src/tools/Tools.ts) leaves local file operations
to the CLI and keeps the Unii shell when tracked jobs are supported.

Switching modes discards the runner’s cached context. The next call
starts from the same account log, including corrections and pins.
Provider instructions and tool schemas can differ, so an identical
memory view can still produce different input counts and answers.
[Compare the modes in T3](t3-code.md#choose-the-execution-mode).

## What Unii leaves to the CLIs

Native is the default, so Codex, Claude Code, Antigravity and OpenCode bring
their own file tools, web tools and context handling, and improve them on
their own. Unii adds memory, T3 integration and shared services. Its own tool
loop still runs **MCP only**, summaries and Hermes. It gets fixes when one of
those breaks, and no features just to match a CLI.

A CLI update can still break the link. [The CLI check](hosting.md#checking-cli-updates)
tests each new version and tells you if something stopped working.

## Finding and correcting decisions

[Project-aware recall](../src/memory/MemoryFocus.ts) ranks relevant messages from the history visible to the turn. [Search](../src/memory/MemoryScan.ts) can scan the original text even when a summary leaves out a detail. Other agents can look up the same message IDs through the [MCP connector](hosting.md#tool-surface).

If the team later adopts local time, you can mark the UTC decision as superseded. [Memory rules](../src/memory/MemoryRules.ts) point readers to the replacement and suppress older summaries that could repeat the stale decision. The original stays on disk, so the change is reversible.

### Try a change of decision

Run `/unii recall exports` to find the old decision and its replacement. If the results show #12 for UTC and #17 for local time, use `/unii memory supersede #12 #17`. For a typo in the original decision, use `/unii memory correct` instead. To undo edits, `/unii memory restore #12` clears **all** edits on that ID. [Memory command reference](using-unii.md)

## Tool approvals and recovery

| Situation | How Unii responds |
| --- | --- |
| The connection drops after you send a command | [The client](../src/t3/Continuity.ts) restores session settings, then has the model check what already ran before it continues the turn. It never sends the message twice. Use [`/unii recover`](using-unii.md#reconnect-and-recover) to inspect it. |
| A tool needs access to your machine | [The T3 client](../src/t3/ClientTools.ts) checks approval on the machine that runs the action. An “Allow once” reply applies only to that request in that turn. |
| A disk flush fails during overlapping writes | [The storage layer](../src/shared/Disk.ts) reports the failure and keeps the affected files queued for retry. Each caller waits for the batch that covers its writes. |

[Feature credits](credits.md) · [Return to Unii](../README.md)
