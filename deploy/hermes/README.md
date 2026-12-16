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

The Mac connects to the VPS account over its existing Unii SSH alias.
The VPS connects locally to the account socket. The default on the VPS
is `local` in `~/.config/uniichat/hermes-claude-host`. Each machine uses its
own Claude Code login through its loopback hub on port 8317. To use the Mac
for inference instead, set the file to its SSH alias and reload the provider.
The VPS Agent Proxy service is disabled. Explicit Anthropic
aliases, helper models and the screen planner use the VPS loopback hub
directly. Sophia uses its own Codex login and separate memory. When the
Mac relay is selected and the Mac is offline, choose Astra or Sol on the VPS.

## Install

Build on each machine from the Unii checkout with dependencies installed.
Run the signing commands on macOS only. Install the Mac relay before the
VPS relay. Use the existing SSH alias for the Mac on the VPS only.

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
