# When should Chat show the surrounding conversation?

**Opening a hit with two messages on either side answered 7 of 14 questions correctly.** The current tool answered 5. One extra pass came from the original 13 questions and one from the new synthetic case. Total Chat input fell 8%. Product defaults remain unchanged after this single trial.

| Strategy                                   | Correct answers | Evidence spans returned | Questions with all evidence | Tool output tokens |
| ------------------------------------------ | --------------: | ----------------------: | --------------------------: | -----------------: |
| Current tool                               |            5/14 |                   21/49 |                        5/14 |             83,847 |
| Preview only the matching message          |            6/14 |                   17/49 |                        5/14 |             40,550 |
| Show one message on each side in search    |            5/14 |                   28/49 |                        6/14 |             88,932 |
| Show two messages on each side when opened |        **7/14** |                   23/49 |                    **8/14** |             46,427 |

## Why more evidence led to fewer correct answers

Showing neighbors in search returned five more evidence spans overall. Six extra spans were on questions both strategies failed. Four questions changed outcome.

| Question | What happened                                                                                                                                                                                 |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C18      | Expanding on open won. A different follow-up search found the target at rank five.                                                                                                            |
| C07      | Expanding on open won. A time phrase found the target at rank one. None of the other run's searches found it.                                                                                 |
| C21      | Expanding on open won. Both runs received all five spans. One read kept the whole conversation together. The other run opened an older thread and missed the product's purpose in its answer. |
| C01      | Showing neighbors in search won. The other run never searched.                                                                                                                                |

Only the [synthetic C21 case](../cases/C21.json) directly shows how the same hit at rank two could supply all five spans in one read. On the original 13 questions, compact previews alone and expansion on open tied at 6/13. Repeat before changing defaults.

<details>
<summary>Evidence, token counts and fixed-query comparisons</summary>

| Strategy               | Frozen 13 | Synthetic C21 |       Pass@1 | Required spans after search → after reads (of 49) | All spans present | Searches / reads | Tool tokens |
| ---------------------- | --------: | ------------: | -----------: | ------------------------------------------------: | ----------------: | ---------------: | ----------: |
| Current tool           |      5/13 |          Fail | 5/14 (35.7%) |                                           21 → 21 |              5/14 |          56 / 30 |      83,847 |
| Matching message only  |      6/13 |          Fail | 6/14 (42.9%) |                                           13 → 17 |              5/14 |          56 / 39 |      40,550 |
| One per side in search |      5/13 |          Fail | 5/14 (35.7%) |                                           22 → 28 |              6/14 |          56 / 38 |      88,932 |
| Two per side on open   |      6/13 |          Pass | 7/14 (50.0%) |                                           14 → 23 |              8/14 |          49 / 34 |      46,427 |

| Strategy               | Search tokens | Read tokens | Chat input including cache | Cached input | Chat output |
| ---------------------- | ------------: | ----------: | -------------------------: | -----------: | ----------: |
| Current tool           |        76,306 |       7,541 |                  3,507,549 |    2,888,960 |       9,154 |
| Matching message only  |        33,987 |       6,563 |                  3,368,711 |    2,806,144 |       8,976 |
| One per side in search |        81,123 |       7,809 |                  3,255,255 |    2,650,112 |       9,262 |
| Two per side on open   |        30,953 |      15,474 |                  3,227,877 |    2,643,200 |       8,538 |

Tool tokens count serialized tool outputs with o200k_base. Chat usage comes from each run's final runtime usage event across agent steps. These measures overlap. Exclude judging and offline indexing from these totals. They do not measure billed cost.

- Keeping the compact run's queries and ranks fixed, adding one neighbor per side increased preview coverage from 13 to 20 spans.
- Holding the expanded reads fixed, removing only the neighbor bytes lowered coverage from 23 to 17 spans. The difference came from C03 (+1), C07 (+1) and C21 (+4).
- Compared with the current tool, expanding on open gained C14 and C21 with no losses. Across the original 13 alone, coverage changed from 19/44 to 18/44 and tool output from 77,176 to 45,624 tokens.

</details>

<details>
<summary>Experiment setup and reproduction</summary>

Chat chose what to search and open. Every strategy used original conversations only, without generated memories, profiles, graph traversal or reranking. The current tool returns up to 4,000 content characters plus metadata. Compact previews select the utterance with the highest weighted query-token overlap, breaking ties by order. They cap messages at 200 characters and search JSON at 3,000. Search expansion prioritizes hits and deduplicates neighbors. On-open expansion preserves the original chunk and adds up to two messages per side, skipping overlaps and clipping each extra message to 200 characters. The expanded document is capped at 3,000 before the normal range read.

## Protocol and limitations

- Baseline `03737f6` after #211. The authorized flat v6 archive supplies 13 questions. The extension appends six fictional messages after the last original cutoff. It verifies the original records and questions are identical. Only records strictly earlier than the question are visible, including during expansion.
- 26,630 timeline records, 28,215 nonblank chunks (1,200 characters, no overlap), 33,052 local GTE vector segments. All strategies use the same frozen vectors, FTS5 BM25 and production `recallMemory` with hybrid Top 5 and the default GTE floor of 0.75. Event vectors expire after seven days. Session vectors and keyword history remain eligible. The largest eligible scan was 16,895 under the 30,000 cap. This run does not measure the effect of increasing that cap.
- Real HH Chat API and Codex agent, one send per question per strategy, `gpt-6.2-sol`, up to four searches and three reads. The search expansion run for C12 and the current tool run for C02 needed a fresh runtime after initialization timed out before send. No submitted answer was retried. All 56 traces were checked against their returned bytes. A process-local hook connects Chat to a replay index instead of a live account database. The experimental strategies render evaluation-only responses over the single authorized timeline. This does not test live ingestion, multi-account permissions, or desktop delivery.
- Only the judge receives the reference and rubric. One `gpt-6-luna` evaluation per question grades four anonymized answers in seeded shuffled order. Every required criterion must hold and every forbidden error must be absent. Coverage counts each of the 49 required source spans once per question when the union of returned UTF-8 bytes covers it. The other 15 annotated spans are excluded. Coverage and answer correctness are scored independently.
- Single trial with model and judge variance. Compare compact previews and expansion on open on repeated paired runs and new conversations before adopting a default. Separate failures to search from failures after a relevant hit.

## Reproduce

From the parent evaluation directory, run `python3 original-context/report.py` to validate [public per-case counts](results.json) and recompute both splits and paired changes. Run `python3 test_fixture.py` for the archive tests. With the workspace built, run `node --test original-context/frame.test.mjs` for synthetic context boundaries. These commands need no private archive or model requests.

For an authorized full replay use a fresh checkout, Node 22.23.2, pnpm 10.32.1, Python 3.10+ and an authenticated Codex CLI (recorded version 0.174.0-alpha.17) with the indicated models. The script submits history excerpts and questions to the configured models. Follow the [archive setup](../README.md) and set `ABD_HH_HOME` to an absolute local HH home with the towing/gte-small-zh model available. From the repository root run

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm --filter @hi-harness/prompts build
node scripts/build/copy-assets.mjs
cd packages/memory/evals/hh-conversation-replay
bash original-context/replay.sh
```

The runner refuses an existing `local/abd` to avoid mixing trials. The hook checks the compiled handler shape and fails on incompatible changes. The local report is written to `local/abd/live/results.json`. Keep the authorized ZIP, derived index, answers, grades and traces local. To re-audit a completed run without model calls run

```sh
node original-context/check.mjs
python3 original-context/analyze.py
python3 original-context/report.py --local
```

</details>
