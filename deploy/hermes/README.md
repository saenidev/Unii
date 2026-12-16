# Unii in Hermes

Select **Unii** in the Hermes model picker. Opus 5.5 is the initial default.
In a new chat, send `unii status` without a slash to check the account and
selected model. Hermes handles slash commands itself. The model list comes
from the same ACP host as T3. Each completion opens a fresh transport session.
Unii assembles shared history. Client instructions, tool schemas and the
current tool results travel as transient context. The account logs user
turns, replies, tool requests and continuation markers.

Claude runs in bare, single-turn Claude Code with a private temporary catalog
of the tools Hermes offered. The relay has no native shell, files or MCP
servers enabled in Claude Code. Hermes validates and executes returned calls
under its normal permissions. Replies are buffered until the call completes.
Other models use the Hermes ACP text tool protocol. T3-specific steering,
background jobs and slash commands are outside this adapter.

On macOS, set `~/.config/uniichat/remote` to the SSH alias of the account
host. On Linux, the relay uses the local account socket. Claude runs
locally by default. To run it on a Mac instead, put the Mac SSH alias in
`~/.config/uniichat/hermes-claude-host` on Linux and reload the provider.
Set the file to `local` to switch back.

## Optional hook context

If a trusted hook appends a single line such as `[project] Build ready`
after a blank line, add `"hermesContextTag": "project"` at the top level
of the [private integrations file](../../HOSTING.md#optional-service-descriptions)
on the machine running Hermes. The adapter sends that line to the model
as transient context and keeps it out of the stored user message.
Leave the setting out to keep the entire message. Pick a distinctive
tag because matching user-written suffixes receive the same treatment.

## Install

Build on each machine from the Unii checkout with dependencies installed.
Run the signing commands on macOS only. Install the relay on each machine that will run it.

    bun build --compile --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig Hermes.ts --outfile dist/uniichat-hermes
    codesign --force --sign - --identifier dev.uniichat.hermes --preserve-metadata=entitlements dist/uniichat-hermes
    codesign --verify --strict dist/uniichat-hermes
    install -m 700 dist/uniichat-hermes ~/.local/bin/uniichat-hermes

Run the installer with ruamel.yaml available. It preserves the Hermes user
profile setting and turns off general built-in memory. It backs up the default config
and existing plugins under `~/.hermes/backups/before-unii-*` before updating.
The regular Mac Unii installation supplies the remote alias and memory binary.
The VPS needs its normal account service and memory binary.

    ~/.hermes/hermes-agent/venv/bin/python deploy/hermes/install.py
    hermes gateway restart
    hermes memory status
    hermes mcp test uniichat

Run `python3 deploy/hermes/smoke.py` for a real Opus tool round trip with
a separate temporary account and Hermes home. It installs an isolated
Hermes runtime and uses the configured Claude subscription. For rollback
restore the saved config and any saved plugin folders and restart Hermes.
