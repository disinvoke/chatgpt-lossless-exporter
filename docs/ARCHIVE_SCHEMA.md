# Archive schema

Every JSON document carries a `schema` field. Current versions: `clx.archive/1` (manifest),
`clx.conversation/1` (normalized conversation), `clx.completeness/1` (completeness report).

## Layout

```
index.html                          offline viewer (no network; loads viewer-data/*.js via <script>)
viewer-data/index.js                window.CLX_INDEX = {conversations, totals, …}
viewer-data/search-NNN.js           full-text search chunks, loaded on demand
manifest.json                       clx.archive/1
checksums.sha256                    "<sha256>  <path>" for every file except itself
README.txt
data/conversations.json             official-export-compatible list (when enabled)
data/conversations.csv              one row per conversation
data/messages.csv                   one row per message (formula-injection safe, UTF-8 BOM)
data/archive.xlsx                   Excel workbook: Conversations and Messages sheets (frozen header, filters)
data/archive.sql                    SQLite script: conversations + messages tables  (sqlite3 a.db < archive.sql)
data/rag-chunks.jsonl               retrieval chunks with conversation/message ids
account/…                           optional account data (memories, instructions, settings, tasks, projects)
conversations/<folder>/
  conversation.md / .html / .txt    active branch, readable
  conversation.docx                 Word version of conversation.md (optional)
  branches/branch-NN[-active].md|html   every branch (when there is more than one)
  conversation.json                 clx.conversation/1
  messages.jsonl                    one normalized message per line, all branches
  context-pack.md                   compact Markdown for LLM use
  completeness.json                 clx.completeness/1
  research/<run>/report.md|html     Deep Research report with numbered sources
  research/<run>/report.original.md the report exactly as ChatGPT stored it (citation markers included)
  research/<run>/report.<source>.md any other retrieved version whose text differs, verbatim
  research/<run>/comparison.json    version-by-version comparison (text, headings, tables, citations)
  research/<run>/sources.json       every source: url, title, snippets, how it was cited
  research/<run>/activity.json      searches, pages opened, reasoning summaries, in order
  research/<run>/activity-reconciliation.json   every raw activity record accounted for, by category
  research/<run>/*.raw.json|.sse.txt   raw research responses (library file, get_state, task stream,
                                    backing task conversation)
  canvas/<name>.<ext>               current canvas text; canvas/<name>.versions.json holds every version
  files/uploads|sandbox|library|…   original files (uploads, attachments, sandbox outputs, library items)
  media/images|generated|audio|video/…   images, generated images, audio and video
                                    (all original bytes, de-duplicated by SHA-256)
  raw/batch.json, classic.json, paged.json, files.json, textdocs.json   untouched server responses
  raw/provenance.json               for each raw file: URL (secrets redacted), status, time, size, sha256
```

`<folder>` comes from the folder template (default `{date} {title} [{id8}]`), with characters invalid
on Windows/macOS/Linux replaced and collisions resolved. `<run>` is the research task id, library file
id or widget session id.

## manifest.json

```jsonc
{
  "schema": "clx.archive/1",
  "exporter": { "name": "chatgpt-lossless-exporter", "version": "1.0.0" },
  "created_at": "…", "updated_at": "…",
  "scope": "entire history",
  "part": 1,                                    // ZIP part number (null for folder archives)
  "settings": { … },                            // settings used, no secrets
  "conversations": [{
    "id", "title", "folder", "create_time", "update_time", "captured_at",
    "status",                                   // see statuses below
    "summary",                                  // one-line human explanation
    "project_id", "project_name", "gizmo_id", "is_archived", "workspace_id",
    "counts": { "nodes", "messages", "visible_messages", "hidden_messages", "branches",
                "research_runs", "canvases", "assets", "assets_downloaded", "citations", "sources", "est_tokens" },
    "models": { "<model slug>": <messages> },
    "part": 1
  }],
  "totals": { … },
  "files": [{ "path", "size", "sha256" }],
  "issues": [ … ]                               // archive-level issues
}
```

