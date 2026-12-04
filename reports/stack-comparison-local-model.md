# Model layer comparison (local model fixture)

5 rounds per layer, alternating which layer runs first. Started 2026-12-04T17:51:56.041Z. Apple M3 Max, 16 cores, darwin/arm64.

Times are seconds: median / 90th percentile, then the sample count and the range (fastest–slowest). First text is from pressing Enter to the first expected words of the answer; total is to the end of the turn. A difference is only called when each layer has at least 5 samples and the two ranges do not overlap; otherwise it is within noise. Relative difference is Pi's median against the AI SDK's (negative: Pi faster).

| Scenario | Measure | Pi | AI SDK | Errors (Pi / AI SDK) | Pi vs AI SDK |
| --- | --- | --- | --- | --- | --- |
| short plain answer | first text | 0.33 / 0.35 (n=5, 0.25–0.35) | 0.39 / 0.42 (n=5, 0.35–0.42) | 0 / 0 | -14%; Pi faster |
| long answer (~800 words) | first text | 0.14 / 0.16 (n=5, 0.12–0.16) | 0.13 / 0.13 (n=5, 0.12–0.13) | 0 / 0 | +7%; within noise (ranges overlap) |
| reasoning on (High) | first text | 0.18 / 0.19 (n=5, 0.17–0.19) | 0.18 / 0.19 (n=5, 0.18–0.19) | 0 / 0 | +1%; within noise (ranges overlap) |
| one tool call | first text | 0.17 / 0.19 (n=5, 0.17–0.19) | 0.18 / 0.18 (n=5, 0.17–0.18) | 0 / 0 | -3%; within noise (ranges overlap) |
| multi-step tool run | first text | 0.18 / 0.28 (n=5, 0.17–0.28) | 0.27 / 0.28 (n=5, 0.17–0.28) | 0 / 0 | -33%; within noise (ranges overlap) |
| document question with citations | first text | 0.91 / 0.91 (n=5, 0.89–0.91) | 0.91 / 0.93 (n=5, 0.89–0.93) | 0 / 0 | -1%; within noise (ranges overlap) |
| 20-turn conversation (per turn) | first text | 0.21 / 0.22 (n=100, 0.16–2.21) | 0.21 / 0.22 (n=100, 0.17–0.23) | 0 / 0 | +0%; within noise (ranges overlap) |
| short plain answer | total | 0.34 / 0.35 (n=5, 0.26–0.35) | 0.39 / 0.42 (n=5, 0.35–0.42) | 0 / 0 | -14%; Pi faster |
| long answer (~800 words) | total | 0.22 / 0.24 (n=5, 0.20–0.24) | 0.21 / 0.21 (n=5, 0.20–0.21) | 0 / 0 | +6%; within noise (ranges overlap) |
| reasoning on (High) | total | 0.19 / 0.19 (n=5, 0.18–0.19) | 0.18 / 0.19 (n=5, 0.18–0.19) | 0 / 0 | +2%; within noise (ranges overlap) |
| one tool call | total | 0.18 / 0.19 (n=5, 0.17–0.19) | 0.18 / 0.18 (n=5, 0.17–0.18) | 0 / 0 | -3%; within noise (ranges overlap) |
| multi-step tool run | total | 0.18 / 0.28 (n=5, 0.17–0.28) | 0.28 / 0.29 (n=5, 0.18–0.29) | 0 / 0 | -33%; within noise (ranges overlap) |
| document question with citations | total | 0.91 / 0.92 (n=5, 0.89–0.92) | 0.91 / 0.93 (n=5, 0.90–0.93) | 0 / 0 | -1%; within noise (ranges overlap) |
| 20-turn conversation (per turn) | total | 0.21 / 0.22 (n=100, 0.17–2.21) | 0.21 / 0.22 (n=100, 0.17–0.23) | 0 / 0 | +0%; within noise (ranges overlap) |
| 20-turn conversation (whole) | total | 4.82 / 12.82 (n=5, 4.79–12.82) | 4.81 / 4.95 (n=5, 4.79–4.95) | 0 / 0 | +0%; within noise (ranges overlap) |

## Start-up and memory

| Measure | Pi | AI SDK | Pi vs AI SDK |
| --- | --- | --- | --- |
| Launch to assistant ready, fresh install | 5.03 s (n=1) | 8.67 s (n=1) | one sample each; not compared |
| Launch to assistant ready, warm | 3.65 s (n=4) | 4.17 s (n=4) | -13%; too few samples to tell |
| Backend memory after start | 417 MB (n=5, 414–422) | 409 MB (n=5, 407–412) | |
| Backend memory after the session | 480 MB (n=5, 479–482) | 482 MB (n=5, 479–487) | |

## Tokens

The fixture model reports no token usage, so tokens are left out.

