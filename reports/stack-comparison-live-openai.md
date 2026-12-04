# Model layer comparison (OpenAI, GPT-6 Luna)

5 rounds per layer, alternating which layer runs first. Started 2026-12-04T18:20:38.095Z. Apple M3 Max, 16 cores, darwin/arm64.

Times are seconds: median / 90th percentile, then the sample count and the range (fastest–slowest). First text is from pressing Enter to the first expected words of the answer; total is to the end of the turn. A difference is only called when each layer has at least 5 samples and the two ranges do not overlap; otherwise it is within noise. Relative difference is Pi's median against the AI SDK's (negative: Pi faster).

| Scenario | Measure | Pi | AI SDK | Errors (Pi / AI SDK) | Pi vs AI SDK |
| --- | --- | --- | --- | --- | --- |
| short plain answer | first text | 1.59 / 1.95 (n=5, 0.94–1.95) | 1.08 / 1.73 (n=5, 1.06–1.73) | 0 / 0 | +48%; within noise (ranges overlap) |
| long answer (~800 words) | first text | 11.47 / 14.46 (n=5, 8.51–14.46) | 9.61 / 16.04 (n=4, 0.92–16.04) | 0 / 1 | +19%; too few samples to tell |
| reasoning on (High) | first text | 3.41 / 3.94 (n=5, 2.42–3.94) | 3.53 / 4.43 (n=5, 2.45–4.43) | 0 / 0 | -3%; within noise (ranges overlap) |
| one tool call | first text | 1.91 / 2.13 (n=5, 1.89–2.13) | 1.95 / 2.18 (n=5, 1.39–2.18) | 0 / 0 | -2%; within noise (ranges overlap) |
| multi-step tool run | first text | 3.92 / 4.75 (n=5, 2.40–4.75) | 6.92 / 7.81 (n=5, 2.38–7.81) | 0 / 0 | -43%; within noise (ranges overlap) |
| document question with citations | first text | 2.91 / 2.96 (n=5, 2.41–2.96) | 2.92 / 3.56 (n=5, 2.58–3.56) | 0 / 0 | -0%; within noise (ranges overlap) |
| 20-turn conversation (per turn) | first text | 1.31 / 2.36 (n=100, 0.80–14.04) | 1.32 / 1.45 (n=80, 0.80–3.44) | 0 / 0 | -1%; within noise (ranges overlap) |
| short plain answer | total | 1.60 / 1.95 (n=5, 0.95–1.95) | 1.15 / 1.74 (n=5, 1.06–1.74) | 0 / 0 | +39%; within noise (ranges overlap) |
| long answer (~800 words) | total | 14.46 / 17.31 (n=5, 9.33–17.31) | 10.80 / 16.88 (n=4, 10.42–16.88) | 0 / 1 | +34%; too few samples to tell |
| reasoning on (High) | total | 3.85 / 4.73 (n=5, 3.70–4.73) | 3.83 / 4.44 (n=5, 3.68–4.44) | 0 / 0 | +1%; within noise (ranges overlap) |
| one tool call | total | 1.91 / 2.13 (n=5, 1.89–2.13) | 1.95 / 2.19 (n=5, 1.39–2.19) | 0 / 0 | -2%; within noise (ranges overlap) |
| multi-step tool run | total | 3.92 / 4.76 (n=5, 2.40–4.76) | 6.92 / 8.63 (n=5, 2.38–8.63) | 0 / 0 | -43%; within noise (ranges overlap) |
| document question with citations | total | 2.92 / 2.96 (n=5, 2.42–2.96) | 2.92 / 3.57 (n=5, 2.59–3.57) | 0 / 0 | -0%; within noise (ranges overlap) |
| 20-turn conversation (per turn) | total | 1.31 / 2.37 (n=100, 0.80–14.04) | 1.32 / 1.56 (n=80, 0.80–3.45) | 0 / 0 | -1%; within noise (ranges overlap) |
| 20-turn conversation (whole) | total | 32.13 / 73.33 (n=5, 20.15–73.33) | 24.50 / 34.56 (n=4, 20.09–34.56) | 0 / 0 | +31%; too few samples to tell |
| multi-step tool run | per step | 2.04 / 2.38 (n=3, 1.31–2.38) | 6.92 / 8.63 (n=3, 1.98–8.63) | 0 / 0 | -71%; too few samples to tell |

## Start-up and memory

| Measure | Pi | AI SDK | Pi vs AI SDK |
| --- | --- | --- | --- |
| Launch to assistant ready, fresh install | 7.55 s (n=1) | 7.70 s (n=1) | one sample each; not compared |
| Launch to assistant ready, warm | 3.67 s (n=4) | 4.70 s (n=4) | -22%; too few samples to tell |
| Backend memory after start | 414 MB (n=5, 406–432) | 407 MB (n=5, 396–419) | |
| Backend memory after the session | 495 MB (n=5, 480–529) | 486 MB (n=5, 399–509) | |

## Tokens

Median input / output / cache-read tokens per answer, from the response details Mike saves with each answer.

| Scenario | Pi | AI SDK |
| --- | --- | --- |
| short plain answer | 7813 / 7 / 0 (n=5) | 7936 / 7 / 0 (n=5) |
| long answer (~800 words) | 17281 / 1187 / 8045 (n=5) | 16981 / 1109 / 7961 (n=4) |
| reasoning on (High) | 7842 / 152 / 0 (n=5) | 7965 / 143 / 0 (n=5) |
| one tool call | 15769 / 36 / 7807 (n=5) | 16039 / 36 / 7938 (n=5) |
| multi-step tool run | 32058 / 127 / 23798 (n=5) | 31587 / 102 / 23568 (n=5) |
| document question with citations | 25079 / 111 / 16512 (n=5) | 25364 / 113 / 16710 (n=5) |
| 20-turn conversation (per turn) | 8461 / 7 / 8398 (n=100) | 8440 / 7 / 8355 (n=80) |

## Web search (a search comparison, not a layer comparison)

Web search is off for every timed scenario above. Here it is on, asked once per layer: the two layers search differently.

| Layer | Outcome | Time |
| --- | --- | --- |
| Pi | search-unavailable | 3.92 s |
| AI SDK | answered-with-source | 7.50 s |

## Errors

Failed samples are left out of the timings above.

| Scenario | Layer | Failures | First message |
| --- | --- | --- | --- |
| long answer (~800 words) | AI SDK | 1 | locator.waitFor: Timeout 300000ms exceeded. |
| 20-turn conversation | AI SDK | 1 | locator.waitFor: Timeout 300000ms exceeded. |

## Notes

- Live mode cannot check which layer a launch ran; run with --fixture once to confirm the switch works.

