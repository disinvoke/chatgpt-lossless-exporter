# Chrome Web Store listing

The text submitted with the extension, kept here so the listing can be reproduced or updated.
Screenshots are 1280×800 captures of real exports built from made-up demo conversations.

## Description

Save your ChatGPT conversations to your own computer, completely and exactly as they are.

Most exporters copy what is on screen. ChatGPT Lossless Exporter reads each conversation the way
ChatGPT itself stores it, so nothing is left behind:

• Every branch: regenerated answers and edited messages, not just the visible path
• Deep Research reports with their sources, activity timeline and plan
• Canvas documents with every revision, writing blocks and code
• Citations resolved to numbered sources with links
• Uploaded and generated files and images, with their original bytes
• Math, tables and code rendered properly

Export formats
• Lossless ZIP archive with an offline, searchable viewer you can open in any browser
• Markdown, HTML, PDF, Word, plain text and JSON
• CSV, Excel and SQLite for your whole history
• Copy a single message, or a whole chat formatted for another AI

Export one chat, a selection of messages, or your entire history (archived chats and projects
included). Large exports are paced to respect ChatGPT's limits and can be resumed if interrupted.
Every archive includes a completeness report that says what was captured and explains anything
ChatGPT no longer has, such as an expired file.

How to use it
Open chatgpt.com and click Export in the top bar (or press Alt+Shift+E). Each message also gets its
own download button.

Private by design
• Runs entirely in your browser; there is no server.
• No analytics, no tracking, no ads.
• Read-only: it never sends, edits or deletes anything in your account.
• Talks only to ChatGPT and OpenAI's own file storage, using your existing login.
• Your login token is never saved or written into exports.

Open source: https://github.com/disinvoke/chatgpt-lossless-exporter

ChatGPT Lossless Exporter is an independent project and is not affiliated with, endorsed by or
sponsored by OpenAI. ChatGPT is a trademark of OpenAI.

## Single purpose

Export the user's own ChatGPT conversations from chatgpt.com to files on their computer
(Markdown, HTML, PDF, Word, JSON, or a complete offline archive), including branches, Deep Research
reports, canvases, citations and attached files.

## Permission justifications

**storage**: Saves the user's export settings (formats, folder naming, citation style) and the
progress of an unfinished multi-conversation export so it can be resumed. Only stored locally with
chrome.storage.local; no conversation content or credentials are stored.

**Host permissions**:
- chatgpt.com, chat.openai.com: the content script adds the Export button and reads the user's own
  conversations through the same requests the ChatGPT page makes, in the user's existing session.
- *.oaiusercontent.com, *.oaistatic.com, cdn.openai.com: OpenAI's own file storage. Files and images
  attached to the user's conversations are hosted there; the service worker downloads them (without
  cookies) so they can be included in the export, because the page itself cannot read them across
  origins. No other hosts are contacted.

## Data usage

Handled locally (nothing is sent to the developer or any third party): personal communications
(the chat messages being exported) and website content (conversation text, files and images).
All three certifications apply: no sale or transfer, no use unrelated to the single purpose, no
creditworthiness use.

Privacy policy: https://github.com/disinvoke/chatgpt-lossless-exporter/blob/main/PRIVACY.md
