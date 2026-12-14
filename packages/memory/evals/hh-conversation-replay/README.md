# HH memory replay, flat v6

The public case manifest fixes the 13 case IDs, history counts, rubric sizes,
evidence references and SHA-256 of the authorized flat v6 archive. The actual
work conversations, questions, grading text and raw traces stay local.
Do not upload the archive or traces to a PR or issue.

### Public verification

From this directory run `python3 test_fixture.py` to exercise the archive reader
with fictional data, multibyte evidence, a cutoff anchor and a future message.
Run `python3 report.py --public` to recompute the frozen aggregate counts from
the manifest and per-case results. These checks require Python 3.10+ only.
They cannot verify the private source text or reproduce a model judgment.

### Authorized replay

Place the original ZIP at `fixtures/hh-memory-eval-v6-flat.zip` without
repacking it. The loader checks the archive digest and the public manifest.
Use a fresh local output directory for each independent experiment.

Run `python3 fixture.py` here to check the SHA-256, schedule, record joins, 59 UTF-8
evidence spans and all 13 cutoffs. The archive has 26,069 external events and 555
messages across 16 HH sessions. The last question sees 25,844 events and 542 messages.
Use the shifted timestamps. Process rows in (available_at, id) order and exclude
the cutoff itself, including C02:K06, which anchors the question.

Only timeline records supply history. Use the question text in a fresh chat.
Do not index case titles, reference answers, evidence IDs, evidence windows or grading
notes. Open the rubric only after answering. One attempt per question, with all
required criteria and no forbidden behavior for a pass. Report failures and missing
requests separately. A partial run cannot establish Pass@1 on this dataset.

## Paired experiment

Compare the two frozen operation prompts (1.18 and 1.19, including their versioned
JSON contracts) against two retrieval modes. The control injects raw history and the
resident index. The treatment also retrieves generated memories. A separate diagnostic
removes the resident index as well. These are evaluation adapters using model APIs,
not the desktop Chat endpoint. They do not run business tools.

1. Run the repository's OpenAI Decisions choice client with `gpt-6-luna` and
   `decision.memory@1.3.0`. Use an empty profile and no goals. Pack at most 12 events
   per request, starting a new request before the cumulative serialized source size
   exceeds 18,500 UTF-16 units or a question boundary. The SDK enforces its request
   limits on individual oversized inputs. Require one valid label per event.
   Keep only `record` for generation. Both labels remain searchable as raw history.
2. Process each admitted event once. Group events by 20, and HH messages by session
   with at most 20 user turns. Flush partial groups at each question boundary and
   start a new group before adding a record would exceed 65,000 UTF-16 units.
   Process groups in last-record order. No later group changes an earlier snapshot.
   Supply existing memories for comparison (at most 50 lexical matches once the
   store exceeds 60). Reject invalid batches atomically, retry twice and count
   exhausted batches. The resident index is ordered by the model at most once per
   12 replay hours. Render complete entries within 5,000 Unicode code points,
   including markers. Remove deleted references immediately.
3. Split each raw record into non-overlapping 1,200-code-point excerpts. Fuse BM25
   (Han bigrams and Latin terms) and 512-dimensional text-embedding-3-small by
   reciprocal rank with k=10. Each list and the fused pool have at most 50 entries.
   Compute BM25 statistics and vector rankings using the visible prefix only.
   Rerank to eight with GPT-4.1. Freeze that list across arms.
4. Rank generated memories using term overlap and the same vector model with RRF.
   Keep ten candidates. In the dual arm reserve up to five whole memories, then
   pack whole raw excerpts in rank order. Both arms cap serialized dynamic context
   at 2,048 o200k tokens. The resident index has its own limit. Adding memories can
   displace raw excerpts. Identical API bodies share a response cache.
5. Use gpt-4.1-2025-04-14 at temperature 0 for generation, index ordering,
   raw reranking, answering and grading. One answer per question per arm.
   Each rubric criterion is judged separately in one request. The host computes
   the conjunction. This small open-ended set uses model grading, not human review.

## Frozen findings

All four historical API-only arms passed the same 12 of 13 cases. The
generated memory sources matched 11 of 58 eligible evidence references in
v1.18 and 14 of 58 in v1.19. A matching source ID does not establish that
the memory contains the answer. Generation input/output tokens across the
run changed from 2,386,249 / 170,902 to 2,078,683 / 135,869. These figures
exclude answering and judging. The new agent-initiated Chat route still
needs independent live runs. No improvement in Chat Pass@1 is claimed.

## Reproduction

Use Node 22, Python 3.10+ and the workspace lockfile. Install with
`pnpm install --frozen-lockfile` from the repository root. Run the following here.
The first four commands need no credentials. The live stages send pseudonymized
material to OpenAI, incur charges and require an authorized `OPENAI_API_KEY`.
Keep all local traces private. Use a separate clean checkout for independent runs.

```sh
python3 fixture.py
python3 coverage.py
python3 report.py
node restore.mjs
node generate.mjs > local/gen.log
node score.mjs
node score.mjs --raw-only
```

To recompute admission and raw retrieval instead of restoring the fixed inputs,
build the repository first with `pnpm typecheck` and `pnpm --filter @hi-harness/prompts build` from the root. In a fresh evaluation directory
replace the restore step with `node admission.mjs` and `node raw.mjs`.
The optional `--plan` flag on admission only compiles the requests.
The `--probe` flag sends or reuses just the first batch.
Rerunning live models can change results. The frozen files contain source IDs,
ranks, input hashes and grading outcomes, without answer text or login data.

## Agent-initiated original search in HH Chat

Use a fresh index under `local/agent-originals`. Previous replay databases stored
raw text as ordinary documents and cannot serve as seeds for this experiment.
The historical API-only control above stays frozen. `chat-agent-originals.mjs`
uses the HH Chat gateway, one user request per fresh conversation, and the
existing v118/v119 snapshots. No new memory generation runs here.

On macOS with APFS, build the runtime and public plugin catalog first. From
this directory, validate both sets of snapshots with
`node chat-agent-originals.mjs --check` (offline). For the paid run, pipe the
API key on stdin to `node chat-agent-originals.mjs`. Each of 13 questions runs
three times in seven arms (273 independent Chat requests). An upstream Chat
429 writes a pause file. Keep failed traces separate from completed attempts.

- `none`, `profile`, `raw`, `both` switch indexed originals and generated
  user/reflection records independently, without USER.md.
- `resident` adds USER.md to `both`. `old` and `new` use all generated types
  and USER.md from v118 and v119 respectively.
- Only pre-cutoff originals are searchable. Original documents carry
  `source.kind=original`. Generated text retains evidence IDs without appending
  quote text. The runner rejects raw paths in the first prompt or assessment.
  Inspect the compressed request traces for actual searches and reads.
  Exposure to a search tool alone does not establish that the agent used it.

Run `node judge-chat.mjs --check` to check completeness without a key.
With all 273 results present, `node judge-chat.mjs` uses the authorized
OpenAI key for grading. It checks each required or forbidden criterion
against verbatim excerpts from the visible reply, and reports each round
separately. A missing request blocks the aggregate. A completed turn with
no visible answer fails. Keep the raw outputs and judgment caches private.

### Original recall context experiment

The [four-arm Chat replay](original-context/REPORT.md) keeps the original 13 cases
intact and reports a separate synthetic continuity case. Recompute the public
counts and paired changes with `python3 original-context/report.py`.
