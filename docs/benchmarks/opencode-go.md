# OpenCode Go verification

On 21 December 2026, the installed Mac launcher used OpenCode 1.19.6 at
Low effort. The client selected the two Go models by their full IDs in
[Unii’s picker](../t3-code.md#opencode-go). Each model and mode used a fresh
account, a temporary project and a new ACP connection. Only the CLI on
the Mac handled authentication.

## OpenCode 2.6.6

Later on 21 December 2026, Unii moved to OpenCode 2.6.6. Its `acp`
command takes no `--pure` or `--standalone` flag. Permission requests
name the tool in `name`, put the path in `title` and pass `rawInput.path`.
A declined permission cancels the prompt, so Unii sends the reason as the
next one. Results arrive in `content`. `rawOutput` holds only the exit code
or error. The live comparison
(`scripts/native-smoke.ts --live --compare`) passed 16 of 16 turns across
both models in MCP and Native modes, at 1.6 to 4.4 s per turn, with one
11 s DeepSeek MCP outlier. T3 Code's OpenCode provider points at the
same binary.

## Installed launcher results

Each cell shows seconds from the ACP prompt to the stop reason. One
observation per cell includes automatic permission responses. The
native file tool is disabled in MCP only. Health ran before the first
reply. The steering measurement includes the original request and the
correction. Cancellation was sent 0.75 seconds after starting the prompt.

| Model | Mode | First reply | Date | Native read | Zoom after resume | Recall | Image | Steering | Next turn | Cancel | Health refresh |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| DeepSeek V4.1 Flash | MCP only | 6.176 | 8.361 | — | 7.542 | 5.196 | 5.535 | 6.252 | 5.469 | 0.758 | 4.438 |
| DeepSeek V4.1 Flash | Native | 3.344 | 3.006 | 3.191 | 5.557 | 3.165 | 1.889 | 4.348 | 2.34 | 0.758 | 4.743 |
| Muse Ember 1.1 | MCP only | 6.669 | 4.843 | — | 5.798 | 4.841 | 5.019 | 5.903 | 4.692 | 0.758 | 4.539 |
| Muse Ember 1.1 | Native | 2.621 | 1.766 | 2.201 | 3.497 | 1.999 | 1.415 | 2.525 | 0.713 | 0.762 | 4.365 |

All four combinations passed. Muse sometimes announced a tool call
before giving its answer. The tool checks compared the final line and
the recorded operation. The first reply and post-steering reply were
checked exactly. Each correction was accepted and appeared once.

Health showed both models as listed. The CLI did not report remaining
quota. A simulated rate-limit error tested the quota state without
exhausting an account. These short runs do not measure long-session
performance or the time a person takes to review permissions.

## Repeating the checks

The fast driver check uses the signed-in CLI, real model calls, a synthetic
workspace and a fixture MCP endpoint. Run it from the repository root.

```sh
bun --no-env-file scripts/native-smoke.ts --live \
  opencode-go/deepseek-v4.1-flash opencode-go/muse-ember-1.1
```

For the full ACP check, start a separate foreground account host on a
free local port. Port 18792 must also be free for the relay’s MCP
forwarding. Use a new private directory for each run.

```sh
fixture=$(mktemp -d)
install="$HOME/.config/uniichat"
UNII_TOOLS_PORT=18792 UNII_REQUIRE_CLIENT_MODELS=1 \
  "$install/current/uniichat-t3" --host --home "$fixture" \
  --port 19346 --account acp-fixture@unii.invalid
```

Point an ACP test client at the following command with the same fixture
path. The first argument selects the local relay, even on a Mac with a
configured SSH remote. It requires an explicit home and account. It
connects only to an already running host.

```sh
"$install/uniichat-acp" --local-relay --home "$fixture" \
  --port 19346 --account acp-fixture@unii.invalid
```

1. Initialize ACP and open a session in an empty project containing a
   random value in a fixture file. Check the two Go names and set
   `model`, `harness` (`unii` or `native`) and `thought_level`.
2. Run `/unii health refresh`. Check for both Go models. Ask for an
   exact readiness reply while supplying a separate random code.
3. Request `date` for message 0. Verify one tool call and match the
   final date to the tool response. In Native, also check a file read
   against the fixture. Approve only the requested workspace launch and
   the exact read. No shell commands or writes are needed.
4. Close and resume the session with its saved harness choice. Verify
   the selected model, then recover the code with `zoom` and `recall`.
   Send a solid-color PNG and check the model’s color identification.
5. Send `_session/steer` during a calculation. Check acceptance, a single
   correction reply and a clean subsequent turn. Use `session/cancel` on
   a longer response and verify the cancelled stop reason.

Stop the test host when finished. The local relay exercises the Mac
permission and model paths. It excludes SSH transport, the production
VPS, the T3 desktop UI and human review time.
