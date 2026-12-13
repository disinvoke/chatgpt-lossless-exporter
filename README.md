# ChatGPT Lossless Exporter

A Chrome (Manifest V3) extension that exports and archives ChatGPT conversations **without losing
anything**: every branch, hidden/system/tool message, Deep Research report (with its activity timeline
and sources), canvas and writing block, citation, original file and the raw server data — plus
readable Markdown, HTML, PDF and an offline, searchable viewer.

It runs entirely inside your signed-in chatgpt.com tab. There is no server, no telemetry, and it never
modifies your conversations.

## Install (unpacked)

1. `npm install` then `npm run build` (writes the extension to `dist/`).
2. Open `chrome://extensions`, turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `dist` folder.
4. Open or reload <https://chatgpt.com>. An **Export** button appears next to **Share** in the header.

After rebuilding, click the reload icon on the extension's card and reload the ChatGPT tab.

## Using it

| Where | What |
|---|---|
| **Export** button (header) or `Alt+Shift+E` | Opens the export panel |
| Panel → *This chat* | **Lossless archive** (ZIP) and quick exports: Markdown, HTML (images embedded), PDF, Word, JSON, plain text, Deep Research reports, *Copy Markdown*, *Copy for another AI* |
| Panel → *Messages* | Pick individual messages; copy or download them |
| Panel → *Many chats* | Load your whole history (including archived chats and projects), filter by title / project / date, export the selection or everything — as ZIP parts or straight into a folder |
| Panel → *Settings* | Presets (Lossless, Readable, Markdown only, Data), every format (including Word, Excel and SQLite) and data source, citation style, folder naming, ZIP part size, request pacing |
| Panel → *Tools* | Import ChatGPT's official data export (or another exporter's JSON) and rebuild it as a full archive; verify an archive's checksums |
| Download icon under each message | Copy or download that single message |
| `Alt+Shift+M` / `Alt+Shift+S` | Copy the chat as Markdown / download the lossless ZIP |

Large exports are paced to stay under ChatGPT's rate limits, survive tab reloads (**Resume** banner),
and are split into ZIP parts (default 1.5 GB, ZIP64 for anything larger). Exporting into the same
folder again is incremental: unchanged, previously complete conversations are skipped.

## What an archive contains

```
index.html                     offline viewer: browse + full-text search (open it from disk)
manifest.json                  every conversation, status, counts and file checksums
checksums.sha256               `sha256sum -c` compatible
data/                          conversations.json, conversations.csv, messages.csv, archive.xlsx, archive.sql,
                               rag-chunks.jsonl
conversations/<date> <title> [<id8>]/
  conversation.md|html|txt     readable transcript (active branch); conversation.docx when Word is enabled
  branches/                    every other branch, when there are several
  conversation.json            normalized graph: all nodes, branches, research, canvases, files, citations
  messages.jsonl               one message per line
  context-pack.md              compact Markdown for pasting into another AI
  completeness.json            what was verified, what is missing and why
  research/<run>/              report.md, report.html, sources.json, activity.json, raw responses
  canvas/                      canvases and writing blocks (current text + every revision)
  files/, media/               uploads, sandbox files, images, generated images, audio (original bytes)
  raw/                         untouched server responses + provenance.json
account/                       (optional) memories, custom instructions, settings, scheduled tasks, projects
```

Each conversation gets a status: **verified complete**, *complete (some files unavailable)*,
*messages complete, research incomplete*, *partial*, *in-progress snapshot* or *failed*, with the
reasons in `completeness.json`. See [docs/ARCHIVE_SCHEMA.md](docs/ARCHIVE_SCHEMA.md).

## Privacy and safety

- Read-only: only `GET` requests plus two documented read endpoints that use `POST`
  (`/conversations/batch` and the Deep Research `get_state` tool). Enforced by tests.
- Your login token stays in memory; it is never stored, logged or written to an export. Signed file
  links and other secrets in server data are redacted, and every written file is scanned for the live
  token before it is saved.
- No network access beyond chatgpt.com and OpenAI's own file CDNs. Exported HTML has a strict
  Content-Security-Policy and never auto-loads remote images.

Details: [docs/SECURITY.md](docs/SECURITY.md). Privacy policy: [PRIVACY.md](PRIVACY.md).

## Development

```
npm run build       # bundle to dist/
npm run watch       # rebuild on change
npm run typecheck   # tsc
npm test            # unit + robustness + end-to-end tests (node:test)
node scripts/sanitize-fixtures.ts   # regenerate the synthetic corpus from private local captures
```

More: [Architecture](docs/ARCHITECTURE.md) · [ChatGPT data sources](docs/PROVIDER.md) ·
[Archive schema](docs/ARCHIVE_SCHEMA.md) · [Security](docs/SECURITY.md) · [Testing & benchmarks](docs/TESTING.md) ·
[Limitations](docs/LIMITATIONS.md)

Third-party code bundled in the extension (marked, highlight.js, KaTeX) is listed with its licence in
`dist/THIRD_PARTY_NOTICES.txt`.

ChatGPT Lossless Exporter is an independent project, not affiliated with, endorsed by or sponsored by
OpenAI. ChatGPT is a trademark of OpenAI.
