# Standalone configuration

`~/.unii/config.json` (optional; the dir is `$UNII_DIR`). Each key may
also be set as the variable `UNII_<KEY>`:

- `site`: the server's origin, for sign-in links (default
  http://127.0.0.1:8788). Another port: `UNII_SITE=http://127.0.0.1:9000
  bun Server.ts 9000`.
- `vendors`: what the server offers, comma-separated: `claude-api`
  (default), `openai-api`, `codex`, `antigravity`, `opencode-go`. For OpenCode
  Go, offer only `opencode-go/deepseek-v4.1-flash` and
  `opencode-go/muse-ember-1.1`. For example,
  `UNII_PICK=opencode-go:opencode-go/deepseek-v4.1-flash:low:slow`.
  Keep the compactor on an available host route. The hosted T3 profile
  runs both OpenCode modes through the Mac relay.
- `models`: the models offered, by label ([Pick.ts](../Pick.ts); default all).
- `pick`: what a chat runs on until it picks another,
  `vendor:model:effort:speed` (default `claude-api:sonnet-5.5:medium:slow`).
- `compactor`: what writes the summaries (default
  `claude-api:haiku-5.5:high:slow`).
- `agents`: what subagents run on (default: the chat's pick).
- `work`: the agents' working dirs on each device (default
  ~/.unii/work).
- `rules`: a file appended to every system prompt.
- `after`: a shell command run after each turn.
- `workers`: how many processes serve the users (default none: one
  process). With a number, `Server.ts` only routes, behind a proxy that
  honors its `x-unii-worker` header (Server.ts explains).
- `apple`, `apns`: the iOS app's App ID and push key id (ios/).

Keys are read from the environment: `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `RESEND_API_KEY` (to email sign-in links; none: they
print), `APNS_KEY`.

With only an OpenAI key, set `vendors`, `pick` and `compactor` to
`openai-api` models, e.g. `UNII_VENDORS=openai-api
UNII_PICK=openai-api:gpt-6.1-sol:medium:slow
UNII_COMPACTOR=openai-api:gpt-6-luna:high:slow`.

Self-hosted Unii does not bill users. Your model providers may charge for API usage. Billing.ts is the one place a hosted server
plugs in its billing (uniichat.com sells credits; this repo has none).

## The unii terminal

`web/install.sh` (served at /install.sh) runs the official installer,
which installs the released `unii` executable. `unii` alone opens
uniichat.com; `unii <url>` opens any server. Run with
`UNII_COMPUTER=1` on a Mac, the agent may use its screen (it compiles
Computer.swift with swiftc; macOS asks for Screen Recording and
Accessibility).

Telemetry: once a day the `unii` terminal asks bend-lang.com's /check
for the latest version (Term.ts update_check), sending its version, OS
and CPU type, no account and no id; it also says whether this computer
has ever self-hosted (set for good the first time it runs `unii serve`
or opens a server other than uniichat.com). It is the one call a
self-hosted Unii makes to the upstream maintainer. `UNII_NO_TELEMETRY=1` turns it off.
