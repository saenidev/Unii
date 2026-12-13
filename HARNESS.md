# Using Unii

Open **Unii controls** from the browser menu. The same commands run in
the web composer, terminal and T3 Code when Unii is the selected provider.
They go straight to the account host, so a status check or memory edit
doesn't start a model turn. Resuming work can start a turn.

## Find and edit a memory

Use `/unii recall <topic>` to find an entry and its ID. A single account
still has one timeline. New T3 entries carry a hash of their workspace
root. T3 uses that root automatically. Other clients can supply the
`project` argument when saving or finding a note. A different path can
have a different project hash. Historical entries without one remain
searchable. Project preference is a ranking hint, never a privacy boundary.

| Command | Effect |
| --- | --- |
| `/unii memory` | List memory controls and preview visible entries |
| `/unii memory pin #12` | Prioritize the entry in recall and future context |
| `/unii memory unpin #12` | Remove the pin |
| `/unii memory correct #12 Use Bun for tests` | Update the wording without changing the ID |
| `/unii memory supersede #12 #17` | Retire the old entry in favor of a newer visible one |
| `/unii memory forget #12` | Suppress that ID in recall, zoom and future context |
| `/unii memory restore #12` | Clear all edits on that ID and return to the original |

Corrections have the same 480-byte, single-line limit as notes. Pin,
correction and project matches get extra weight. The prompt adds at most
seven focused excerpts alongside the usual chronological tree. In-flight
peer work stays outside the automatic T3 view. An edited leaf also hides
any stale parent summary. Unaffected siblings can still be read separately.

**Forget is reversible.** It applies to one ID, including that ID's
attachments in future recall. Original records stay in the archive and
backups. Separate mentions, other pages of a long message, worker logs,
previous exports, T3 transcripts and context already sent to a model can
still contain the information. There is no automatic erasure of those copies.

The MCP tools `uniichat_memories` and `uniichat_manage` use the same controls.
Only writable connections offer changes. Use `action` and `id`, plus `text`
for a correction or `replacement` for supersession. On the host, use
`uniichat-memory memories` and `uniichat-memory --write manage pin 12`.

## Check availability and usage

- `/unii health` shows each configured route. `/unii health refresh` forces
  a new probe after a login or quota reset. Routine checks reuse signals for
  up to one minute. A confirmed login, quota or model error stops new work
  on the selected route. Uncertain status still permits an attempt. Model
  and effort choices never change automatically.
- ChatGPT uses the host's signed-in Codex CLI. Antigravity and Claude use the
  Mac client in this deployment. In the standalone hosted browser or terminal
  those routes say **needs Mac**. Claude's proxy reports its catalog and
  aggregate profile expiry. It can refresh expired profiles, and doesn't
  expose an authoritative subscription balance through that catalog.
- `/unii usage 1d`, `7d` or `30d` show rolling account totals from installation
  onward. Compression and import summaries appear in the totals and also
  have a breakdown. A call is one model attempt, which can include multiple
  requests. Cached input is separate from normal input. Missing token
  figures are identified. API equivalents use only the bundled rates that
  match a model. They are estimates, not subscription bills. Quota windows
  cover the provider account and can include work outside Unii. Native T3
  worker usage is tracked by T3. The local usage journal contains counts,
  model names and timing, with no prompts or replies.

## Reconnect and recover

The standalone clients reconnect their WebSocket. The T3 launcher restores
confirmed sessions, workspace bindings, model and effort. Old approvals
expire. Screen control requires a fresh opt-in. Commands that were sent
before a disconnect may have run, so review their effects before continuing.
The memory relay retries a lost read once and leaves uncertain writes alone.

Use `/unii recover` from the original session. For a stopped assignment,
inspect the workspace and run `/unii recover resume <name>` or
`/unii recover resume turn`. Unii asks the worker to check what already
happened. Screen-control jobs cannot be resumed through this command.

T3 retains ownership of native children and their approvals. The harness
stores request IDs before dispatch and verifies terminal notifications
against the parent and child before accepting reports. A confirmed report
survives a disconnect until the account log acknowledges it. Recovery
checks previously received notifications only. If dispatch itself lost
its acknowledgement, check T3's children, then use
`/unii recover retry <name>` to retry that exact request with the original
request ID. Never use retry to start an unrelated assignment.

## Protection and recovery copies

Recognized credential formats are rejected in notes and corrections, and
masked in newly stored conversation text, tool records, summaries and agent
logs. This cannot detect every secret or inspect image pixels. The actual
operation still needs its original inputs at execution and approval time.
Use environment variables or a secret manager. If a real secret was exposed,
rotate it. Editing a memory cannot revoke credentials.

The host reports storage sync failures. If a note lost its acknowledgement,
retry with identical text and project. The writer checks for the original
record before acknowledging a duplicate.

The installed VPS uses its existing weekly Restic backup job. The Unii
helper runs first and writes a separate encrypted snapshot tagged `unii`.
The existing sync folder replicates the encrypted repository to the Mac.
The general backup and restore drill select their own `weekly` tag.
Unii snapshots are retained independently. Monitor storage and keep the
Restic password file separate from the encrypted repository.

For another deployment, install `deploy/unii-backup.py` as `unii-backup`.
Set `RESTIC_REPOSITORY` and `RESTIC_PASSWORD_FILE` for the existing encrypted
repository. No password belongs in an argument or in Git.

    unii-backup backup
    unii-backup verify
    unii-backup restore --destination /private/new-restore-directory

The helper takes a consistent SQLite copy and checks for concurrent changes
to the user tree before publishing. It includes indexed logs, summaries,
attachments, controls, agent state, usage and migration metadata. It omits
host logs, provider secrets, transient sockets and project checkouts. It
verifies a round trip, SHA-256 digests and index references. Use `--id` to
choose an older Restic snapshot. Restores require a new directory. Check
the restored account with `uniichat-memory --home <restored-dir> status`
before a planned cutover. Keep only one live writer.
