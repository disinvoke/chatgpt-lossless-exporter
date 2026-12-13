# Known limitations

What the exporter cannot capture, and why. Every case below is reported in `completeness.json`
rather than hidden.

## Not available from ChatGPT

- **Private model reasoning.** ChatGPT shows reasoning *summaries*; those are archived. The
  underlying chain of thought is not exposed and the exporter does not try to obtain it.
- **Deep Research backing conversations.** A research run has its own hidden task conversation.
  Reports, plans, activity timelines and sources come from the widget state, the Library report file
  and the app's `get_state`. Only when none of those holds a report does the exporter read the task
  conversation (one read-only batch request). It then either supplies the report or shows that the
  research never started, because the conversation ends at the proposed plan.
- **Hidden citations.** Some citation markers are marked invalid by ChatGPT and not displayed
  (often product cites). They are kept in `conversation.json` with their ref ids and the products
  they name, counted separately in the citation check, and not rendered.
- **Interactive answers** (calculators, checklists, sliders) are rendered in their initial state:
  the values ChatGPT shows before you interact. Choices you made in the widget are not stored by
  ChatGPT. Loops and conditions are evaluated by a small sandboxed interpreter (no `eval`); a
  block it cannot evaluate is kept verbatim and reported.
- **Expired or deleted files.** Uploads and generated files can be removed by retention policies or
  by deleting them; sandbox files from code interpreter expire with the session. These are listed
  with status `expired`, `unavailable`, `forbidden` or `not-downloadable`, and their metadata
  (name, size, where they were referenced) is still kept.
- **Legacy (2025) task streams** may stop being served; old runs then keep their report but lose
  the step-by-step activity.
- **Voice audio** is exported only when ChatGPT stores a downloadable file for it; transcripts are
  part of the conversation either way.
- **Other people's content.** Shared links and project conversations are exported only as far as
  your account can read them.

## By design

- **Read-only.** The exporter never changes your account. It cannot "un-archive", re-run a
  research task, or regenerate a missing response to complete an export.
- **Pacing.** Requests are spaced to respect ChatGPT's limits (1.2 s between conversation-history
  requests). A Lossless export of ~1,300 conversations takes about an hour; Readable takes minutes.
  A 429 response slows the run down instead of failing it.
- **Remote images in HTML** are shown as links, not loaded, so opening an archive never contacts
  other sites. Use *Embed images* (HTML quick export) or the archive's `files/`/`media/` copies.
- **External web pages** cited by answers are recorded as links with their titles and snippets; the
  pages themselves are not downloaded. Images from live web image search are third-party content and
  are archived as links to their source page, not as files.
- **Verbatim text.** What you typed and what tools returned is never interpreted as answer markup.
  In Markdown, tag-like text there is backslash-escaped so viewers show it instead of hiding it.
- **ZIP parts** close at the first conversation boundary after the configured size, so a part can be
  slightly larger than the setting. Each part is self-contained and has its own viewer.
- **Folder exports** need a Chromium browser with the File System Access API (Chrome, Edge).

## Depends on ChatGPT's private API

The endpoints used (see [PROVIDER.md](PROVIDER.md)) are what chatgpt.com itself calls and are not a
public, versioned API. They can change without notice. The exporter keeps the raw responses so an
archive stays usable even when ChatGPT changes, records unknown content types verbatim (with a
warning) instead of dropping them, and reports any representation it could not retrieve.

## Office and database formats

- **Word**: built from the conversation's Markdown. Headings, lists, tables, code, quotes and links
  are kept; images appear as labelled links (the image files are in `files/`/`media/`) and math
  appears as its LaTeX source.
- **Excel**: a cell holds at most 32,767 characters and a sheet at most 1,048,576 rows. Longer
  messages are truncated in the workbook with a note, and messages past the row limit are left out
  with a warning; `messages.csv`, `messages.jsonl` and `archive.sql` always have everything.
- **SQLite** is delivered as a SQL script rather than a binary `.db` file, so no database engine
  has to run in the browser. Load it with `sqlite3 archive.db < data/archive.sql`.
