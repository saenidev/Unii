# Native harness verification

Measured on 16 December 2026 using Codex 0.177.4 on the Mac and 0.177.3 on the VPS, Claude Code 2.1.332 and Antigravity 1.5.27. The [T3 guide](../t3-code.md) explains how to switch modes.

The [84-turn comparison](harness-paired.md) covers six additional task types and reports cache reads and writes. The picker now calls the managed mode **MCP only**.

## Timing

A synthetic ACP client issued prompts through the Mac relay over SSH to a separate VPS account. Each prompt requested a single zoom of message 0 and an exact two-part answer with the remembered word and a fresh suffix. The client approved the test workspace and permitted the fixture lookup. No human response time is included. The test used the real CLIs, the Unii view, a temporary account, and a private port. It excluded background summarization and the desktop UI.

| Medium effort | Mode | First call | Subsequent calls | First answer text |
| --- | --- | ---: | ---: | ---: |
| Astra 6.3 | Managed | 7.91 s | 4.30 s | 4.27 s |
| Astra 6.3 | Native | 10.41 s | 5.67 s | 5.39 s |
| Opus 5.5 | Managed | 4.20 s | 4.32 s | 4.31 s |
| Opus 5.5 | Native | 6.28 s | 3.77 s | 3.45 s |
| Neon 4 | Managed | 13.01 s | 13.41 s | 13.15 s |
| Neon 4 | Native | 13.74 s | 10.30 s | 9.77 s |

Subsequent-call columns are medians, three observations per Astra mode and two per Opus or Neon mode. The service retained its normal caching policy for each provider. Native Astra reported progress before the answer in the first round. After splitting public commentary from answer text, all eight Astra reruns matched the requested format. Those reruns and the 12 Opus and Neon trials matched the expected answer with a single lookup each. Results reflect small sequential samples, changing account history, provider variability and different first-call costs. They do not predict coding speed, intelligence or accuracy on larger tasks.

## Token accounting

| Follow-up medians | Input including cache | Fresh input | Cache reads | Cache writes | Output |
| --- | ---: | ---: | ---: | ---: | ---: |
| Astra managed | 26,684 | 751 | 25,998 | 0 | 46 |
| Astra native | 30,902 | 920 | 29,971 | 0 | 40 |
| Opus managed | 27,891 | 3 | 24,911 | 2,977 | 94 |
| Opus native | 17,066 | 6 | 15,842 | 1,219 | 86 |
| Neon managed | 36,805 | 20,624 | 16,181 | 0 | 306 |
| Neon native | 37,334 | 4,838 | 32,496 | 0 | 151 |

Columns are independently rounded medians. Input totals come from each trial before taking medians. Antigravity 1.5 reports input excluding cache hits. Codex reports input including them. This release fixes earlier double subtraction on Antigravity. Historical usage logs are unchanged. [Per-turn measurements](native-measurements.json) contain counters only.

## Coverage

- Native file reads and memory plus zoom passed on Astra, Sol, Opus, Fable, Neon, Orchestrator Neon and Antigravity Opus using temporary files and a synthetic MCP fixture.
- Both platforms passed type checking and 201 tests. The suite includes permission refusals, cancellation, delayed replies, steering, history updates and recovery. The staged compiled host negotiated both modes. The Mac Codex plugin inventory showed three connected Computer Use tools with screen control on and none with it off.
- The full T3 GUI permission matrix, a consented desktop action, ChatGPT browser authorization, retention inside Antigravity, real-world long sessions and a live post-restart prompt remain unverified. Provider-specific transcripts, fork and rollback controls, rich diff displays and ambient hooks are outside the shared interface. The full CLI customization sets differ across providers.
- No separate native session is restored from disk. Unii restores the view from the shared account. Provider-side settings can still affect retention.

## Recheck

Run `bun run typecheck`, `bun run test` and `python3 -B scripts/harness-bench.tests.py` for offline checks. The following two commands use real subscriptions with temporary fixtures. The comparison command runs locally and omits the SSH round trip. A Mac with unrecognized Codex configuration may take the managed one-shot fallback, which changes timings.

```sh
bun --no-env-file scripts/native-smoke.ts --live gpt-6.3-astra gpt-6.2-sol opus-5.6 sonnet-5.6 fable-5.2 gemini-4-neon gemini-pro-orchestrator-neon
bun --no-env-file scripts/native-smoke.ts --live --compare gpt-6.3-astra opus-5.6 gemini-4-neon
```

The independent [shell benchmark](../../scripts/harness-bench.py) tests a native shell against a local mock MCP. It excludes Unii's memory and SSH. It uses separate scratch homes, which may lack provider authentication.
