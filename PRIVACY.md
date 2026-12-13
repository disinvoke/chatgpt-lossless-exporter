# Privacy policy: ChatGPT Lossless Exporter

*Last updated: December 13, 2026*

ChatGPT Lossless Exporter is a browser extension that saves your own ChatGPT conversations to your
computer. It reads your conversations (messages, text and attached files) only to write them into
export files on your computer. None of it is sent to the developer or to anyone else, and nothing is
sold or shared. This page explains exactly what it touches and where that data goes.

## What the extension reads

When you ask it to export, the extension reads the conversations you choose (messages, branches,
Deep Research reports, canvases, citations and files) from ChatGPT. It does this the same way the
ChatGPT website does: through chatgpt.com, inside your existing signed-in browser session. It can
only read what your own account can already see.

To make those requests, the extension uses the temporary session token that chatgpt.com gives your
browser. The token stays in the page's memory. It is never saved, never written
into an export file, and never sent anywhere except back to chatgpt.com.

## Where your data goes

- **To your computer, and nowhere else.** Exports are built inside your browser and saved as
  downloads or into a folder you pick.
- **No developer servers.** The extension has no server of its own. Nothing is sent to the
  developer.
- **No third parties.** No analytics, no telemetry, no advertising, no tracking, and no remote code.
- **Network requests** go only to ChatGPT (`chatgpt.com`, `chat.openai.com`) and to OpenAI's own file
  hosts (`*.oaiusercontent.com`, `*.oaistatic.com`, `cdn.openai.com`) to download files and images
  that belong to your conversations. Any other address is refused. Links to other websites that
  appear in your conversations are saved as links; those pages are not visited.
- **Read-only.** The extension never changes your ChatGPT account. It does not send messages, edit,
  delete, archive or share conversations.

## What is stored in the browser

Using `chrome.storage.local`, on your computer only:

- your export settings, and
- the progress of an unfinished multi-conversation export (conversation ids, titles and which ones
  are done), so the export can be resumed. It is removed when the export finishes or you discard it.

No conversation content, passwords, cookies or tokens are stored. Removing the extension deletes
this data.

## Your exports

Export files are ordinary files on your computer and are yours to keep, move or delete. They contain
your conversations, so treat them as private. The exporter removes session tokens and signed URL
parameters from everything it writes.

## Changes

If this policy changes, the new version will be published at this address with a new date.

## Contact

Questions: jambone1224@gmail.com

ChatGPT Lossless Exporter is an independent project. It is not affiliated with, endorsed by or
sponsored by OpenAI. ChatGPT is a trademark of OpenAI.
