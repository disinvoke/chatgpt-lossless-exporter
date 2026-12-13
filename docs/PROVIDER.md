# ChatGPT data sources

Observed on chatgpt.com in December 2026. All requests go to `https://chatgpt.com/backend-api` with the
page's own session: `Authorization: Bearer <token from /api/auth/session>` (kept in memory only),
`ChatGPT-Account-Id` for workspaces, `oai-device-id`, `oai-language`.

## Conversations

| Representation | Request | Notes |
|---|---|---|
| Full history | `POST /conversations/batch` `{conversation_ids: [≤10], include_full_history: true}` | The most complete graph: includes hidden system, tool and reasoning nodes the other views drop (62 nodes vs 29 for the same conversation). Read-only despite `POST`. |
| Classic | `GET /conversation/{id}` | Prunes hidden nodes, adds computed fields. |
| Paged | `GET /conversations/{id}?num_turns=N&include_has_versions=true`, then `…/messages?before=<cursor>` | What the current app renders; carries version metadata. |
| Shared link | `GET /share/{id}` | Used when exporting a share URL. |

All three are kept raw. Normalization takes the union of nodes and records which representation each
node came from (`present_in`).

## Lists

- History: `GET /conversations?offset&limit&order=updated` (and `is_archived=true`). `total` is only a
  lower bound, so paging continues until a short page.
- Projects: `GET /gizmos/snorlax/sidebar`, then `GET /gizmos/{project}/conversations` for each.
- Shared links you created: `GET /shared_conversations`.

## Files

- `GET /conversations/{id}/files` lists the conversation's Library items.
- `GET /files/library/files/{libfile}/content_url` (or `download_url`) returns a short-lived signed
  `estuary` URL (`sig=…`).
- Uploads and generated images: `GET /files/download/{file-id}?conversation_id=…` → signed CDN URL.
- Code interpreter sandbox files: `GET /conversation/{id}/interpreter/download?message_id&sandbox_path`.
- Attachments: `GET /conversation/{id}/attachment/{file-id}/download`.

Signed URLs on `*.oaiusercontent.com` may lack CORS headers; those are fetched by the service worker
without cookies. Every response is content-sniffed before it is saved.

## Deep Research

**Modern runs (2026).** The run is an app widget: an `api_tool.call_tool` tool message whose
`metadata.chatgpt_sdk.widget_state` (JSON in a string) holds `status`, `report_message` and the plan.
The finished report is also a Library file (`library_artifact_type: deep_research_report`) whose
content is JSON with `widget_state.report_message`, `activity_messages` and `source_searches`.
The full activity timeline comes from:

```
POST /ecosystem/call_mcp
{ app_uri: "connectors://connector_openai_deep_research", conversation_id, message_id,
  launcher_host: "chatgpt", method: "tools/call",
  params: { name: "get_state", arguments: { session_id } } }
→ _meta.deep_research_widget_messages, _meta.source_searches
```

`message_id` (the widget's tool message) is required: without it the server returns the
conversation's *first* research session for every run, whatever `session_id` says. Even with it, a
session that has no state of its own (research never started) gets another session's state. The
exporter therefore rejects state whose activity message ids were already claimed by another run, or
whose timestamps fall outside the run's window (from its start, or its kickoff message). Rejected
state stays in `raw/` and is noted in `representations`.

When there is no `widget_state`, the kickoff's `chatgpt_sdk.tool_response_metadata` still holds
`venus_plan` (title and steps), `openai/asyncStatus`, `venus_message_type` and
`async_task_conversation_id`. That last field is the hidden task conversation. `GET /conversation/{id}`
answers `conversation_deleted` for it, but `POST /conversations/batch` returns it. The exporter reads
it only when no other source holds a report (`research/<run>/backing-conversation.raw.json`).

`tool_response_metadata.websocket_url` contains a signed `verify=` token; it is redacted.

**2025 runs.** The kickoff message has `async_task_id: deepresch_…`; the result message has
`is_async_task_result_message`. `GET /tasks/{task_id}/stream?parent_conversation_id&message_id`
still returns server-sent events: summary, search, website_open and file_open rows, then the final
message.

When a report is available from several sources, their text is compared and the comparison is
recorded in `research[].consistency`.

## Inline content

- **Citations**: private-use markers (`U+E200 cite U+E202 turn0search3 U+E201`), legacy `【n†…】`
  markers, and `metadata.content_references` / `citations` with the URLs, titles and snippets. They
  are resolved into one numbered source list per conversation.
- **Writing blocks**: `<WritingBlock id variant …>…</WritingBlock>` inside assistant text (sometimes
  unclosed); edits live in `metadata.writing_blocks[id]`.
- **Canvas**: `canmore.create_textdoc / update_textdoc / comment_textdoc` tool calls, replayed in
  order to reconstruct every revision; `GET /conversation/{id}/textdocs` when available.
- **Generative UI**: assistant text can contain components (`<Cite refs={[…]}/>`, `<Link>`,
  `<Entity>`, `<Rating>`, `<MapWidgetV2>`, `<Chart>`, `<AsyncImage>`, layout tags). ChatGPT records
  how it resolved them in `metadata.genui_components` (safe URLs per ref), which the exporter uses
  to confirm each `<Cite>` ref. Hidden `content_references` (`type: hidden`, `invalid: true`) are
  cites ChatGPT does not display.
- **Interactive answers**: `metadata.model_dil_v2` holds the compiled widget (`code` with
  `__dil.jsx("name", …)` calls naming its elements), `fallbackMarkdown` (ChatGPT's static
  rendering, lossy for loops) and `appData.opGenui` (`componentResults` by
  `component_resolution_id`, `modelDataBindings` for values such as local businesses). The text uses a
  template language (`{@body …}`, `{#each}`, `{#if}`, `{expr}`), evaluated by `src/model/dilexpr.ts`.
- **Fragments**: some answers are split into several assistant messages, some hidden. Their text
  is merged into the visible answer and not counted twice.
- Only assistant text is interpreted. User and tool text (tool output often quotes earlier answers
  as escaped JSON) is kept verbatim.

## Re-verifying after ChatGPT changes

Search the app bundle for `safePost("/` / `safeGet("/` and the endpoint names above; run
`scripts/e2e-local.ts` against fresh private captures; check the live harness steps in
[TESTING.md](TESTING.md).
