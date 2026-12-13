// Shared stylesheet for conversation.html, report.html and the offline viewer.
export const BASE_CSS = String.raw`
:root{--bg:#ffffff;--fg:#0d0d0d;--muted:#5d5d5d;--soft:#f4f4f4;--soft2:#ececec;--border:#e3e3e3;--accent:#10a37f;--accent2:#0b7d61;--user:#f0f4f9;--warn:#b45309;--err:#b91c1c;--ok:#047857;--code-bg:#f6f8fa;--link:#2563eb;--shadow:0 1px 2px rgba(0,0,0,.06),0 4px 16px rgba(0,0,0,.05);color-scheme:light}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#212121;--fg:#ececec;--muted:#a3a3a3;--soft:#2a2a2a;--soft2:#303030;--border:#3a3a3a;--user:#2f2f2f;--code-bg:#171717;--link:#7aa2ff;--warn:#f59e0b;--err:#f87171;--ok:#34d399;--shadow:0 1px 2px rgba(0,0,0,.4);color-scheme:dark}}
:root[data-theme=dark]{--bg:#212121;--fg:#ececec;--muted:#a3a3a3;--soft:#2a2a2a;--soft2:#303030;--border:#3a3a3a;--user:#2f2f2f;--code-bg:#171717;--link:#7aa2ff;--warn:#f59e0b;--err:#f87171;--ok:#34d399;--shadow:0 1px 2px rgba(0,0,0,.4);color-scheme:dark}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 ui-sans-serif,-apple-system,"Segoe UI",Roboto,"Noto Sans","Helvetica Neue",Arial,"Apple Color Emoji","Segoe UI Emoji",sans-serif}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
.doc{max-width:860px;margin:0 auto;padding:32px 20px 80px}
.doc-header h1{font-size:1.9rem;line-height:1.25;margin:.2em 0 .3em}
.doc-meta{color:var(--muted);font-size:.875rem;display:flex;flex-wrap:wrap;gap:.35rem 1rem}
.badge{display:inline-flex;align-items:center;gap:.35em;border:1px solid var(--border);border-radius:999px;padding:.05em .65em;font-size:.78rem;background:var(--soft);color:var(--muted);white-space:nowrap}
.badge.ok{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 40%,transparent)}.badge.warn{color:var(--warn);border-color:color-mix(in srgb,var(--warn) 40%,transparent)}.badge.err{color:var(--err);border-color:color-mix(in srgb,var(--err) 40%,transparent)}
.notice{border:1px solid var(--border);background:var(--soft);border-radius:12px;padding:.7rem 1rem;margin:1rem 0;font-size:.92rem}
.notice.warn{border-color:color-mix(in srgb,var(--warn) 45%,transparent)}
.turn{margin:28px 0}
.msg{position:relative}
.msg-head{display:flex;align-items:center;gap:.5rem;font-size:.8rem;color:var(--muted);margin-bottom:.35rem}
.msg-head .who{font-weight:600;color:var(--fg)}
.msg.user .bubble{background:var(--user);border-radius:18px;padding:.7rem 1.1rem;margin-left:auto;max-width:85%;width:fit-content;white-space:pre-wrap;overflow-wrap:anywhere}
.msg.user{display:flex;flex-direction:column;align-items:flex-end}
.msg.user .msg-head{justify-content:flex-end}
.msg.assistant .body{overflow-wrap:anywhere}
.body>:first-child{margin-top:0}.body>:last-child{margin-bottom:0}
.body p{margin:.6em 0}
.body h1,.body h2,.body h3,.body h4{line-height:1.3;margin:1.3em 0 .5em}
.body h1{font-size:1.5rem}.body h2{font-size:1.3rem}.body h3{font-size:1.12rem}
.body ul,.body ol{padding-left:1.5em}.body li{margin:.2em 0}
.body blockquote{border-left:3px solid var(--border);margin:.8em 0;padding:.1em 1em;color:var(--muted)}
.body hr{border:none;border-top:1px solid var(--border);margin:1.5em 0}
.body img{max-width:100%;height:auto;border-radius:10px;border:1px solid var(--border)}
.body code{font:0.86em/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;background:var(--soft2);padding:.12em .35em;border-radius:5px}
.code-block{position:relative;margin:.8em 0;border:1px solid var(--border);border-radius:12px;background:var(--code-bg);overflow:hidden}
.code-block pre{margin:0;padding:2.1em 1em 1em;overflow:auto}
.code-block code{background:none;padding:0;font-size:.85em;white-space:pre}
.wrap-code .code-block code{white-space:pre-wrap;word-break:break-word}
.code-lang{position:absolute;top:.45em;left:.9em;font-size:.72rem;color:var(--muted);font-family:ui-monospace,monospace}
.copy-code{position:absolute;top:.35em;right:.5em;font-size:.72rem;border:1px solid var(--border);background:var(--bg);color:var(--muted);border-radius:6px;padding:.1em .55em;cursor:pointer}
.table-wrap{overflow-x:auto;margin:.8em 0}
table{border-collapse:collapse;font-size:.92em;min-width:50%}
th,td{border:1px solid var(--border);padding:.4em .7em;vertical-align:top;text-align:left}
th{background:var(--soft)}
details.fold{border:1px solid var(--border);border-radius:12px;margin:.6em 0;background:var(--soft)}
details.fold>summary{cursor:pointer;padding:.45em .9em;font-size:.85rem;color:var(--muted);list-style:none;user-select:none}
details.fold>summary::-webkit-details-marker{display:none}
details.fold>summary::before{content:"▸";display:inline-block;margin-right:.5em;transition:transform .15s}
details.fold[open]>summary::before{transform:rotate(90deg)}
details.fold>.fold-body{padding:.2em 1em .8em;font-size:.92rem}
details.fold.reasoning{background:transparent;border-style:dashed}
.math-display{overflow-x:auto;overflow-y:hidden;padding:.25em 0;margin:.55em 0;text-align:center}
math{font-size:1.08em}
.cite{font-size:.72em;vertical-align:super;line-height:0}
.cite a{background:var(--soft2);border-radius:4px;padding:0 .3em;color:var(--muted)}
.sources ol{font-size:.88rem;color:var(--muted)}
.sources li{margin:.25em 0;overflow-wrap:anywhere}
.writing-block{border:1px solid var(--border);border-radius:14px;margin:1em 0;overflow:hidden;box-shadow:var(--shadow)}
.writing-block>.wb-head{background:var(--soft);padding:.45em 1em;font-size:.82rem;color:var(--muted);display:flex;gap:.6em;align-items:center}
.writing-block>.wb-body{padding:.6em 1.2em}
.research{border:1px solid var(--border);border-radius:16px;margin:1.2em 0;box-shadow:var(--shadow);overflow:hidden}
.research>.r-head{padding:.8em 1.2em;background:linear-gradient(135deg,color-mix(in srgb,var(--accent) 12%,var(--bg)),var(--bg));border-bottom:1px solid var(--border)}
.research>.r-head h3{margin:.1em 0 .25em;font-size:1.15rem}
.research>.r-body{padding:.4em 1.4em 1.2em}
.research .r-meta{display:flex;flex-wrap:wrap;gap:.4em}
.timeline{list-style:none;padding:0;margin:0}
.timeline li{padding:.3em 0 .3em 1.1em;border-left:2px solid var(--border);position:relative;font-size:.86rem}
.timeline li::before{content:"";position:absolute;left:-5px;top:.75em;width:8px;height:8px;border-radius:50%;background:var(--accent)}
.timeline time{color:var(--muted);font-size:.78rem;margin-right:.5em;font-family:ui-monospace,monospace}
.media{margin:.6em 0}.media audio,.media video{max-width:100%}
.missing{color:var(--warn);font-size:.88rem;border:1px dashed color-mix(in srgb,var(--warn) 50%,transparent);border-radius:8px;padding:.3em .6em;display:inline-block}
.raw-json{font:12px/1.45 ui-monospace,monospace;background:var(--code-bg);border:1px solid var(--border);border-radius:10px;padding:.8em;overflow:auto;max-height:480px;white-space:pre}
.remote-image{display:inline-block;border:1px dashed var(--border);border-radius:8px;padding:.3em .6em;font-size:.85rem;margin:.2em}
.alt-nav{font-size:.75rem;color:var(--muted)}
.tool .body,.tool pre{font-size:.86rem}
.out-label{font-size:.78rem;color:var(--muted);margin:.4em 0 .2em}
pre.output{background:var(--code-bg);border:1px solid var(--border);border-radius:10px;padding:.7em 1em;overflow:auto;font:12.5px/1.5 ui-monospace,monospace;white-space:pre-wrap;word-break:break-word;max-height:520px}
pre.raw-html{white-space:pre-wrap;background:var(--soft);padding:.5em;border-radius:8px;font-size:.85em}
.footer{margin-top:3rem;padding-top:1rem;border-top:1px solid var(--border);color:var(--muted);font-size:.8rem}
mark{background:color-mix(in srgb,#facc15 55%,transparent);color:inherit;border-radius:3px;padding:0 .1em}
.hljs-comment,.hljs-quote{color:#6a737d;font-style:italic}.hljs-keyword,.hljs-selector-tag,.hljs-literal,.hljs-type{color:#d73a49}.hljs-string,.hljs-regexp,.hljs-addition{color:#22863a}.hljs-number,.hljs-symbol,.hljs-bullet{color:#005cc5}.hljs-title,.hljs-section,.hljs-function .hljs-title{color:#6f42c1}.hljs-attr,.hljs-attribute,.hljs-variable,.hljs-template-variable{color:#e36209}.hljs-built_in,.hljs-meta{color:#005cc5}.hljs-deletion{color:#b31d28}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]) .hljs-comment{color:#8b949e}:root:not([data-theme=light]) .hljs-keyword,:root:not([data-theme=light]) .hljs-selector-tag,:root:not([data-theme=light]) .hljs-literal,:root:not([data-theme=light]) .hljs-type{color:#ff7b72}:root:not([data-theme=light]) .hljs-string,:root:not([data-theme=light]) .hljs-regexp{color:#a5d6ff}:root:not([data-theme=light]) .hljs-number,:root:not([data-theme=light]) .hljs-built_in{color:#79c0ff}:root:not([data-theme=light]) .hljs-title{color:#d2a8ff}:root:not([data-theme=light]) .hljs-attr,:root:not([data-theme=light]) .hljs-variable{color:#ffa657}}
:root[data-theme=dark] .hljs-comment{color:#8b949e}:root[data-theme=dark] .hljs-keyword,:root[data-theme=dark] .hljs-literal,:root[data-theme=dark] .hljs-type{color:#ff7b72}:root[data-theme=dark] .hljs-string{color:#a5d6ff}:root[data-theme=dark] .hljs-number,:root[data-theme=dark] .hljs-built_in{color:#79c0ff}:root[data-theme=dark] .hljs-title{color:#d2a8ff}:root[data-theme=dark] .hljs-attr,:root[data-theme=dark] .hljs-variable{color:#ffa657}
@media print{.copy-code,.no-print{display:none!important}details.fold{break-inside:avoid}details.fold:not([open])>.fold-body{display:block}.doc{max-width:none;padding:0}a{color:inherit}}
[dir=auto]{unicode-bidi:plaintext}
`;
