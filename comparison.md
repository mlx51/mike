# Desktop model-layer comparison

Mode **fixture** · darwin-arm64 · model `ollama/compare-fixture` · 10 alternating rounds per layer · 2026-12-04T18:21:27.936Z

Host Apple M3 Max, kernel 25.6.0. Packaged model code and dependency lock SHA-256 `0d4bd149e359414b44ad81a0d02a1692177464f1f288c47d9cd62db9c9ee8da5`.

Each round runs the same synthetic session in two persistent packaged Electron backend processes. The HTTP server, model entry points and callbacks are from the packaged application. The schema probe is stubbed and background workers are off. Times are milliseconds. Token and cost figures are per scenario. Fixture usage is synthesized by the loopback server. Costs use per-million-token rates from the packaged catalog or the supplied rates. A dash indicates unavailable data.

| Scenario | Layer | Passes | First text p50/p90 | Total p50/p90 | Step p50/p90 | Input p50/p90 | Output p50/p90 | Cache read/write p50/p90 | USD p50/p90 | Errors / retries |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| short | pi | 10/10 | 1.4/4.2 | 1.5/4.6 | 1.5/4.6 | 47/47 | 6/6 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| short | ai-sdk | 10/10 | 1.7/10.2 | 2/10.8 | 1.9/10.6 | 47/47 | 6/6 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| long | pi | 10/10 | 1.5/3.1 | 2.5/4.6 | 2.4/4.5 | 59/59 | 1254/1254 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| long | ai-sdk | 10/10 | 1.6/3.2 | 5.9/11 | 5.7/10.8 | 59/59 | 1254/1254 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| reasoning | pi | 10/10 | 1.1/2.7 | 1.1/2.8 | 1.1/2.8 | 54/54 | 17/17 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| reasoning | ai-sdk | 10/10 | 3.5/4.4 | 3.7/4.9 | 3.6/4.8 | 54/54 | 17/17 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| one tool | pi | 10/10 | 2.4/8.5 | 2.5/9.3 | 1.2/4.5 | 159/159 | 36/36 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| one tool | ai-sdk | 10/10 | 3.2/5.5 | 3.4/6.2 | 1.7/3 | 159/159 | 36/36 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| multi-step | pi | 10/10 | 4.2/10.7 | 4.3/11 | 1.1/3 | 609/609 | 99/99 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| multi-step | ai-sdk | 10/10 | 7/14.2 | 7.2/14.8 | 1.7/4.2 | 609/609 | 99/99 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| document citation | pi | 10/10 | 2.5/6.3 | 2.5/6.5 | 0.9/2.2 | 489/489 | 108/108 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| document citation | ai-sdk | 10/10 | 4.3/10.4 | 4.5/11 | 1.5/4.6 | 489/489 | 108/108 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| web search | pi | 10/10 | 2.3/4.9 | 2.5/5.1 | 1.2/2.3 | 203/203 | 55/55 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| web search | ai-sdk | 10/10 | 2.3/6.3 | 2.5/6.5 | 1.4/3.8 | 203/203 | 55/55 | 0/0 · 0/0 | 0/0 | 0 / 0 |
| 20 turns | pi | 10/10 | 1.3/2 | 31.3/44.7 | 1.5/2.4 | 56190/56190 | 80/80 | 42942/42942 · 0/0 | 0/0 | 0 / 0 |
| 20 turns | ai-sdk | 10/10 | 1.2/2.2 | 37.3/65.9 | 1.6/3.4 | 56190/56190 | 80/80 | 42942/42942 · 0/0 | 0/0 | 0 / 0 |

## Paired total time

Paired two-sided sign tests use one total time per layer per round. A p-value of 0.05 or higher means this sample cannot distinguish a consistent direction from run-to-run noise. Differences are descriptive, with no correction for multiple scenarios.

- **short** · Pi median -23.6% · direction is unresolved at this sample size · paired sign-test p=0.754.
- **long** · Pi median -57.7% · paired sign-test p=0.002.
- **reasoning** · Pi median -68.7% · paired sign-test p=0.021.
- **one tool** · Pi median -27.6% · direction is unresolved at this sample size · paired sign-test p=0.344.
- **multi-step** · Pi median -40.4% · direction is unresolved at this sample size · paired sign-test p=0.109.
- **document citation** · Pi median -43.2% · direction is unresolved at this sample size · paired sign-test p=0.109.
- **web search** · Pi median -2.5% · direction is unresolved at this sample size · paired sign-test p=0.109.
- **20 turns** · Pi median -15.9% · direction is unresolved at this sample size · paired sign-test p=0.109.

## Search and answer quality

Both layers use the same offline search fixture. This measures layer overhead and citation handling only.

Search passes require an official source in a search result or citation event and the court URL in the answer. The document scenario checks the exact quote against the source with Mike’s verifier and checks the answer for the citation marker. The reasoning scenario checks the numeric answer and records whether the provider exposed reasoning. Each 20-turn session must answer all 20 turns. Raw quality outcomes and step samples are in JSON.

## Backend process and package

| Layer | HTTP ready ms | Model preload ready ms | RSS after startup MiB | RSS after session MiB | Source lines | Direct / transitive packages | Dependency MiB | Exclusive MiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| pi | 680.9 | 681.1 | 210.1 | 245.9 | 1436 | 1 / 199 | 95.9 | 0.0 |
| ai-sdk | 625.3 | 625.6 | 203.0 | 265.7 | 1856 | 11 / 50 | 46.3 | 27.5 |

HTTP readiness is elapsed process time to the first successful /health response (10 ms polling). Preload readiness additionally waits for the selected layer’s ordinary startup preload, which is a no-op for the AI SDK. RSS is sampled in that same backend after preload and at the end of its final round. Source lines exclude shared code and tests. Transitive size counts installed package files; exclusive size excludes packages used by the other layer or by any other direct backend dependency.

## Verification scope

Both layers exercised the loopback OpenAI-compatible fixture. No external provider was contacted.

Desktop Pi supplies Mike's DuckDuckGo search tools. The AI SDK switch can supply the provider's native search and citation events. The remaining scenarios exercise the same public stream, tool, and usage callbacks.
