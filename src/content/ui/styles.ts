// Styles for the in-page UI (inside closed shadow roots, so nothing leaks into ChatGPT's page).
//
// The look follows ChatGPT's own components (measured on chatgpt.com, Dec 2026): ghost pill header
// buttons, #303030-style popovers with 16px radius and 12px-radius items, Settings-style rows with a
// 32×20 switch, pill selects, sidebar-style list items. Colours come from ChatGPT's own CSS custom
// properties (they inherit into shadow roots), so the UI follows every ChatGPT theme automatically;
// the literal values are only fallbacks in case a token is renamed.

export const UI_CSS = String.raw`
:host{all:initial}
*{box-sizing:border-box}
.root{
  --t:var(--color-text,#0d0d0d);--t2:var(--color-text-secondary,#5d5d5d);--t3:var(--color-text-tertiary,#8f8f8f);
  --surface:var(--color-surface,#fff);--panel:var(--color-surface-elevated,var(--color-surface,#fff));--elev:var(--color-surface-elevated-secondary,#fff);
  --line:var(--color-border,#0000001a);--line-soft:color-mix(in oklab,var(--line) 60%,transparent);--line-input:color-mix(in oklab,var(--t) 20%,transparent);
  --ghost:var(--color-background-secondary-ghost-hover,#0000000d);--ghost-active:var(--color-background-secondary-ghost-active,#00000014);
  --soft:var(--color-background-secondary-soft-alpha,#0000000d);--soft-alt:var(--color-background-secondary-soft-alt,#00000008);
  --solid2:var(--color-background-secondary-solid,#f4f4f4);--outline:var(--color-border-button-outline,#00000026);--outline-hover:var(--color-background-button-outline-hover,#0000000d);
  --primary:var(--color-background-primary-solid,#0d0d0d);--primary-hover:var(--color-background-primary-solid-active,#2f2f2f);--on-primary:var(--color-surface,#fff);
  --accent:var(--color-accent,#0285ff);--ring:var(--color-ring,#0285ff);
  --danger:var(--color-text-danger,#e02e2a);--danger-hover:var(--color-background-menu-danger-hover,#e02e2a14);--warn:var(--color-text-warning,#e25507);--ok:var(--color-text-success,#008635);
  --cb-bg:var(--checkbox-checked-background-color,#0d0d0d);--cb-mark:var(--checkbox-checked-mark-color,#fff);
  --seg-track:var(--color-background-segmented-form-track,#0000000d);--seg-sel:var(--color-background-segmented-form-selected,#fff);
  --switch-off:color-mix(in oklab,var(--t) 22%,transparent);
  --pop-shadow:0 0 0 .5px var(--line),var(--shadow-lg,0 4px 8px -2px #0000001a);
  --panel-shadow:0 0 0 .5px var(--line),0 16px 48px -12px #00000040,0 4px 12px -4px #00000026;
  font-family:var(--font-sans,ui-sans-serif,-apple-system,system-ui,"Segoe UI",Helvetica,Arial,sans-serif);font-size:14px;line-height:20px;color:var(--t);
  -webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
.root.dark{
  --t:var(--color-text,#ededed);--t2:var(--color-text-secondary,#cdcdcd);--t3:var(--color-text-tertiary,#afafaf);
  --surface:var(--color-surface,#212121);--panel:var(--color-surface-elevated,var(--color-surface,#212121));--elev:var(--color-surface-elevated-secondary,#303030);
  --line:var(--color-border,#ffffff26);--ghost:var(--color-background-secondary-ghost-hover,#ffffff1a);--ghost-active:var(--color-background-secondary-ghost-active,#ffffff29);
  --soft:var(--color-background-secondary-soft-alpha,#ffffff1a);--soft-alt:var(--color-background-secondary-soft-alt,#ffffff0d);
  --solid2:var(--color-background-secondary-solid,#303030);--outline:var(--color-border-button-outline,#ffffff26);--outline-hover:var(--color-background-button-outline-hover,#2f2f2f);
  --primary:var(--color-background-primary-solid,#ededed);--primary-hover:var(--color-background-primary-solid-active,#dcdcdc);--on-primary:var(--color-surface,#0d0d0d);
  --danger:var(--color-text-danger,#ff6764);--warn:var(--color-text-warning,#ff9e6c);--ok:var(--color-text-success,#04b84c);
  --cb-bg:var(--checkbox-checked-background-color,#ededed);--cb-mark:var(--checkbox-checked-mark-color,#0d0d0d);
  --seg-track:var(--color-background-segmented-form-track,#262626);--seg-sel:var(--color-background-segmented-form-selected,#424242);
  --pop-shadow:0 0 0 .5px var(--line),var(--shadow-lg,0 4px 8px -2px #0000001a);
  --panel-shadow:0 0 0 .5px var(--line),0 16px 48px -12px #000000b3,0 4px 12px -4px #00000080}
button,input,select,textarea{font:inherit;color:inherit;letter-spacing:inherit}
button{cursor:pointer;-webkit-tap-highlight-color:transparent}
:focus{outline:none}
:focus-visible{outline:2px solid var(--ring);outline-offset:-2px}
svg.i{width:20px;height:20px;flex:none;display:block}
.hidden{display:none!important}
.muted{color:var(--t2)}
.faint{color:var(--t3)}
.small{font-size:13px;line-height:18px}
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.spacer{flex:1}
.kbd{display:inline-flex;align-items:center;height:18px;padding:0 5px;border-radius:5px;background:var(--soft);color:var(--t2);font-size:12px;font-family:inherit}

/* ---------- header button (mirrors ChatGPT's ghost header buttons) ---------- */
.hbtn{display:inline-flex;align-items:center;gap:6px;height:36px;padding:0 12px 0 10px;border-radius:9999px;border:1px solid transparent;background:transparent;color:var(--t);font-size:14px;line-height:18px;font-weight:400;white-space:nowrap}
.hbtn:hover{background:var(--ghost)}
.hbtn:active{background:var(--ghost-active)}
.fab{position:fixed;right:12px;top:8px;z-index:2147483000}
.fab:hover{background:var(--elev);filter:brightness(1.08)}

/* ---------- per-message button (mirrors the turn action buttons) ---------- */
.mb{width:32px;height:32px;border-radius:8px;border:none;background:transparent;display:grid;place-items:center;color:var(--t3);padding:0}
.mb:hover{background:var(--ghost);color:var(--t)}
.mb[aria-expanded=true]{background:var(--ghost);color:var(--t)}

/* ---------- popover menu (mirrors ChatGPT's menus) ---------- */
.menu{position:fixed;z-index:2147483550;min-width:200px;max-width:min(320px,calc(100vw - 16px));background:var(--elev);border-radius:16px;padding:10px;box-shadow:var(--pop-shadow);display:none;color:var(--t)}
.menu.show{display:block;animation:pop .12s ease-out}
@keyframes pop{from{opacity:0;transform:scale(.97)}to{opacity:1;transform:none}}
.menu button{display:flex;align-items:center;gap:6px;width:100%;border:none;background:none;padding:6px 10px;border-radius:12px;font-size:14px;line-height:20px;text-align:start;min-height:36px}
.menu button:hover,.menu button:focus-visible{background:var(--ghost);outline:none}
.menu .sep{margin:8px 4px;border-top:1px solid var(--line-soft)}

/* ---------- panel ---------- */
.backdrop{position:fixed;inset:0;background:#00000033;z-index:2147483600;opacity:0;transition:opacity .2s;pointer-events:none}
.backdrop.open{opacity:1;pointer-events:auto}
.drawer{position:fixed;top:8px;right:8px;bottom:8px;width:min(460px,calc(100vw - 16px));background:var(--panel);color:var(--t);z-index:2147483601;border-radius:24px;box-shadow:var(--panel-shadow);display:flex;flex-direction:column;overflow:hidden;
  transform:translateX(calc(100% + 24px));transition:transform .26s cubic-bezier(.2,.8,.2,1),visibility 0s linear .26s;visibility:hidden}
.drawer.open{transform:none;visibility:visible;transition:transform .26s cubic-bezier(.2,.8,.2,1)}
.drawer:focus,.drawer:focus-visible{outline:none}
@media (prefers-reduced-motion:reduce){.drawer,.drawer.open,.backdrop,.menu.show{transition:none;animation:none}}
.dhead{display:flex;align-items:center;gap:8px;padding:14px 12px 6px 20px}
.dhead h2{margin:0;flex:1;min-width:0;font-size:16px;line-height:24px;font-weight:500}
.dhead .sub{display:block;font-size:13px;line-height:18px;color:var(--t3);font-weight:400;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.iconbtn{width:36px;height:36px;border-radius:9999px;border:none;background:transparent;display:grid;place-items:center;color:var(--t2);padding:0;flex:none}
.iconbtn:hover{background:var(--ghost);color:var(--t)}
.tabs{display:flex;gap:2px;padding:4px 16px 10px;overflow-x:auto;scrollbar-width:none}
.tab{flex:none;border:none;background:none;height:32px;padding:0 12px;border-radius:9999px;font-size:14px;color:var(--t2);white-space:nowrap}
.tab:hover{color:var(--t);background:var(--ghost)}
.tab.active{color:var(--t);background:var(--soft)}
.body{flex:1;overflow:auto;padding:4px 20px 24px;scrollbar-width:thin;scrollbar-color:var(--soft) transparent;overscroll-behavior:contain}
.foot{border-top:1px solid var(--line-soft);padding:14px 20px 16px}

/* ---------- blocks ---------- */
.card{border-radius:16px;padding:14px 16px;margin:0 0 12px;background:var(--soft-alt);border:1px solid var(--line-soft)}
.card h3{margin:0;font-size:14px;line-height:20px;font-weight:500}
.card p{margin:2px 0 0;font-size:13px;line-height:18px;color:var(--t2)}
.card .actions{display:flex;gap:8px;justify-content:flex-end;margin-top:12px;flex-wrap:wrap}
.card-head{display:flex;align-items:flex-start;gap:12px}
.card-head>.btn,.card-head>.seg{flex:none}
.card-head .ic{width:36px;height:36px;border-radius:12px;background:var(--soft);display:grid;place-items:center;flex:none;color:var(--t)}
.card-head .tt{flex:1;min-width:0}
.section-title{font-size:14px;line-height:20px;font-weight:500;color:var(--t3);margin:20px 0 6px}
.group-title{font-size:16px;line-height:24px;font-weight:500;color:var(--t);margin:20px 0 4px}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.chip{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 9px;border-radius:9999px;background:var(--soft);font-size:12px;line-height:16px;color:var(--t2);white-space:nowrap}
.chip.ok{color:var(--ok)}.chip.warn{color:var(--warn)}.chip.err{color:var(--danger)}
.dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.research-line{display:flex;align-items:baseline;gap:8px;margin-top:8px;font-size:13px;line-height:18px}
.research-line .s{flex:none}
.research-line .n{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* buttons (ChatGPT: pill, 36px, 14px) */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:36px;padding:0 14px;border-radius:9999px;border:1px solid var(--outline);background:transparent;font-size:14px;line-height:20px;font-weight:500;white-space:nowrap;color:var(--t);transition:background .12s}
.btn:hover{background:var(--outline-hover)}
.btn:disabled{opacity:.4;cursor:default;pointer-events:none}
.btn .i{width:18px;height:18px}
.btn.primary,.btn.accent{background:var(--primary);color:var(--on-primary);border-color:transparent}
.btn.primary:hover,.btn.accent:hover{background:var(--primary-hover)}
.btn.ghost{border-color:transparent}
.btn.ghost:hover{background:var(--ghost)}
.btn.soft{background:var(--solid2);border-color:var(--outline);font-weight:400}
.btn.danger{color:var(--danger);border-color:transparent}
.btn.danger:hover{background:var(--danger-hover)}
.btn.sm{height:32px;padding:0 12px;font-size:13px}
.btn.wide{width:100%}

/* quick actions (menu-item style) */
.qa-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 4px;margin:0 -10px}
.qa{display:flex;align-items:center;gap:10px;min-height:40px;padding:6px 10px;border:none;background:none;border-radius:12px;font-size:14px;line-height:20px;text-align:start;color:var(--t)}
.qa:hover{background:var(--ghost)}
.qa:disabled{opacity:.4;pointer-events:none}
.qa .i{color:var(--t2)}
.qa .l{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* settings-style option rows with a switch */
.opts{display:flex;flex-direction:column}
.opt{display:flex;align-items:center;gap:16px;padding:10px 0;border-bottom:1px solid var(--line-soft);cursor:pointer}
.opt:last-child{border-bottom:none}
.opt .tx{flex:1;min-width:0}
.opt .lb{font-size:14px;line-height:20px;font-weight:500}
.opt .ds{font-size:13px;line-height:18px;color:var(--t2);margin-top:1px}
.switch{position:relative;flex:none;width:32px;height:20px;border-radius:9999px;background:var(--switch-off);transition:background .15s;cursor:pointer;border:none;padding:0;appearance:none;-webkit-appearance:none;margin:0}
.switch::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px #00000040;transition:transform .15s}
.switch:checked{background:var(--accent)}
.switch:checked::after{transform:translateX(12px)}
.switch:focus-visible{outline:2px solid var(--ring);outline-offset:2px}

/* checkbox (ChatGPT checkbox tokens) */
.cb{appearance:none;-webkit-appearance:none;flex:none;width:16px;height:16px;margin:2px 0 0;border-radius:5px;border:1px solid var(--line-input);background:transparent;position:relative;cursor:pointer}
.cb:checked{background:var(--cb-bg);border-color:var(--cb-bg)}
.cb:checked::after{content:"";position:absolute;left:4.5px;top:1.5px;width:4px;height:8px;border:solid var(--cb-mark);border-width:0 1.8px 1.8px 0;transform:rotate(45deg)}
.cb:focus-visible{outline:2px solid var(--ring);outline-offset:1px}
label.inline{display:inline-flex;align-items:center;gap:8px;font-size:14px;cursor:pointer;color:var(--t2)}
label.inline .cb{margin:0}

/* inputs (ChatGPT: pill inputs, pill selects on secondary surface) */
.field{display:flex;flex-direction:column;gap:6px;margin:10px 0}
.field>span{font-size:13px;line-height:18px;color:var(--t2)}
.inp,input[type=text],input[type=search],input[type=number],input[type=date]{height:36px;border:1px solid var(--line-input);border-radius:9999px;background:transparent;padding:0 14px;font-size:14px;min-width:0;color:var(--t);color-scheme:inherit}
input::placeholder{color:var(--t3)}
input[type=search]{width:100%}
input[type=number]{width:110px}
.root.dark input[type=date]{color-scheme:dark}
.sel{position:relative;display:inline-flex;align-items:center;min-width:0}
.sel select{appearance:none;-webkit-appearance:none;height:36px;border:1px solid var(--outline);border-radius:9999px;background:var(--solid2);padding:0 32px 0 12px;font-size:14px;color:var(--t);cursor:pointer;max-width:100%;min-width:0}
.sel select option{background:var(--elev);color:var(--t)}
.sel .i{position:absolute;right:9px;width:16px;height:16px;pointer-events:none;color:var(--t2)}
.filters{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px}
.filters>.sel{grid-column:1/-1}
.filters>.sel select{width:100%}
.filters .dl{display:flex;align-items:center;gap:8px;min-width:0}
.filters .dl span{font-size:13px;color:var(--t3);flex:none}
.filters .dl input{flex:1;min-width:0;width:100%;padding:0 10px 0 12px}
.seg{display:inline-flex;border-radius:9999px;padding:2px;background:var(--seg-track);gap:2px}
.seg button{border:none;background:none;height:30px;padding:0 12px;border-radius:9999px;font-size:13px;color:var(--t2)}
.seg button.on{background:var(--seg-sel);color:var(--t);box-shadow:0 1px 2px #0000001f}
.presets{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.preset{border:1px solid var(--line-soft);border-radius:16px;padding:10px 12px;text-align:start;background:transparent;color:var(--t)}
.preset:hover{background:var(--ghost)}
.preset.on{border-color:var(--t);box-shadow:inset 0 0 0 .5px var(--t)}
.preset b{display:block;font-size:14px;line-height:20px;font-weight:500}
.preset span{display:block;font-size:12px;line-height:16px;color:var(--t2);margin-top:2px}

/* lists (sidebar-item style) */
.listwrap{max-height:48vh;overflow:auto;border-radius:16px;border:1px solid var(--line-soft);padding:4px;scrollbar-width:thin;scrollbar-color:var(--soft) transparent;overscroll-behavior:contain}
.list{display:flex;flex-direction:column}
.li{display:flex;gap:10px;align-items:flex-start;padding:7px 10px;border-radius:10px;font-size:14px;line-height:20px;cursor:pointer}
.li:hover{background:var(--ghost)}
.li .main{flex:1;min-width:0}
.li .t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.li .m{font-size:12px;line-height:16px;color:var(--t3);display:flex;gap:8px;flex-wrap:wrap;margin-top:1px}
.li .snip{font-size:13px;line-height:18px;color:var(--t2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin-top:1px}
.li.role-user .t{font-weight:500}
.li.note{cursor:default;color:var(--t3);font-size:13px}
.li.note:hover{background:none}

/* progress */
.prog{height:4px;border-radius:9999px;background:var(--soft);overflow:hidden;margin:10px 0 8px}
.prog i{display:block;height:100%;background:var(--t);width:0;border-radius:9999px;transition:width .3s}
.prog.indet i{width:30%;animation:indet 1.3s infinite ease-in-out}
@keyframes indet{0%{transform:translateX(-110%)}100%{transform:translateX(340%)}}
.status-line{font-size:13px;line-height:18px;color:var(--t2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.status-line+.status-line{color:var(--t3)}
.foot-head{display:flex;align-items:center;gap:8px}
.foot-head b{flex:1;font-weight:500;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.banner{display:flex;gap:10px;align-items:flex-start;border-radius:16px;padding:12px 14px;font-size:13px;line-height:18px;margin:0 0 12px;background:var(--soft-alt);border:1px solid var(--line-soft);color:var(--t)}
.banner>.i{width:18px;height:18px;margin-top:0;flex:none}
.banner.warn>.i{color:var(--warn)}.banner.err>.i{color:var(--danger)}.banner.ok>.i{color:var(--ok)}.banner.info>.i{color:var(--t2)}
.banner .bt{flex:1;min-width:0}
.banner b{font-weight:500}
.foot .banner{margin:10px 0 0}
.results{max-height:160px;overflow:auto;font-size:12px;line-height:16px;margin-top:10px;color:var(--t2);scrollbar-width:thin}
.results div{display:flex;gap:6px;padding:2px 0}
.results .s{flex:none}
.hint{font-size:12px;line-height:16px;color:var(--t3);margin-top:16px;display:flex;flex-wrap:wrap;gap:6px;align-items:center}

/* toast (ChatGPT popover surface) */
.toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%) translateY(12px);background:var(--elev);color:var(--t);padding:10px 16px;border-radius:16px;font-size:14px;line-height:20px;z-index:2147483646;opacity:0;transition:opacity .18s,transform .18s;pointer-events:none;box-shadow:var(--pop-shadow);max-width:min(560px,calc(100vw - 32px))}
.toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
`;
