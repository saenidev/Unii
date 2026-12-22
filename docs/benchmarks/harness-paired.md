# MCP only and Native in T3

Measured on 16 December 2026. Each comparison uses the same model at Medium effort through the Unii provider. These are elapsed times on the Mac and VPS connection. Standalone T3 providers and Pi Builder are outside this comparison.

The [OpenCode Go checks](opencode-go.md) used a separate local relay and different tasks on 21 December. Their timings are outside this comparison.

## Timing and task checks

Each row covers two seven-turn sessions. Setup includes launching the benchmark relay, SSH, initializing ACP and selecting options. Cold measures the first prompt after setup. Follow-up and first answer text are medians across the remaining 12 prompts. The nearest-rank p90 is the second slowest follow-up. Total adds all 14 prompt durations, excluding setup. All times are seconds.

| Model | Mode | Setup | Cold | First text | Follow-up | p90 | Total | Passed |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Astra 6.3 | MCP only | 2.12 | 4.91 | 3.94 | 4.27 | 7.52 | 65.09 | 14/14 |
| Astra 6.3 | Native | 2.62 | 5.65 | 5.21 | 5.51 | 8.49 | 77.26 | 14/14 |
| Opus 5.5 | MCP only | 1.93 | 1.95 | 3.17 | 3.69 | 5.09 | 48.47 | 14/14 |
| Opus 5.5 | Native | 2.03 | 3.83 | 1.62 | 2.64 | 4.30 | 39.89 | 14/14 |
| Neon 4 | MCP only | 2.13 | 10.56 | 11.22 | 12.55 | 19.05 | 181.92 | 14/14 |
| Neon 4 | Native | 1.92 | 10.27 | 9.25 | 11.10 | 14.99 | 161.57 | 14/14 |

## Individual tasks

Means in seconds across two attempts per task. The last column measures visible characters per second for the long copy task, including time before the first text. Provider output counts can include reasoning and tool calls, so they cannot reliably measure visible text generation speed.

| Model | Mode | Short | Arithmetic | Zoom | File | Python | Long | Characters/s |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Astra 6.3 | MCP only | 2.17 | 2.40 | 7.33 | 7.17 | 2.72 | 5.85 | 95.5 |
| Astra 6.3 | Native | 3.25 | 3.31 | 8.91 | 7.05 | 4.10 | 6.36 | 87.9 |
| Opus 5.5 | MCP only | 2.11 | 3.40 | 5.04 | 4.86 | 2.97 | 3.90 | 143.2 |
| Opus 5.5 | Native | 1.54 | 2.21 | 3.45 | 4.37 | 1.48 | 3.06 | 182.8 |
| Neon 4 | MCP only | 9.19 | 11.46 | 16.59 | 18.96 | 9.87 | 14.33 | 39.0 |
| Neon 4 | Native | 9.89 | 7.28 | 13.48 | 21.93 | 6.11 | 11.83 | 47.2 |

## Metered tokens and permissions

Totals across 14 prompts. Total input adds fresh input, cache writes and cache reads. Tokens per pass includes all input and output, divided by successful checks. Cache writes count as new context. Cache and output conventions differ across providers. The columns measure reported volume and do not estimate subscription costs.

| Model | Mode | Fresh | Write | Read | Total input | Output | Tokens/pass | Grants | Denials |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Astra 6.3 | MCP only | 16,450 | 0 | 273,635 | 290,085 | 705 | 20,771 | 2 | 0 |
| Astra 6.3 | Native | 15,131 | 0 | 248,223 | 263,354 | 684 | 18,860 | 16 | 0 |
| Opus 5.5 | MCP only | 22 | 43,413 | 147,120 | 190,555 | 1,060 | 13,687 | 2 | 0 |
| Opus 5.5 | Native | 64 | 14,709 | 86,094 | 100,867 | 1,000 | 7,276 | 16 | 0 |
| Neon 4 | MCP only | 197,630 | 0 | 70,303 | 267,933 | 6,019 | 19,568 | 2 | 0 |
| Neon 4 | Native | 66,649 | 0 | 208,003 | 274,652 | 3,642 | 19,878 | 14 | 0 |

## Paired results

Native wins count faster completions on the same task and round. The two session columns give total seconds for MCP only followed by Native. The last two columns separate total input for recall and file tasks from the other five prompts. Each total covers both rounds.

| Model | Native wins | Round 1 | Round 2 | Tool input, MCP / Native | Other input, MCP / Native |
| --- | ---: | ---: | ---: | ---: | ---: |
| Astra 6.3 | 2/14 | 32.27 / 34.47 | 32.82 / 42.79 | 159,046 / 124,127 | 131,039 / 139,227 |
| Opus 5.5 | 12/14 | 23.78 / 19.37 | 24.69 / 20.52 | 85,105 / 44,327 | 105,450 / 56,540 |
| Neon 4 | 10/14 | 88.37 / 95.76 | 93.55 / 65.81 | 128,442 / 122,365 | 139,491 / 152,287 |

## Design and limitations

- Each mode started twice with an isolated account, workspace and fresh relay. Codex and Antigravity ran MCP only then Native, followed by Native then MCP only. Claude Code ran the opposite order. The three providers started concurrently. Mode order was sequential within a provider. The shell connection timed out after 300 seconds. The last MCP only session for Antigravity was repeated in isolation, discarding the partial three replies. This may have affected load or caching. The service could reuse upstream caches.
- The Mac relay connected over SSH to a private test host running the per-provider build. The host used a temporary account, disabled compaction and returned usage counters from the test account. The test excluded human approval time, iOS rendering and any real conversation. Native ran on the Mac. MCP only used the VPS for Codex and the Mac for Claude and Antigravity.
- Each pair used identical prompts and fixture contents. The first request stored a key and required READY. Follow-ups repeated a short nonce, calculated four days of additions and rounded removals, recalled the key with one zoom, retrieved two values from a random 60-line file, corrected a Python return statement and copied 70 numbered items. Round two changed the key, file, numbers and Python bug. Checks compared trimmed text, allowed whitespace variation on the code answer and required exactly one visible zoom call on recall. The file test scored the values. The code check did not edit files or execute generated code.
- The client permitted the isolated workspace, fixture reads and memory lookup. The grant count measures ACP permission requests. The underlying sandbox may permit a tool without a separate prompt.
- First text counts the first ACP answer chunk after commentary filtering. Buffering varies by provider. It does not measure the provider's internal first token. The results describe short tasks and small samples. They cannot establish general intelligence, sustained coding throughput, long-session behavior or a reliable tail latency distribution.
- The raw measurements are in [harness-paired.json](harness-paired.json). The [earlier memory-only experiment](native-verification.md) used a narrower task and different session histories.
