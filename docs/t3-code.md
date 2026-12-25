# Unii in T3 Code

Choose **Unii** in T3's provider picker, then choose a model. Send
`/unii help` to see the controls or `/unii history` to see recent messages.
The [command guide](using-unii.md) covers controls shared with standalone Unii.

**One Unii account has one continuous conversation.** Threads, projects
and model choices are separate views of that conversation. A new T3 thread
has an empty local transcript, but the model can still recall earlier work
through Unii. Using a new thread or clearing T3's context does not erase
the memory tree. Other T3 providers keep their own histories.

## Choose the execution mode

The **Tools** setting in T3's model menu covers every model in Unii.
**Native**, the default, runs each model in its own CLI on the Mac.
**MCP only** gives it just the tools Unii provides. Both keep the same
memory and conversation. Change it **between turns** in the menu, or with
`/unii harness native`, `/unii harness mcp` and `/unii harness status`.

| Models | MCP only in the hosted setup | Native on the Mac |
| --- | --- | --- |
| Astra, Sol | Read-only Codex on the account host with Unii tools | Codex app-server in the project, workspace-write sandbox and local skills |
| Opus, Sonnet, Fable | Mac relay to the Claude API proxy | Claude Code with explicit tools, no user settings and no saved Claude session |
| Neon, Carbon, Helium, Hydrogen, Orchestrator (Neon), Orchestrator (Carbon) | Sandboxed CLI in a temporary directory on the Mac | Sandboxed CLI in the Mac project with default customizations disabled |
| DeepSeek V4.1 Flash, Muse Ember 1.1 | OpenCode ACP in an empty directory with only Unii MCP enabled | OpenCode ACP with native workspace tools and Unii MCP |

A model whose CLI isn't on the Mac uses MCP only. Hermes, and Unii without
the Mac relay, always do. SSH reconnects keep your choice. Set
`UNII_NATIVE=0` on the Mac launcher to turn Native off. Standalone
providers in T3 keep their own settings.

### What changes when you switch

T3 talks to Unii over the **Agent Client Protocol (ACP)** in both modes.
The **Model Context Protocol (MCP)** gives the model access to tools.
Both modes use Unii MCP. The difference is which tools handle local work.

| Task | MCP only | Native |
| --- | --- | --- |
| Read or change files in the Mac project | Unii forwards workspace requests to the Mac | The CLI supplies local file tools. Connecting another device also exposes Unii’s device tools. |
| Review access | T3 applies its policy to each Unii workspace request | T3 checks the CLI launch for the turn. The sandbox can allow work directly. Further CLI approval requests go to T3. |
| Follow a long build | Ask for a tracked Unii shell job | Ask for the same tracked job explicitly. An ordinary CLI process cannot wake Unii. |
| Control the screen | Opt into Unii Mac control | Same control, plus Codex Computer Use on compatible Codex installations |

