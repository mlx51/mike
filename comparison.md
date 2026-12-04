# Desktop model-layer comparison

Mode **fixture** · darwin-arm64 · model `ollama/compare-fixture` · 10 alternating rounds per layer · 2026-12-04T17:47:26.684Z

Host Apple M3 Max, kernel 25.6.0. Packaged model code and dependency lock SHA-256 `0d4bd149e359414b44ad81a0d02a1692177464f1f288c47d9cd62db9c9ee8da5`.

Each round runs the same synthetic session in two persistent packaged Electron backend processes. The HTTP server, model entry points and callbacks are from the packaged application. The schema probe is stubbed and background workers are off. Times are milliseconds. Token and cost figures are per scenario. Fixture usage is synthesized by the loopback server. Costs use per-million-token rates from the packaged catalog or the supplied rates. A dash indicates unavailable data.

| Scenario | Layer | Passes | First text p50/p90 | Total p50/p90 | Step p50/p90 | Input p50/p90 | Output p50/p90 | Cache read/write p50/p90 | USD p50/p90 | Errors / retries |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| short | pi | 10/10 | 1/2.5 | 1.2/2.8 | 1.1/2.8 | 47/47 | 6/6 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| short | ai-sdk | 10/10 | 1.4/7 | 1.7/7.4 | 1.6/7.3 | 47/47 | 6/6 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| long | pi | 10/10 | 1/1.4 | 1.6/2.4 | 1.6/2.3 | 59/59 | 1254/1254 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| long | ai-sdk | 10/10 | 1.7/2.1 | 5.4/6.7 | 5.2/6.6 | 59/59 | 1254/1254 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| reasoning | pi | 10/10 | 1/2 | 1/2.1 | 1/2.1 | 54/54 | 17/17 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| reasoning | ai-sdk | 10/10 | 1.9/2.8 | 2.1/3.1 | 2/3 | 54/54 | 17/17 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| one tool | pi | 10/10 | 1.5/2.3 | 1.6/2.4 | 0.8/1.3 | 159/159 | 36/36 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| one tool | ai-sdk | 10/10 | 2.4/2.8 | 2.6/3.1 | 1.3/1.7 | 159/159 | 36/36 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| multi-step | pi | 10/10 | 2.6/5.2 | 2.7/5.3 | 0.7/1.7 | 609/609 | 99/99 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| multi-step | ai-sdk | 10/10 | 4.1/5.8 | 4.3/6 | 1/1.6 | 609/609 | 99/99 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| document citation | pi | 10/10 | 2.2/4.1 | 2.3/4.2 | 0.8/1.4 | 489/489 | 108/108 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| document citation | ai-sdk | 10/10 | 3.4/5.4 | 3.6/5.7 | 1.2/1.9 | 489/489 | 108/108 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| web search | pi | 10/10 | 1.3/1.8 | 1.3/1.9 | 0.7/1 | 203/203 | 55/55 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| web search | ai-sdk | 10/10 | 2/2.4 | 2.2/2.6 | 1.1/1.4 | 203/203 | 55/55 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| 20 turns | pi | 10/10 | 0.8/0.9 | 16.8/20.8 | 0.8/1.1 | 56190/56190 | 80/80 | 42942/42942 · 0/0 | 0/0 | 0 / 0 |
| 20 turns | ai-sdk | 10/10 | 1.1/1.3 | 23.9/31.4 | 1.2/1.6 | 56190/56190 | 80/80 | 42942/42942 · 0/0 | 0/0 | 0 / 0 |

## Paired total time

Paired two-sided sign tests use one total time per layer per round. A p-value of 0.05 or higher means this sample cannot distinguish a consistent direction from run-to-run noise. Differences are descriptive, with no correction for multiple scenarios.

- **short** · Pi median -30.6% · direction is unresolved at this sample size · paired sign-test p=0.109.
- **long** · Pi median -69.8% · paired sign-test p=0.002.
- **reasoning** · Pi median -52.8% · paired sign-test p=0.021.
- **one tool** · Pi median -40.3% · paired sign-test p=0.002.
- **multi-step** · Pi median -37.3% · paired sign-test p=0.021.
- **document citation** · Pi median -35.6% · paired sign-test p=0.021.
- **web search** · Pi median -38.4% · paired sign-test p=0.002.
- **20 turns** · Pi median -29.7% · paired sign-test p=0.021.

## Search and answer quality

Both layers use the same offline search fixture. This measures layer overhead and citation handling only.

Search passes require an official source in a search result or citation event and the court URL in the answer. The document scenario checks the exact quote against the source with Mike’s verifier and checks the answer for the citation marker. The reasoning scenario checks the numeric answer and records whether the provider exposed reasoning. Each 20-turn session must answer all 20 turns. Raw quality outcomes and step samples are in JSON.

## Backend process and package

| Layer | HTTP ready ms | Model preload ready ms | RSS after startup MiB | RSS after session MiB | Source lines | Direct / transitive packages | Dependency MiB | Exclusive MiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| pi | 625.2 | 625.3 | 211.1 | 251.4 | 1436 | 1 / 199 | 95.9 | 0.0 |
| ai-sdk | 574.7 | 574.7 | 193.9 | 258.8 | 1856 | 11 / 50 | 46.3 | 27.5 |

HTTP readiness is elapsed process time to the first successful /health response (10 ms polling). Preload readiness additionally waits for the selected layer’s ordinary startup preload, which is a no-op for the AI SDK. RSS is sampled in that same backend after preload and at the end of its final round. Source lines exclude shared code and tests. Transitive size counts installed package files; exclusive size excludes packages used by the other layer or by any other direct backend dependency.

## Verification scope

Both layers exercised the loopback OpenAI-compatible fixture. No external provider was contacted.

Desktop Pi supplies Mike's DuckDuckGo search tools. The AI SDK switch can supply the provider's native search and citation events. The remaining scenarios exercise the same public stream, tool, and usage callbacks.
