# Security and privacy

## Guarantees

| Rule | How it is enforced |
|---|---|
| **Read-only.** Never edits, deletes, archives, renames, shares or regenerates anything. | Every request passes one gate (`assertRequestAllowed` in `provider/client.ts`) before it is sent: `GET`, plus exactly two read endpoints that use `POST` — `/conversations/batch` and `call_mcp` with the `get_state` tool. Anything else throws without touching the network. Unit tests try `PATCH`, `DELETE`, other `call_mcp` tools and other `POST` endpoints; the end-to-end test checks the requests actually made. |
| **Credentials stay in the browser session.** | The access token from `/api/auth/session` is held in memory by the content script, sent only to chatgpt.com, never written to `chrome.storage`, logs, exports or diagnostics. The only cookies read are the non-secret `oai-did` device id and `_account` workspace id, which the app itself sends as headers; session cookies are never read. |
| **No credentials in exports.** | Every captured response is passed through `redactJson` before normalization: secret query parameters (`sig`, `signature`, `verify`, `token`, `key`, `x-amz-signature`, …), secret-named keys, `Bearer` values and JWT-shaped strings become `[REDACTED]`. Text authored by you or ChatGPT is kept verbatim. As a last guard, every text written to an archive, every quick export, clipboard copy and print page is scanned for the live token; a hit is replaced and reported. Tests scan every exported file for tokens, signed URLs and `verify=` values. |
| **No telemetry, no third-party servers.** | The same gate refuses any host other than chatgpt.com and OpenAI's file hosts (`*.oaiusercontent.com`, `*.oaistatic.com`, `cdn.openai.com`, HTTPS only, no credentials in the URL), including image links found inside conversations — those are recorded as *not downloadable* and kept as links. A redirect that lands anywhere else is refused before its body is read, in the page and in the service worker. Host permissions in the manifest are limited to the same hosts. |
| **Exported HTML is inert.** | A strict Content-Security-Policy (`default-src 'none'`, no network), Markdown rendered with raw HTML escaped, every link and image source checked (`safeHref`/`webHref`: no `javascript:`/`data:`/`file:` links, protocol-relative `//host` pinned to https so a file opened from disk cannot reach a network share, backslash paths refused), remote images shown as click-to-open links instead of loading (no tracking pixels). The offline viewer escapes every value it puts into the page. Checked in Chrome with a deliberately hostile archive (HTML in titles, model names, snippets and source URLs). |
| **Spreadsheet-safe CSV.** | Cells starting with `=`, `+`, `-`, `@`, tab or carriage return are prefixed so spreadsheet apps cannot run them as formulas. |
| **Safe archive paths.** | ZIP entries are normalized relative paths; `..`, drive letters and absolute paths are refused, both when writing and when reading archives for import or verification. Corrupt entries fail their CRC check. |
| **Isolated UI.** | Injected UI lives in closed shadow roots and is built from DOM nodes (no `innerHTML` with data), so page scripts cannot read it and conversation text cannot inject markup. |
| **Folder access is per run.** | Folder exports ask for the folder each time; the handle is not stored. |
| **Private test data stays private.** | Real captures live in `test/fixtures/local/` (git-ignored). Tests use `test/fixtures/synthetic/`, produced by `scripts/sanitize-fixtures.ts`, which replaces all prose, ids, URLs and account fields while keeping the structure, and refuses to write output if structural statistics change or recognisable words survive. |

## Deep Research reasoning

The exporter saves the reasoning *summaries* and activity steps ChatGPT itself shows. It does not
attempt to retrieve hidden chain-of-thought, and it never invents missing search results, tool
outputs or sources: anything unavailable is listed as missing in `completeness.json`.

## Permissions

`storage` (settings and resumable job state) and host access to chatgpt.com, chat.openai.com and
OpenAI's file CDNs. No `tabs`, `cookies`, `downloads`, `webRequest` or `<all_urls>` permission.

## Reporting

If you find an export that contains a credential or signed link, treat the archive as sensitive,
delete it, and report the file path (not its contents).