**Both modes** use the same [account history and focused excerpts](architecture.md#what-reaches-the-model),
pins, corrections, recall, zoom and dates. They also share on-demand MCP
services, steering, T3 workers, usage reporting and recovery. The host
handles imports, compaction, goal checks and requests from the web client
separately. [Pi Builder](#pi-builder) receives just the assignment.

Changing the active mode closes the reusable runner. The next call can
take longer while it loads the shared view. A Native runner stays open for
55 idle minutes, and restarts sooner only for a change in scope, a failed
or cancelled call, or a correction it had no time to read. A restart keeps
your memory and files. If a call fails, inspect the workspace and
`/unii recover` before retrying.

Each CLI compacts its own session as it does outside Unii, and goes on in
it. Compaction can cut Unii's instructions and view short too, so the next
turn sends both again in full. Unii's memory and originals are untouched.
Claude Code compacts at 400,000 tokens here.

A running CLI already has its own work word for word. Each follow-up sends
it only the messages it has not seen, mostly from other threads, and never
a summary of what it has. A new CLI gets the whole view. For Claude Code,
the prompt cache lasts an hour, as it does on a subscription, and the older
part of the view is marked in it, so a second thread or a restart can reuse
that part.

For interactive review choose **Supervised** in T3. **Full access** can
approve requests automatically. In both modes, and for Pi Builder, the Mac
checks each shell command against `~/.local/bin/dcg` when installed, before
T3 is asked. A command it refuses never runs. The model hears why and
goes on, but can't run the guard's own override. CLI settings, hooks and
provider-side retention vary. A Native session can differ from a CLI
started in your terminal.

Use `/unii usage 1d` to check your own timings. In the [84-turn comparison](benchmarks/harness-paired.md),
MCP only had the shorter median follow-up for Astra and Native for Opus
and Neon. These were short prompts with automated approvals. See the
[verification notes](benchmarks/native-verification.md#coverage) for coverage and limits.

## Live work in T3 Code (Unii)

Expand a running command to see its latest output. Unii sends complete lines
in batches, with the same clipping and redaction as its final output. A quiet
command can remain running without printing anything.

In the custom desktop with the managed Mac relay, Unii can give the shell
tool a short `background` label for work that should continue after a reply.
The command itself stays in the foreground of its shell. T3 shows the job
under that label and keeps its output and exit status on the original row.
Sending another message leaves the job running. Stop, disconnecting the
relay or quitting the app ends tracked jobs. For resumable work save
checkpoints. T3 cannot track a process independently started with launchd,
nohup or a detached shell after its launcher has finished.

### Automatic follow-up

When a result needs attention, use a background command with `wake: true` on
the managed relay. A one-shot event listener can use the same path as a
build or test. The shell should exit when its event arrives. The command
keeps its T3 approval and output row. The turn ends when the model has
nothing else to do, so T3 shows the thread as done and not as working. When
the command ends, Unii sends its own thread a short message. That starts a
turn with a reference to the redacted output, once. If you write first, your
turn gets the result. On a T3 without thread messages, Unii keeps the turn
open instead.

`/unii events on` enables follow-up for subsequent background commands in
this session. `/unii events status` shows the setting. The default is off.
`/unii events off` restores the default. A command can explicitly choose
`wake: false` to detach. Stop or loss of the relay ends tracked processes.
After a lost connection, Unii reports the followed ones it ended. For a wait
of many hours, use a system scheduler such as launchd.
There is no persistent subscription after quitting T3.

## Steering in T3 Code (Unii)

While Unii is working, send a correction normally to steer the active turn.
Queue still waits for the next turn. Stop still cancels work, including tools
waiting for approval. For an urgent cancellation use Stop.

A message sent while Unii's shell tool runs a command gives it three seconds
to finish. Then the command moves to the background, so the model can answer.
It keeps its row, and its result reaches the same turn. A CLI's own shell
in Native mode, and other long tools, still finish first.

The [T3 desktop fork](https://github.com/saenidev/t3code/blob/jun/unii-release/docs/user/unii.md)
recognizes the local command by its filename, `uniichat-acp`. It sends
text and images to the active prompt, preserving the workspace and
permission channel. Wrapping the launcher under another name can disable
steering and tracked jobs. Stock T3 0.1.16 interrupts and restarts the
prompt for this provider. Quit one desktop app before launching another
that shares its T3 home.

In MCP only mode, Codex keeps a read-only ephemeral thread per open ACP session for
up to 16 calls or three idle minutes. Each follow-up adds the messages it
has not seen and sends current device, worker and focus details. Unii still assembles the full view and owns recovery.
A memory edit, model or tool change, failed call, cancellation, provider
compaction or high context usage starts a fresh thread on the next call.
Tool access is bound only during the call. Set `UNII_WARM_CODEX=0` on
the host to disable reuse. Background compaction uses separate calls.

In MCP only mode, the Codex runner uses an ephemeral read-only app-server and
`turn/steer` with the current turn ID. It falls back to isolated exec when
the CLI profile contains unfamiliar configuration. The Mac Claude relay
reads corrections between model steps. Antigravity and OpenCode Go consume ordered text
and images on the next prompt in the same model session. Isolated exec
uses the next model call. New commands and edits wait for queued input to
be taken up. Already running tools retain their lifecycle. A late correction
carries forward the intervening results, including completed tool work.

Codex, Antigravity and OpenCode Go subscriptions have no turn or silence deadline.
A matching final response, protocol failure, lost connection, CLI exit
or Stop ends the call. A quiet tool, approval or model can take as long
as it needs. During a turn, send `/unii status` for elapsed time, the last
visible event, workspace request count and pending input. These observations
cannot distinguish a silent model from ongoing inference. The relay probes
the host every 15 seconds with a 10-second response limit independent of
model activity. A failed probe closes the link and reconnects, restoring setup
and acknowledged configuration.

A turn interrupted by a lost connection continues by itself after the
reconnect. The original message is never sent again. The model gets the
same instruction as `/unii recover resume turn` and checks what already
ran first. Stop works while the link is down. Unii gives up after 15
minutes offline or three attempts at one message, and then
`/unii recover` still works.

Stop cancels the turn and records an interrupted checkpoint. A lost
acknowledgement can mean an action already ran. Unii keeps the input
without automatically replaying a failed T3 call. Use `/unii recover`
to inspect the checkpoint, then `/unii recover resume turn` in the same
thread to check current state before continuing. An unrelated successful
turn preserves earlier checkpoints. Use `/unii recover resume turn #123`
with the request number shown to select an older one. Recovery preserves
the original request number, later input and last result references across
another interruption. Checkpoints contain identifiers only.

A command that already started in the background owns its original row
through prompt failure. Its output and exit update that row even if a
new turn has started. A command awaiting approval cannot outlive the prompt.

## Connected services

Enable the MCP servers you want in T3. Unii discovers tools on demand
in both modes. Use `/unii mcp` to check availability. The optional
[private hints file](hosting.md#optional-service-descriptions) lets the
model recognize what each service does without loading its catalog.
Installing Unii adds no personal service connections.

## Hosted profile

For a remote account host, put its SSH alias in
`~/.config/uniichat/remote` on the Mac. Keep one writer for the account.
If the connection fails, reconnect to the same host before continuing.
See [hosting and cross-client memory](hosting.md).

The Mac provider and memory connector reuse a private OpenSSH connection
when one is available. A cold start still has to authenticate. Only the
transport is shared. Each provider process has its own ACP channel and
temporary forward. OpenSSH can fall back to another connection if the VPS
has no free channels. The private control socket in
`~/.config/uniichat/mux` expires after three minutes without channels.

For a host using the default account socket, the optional private file
`~/.config/uniichat/remote-home` contains the SSH alias and absolute remote
home on one line, for example `my-vps /home/example`. A matching alias lets
an existing SSH master forward the account socket directly. Remove this
file to disable direct forwarding. A cold connection or unavailable forward
uses SSH stdio with OpenBSD nc where available, otherwise the bundled bridge.
Unacknowledged work is never replayed on a transport change.

With both ends updated, the launcher asks T3 for permission and runs
approved workspace and MCP calls on the Mac in one trip from the VPS.
An approval applies to one pending action in one thread. Cancelled actions
cannot reuse a later approval. T3 displays local file and shell results
directly, and the host receives the same result for the model. Older
clients retain the previous approval sequence. Screen access still needs
its separate opt-in.

## What is shared

- T3, the browser and the terminal share the account host, memory tree
  and storage. A remote T3 session reaches the private ACP socket over SSH.
- Separate T3 threads can work at the same time, even when one is
  waiting on a tool, approval, model or agent. A single thread still
  runs one prompt at a time. Its model, goal, tools, approvals, stop
  control and running agents belong to that thread. The provider keeps
  its workspace and runtime instructions separate from other turns.
- Each turn starts from the completed account history plus its own work.
  New replies from other threads enter its context on the next prompt.
  Messages are recorded as they arrive, so the shared history, exports
  and memory connector can show interleaved work before a turn ends.
  Thread tags distinguish their sources. This is one shared account.
  Ordinary messages, file contents and tool outputs can enter shared memory.
- Two threads editing the same checkout can still change the same file.
  Use separate worktrees for overlapping edits. History imports need a
  quiet account while appending. Avoid sending from the standalone web
  or terminal client during a T3 turn. These clients can read the history
  during T3 work, but simultaneous interactive writes are T3-only.
- A different model can read earlier messages across projects. Requests go
  to the selected service. The configured compactor also processes the
  conversation, even if it uses another provider. CLI providers may retain
  their own history. Use separate accounts for separate data boundaries.
- The account defaults to `local@unii.invalid`. This is a local identifier.
  The provider does not sign in to the upstream UniiChat service. No mail is
  sent. Sign in as that same account when using another client.
- Data defaults to `~/.unii` on the host. Account records are in `cloud.db`. Original
  messages, summaries, images, and agent logs are in `users/<id>`. Back
  up the data directory privately when the host is stopped. Never commit it.

## Models and controls

| Service | Available models | Authentication |
| --- | --- | --- |
| ChatGPT | GPT-6.3 Astra, GPT-6.2 Sol | Existing Codex CLI login |
| Claude | Opus 5.6, Sonnet 5.6, Fable 5.2 | Local Claude proxy |
| Antigravity | Gemini 4 Neon, Gemini 4 Carbon, Gemini Helium, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon) | Existing agy login |
| OpenCode Go | DeepSeek V4.1 Flash, Muse Ember 1.1 | Existing OpenCode Go login on the Mac |

The T3 profile defaults to Astra at Medium effort. In a hosted setup,
the Mac launcher provides the Claude, Antigravity and OpenCode Go
logins. When a provider reaches its limit, the turn reports
the error. Choose another model to retry. There is no silent fallback.

### OpenCode Go

Install OpenCode on the Mac, sign in to Go with `opencode auth login` and
check `/unii health refresh`. Both modes use the existing CLI login. The
VPS needs the same Unii build and an updated model list if the host pins
one. Keep the Go credential on the Mac.

| Model ID | Effort choices in Unii |
| --- | --- |
| `opencode-go/deepseek-v4.1-flash` | low, high, max |
| `opencode-go/muse-ember-1.1` | low, medium, high, xhigh |

Both take images. Switching from Medium to DeepSeek selects Low. The
**Tools** setting applies to both. Native gives them
local reads, searches, edits, shell commands, page fetches and web
searches with one-time T3 approvals. On OpenCode 2, searches go to Exa,
which needs no key. Unii prefers OpenCode 2 at `~/.opencode/bin/opencode` and
falls back to `opencode` on `PATH`. OpenCode 2 keeps credentials in its
database, so Unii uses the default database there; with 1.x it uses an
in-memory session database. Both get a separate configuration directory. The CLI runs without external plugins. Unii
restores the conversation on resume. See the [verification notes](benchmarks/opencode-go.md).

### Commands

| Action | T3 command or control |
| --- | --- |
| Check account, model, work and import status | `/unii status` |
| Inspect login, model and quota signals | `/unii health` or `/unii health refresh` |
| Review usage and compression | `/unii usage 7d` |
| Find relevant original entries | `/unii recall <topic>` |
| List, pin, correct, supersede, forget or restore memories | `/unii memory` |
| Review unfinished work in this session | `/unii recover` |
| Inspect recent messages | `/unii history 20` |
| Browse the full tree, including original messages | `/unii tree` |
| Collapse or expand the view | `/unii fold`, `/unii open #0+4`, `/unii close #0+4` |
| Read one message, more text or its date | `/unii open #2`, `/unii open #2 5000`, `/unii date 2` |
| Select a model, effort or supported speed | T3 picker, `/unii model`, `/unii effort high`, `/unii speed` |
| Set a goal and check its completion | `/unii goal <task>` |
| Clear a goal or stop work | `/unii halt`, T3 Stop, `/unii stop [agent]` |
| Use native workers | Ask Unii to delegate, or use `/unii spawn`, `/unii agents`, `/unii tell` and `/unii tab` |
| Use the workspace | Ask Unii to read, write, edit or run shell commands. T3 handles permission requests. |
| View connected devices and client tools | `/unii devices`, `/unii mcp`, `/unii mcp t3-code t3_project_list` |
| Send an image | Attach in T3 or use `/unii image <path>` before the next message |
| Send recorded speech | `/unii voice <path>` or the web microphone. Local Parakeet MLX transcribes the recording. |
| Mac control | `/unii computer status`, then `/unii computer on` or `off`. Enable per session. |
| Export the full conversation | `/unii export` saves private JSON in `~/.unii/exports/<id>` |
| Use the other views | `/unii web` or `/unii account` |

Use the `/unii` prefix to avoid collisions with T3's own slash commands.
T3 shows the assistant's response and tool activity in the requesting thread.
For the shared log use the web or terminal views. Streaming text is local
to the originating T3 thread. Use `/unii status` to see other active turns.

### Pi Builder

In the Unii model picker on a Mac with Pi configured, select **Pi Builder · Opus 5.6** for fresh, text-only assignments. Switch back to **Orchestrator (Neon)** or another chat model for shared context.

Inside Unii, ask the orchestrator to use Pi Builder or run
`/unii build Add CSV export to Reports and run the report tests`.
The direct command returns the report in this turn. The orchestrator uses
`pi_builder` with automatic completion on the managed Mac relay.

Each task starts a fresh Pi process running Opus 5.6 at Medium effort in the current folder.
Include constraints and acceptance tests. Pi has its coding prompt and
read, bash, edit and write tools. Unii forwards each action for approval.
Its row lists each step. A declined step doesn't end the build.
No shared history, saved Pi sessions, startup instructions, skills or MCP
servers are loaded. The builder can read files its permissions allow.
Stop cancels the build. Check changes before retrying an interrupted task.

The Mac relay uses `/opt/homebrew/bin/pi` and the local Claude model
definition in `~/.config/uniichat/pi-builder/models.json`. Pi is private to
the relay and requires no separate provider registration.

### Native T3 workers

Ask Unii to delegate work in plain language. For example, ask it to
“Run two native workers in parallel. Have Sol check the tests and Opus
review the implementation. Summarize both reports.” You can also use
these commands directly.

    /unii spawn --model gpt-6.2-sol --effort medium --role test Run the existing tests and report failures.
    /unii spawn --model opus-5.6 --worktree Implement the agreed change and list affected files.
    /unii agents
    /unii tell <name> Check one more case and report the outcome.
    /unii tab <name>
    /unii stop <name>

Use the name returned at launch in place of `<name>`. The default uses
the parent model's native provider and the shared checkout. A worktree
starts at the parent commit, excluding uncommitted changes. T3 manages
its lifecycle. The picker labels for the command are `gpt-6.3-astra`,
`gpt-6.2-sol`, `opus-5.6`, `sonnet-5.6`, `fable-5.2`, `gemini-4-neon`, `gemini-4-carbon`,
`gemini-helium`, `gemini-4-hydrogen`, `gemini-pro-orchestrator-neon`,
`gemini-pro-orchestrator`, `opencode-go/deepseek-v4.1-flash` and
`opencode-go/muse-ember-1.1`.
Go workers need T3 to advertise the matching native OpenCode provider
and model. An unavailable target returns an error. There is no automatic
switch to a different model.

The parent sends the assignment and project to T3's native delegation
tool. It does not attach the shared history. Workers are instructed to
avoid memory services. This is an instruction, not a security boundary.
Only delegate to trusted workers, especially with Full Access.

T3 owns the child thread, approvals, cancellation and return notification.
The parent can finish its turn while the worker is active. When T3 wakes
the parent, Unii verifies the result and adds a work report to the
account tree. `/unii agents` shows the last reported states and links
for this parent. `/unii tab` shows the assignment and report log. Use
the native child link for the full transcript. A follow-up uses the same
child. A new review should use a new worker. Stop a detached worker with
`/unii stop <name>` or T3's child control. Stopping the parent's model
turn alone is distinct from cancelling an independent child.

During an active parent turn, `/unii tell <name> <message>` goes directly
to that worker. `/unii agents` lists the last known states without polling.
Ordinary corrections go to the parent. Native T3 chooses whether to steer,
queue or start a follow-up by default. Explicit delivery modes are preserved.
The worker's provider controls when it can read a correction.

A reconnect checks the T3 parent before restoring worker handles. Unii
records immediate results and verifies completion notifications separately
for each child. If one lookup fails, the other reports still arrive. Run
`/unii recover` to check missing reports. For uncertain delivery, inspect
the child first. `/unii recover retry <name>` reuses the saved request ID
and delivery mode. It never runs automatically. The background command
setting controls shell jobs only. T3 owns worker completion notifications.

Workers inherit the parent thread’s permission mode and any managed limits. Choosing a stricter mode in T3 still takes effect.
The integration doesn't change standalone Codex or Claude settings.

The web and terminal clients keep Unii's built-in agents. They do
not launch T3 children. Internal agents use the account memory view and
return reports through the original Unii loop.

### Import

Preview a Claude Code or Codex log folder, an individual JSONL file, or
a ChatGPT or Claude website export. Quote paths containing spaces.

    /unii import "/path/to/conversations.zip" sessions
    /unii import "/path/to/conversations.zip" since 2026-06-01 -#2 go
    /unii import claude sessions
    /unii import chatgpt sessions
    /unii import pause
    /unii import resume

Only `go` appends the selection to the account. Add `tools` to include
tool calls and outputs. The importer deduplicates previously imported
messages. Importing private history can consume significant Claude quota
and sends text to the compactor. The web import dialog is available for
interactive selection. Account deletion and sign-out are in the web UI.
Deleting an account does not remove T3's transcript copies or exported files.

### Device access

Unii can request Mac screen actions in either mode. Start with
`/unii computer status` to check macOS permissions, then use
`/unii computer on` to enable requests for this session. T3 applies its
permission policy. Accessibility and Screen Recording are required.
Screenshots can reach the selected model. Use `/unii computer off` when
finished. This also closes the active Native runner.

**Codex Computer Use (Skydive)** is a separate integration. Select Astra
or Sol with **Tools** on Native, then enable computer access as above. The Mac needs a working Codex Computer Use installation. Ask for
a read-only check before requesting a click. A connected plugin alone
does not establish desktop consent or browser sign-in. Unii currently
exposes this plugin only through Native Codex. Claude Code, Antigravity, OpenCode Go
and Pi Builder have no direct Skydive integration here.

Additional terminals on the same account can offer their own devices.
Use a secure tunnel and keep the account host bound to loopback.

## Build and install the Mac client

This fork preserves the standalone API-key server. The T3 profile
uses Bun, `codex`, `agy`, `opencode` and a local Claude proxy at `http://127.0.0.1:8317`.
It reads HUB_URL and HUB_API_KEY from `~/.cli-proxy-api/hub-keys.env` at
runtime. No secrets are bundled. Voice requires FFmpeg, parakeet-mlx and
a local Parakeet v2 model cache. Mac control requires Swift.

    bun install --frozen-lockfile
    bun run check
    bun --no-env-file scripts/install.ts

The installer writes a versioned build under `~/.config/uniichat/releases`
and switches the `current` symlink. Register the absolute path to
`~/.config/uniichat/uniichat-acp` as an **Settings → Providers → Add provider → Show more → Local ACP command**
provider named **Unii**. The installer never edits T3's settings.
For a coordinated upgrade, build on both machines and restart the VPS
service while idle. Restart the provider to load the new Mac build.

    ~/.config/uniichat/control status
    ~/.config/uniichat/control start
    ~/.config/uniichat/control login
    ~/.config/uniichat/control stop

Stopping the host disconnects all Unii views. Other T3 providers are
unaffected. For the managed VPS use `control start` to start it again. The private sign-in link
printed by `login` is valid for 15 minutes. Treat `~/.unii/t3.log` as
sensitive. Check `~/.unii/t3.err` if the host fails to start.

For terminal access use the bundled client. The upstream website installer
targets the public release.

    UNII_NO_TELEMETRY=1 ~/.config/uniichat/current/unii https://<private-vps-hostname>:8788

The bundled terminal follows the upstream terminal sign-in flow. Open
the link from the host log and verify the code displayed in the terminal.

For an isolated local test without the remote launcher choose **a different home, port and account**
on the same executable. Always pass the same three options for its
`--start`, `--acp`, `--login`, `--status` and `--stop` commands.
The host and one account's views share a single database writer.
