# Desktop model-layer comparison

Mode **live** · darwin-arm64 · model `gpt-6-luna` · 10 alternating rounds per layer · 2026-12-04T18:01:22.380Z

Host Apple M3 Max, kernel 25.6.0. Packaged model code and dependency lock SHA-256 `0d4bd149e359414b44ad81a0d02a1692177464f1f288c47d9cd62db9c9ee8da5`.

Each round runs the same synthetic session in two persistent packaged Electron backend processes. The HTTP server, model entry points and callbacks are from the packaged application. The schema probe is stubbed and background workers are off. Times are milliseconds. Token and cost figures are per scenario. Fixture usage is synthesized by the loopback server. Costs use per-million-token rates from the packaged catalog or the supplied rates. A dash indicates unavailable data.

| Scenario | Layer | Passes | First text p50/p90 | Total p50/p90 | Step p50/p90 | Input p50/p90 | Output p50/p90 | Cache read/write p50/p90 | USD p50/p90 | Errors / retries |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| short | pi | 10/10 | 388.6/736.5 | 502.3/838.6 | 502.2/838.5 | 35/35 | 7/7 | 0/0 · 0/0 | 0.000007/0.000007 | 0 / 0 |
| short | ai-sdk | 10/10 | 547.5/795.5 | 626.8/869.5 | 626.4/869.3 | 35/35 | 7/7 | 0/0 · 0/0 | 0.000007/0.000007 | 0 / 0 |
| long | pi | 6/10 | 492/531.5 | 9538.6/11166.1 | 9538.3/11165 | 46/46 | 1121/1268 | 0/0 · 0/0 | 0.000565/0.000639 | 0 / 0 |
| long | ai-sdk | 5/10 | 522.2/601.7 | 10145/10641 | 10144.2/10640.7 | 46/46 | 1185/1272 | 0/0 · 0/0 | 0.000597/0.00064 | 0 / 0 |
| reasoning | pi | 10/10 | 2179/3734.6 | 2242.9/3950.6 | 2242.8/3950.6 | 39/39 | 37/46 | 0/0 · 0/0 | 0.000022/0.000027 | 0 / 0 |
| reasoning | ai-sdk | 10/10 | 2285.1/3213.1 | 2416.4/3223.5 | 2415.9/3222.8 | 39/39 | 44/50 | 0/0 · 0/0 | 0.000026/0.000029 | 0 / 0 |
| one tool | pi | 10/10 | 937.6/1267.8 | 995.6/1277.5 | 493.4/729.7 | 356/356 | 25/25 | 0/0 · 0/0 | 0.000048/0.000048 | 0 / 0 |
| one tool | ai-sdk | 10/10 | 889.4/1031.7 | 951.5/1096.2 | 485.8/562.8 | 192/192 | 25/25 | 0/0 · 0/0 | 0.000032/0.000032 | 0 / 0 |
| multi-step | pi | 10/10 | 2164.8/2629.7 | 2214.3/2741.1 | 537.8/745.6 | 924/924 | 61/61 | 0/0 · 0/0 | 0.000123/0.000123 | 0 / 0 |
| multi-step | ai-sdk | 10/10 | 1927.2/2243.2 | 2054.3/2302.1 | 479.5/668.4 | 596/596 | 61/61 | 0/0 · 0/0 | 0.00009/0.00009 | 0 / 0 |
| document citation | pi | 10/10 | 1388.4/1573.5 | 1531.7/1619.6 | 513.8/550.9 | 743/743 | 67/67 | 0/0 · 0/0 | 0.000108/0.000108 | 0 / 0 |
| document citation | ai-sdk | 10/10 | 1506.2/1591 | 1594/1721.4 | 527.7/617.3 | 497/497 | 67/67 | 0/0 · 0/0 | 0.000083/0.000083 | 0 / 0 |
| web search | pi | 0/10 | –/– | 993.7/1176 | –/– | 0/0 | 0/0 | 0/0 · 0/0 | –/– | 10 / 0 |
| web search | ai-sdk | 10/10 | 3498.4/3775.5 | 3792.3/4143.2 | 3792/4142.4 | 8602/8692 | 67/74 | 0/0 · 4478/4478 | 0.001006/0.001015 | 0 / 0 |
| 20 turns | pi | 10/10 | 522.7/1762 | 18386.3/26015.6 | 665.9/1864.5 | 39960/39960 | 100/100 | 37658/37658 · 2242/2242 | 0.000713/0.000713 | 0 / 0 |
| 20 turns | ai-sdk | 10/10 | 679.3/6141.3 | 15703.4/34538.3 | 589.8/1610.7 | 39960/39960 | 100/100 | 37658/37658 · 2242/2242 | 0.000713/0.000713 | 0 / 0 |

## Paired total time

Paired two-sided sign tests use one total time per layer per round. A p-value of 0.05 or higher means this sample cannot distinguish a consistent direction from run-to-run noise. Differences are descriptive, with no correction for multiple scenarios.

- **short** · Pi median -19.9% · direction is unresolved at this sample size · paired sign-test p=0.754.
- **long** · Pi median -6.0% · direction is unresolved at this sample size · paired sign-test p=0.344 · failed quality checks limit interpretation.
- **reasoning** · Pi median -7.2% · direction is unresolved at this sample size · paired sign-test p=0.344.
- **one tool** · Pi median +4.6% · direction is unresolved at this sample size · paired sign-test p=1.000.
- **multi-step** · Pi median +7.8% · direction is unresolved at this sample size · paired sign-test p=0.754.
- **document citation** · Pi median -3.9% · direction is unresolved at this sample size · paired sign-test p=0.109.
- **web search** · Pi median -73.8% · paired sign-test p=0.002 · failed quality checks limit interpretation.
- **20 turns** · Pi median +17.1% · exceeds 10% slower threshold · direction is unresolved at this sample size · paired sign-test p=0.754.

## Search and answer quality

Pi uses DuckDuckGo and the AI SDK uses OpenAI provider search. This row compares search systems. It is excluded from layer-only interpretation.

Search passes require an official source in a search result or citation event and the court URL in the answer. The document scenario checks the exact quote against the source with Mike’s verifier and checks the answer for the citation marker. The reasoning scenario checks the numeric answer and records whether the provider exposed reasoning. Each 20-turn session must answer all 20 turns. Raw quality outcomes and step samples are in JSON.

## Backend process and package

| Layer | HTTP ready ms | Model preload ready ms | RSS after startup MiB | RSS after session MiB | Source lines | Direct / transitive packages | Dependency MiB | Exclusive MiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| pi | 586.2 | 586.3 | 213.3 | 190.3 | 1436 | 1 / 199 | 95.9 | 0.0 |
| ai-sdk | 563.0 | 563.1 | 194.3 | 198.0 | 1856 | 11 / 50 | 46.3 | 27.5 |

HTTP readiness is elapsed process time to the first successful /health response (10 ms polling). Preload readiness additionally waits for the selected layer’s ordinary startup preload, which is a no-op for the AI SDK. RSS is sampled in that same backend after preload and at the end of its final round. Source lines exclude shared code and tests. Transitive size counts installed package files; exclusive size excludes packages used by the other layer or by any other direct backend dependency.

## Verification scope

OpenAI was contacted on both layers. Scenario pass counts above indicate which behaviors were verified live for gpt-6-luna.

Desktop Pi supplies Mike's DuckDuckGo search tools. The AI SDK switch can supply the provider's native search and citation events. The remaining scenarios exercise the same public stream, tool, and usage callbacks.
