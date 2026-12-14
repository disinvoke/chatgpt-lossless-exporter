# Chrome Web Store listing

The text submitted with the extension, kept here so the listing can be reproduced or updated.
Screenshots are 1280×800 captures of real exports built from made-up demo conversations.

## Description

Written as plain prose. The first version was rejected for "excessive keywords" (policy reference
Yellow Argon) because it listed file formats one after another; keep format names to a minimum.
The store shows the manifest summary directly above this text, so don't open by restating it.

Most exporters only copy what is on the screen. ChatGPT Lossless Exporter reads each conversation the way ChatGPT itself stores it, so nothing is left behind: every branch of a conversation (including regenerated answers and edited messages), Deep Research reports with their sources and research steps, canvas documents with all their revisions, citations, and the files and images you uploaded or generated.

What you get
• A complete archive with an offline viewer that opens in any browser, so you can read and search your chats without being online.
• A clean, readable copy of any chat, for example as Markdown or as a PDF to print.
• One-click copy of a single message, or of a whole chat to continue it with another AI.

You can export one chat, a few messages, or your entire history, including archived chats and projects. Large exports are paced to respect ChatGPT's limits and can be resumed if they are interrupted. Every archive comes with a report of what was captured, which also explains anything ChatGPT no longer has, such as a file that has expired.

How to use it
Open chatgpt.com and click Export in the top bar, or press Alt+Shift+E. Each message also gets its own download button.

Private by design
• Runs entirely in your browser; there is no server.
• No analytics, no tracking, no ads.
• Read-only: it never sends, edits or deletes anything in your account.
• It only talks to ChatGPT and OpenAI's own file storage, using your existing login.
• Your login token is never saved or written into exports.

The source code is public: https://github.com/disinvoke/chatgpt-lossless-exporter

ChatGPT Lossless Exporter is an independent project and is not affiliated with, endorsed by or sponsored by OpenAI. ChatGPT is a trademark of OpenAI.

## Single purpose

Export the user's own ChatGPT conversations from chatgpt.com to files on their computer, including
every branch, Deep Research reports, canvases, citations and attached files.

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
