# Desktop model-layer comparison

Mode **live** · darwin-arm64 · model `gpt-6-luna` · 10 alternating rounds per layer · 2026-12-04T18:21:12.844Z

Host Apple M3 Max, kernel 25.6.0. Packaged model code and dependency lock SHA-256 `0d4bd149e359414b44ad81a0d02a1692177464f1f288c47d9cd62db9c9ee8da5`.

Each round runs the same synthetic session in two persistent packaged Electron backend processes. The HTTP server, model entry points and callbacks are from the packaged application. The schema probe is stubbed and background workers are off. Times are milliseconds. Token and cost figures are per scenario. Fixture usage is synthesized by the loopback server. Costs use per-million-token rates from the packaged catalog or the supplied rates. A dash indicates unavailable data.

| Scenario | Layer | Passes | First text p50/p90 | Total p50/p90 | Step p50/p90 | Input p50/p90 | Output p50/p90 | Cache read/write p50/p90 | USD p50/p90 | Errors / retries |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| short | pi | 10/10 | 499.6/706.3 | 532.1/781.2 | 532.1/781.1 | 35/35 | 7/7 | 0/0 · 0/0 | 0.000007/0.000007 | 0 / 0 |
| short | ai-sdk | 10/10 | 428.8/927.7 | 518.6/1610.7 | 518.3/1583.2 | 35/35 | 7/7 | 0/0 · 0/0 | 0.000007/0.000007 | 0 / 0 |
| long | pi | 3/10 | 466.8/642.1 | 9882/10470.2 | 9873.7/10469.2 | 46/46 | 1189/1251 | 0/0 · 0/0 | 0.000599/0.00063 | 0 / 0 |
| long | ai-sdk | 4/10 | 482/586.9 | 9965.3/10679.5 | 9964.8/10679.1 | 46/46 | 1193/1234 | 0/0 · 0/0 | 0.000601/0.000622 | 0 / 0 |
| reasoning | pi | 10/10 | 2092.3/2619.8 | 2144.9/2675.2 | 2144.8/2675.2 | 39/39 | 32/55 | 0/0 · 0/0 | 0.00002/0.000032 | 0 / 0 |
| reasoning | ai-sdk | 10/10 | 2273.1/3031.5 | 2331.1/3101.6 | 2330.9/3101 | 39/39 | 46/67 | 0/0 · 0/0 | 0.000027/0.000038 | 0 / 0 |
| one tool | pi | 10/10 | 960.2/5755.5 | 1020.8/5827.3 | 528.3/2824.7 | 356/356 | 25/25 | 0/0 · 0/0 | 0.000048/0.000048 | 0 / 0 |
| one tool | ai-sdk | 10/10 | 795.6/1078.3 | 942.6/1123 | 462/629.2 | 192/192 | 25/25 | 0/0 · 0/0 | 0.000032/0.000032 | 0 / 0 |
| multi-step | pi | 10/10 | 2114.9/2335 | 2188.9/2391.8 | 543.4/685.9 | 924/924 | 61/61 | 0/0 · 0/0 | 0.000123/0.000123 | 0 / 0 |
| multi-step | ai-sdk | 10/10 | 1909.1/4619 | 2041.1/4628.2 | 501.5/1205.2 | 596/596 | 61/61 | 0/0 · 0/0 | 0.00009/0.00009 | 0 / 0 |
| document citation | pi | 10/10 | 1428.6/1744.9 | 1581.9/1926.9 | 515.8/673.2 | 743/743 | 67/67 | 0/0 · 0/0 | 0.000108/0.000108 | 0 / 0 |
| document citation | ai-sdk | 10/10 | 1565/1859.4 | 1656.3/1969.7 | 537.5/629.8 | 497/497 | 67/67 | 0/0 · 0/0 | 0.000083/0.000083 | 0 / 0 |
| web search | pi | 0/10 | 3224.6/3545.7 | 3359.6/3713 | 1047.9/1779.7 | 662/664 | 70/73 | 0/0 · 0/0 | 0.000101/0.000103 | 0 / 0 |
| web search | ai-sdk | 10/10 | 3079.6/4517.3 | 3326.1/4936.7 | 3325.8/4936.3 | 8610/8688 | 66/72 | 0/0 · 4478/4478 | 0.001005/0.001013 | 0 / 0 |
| 20 turns | pi | 10/10 | 555.6/2957.3 | 14226.8/30667 | 626.2/1719.8 | 39960/39960 | 100/100 | 37658/37658 · 2242/2242 | 0.000713/0.000713 | 0 / 0 |
| 20 turns | ai-sdk | 10/10 | 521.7/823.8 | 13842.9/22120.6 | 600.1/1352.5 | 39960/39960 | 100/100 | 37658/37658 · 2242/2242 | 0.000713/0.000713 | 0 / 0 |

## Paired total time

Paired two-sided sign tests use one total time per layer per round. A p-value of 0.05 or higher means this sample cannot distinguish a consistent direction from run-to-run noise. Differences are descriptive, with no correction for multiple scenarios.

- **short** · Pi median +2.6% · direction is unresolved at this sample size · paired sign-test p=1.000.
- **long** · Pi median -0.8% · direction is unresolved at this sample size · paired sign-test p=1.000 · failed quality checks limit interpretation.
- **reasoning** · Pi median -8.0% · direction is unresolved at this sample size · paired sign-test p=0.754.
- **one tool** · Pi median +8.3% · direction is unresolved at this sample size · paired sign-test p=0.109.
- **multi-step** · Pi median +7.2% · direction is unresolved at this sample size · paired sign-test p=0.344.
- **document citation** · Pi median -4.5% · direction is unresolved at this sample size · paired sign-test p=0.754.
- **web search** · Pi median +1.0% · direction is unresolved at this sample size · paired sign-test p=1.000 · failed quality checks limit interpretation.
- **20 turns** · Pi median +2.8% · direction is unresolved at this sample size · paired sign-test p=1.000.

## Search and answer quality

Pi uses DuckDuckGo and the AI SDK uses OpenAI provider search. This row compares search systems. It is excluded from layer-only interpretation.

Search passes require an official source in a search result or citation event and the court URL in the answer. The document scenario checks the exact quote against the source with Mike’s verifier and checks the answer for the citation marker. The reasoning scenario checks the numeric answer and records whether the provider exposed reasoning. Each 20-turn session must answer all 20 turns. Raw quality outcomes and step samples are in JSON.

## Backend process and package

| Layer | HTTP ready ms | Model preload ready ms | RSS after startup MiB | RSS after session MiB | Source lines | Direct / transitive packages | Dependency MiB | Exclusive MiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| pi | 721.1 | 721.2 | 208.5 | 191.7 | 1436 | 1 / 199 | 95.9 | 0.0 |
| ai-sdk | 768.0 | 768.1 | 194.0 | 199.5 | 1856 | 11 / 50 | 46.3 | 27.5 |

HTTP readiness is elapsed process time to the first successful /health response (10 ms polling). Preload readiness additionally waits for the selected layer’s ordinary startup preload, which is a no-op for the AI SDK. RSS is sampled in that same backend after preload and at the end of its final round. Source lines exclude shared code and tests. Transitive size counts installed package files; exclusive size excludes packages used by the other layer or by any other direct backend dependency.

## Verification scope

OpenAI was contacted on both layers. Scenario pass counts above indicate which behaviors were verified live for gpt-6-luna.

Desktop Pi supplies Mike's DuckDuckGo search tools. The AI SDK switch can supply the provider's native search and citation events. The remaining scenarios exercise the same public stream, tool, and usage callbacks.
