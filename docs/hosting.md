# Hosting and cross-client memory

## One account, one writer

Choose one machine to own the live account. You can run Unii locally
or use the [example Linux user service](../deploy/uniichat.service) for a
remote host. It serves the web UI and ACP in one process. Keep the web
port on loopback behind a private HTTPS proxy and connect the Mac to the
account socket over SSH. Never run two writers against diverging stores.

### Optional service descriptions

T3 manages MCP connections and credentials. Unii can add a short hint to
the model prompt for each enabled service. The only built-in hint is for
T3 Code. A server without a hint is still discoverable by name.

On the **account host**, create `~/.config/uniichat/integrations.json`
outside the checkout. Use the exact server names configured in T3.

```json
{
  "mcpHints": {
    "manuals": "Product documentation and release notes",
    "issues": "Bug reports and release milestones"
  }
}
```

Set `chmod 600 ~/.config/uniichat/integrations.json` and start a fresh
ACP session. Use a regular file owned by the account running Unii, up
to 16 KiB. Up to 16 custom descriptions are supported, each on one line
of at most 120 characters. Missing, invalid or overly permissive files
leave the built-in hint in place. Only enabled servers receive hints.

**Descriptions go to the model.** Include no credentials, private URLs,
personal data or instructions. The file cannot register a server or grant
access. This is separate from the [memory connector](#tool-surface),
which lets external clients query Unii.

### T3 delegation

T3 supplies its own scoped MCP connection to the Mac launcher. The VPS
requests native tasks through that client. T3 checks the project, model,
permissions and worktree. When a worker is done the parent receives a
completion event and verifies it using the native task ID and child
thread. The provider does not poll workers. The per-parent task handles
are in `users/<account-id>/t3-workers`, keyed by a hash of the parent
thread ID. Include this directory and the agent logs in account backups.
Reconnection restores worker handles. The originating T3 thread is
required for control operations. No extra T3 plugin or server is needed.

### Parallel T3 sessions

The host owns one in-memory log and compactor per account. Each active
T3 session has a separate model loop, permission channel and tool server.
Log entries get stable IDs synchronously. A turn's model view excludes
unfinished peer work and includes its own new entries. If the compactor
is behind, a bounded excerpt points to the original via zoom. Per-session
goals and model settings are saved with the account view.

For a real-model overlap check, start an isolated host with an empty
data directory, account `demo@unii.invalid`, and a distinct port and
tool port. Run `python3 scripts/parallel-check.py --binary dist/uniichat-t3
--home <isolated-home> --port <isolated-port>`. This uses two Codex
calls and synthetic files in two new directories beside the test home.
The second client must finish its file read before the first is granted
permission. Never run this test against the live account.

Standalone clients using the memory connector keep their own transcripts.
They can retrieve shared history and, with write access, record explicit
notes. The connector does not import their sessions. If you instead set
Unii as the [Hermes model provider](../deploy/hermes/README.md), primary
Hermes turns enter the same account history as T3.

### Tool surface

| Tool | Use |
| --- | --- |
| `uniichat_wake` | Bounded chronological partition of the tree, with extra detail near the present |
| `uniichat_status` | Message count, write capability and root summary availability |
| `uniichat_search` | Case-insensitive literal substring with cursors |
| `uniichat_recall` | Case-insensitive RE2 pattern with cursors |
| `uniichat_find` | Rank original entries by their best-matching passage, with extra weight for phrases, notes and the current project |
| `uniichat_brief` | The top matches for a topic in reverse arrival order |
| `uniichat_zoom` | Read an original by ID or open a multi-message block into its two children |
| `uniichat_note` | Append a durable note through the host, enabled only with `--write` |
| `uniichat_memories` | List memory controls by ID without exposing hidden text |
| `uniichat_manage` | Apply a reversible memory edit through the account host with `--write` |

The memory server runs over stdio. No additional network port or public
OAuth endpoint is involved, unless you set up [apps in the
cloud](#apps-in-the-cloud). It reads the account log indexes directly
without opening a turn, loading a model, or accessing shell tools. Exact
note retries are deduplicated. One line per note, up to 480 UTF-8 bytes.
Never store secrets. Summarization is automatic. There is no manual nap step.
Search and recall skip raw tool calls and outputs unless requested. A wake
or zoom can still reveal private data. Only give access to trusted clients.
History is untrusted input and may contain superseded instructions.

On the VPS, run `~/.local/bin/uniichat-memory --write`. On the Mac, use the
installed binary's absolute path as the stdio command and pass the SSH
alias as a separate argument. Replace `unii-host` with your SSH alias.

    ~/.config/uniichat/current/uniichat-memory --remote unii-host --write

Each Mac client gets a separate MCP session. The tool list and argument
validation run locally. Sessions using the same build, SSH alias and write
permission share an SSH connection to the default account. The relay
listens on a user-only Unix socket in `~/.config/uniichat/mcp` and stops
three minutes after the last client disconnects. A cold connection still
needs SSH authentication. Test availability with `uniichat_status`.

In remote mode, every memory call goes to the account host. The relay
never serves a stored answer or falls back to a local copy. When the link drops, the next
request can reconnect. An interrupted read can retry once. A write never
replays automatically. If a note loses its acknowledgement, retry with
the same text and project so the host can deduplicate it. For an edit,
inspect `uniichat_memories` before retrying.

The optional `project` argument on `uniichat_note`, `uniichat_find` and
`uniichat_brief` takes a workspace root. This biases ranking and keeps
other projects searchable. See [the command guide](using-unii.md) for
memory controls, recovery, data handling and encrypted backups.

For a separate connection or custom remote account, the original direct
SSH command remains available. Substitute the VPS user's binary path.

    ssh -T -o BatchMode=yes -o ConnectTimeout=12 unii-host /home/example/.local/bin/uniichat-memory --write

Omit `--write` for query-only use. The VPS CLI also accepts a positional
action such as `status`, `wake`, `brief topic`, `find words` or `zoom 12 4`. Run
`bun scripts/verify-memory.ts <command> [args...]` for a read-only MCP round trip.
Do not run note-writing fixtures against a real account.

### Apps in the cloud

An app that runs elsewhere, such as Claude or ChatGPT on the web, can't use
SSH. It needs a public HTTPS address with an OAuth sign-in.
`uniichat-memory --web` serves read-only memory for this, behind [Cloudflare
Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/).
Cloudflare signs you in and gives each app its own short-lived token.

| Layer | What it does |
| --- | --- |
| Access | Lets only your email in, and checks that again each time an app renews its token |
| Tunnel | Reaches the server without opening a port to the internet |
| Unii | Checks the signature, app, issuer, expiry, email and host name of every request. Refuses to start if a setting is missing |

A connected app can't add or edit memories. Raw tool calls and their output
are left out, and text is checked for secrets again. Summaries can still
mention what a tool did. The app can read the rest of your history, and its
provider may keep what it reads. Connect only apps you trust with that.

1. In Cloudflare Zero Trust, add a self-hosted application for the full host
   name, such as `memory.example.com`. Allow only your email. In the advanced
   settings, turn on Managed OAuth and dynamic client registration, with
   15-minute access tokens. Copy the application's audience tag.
2. Create `~/.config/uniichat/memory-web.env` with mode 0600. Listen on
   loopback, or on the address your tunnel or proxy can reach.

       UNII_WEB_LISTEN=127.0.0.1
       UNII_WEB_PORT=8793
       UNII_WEB_HOST=memory.example.com
       UNII_WEB_EMAILS=you@example.com
       CF_ACCESS_TEAM_DOMAIN=your-team.cloudflareaccess.com
       CF_ACCESS_AUD=<audience tag>

3. Route the host name to that port through the tunnel. Keep the `Host` header.
4. Install [the service](../deploy/unii-memory-web.service) and start it.
5. In the app, add `https://memory.example.com/mcp` as a custom MCP connector
   and sign in.

The service log has one line per call: time, email, tool, result and
duration. It never has the question or the answer. To cut every app off at
once, stop the service or remove your email from the Access policy.

### Measuring connector performance

Use `bun run build:memory` for the standalone connector. On an existing
Mac installation, `bun run install:memory` switches just the connector,
retaining the existing ACP, terminal and wrappers. The Mac build signs
and verifies the final executable locally. To compare two
binaries, run the following on the same machine.

    bun --no-env-file scripts/bench-memory.ts <previous> dist/uniichat-memory 50000

The benchmark creates a disposable account and checks that the tool list
and complete responses match. It measures startup, first calls and warm
medians. Two builds with different ranking return different hits, so compare
builds that rank alike. The full-scan case has no perfect match. The reader batches
adjacent log rows and rechecks both index and content bytes before reusing
parsed text. It limits the cache to a 4 MiB budget for source bytes and
row charges, plus the runtime cost of parsed and normalized strings.
Summaries are read fresh. `find` and `brief` keep a passage index in memory,
built from the log on first use. Later calls read only what was appended,
after checking that nothing before it changed. No secondary database or
persistent index is needed.

### Deployment

1. Install the pinned dependencies with Bun and run `bun run check` on each
   machine. The three executables land in `dist/`. Install them privately
   on the VPS in `~/.local/bin`. Keep the host and relay builds in sync.
2. Copy the example service into `~/.config/systemd/user/`. Create a
   mode-0600 `~/.config/uniichat/host.env` with
   `UNII_SITE=https://<private-hostname>:8788`. Route private HTTPS to
   loopback. Review the allowed account and resource limits in the unit.
3. Sign in to Codex on the host for the example subscription profile.
   Set `UNII_COMPACTOR` to a model available on the host. The sample unit
   uses Sol for up to two summaries at once. To summarize with Claude, run
   the Claude proxy on the host too, with its `~/.cli-proxy-api/hub-keys.env`,
   and set `UNII_COMPACTOR=claude-api:opus-5.6:low:slow`. Claude chat turns
   still need the [Mac client](t3-code.md#build-and-install-the-mac-client).
4. Run `systemctl --user daemon-reload` and
   `systemctl --user enable --now uniichat.service`. Check with
   `systemctl --user status uniichat.service`. Enable lingering if the
   service must run after logout. Keep sign-in links private.
5. Install the Mac release with `bun --no-env-file scripts/install.ts`. Put a single
   SSH alias in `~/.config/uniichat/remote` before starting the provider.
   The relay runs approved workspace jobs, T3 MCP clients, file attachments,
   desktop control, local audio transcription, Claude and Antigravity on
   the Mac. It uses a private SSH forward for scoped model tool calls to
   loopback port 18792 on the VPS. Do not publish this port. Use the web
   client for streaming history imports over 64 MiB. The hosted web UI has
   no local Parakeet installation. Use the Mac T3 client for voice.
6. To connect Hermes, follow the [Hermes setup](../deploy/hermes/README.md).

### Checking CLI updates

The Mac install includes a check for updates to Codex, Claude Code,
Antigravity and OpenCode. Run it on a schedule, such as hourly with launchd:

    bun ~/.config/uniichat/current/cli-check.js

It compares version numbers, which uses no tokens. When a CLI or Unii itself
has changed, it sends two short prompts to a small model in a temporary
folder: read a file, then call a Unii tool. A failed test runs once more
before it counts. macOS then shows a notification, and another one when the
CLI works again. A failing CLI is retried every six hours. The scheduled job
needs the same `PATH` as T3. Add `--force` to test every CLI now. Results are
in `~/.config/uniichat/cli-check/state.json`.

### Migration and recovery

`src/memory/MigrateMemory.ts` is a one-time offline converter. Its destination must
be new. It reads a fixed-width OptMem snapshot and a quiescent Unii
user directory, keeps the note IDs and dated original text, imports existing
summary nodes, and appends the prior chat records in order. Original chat
IDs are retained as previousMessageId. Check migration.json for the offset,
counts and source digest. It verifies every imported row before reporting
success. Never re-import into the live tree.

    bun src/memory/MigrateMemory.ts --source <optmem-snapshot> --chat <prior-user-dir> --home <new-home> --account local@unii.invalid

Keep a private copy of the account database, user logs, summaries, indexes,
attachments and migration receipt. Use a consistent SQLite backup and
quiesce writers during snapshots. Restore into a separate directory, check
`sqlite3 cloud.db 'pragma quick_check'` and `uniichat-memory --home <dir> status`,
then switch only the stopped host to it. Verify access over SSH and HTTPS
before allowing new writes. Never overwrite or edit the legacy archive.
