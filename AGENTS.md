# Working in this repo

- Commit each finished, tested piece of work, and push it to `main`. Don't
  leave finished work uncommitted.
- Before pushing, run `bun run check`. For a change to docs only, check the
  links instead.
- Commit only your own changes. Other agents may be editing this checkout.
- This repo is public. Keep keys, transcripts, host names and personal
  settings out of it. Personal settings go in `~/.config/uniichat/`.
- Normal chats run in the real CLIs (Codex, Claude Code, Antigravity,
  OpenCode). Unii's own tool loop (`src/models/Agent.ts`, `src/tools/`) stays
  for MCP only, summaries, Hermes and shared services. Fix it when one of
  those breaks. Don't add features to it to match a CLI.
- The README has a map of the code. Put a test beside the code it covers.
