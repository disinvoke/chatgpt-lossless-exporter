# Architecture

```
chatgpt.com tab
 └─ content script (dist/content.js)            ← everything runs here, same-origin with ChatGPT
     ├─ main.ts        header button, per-message buttons, shortcuts, SPA navigation
     ├─ ui/panel.ts    the export panel (closed shadow DOM, ChatGPT design tokens + icon sprite)
     └─ engine.ts      wires settings, jobs and downloads together
         ├─ provider/  talks to ChatGPT (read-only)
         ├─ model/     turns raw responses into one normalized conversation
         ├─ validate/  completeness audit
         ├─ render/    Markdown, HTML, text, CSV, JSONL, RAG, context packs
         ├─ archive/   ZIP writer/reader, folder writer, offline viewer
         └─ jobs/      single/batch export, inventory, account data, import, settings
background service worker (dist/background.js)
 ├─ clx-fetch port: downloads signed files from OpenAI CDNs that CORS hides from the page
 │                  (allow-listed hosts only, no credentials, streamed back in chunks)
 ├─ print view:     opens print.html for PDF export
 └─ toolbar button: opens the panel (or chatgpt.com)
```

## Pipeline for one conversation

1. **Capture** (`provider/capture.ts`) fetches up to three representations of the conversation —
   full history (`/conversations/batch`), classic (`/conversation/{id}`) and paged
   (`/conversations/{id}` + `/messages?before=`) — plus the conversation's library files and canvas
   documents. Every response is kept with provenance (URL, status, time, size, hash) and is redacted
   before anything else sees it.
2. **Normalize** (`model/normalize.ts`, pure) merges the representations into one graph
   (`model/graph.ts`): union of nodes, parent/child repair, branch enumeration, active path, hidden and
   tool node classification. It also extracts canvases (`model/canvas.ts`), assets
   (`provider/assets.ts`) and citations into a shared source registry (`model/citations.ts`).
   Because it is a pure function of the raw data, archives can be re-processed by later versions.
3. **Deep Research** (`provider/research.ts`) detects research runs (modern app widget and the 2025
   task format), fetches the report file from the Library, the activity timeline and sources
   (`get_state`, scoped by the widget message id), or the legacy task stream, cross-checks the
   report text across sources, then the conversation is normalized again with the runs attached.
4. **Assets** are downloaded with content sniffing (an HTML error page is never saved as a PNG),
   size checks and SHA-256 de-duplication.
5. **Validate** (`validate/completeness.ts`) runs ~15 checks (graph integrity, representation
   agreement, pagination, research, assets, citations, unknown content types) and assigns a status.
6. **Write** (`jobs/exporter.ts`): readable files, normalized JSON, raw files, research and canvas
   folders, completeness report, manifest entry; then archive-level data, viewer and checksums.

## Rate limits and scale

`provider/client.ts` groups endpoints into buckets (detail, list, files, binary, research, account),
each with a minimum interval, concurrency limit and retry budget. A 429 honours `retry-after` (ChatGPT
sends 20 s) and slows that bucket down. Batch exports pre-fetch full history ten conversations at a
time (`conversations/batch` accepts up to ten ids), so a 1,000-conversation export needs about 100
history requests instead of 1,000.

ZIP output is written as a list of Blobs (no single giant buffer), uses ZIP64 when needed, and rotates
to a new part at the configured size. Job progress lives in `chrome.storage.local`; finished ZIP parts
are downloaded immediately, so a crash or reload loses at most the current part.

## UI

All injected UI lives in closed shadow roots, so ChatGPT's CSS cannot break it and page scripts cannot
read it. Colours come from ChatGPT's own CSS custom properties (`--color-text`,
`--color-surface-elevated-secondary`, `--color-border`, …), which inherit into the shadow roots, so the
panel follows every ChatGPT theme; literal fallbacks are used if a token disappears. Icons reference
ChatGPT's same-origin icon sprite when the symbol exists, with built-in fallbacks.

## PDF

Pages created from `blob:` URLs inherit chatgpt.com's Content-Security-Policy, which blocks the inline
styles a print document needs. The PDF export therefore hands the self-contained HTML to the service
worker, which opens the extension's own `print.html`; that page loads it into a sandboxed iframe,
expands collapsed sections and opens the print dialog.
