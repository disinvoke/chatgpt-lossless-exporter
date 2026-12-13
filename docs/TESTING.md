# Testing and benchmarks

## Automated tests

`npm test` runs everything under `test/` with Node's built-in test runner (Node 23.6+ for TypeScript
type stripping). No network access, no real account data.

| Suite | Covers |
|---|---|
| `test/unit/core.test.ts` | SHA-256 and CRC-32 against reference values; secret redaction (authored text untouched, `verify`/`sig`/JWT removed, input not mutated); URL redaction; live-token scrubbing; fetch host allow-list; CSV formula guard and quoting; writing-block parsing; Markdown→HTML sanitising (script/onerror/`javascript:`/remote images), KaTeX output. |
| `test/unit/zip.test.ts` | ZIP round trip (Unicode names, empty, binary, nested, 2 MB streamed entry); deflate vs store choice; duplicate paths; path traversal / absolute / drive-letter names refused on write and read; CRC catches a flipped byte; Python's `zipfile` opens the archive and agrees on every file's SHA-256 (skipped if Python is absent). |
| `test/unit/robustness.test.ts` | Cycles, missing parents, orphans and unlisted children are kept and reported; unknown content types, nulls, odd part types, unclosed writing blocks and unresolvable citations do not crash; hostile text is escaped in HTML; 2,000-turn / 11-branch conversation normalizes and renders in well under a second. |
| `build.mjs` (every build) | Fails the build if anything in `dist/` would make Chrome refuse to load the extension: invalid UTF-8, Unicode noncharacters (U+FFFE/U+FFFF/U+FDD0-FDEF) or unpaired surrogates, or non-ASCII in the scripts. A single raw U+FFFF in `content.js` was confirmed to make Chrome reject the whole extension. |
| `test/unit/guards.test.ts` | The request gate (allowed reads pass; `PATCH`/`DELETE`/other `POST`s, other `call_mcp` tools, other hosts, LAN addresses, look-alike hosts, `http:` and credentials in URLs are refused before anything is sent); redirects off the allowed hosts are refused; `safeHref`/`webHref` for `javascript:` (incl. mixed case and embedded tabs), `data:`, `file:`, protocol-relative and UNC paths; Markdown images; source links in exported HTML. |
| `test/unit/office.test.ts` | XLSX and DOCX packages: every XML part well-formed (Python's parser), forbidden control characters and lone surrogates replaced, sheet names sanitised and unique, 32,767-character cell limit, formula-like text stays text; Markdown→Word for headings, nested/numbered/task lists, tables, code, quotes, safe vs unsafe links, inline HTML; the SQL script loads into SQLite with quotes, NUL, CR/LF and value types intact. |
| `test/unit/research.test.ts` | Research activity accounting (every raw record a step, a merged duplicate or excluded with a reason); report comparison (content, headings, tables, citation order and targets); `get_state` that returns another run's state is kept raw but not merged; the backing task conversation supplies a missing report, or shows a run that never started (plan kept, not counted as missing). |
| `test/unit/genui.test.ts` | Generative-UI rendering: `<Cite>` refs checked against ChatGPT's own resolution; Entity, Rating, MapWidgetV2 and Chart from `model_dil_v2` data; `{#each}`/`{#if}`/`{@const}`/`{@body}` templates; interactive widgets in their initial state; a block that cannot be evaluated is kept verbatim and reported; user and tool text never transformed; hidden product citations counted separately. |
| `test/unit/dilexpr.test.ts` | The template expression evaluator: arithmetic, strings, arrays, destructuring, optional chaining; no access to `constructor`, `__proto__`, prototypes, `Function`, globals outside the allow-list; step and size budgets stop runaway loops. |
| `test/unit/assets.test.ts` | Sandbox copies (`/mnt/data/<name>`) linked to the archived original only on an exact name and size match with one candidate. |
| `test/unit/markdown-escape.test.ts` | Tag-like text in user and tool messages stays visible in Markdown and HTML; code untouched. |
| `test/e2e/pipeline.test.ts` | Full export of three real-structure conversations (normal chat with two Deep Research runs, modern Deep Research, 2025 Deep Research) through a fake chatgpt.com: expected counts, reports, sources, activity timelines, archive files; every line of `checksums.sha256` re-verified; only allowed read requests made, `get_state` scoped by message id; no token, signed URL, `verify=` value or device id in any file; a session token pasted into a message is scrubbed from every file (also inside DOCX/XLSX) and reported; 429 retry; incremental re-run makes no requests for unchanged complete conversations yet still includes them in every combined data file; Readable preset fetches only full history and falls back to the classic view when it is missing; image pointers to outside hosts and LAN addresses are recorded but never requested; official-export import. |

### Fixtures

`test/fixtures/synthetic/*.json` are real ChatGPT responses (full history, classic, paged, files,
Library report, `get_state`, legacy task stream) with every piece of content replaced by
`scripts/sanitize-fixtures.ts`:

- ids are remapped consistently (UUIDs, `file-`, `libfile_`, `deepresch_`, project and plan ids);
- prose becomes same-length pseudo-words (case and punctuation kept), inside citation markers and
  writing blocks too; URLs become `siteN.example` with stable hashes; names, emails and account
  fields are dropped or replaced;
- the script normalizes the original and the sanitized version and refuses to write if any
  structural number differs (nodes, visible/hidden, branches, research runs, canvases, assets,
  citations, sources, active path), or if any leak word (`CLX_LEAK_WORDS`), secret pattern or
  recognisable capitalised word survives.

The original captures stay in `test/fixtures/local/`, which is git-ignored. `scripts/e2e-local.ts`
runs the same pipeline against them for a private end-to-end check.

## Live checks (manual)

Done on chatgpt.com (December 2026) with the baseline conversation, using the content script
injected into a signed-in tab:

- Export button sits beside Share; per-message download buttons appear in every action bar;
  shortcuts work and do not type into the composer.
- *This chat* analysis finds both Deep Research reports (53,543 and 16,643 characters) with their
  sources and activity; `get_state` returns each run's own session.
- Lossless ZIP opens in Python's `zipfile` with no CRC errors; status *verified complete*.
- Single-file HTML: CSP present, no credentials, code highlighted, both reports included, no false
  "files could not be downloaded" warning.
- *Many chats* loads the full conversation list, including projects.
- Panel, menus and controls use ChatGPT's own colours, radii and icons in dark mode.
- Word quick export of the baseline conversation (1,195 paragraphs, 19 tables, 640 links) opens in
  Microsoft Word. DOCX and XLSX built from the fixtures open in Word, Excel and LibreOffice without
  repair prompts, and `archive.sql` loads into SQLite 3.50.

Audit follow-up (December 9, 2026), six conversations exported through the exporter's own client in
a signed-in tab, all *verified complete*: two Deep Research chats (172/172 and 199/199 citation
markers mapped; reports byte-identical across widget state and Library file; activity reconciled),
a chat with a research run that never started (plan kept, reported as such, not a missing report),
local-business and interactive answers, 3–8 branches each, Canvas documents, and sandbox copies of
uploaded files. Remaining warnings are real data: messages ChatGPT itself left "in progress", and
one writing block that is unclosed in the source.

To check a report against ChatGPT's own Markdown download (*Export → Markdown* on the report):

```
node scripts/compare-native.ts "<archive>/conversations/<chat>/research/<run>" deep-research-report.md
```

`report.original.md` must be byte-identical to the download, and every line of it (citation markers
removed) must appear in the rendered `report.md`.

Still to confirm with the packaged extension loaded from `dist/`: service-worker downloads of CDN
files, the PDF print page, the toolbar button, `chrome.storage` persistence and a resumed batch.

## Benchmarks

`node --expose-gc scripts/bench.ts [count] [partMB]` (Node 25, Windows 11, desktop CPU).

**Per conversation** (median of 7):

| Fixture | Nodes | Normalize | Markdown | HTML |
|---|---|---|---|---|
| baseline (2 Deep Research runs, 214 citations) | 62 | 23–27 ms | 15–19 ms | 25–30 ms |
| modern Deep Research | 14 | 3.5 ms | 2 ms | 9 ms |
| 2025 Deep Research | 16 | 3.5 ms | 1.2 ms | 4 ms |

**Whole account** — 1,300 generated conversations (2–80 turns, regenerations, code, citations) plus
the three fixtures (46 MB of conversation JSON), 200 MB ZIP parts:

| | Lossless | Readable |
|---|---|---|
| Local processing | 50.6 s (26/s) | 16.7 s (78/s) |
| Result | 1,300 verified complete; the 3 fixtures *complete with partial assets* / *partial supplemental* (they lack some representations) | 1,302 verified complete, 1 *complete with partial assets* |
| Archive | 234.8 MB, 19,958 files (includes `archive.xlsx` and `archive.sql`) | 71.3 MB, 9,155 files |
| JS heap retained at the end (includes the input) | 187 MB | 164 MB |
| Requests | 4,052 — 131 full-history (10 conversations each), 1,303 classic, 1,303 paged, 1,303 file lists | 1,446 — 131 full-history, 1,303 file lists |
| Minimum time on chatgpt.com from pacing | ~60 min | ~8 min |

Combined data files (`conversations.json`, `rag-chunks.jsonl`, `messages.csv`, the workbook's and the SQL script's message rows) are folded into Blobs
while the export runs, so they do not stay on the page's JS heap; only the search text (≤2 MB per
conversation) does.

On chatgpt.com the bound is ChatGPT's pacing, not processing: 1.2 s between conversation-history
requests and 0.25 s between file requests, plus downloads and any 429 back-off. Lossless fetches
three representations of every conversation; Readable and Markdown-only fetch only the full history
(the most complete graph) and fall back to the classic view if it is unavailable.