## conversation.json (clx.conversation/1)

| Field | Meaning |
|---|---|
| `nodes` | Every node from every representation, keyed by id: `parent`, `children`, raw `message` (redacted only outside authored text), `present_in` (which representations had it) and `derived` (role, kind, hidden, model, status, recipient, author name, times). |
| `order` | Deterministic depth-first order of all nodes. |
| `roots`, `current_node`, `visible_current_node`, `active_path` | Graph anchors. |
| `branches` | One entry per leaf: path, whether it is active, divergence points. |
| `research` | Runs with `status` (`completed`, `in_progress`, `failed`, `cancelled`, `interrupted`, `not_started`, `unknown`), `plan` (the plan ChatGPT proposed; `plan_text` when it came from the task conversation), `report` (markdown, chars, message), `sources`, `activity`, `activity_reconciliation`, `representations` (every source tried, whether it supplied a report, its raw file, and a note when it was rejected, e.g. state that belonged to another run), `consistency` (version comparisons) and `issues`. `not_started` means the task conversation ends at the proposed plan: no research steps, no report; it is not counted as a missing report. |
| `canvases` | Documents with `versions` (each create/update/rewrite in order) and the final content. |
| `assets` | Every referenced file: category, ids/pointers, declared vs detected MIME, size, `status` (`pending`, `downloaded`, `skipped`, `not-downloadable`, `unavailable`, `expired`, `forbidden`, `error`) with `status_detail`, `archive_path`, `sha256`, and where it was referenced. `same_content_as` lists other records with identical bytes (stored once). `copy_of` marks a code-interpreter sandbox copy of an archived file (`/mnt/data/<name>` with the same name and byte size) that could not itself be downloaded: `{asset_id, archive_path, basis}`. |
| `citations`, `sources` | Every citation occurrence (node, marker, source numbers, `refs`) and the de-duplicated source registry. Occurrences ChatGPT marked invalid and does not display carry `hidden` (the reason) and, for product cites, `products` (`ref`, `title`, `url`, `price` from the answer's own product list); they are kept but not rendered, as in ChatGPT. |
| `top_level` | Non-message fields of each representation, kept verbatim. |
| `representations` | Which representations were retrieved, node counts and raw paths. |
| `stats`, `issues`, `captured_at`, `exporter` | Summary numbers, every repair/warning, capture time, exporter version. |

Normalization is a pure function of the raw files, so a future version can rebuild `conversation.json`
from `raw/` without contacting ChatGPT.

## completeness.json (clx.completeness/1)

`checks[]` (`id`, `label`, `result`: pass / warn / fail / n/a, `detail`), `missing[]` (what is absent
and why), `issues[]`, `counts`, `known_limitations[]`, `status` and `summary`.

| Status | Meaning |
|---|---|
| `verified-complete` | Every requested representation retrieved, graph intact, research reports and requested files present. |
| `complete-with-partial-assets` | Conversation and reports complete; some files could not be downloaded (expired, deleted, forbidden). |
| `complete-messages-incomplete-research` | Messages complete; a Deep Research report or its activity could not be retrieved. |
| `partial-graph` | Nodes or parents are missing, or pagination stopped early. |
| `partial-supplemental` | Messages fine, but a supplemental representation (e.g. classic or paged) was unavailable. |
| `in-progress-snapshot` | A response or research run was still generating when captured. |
| `inaccessible` | The conversation could not be read (deleted, no permission). |
| `extraction-failed` | No representation could be retrieved. |
| `verification-inconclusive` | Checks could not reach a verdict. |

## Imported archives

Conversations rebuilt from an official ChatGPT export or another exporter's JSON have the `import`
representation; their checks are judged against what the source file contained, and files bundled in
the ZIP are attached by id.
