/**
 * The kit's stylesheet. Every rule starts at `.replyo-root`, every class is `replyo-…`, and
 * values come from `--replyo-*` variables: the host app's CSS can't reach in through element
 * selectors (`* {}`, `button {}`, a reset or Tailwind's preflight lose to our class selectors),
 * and nothing here reaches out (EC-R08). No global styles. Where a newer CSS feature is used
 * (color-mix), a plainer value comes first for older browsers.
 */
export const KIT_CSS_ID: string = 'replyo-kit-v1';

export const KIT_CSS: string = `
.replyo-root,.replyo-root *,.replyo-root *::before,.replyo-root *::after{box-sizing:border-box;margin:0;padding:0;border:0 solid transparent;font:inherit;color:inherit;background:none;line-height:inherit;letter-spacing:normal;text-transform:none;text-align:inherit;text-decoration:none;list-style:none;min-width:0}
.replyo-root{font-family:var(--replyo-font);font-size:15px;line-height:1.45;color:var(--replyo-text);-webkit-font-smoothing:antialiased;text-align:left}
.replyo-root a{color:inherit;text-decoration:underline;text-underline-offset:2px;cursor:pointer}
.replyo-root :focus-visible{outline:2px solid var(--replyo-accent);outline-offset:2px}
.replyo-root svg{display:block;flex:none}
.replyo-sr-only{position:absolute!important;width:1px!important;height:1px!important;padding:0!important;margin:-1px!important;overflow:hidden!important;clip:rect(0,0,0,0)!important;white-space:nowrap!important;border:0!important}
.replyo-root.replyo-panel-root{height:100%;width:100%}
.replyo-root .replyo-panel{display:flex;flex-direction:column;height:100%;width:100%;background:var(--replyo-background);color:var(--replyo-text);overflow:hidden}
.replyo-root .replyo-header{display:flex;align-items:center;gap:12px;min-height:62px;padding:11px 12px 11px 16px;border-bottom:1px solid var(--replyo-border)}
.replyo-root .replyo-avatar{position:relative;flex:none;width:38px;height:38px;border-radius:999px;background:var(--replyo-accent);color:var(--replyo-accent-foreground);display:grid;place-items:center;font-weight:650;font-size:16px}
.replyo-root .replyo-avatar::after{content:"";position:absolute;right:-1px;bottom:-1px;width:12px;height:12px;border-radius:999px;border:2px solid var(--replyo-background);background:var(--replyo-muted)}
.replyo-root .replyo-avatar[data-online]::after{background:#22a35a}
.replyo-root .replyo-title{flex:1;font-weight:600;font-size:15.5px;letter-spacing:-.01em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.replyo-root .replyo-close{flex:none;width:34px;height:34px;border-radius:999px;display:grid;place-items:center;cursor:pointer;color:var(--replyo-muted);transition:background-color .15s,color .15s}
.replyo-root .replyo-close:hover{background:var(--replyo-surface);color:var(--replyo-text)}
.replyo-root .replyo-banner{display:flex;align-items:center;gap:8px;padding:8px 16px;font-size:13px;background:var(--replyo-surface);color:var(--replyo-muted)}
.replyo-root .replyo-banner::before{content:"";flex:none;width:7px;height:7px;border-radius:999px;background:currentColor}
.replyo-root .replyo-banner[role="alert"]{color:var(--replyo-danger)}
.replyo-root .replyo-log{flex:1;overflow-y:auto;overflow-anchor:none;overscroll-behavior:contain;padding:18px 14px 14px;display:flex;flex-direction:column;gap:12px}
.replyo-root .replyo-older{align-self:center;display:flex;flex-direction:column;align-items:center;gap:6px}
.replyo-root .replyo-older button{padding:5px 12px;border:1px solid var(--replyo-border);border-radius:999px;font-size:12.5px;color:var(--replyo-muted);cursor:pointer}
.replyo-root .replyo-older button:hover{background:var(--replyo-surface);color:var(--replyo-text)}
.replyo-root .replyo-older button:disabled{opacity:.6;cursor:default}
.replyo-root .replyo-row{display:flex;flex-direction:column;align-items:flex-start;gap:5px;max-width:85%;align-self:flex-start}
.replyo-root .replyo-row[data-author="visitor"]{align-self:flex-end;align-items:flex-end}
.replyo-root .replyo-row[data-author="bot"]+.replyo-row[data-author="bot"],.replyo-root .replyo-row[data-author="agent"]+.replyo-row[data-author="agent"],.replyo-root .replyo-row[data-author="visitor"]+.replyo-row[data-author="visitor"]{margin-top:-7px}
.replyo-root .replyo-bubble{padding:9px 14px;border-radius:calc(var(--replyo-radius) * 1.4);border-bottom-left-radius:calc(var(--replyo-radius) / 3);background:var(--replyo-surface);white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.replyo-root .replyo-row[data-author="visitor"] .replyo-bubble{border-radius:calc(var(--replyo-radius) * 1.4);border-bottom-right-radius:calc(var(--replyo-radius) / 3);background:var(--replyo-accent);color:var(--replyo-accent-foreground)}
.replyo-root .replyo-row[data-author="agent"] .replyo-bubble{background:var(--replyo-background);box-shadow:inset 0 0 0 1px var(--replyo-border)}
.replyo-root .replyo-row[data-status="pending"] .replyo-bubble{background:var(--replyo-background);color:var(--replyo-text);outline:1.5px dashed var(--replyo-accent);outline-offset:-1.5px}
.replyo-root .replyo-row[data-status="failed"] .replyo-bubble{outline:1.5px solid var(--replyo-danger);outline-offset:1px}
.replyo-root .replyo-label{padding:0 4px;font-size:12px;font-weight:600;color:var(--replyo-muted)}
.replyo-root .replyo-meta{display:flex;align-items:center;gap:6px;padding:0 4px;font-size:12px;color:var(--replyo-muted)}
.replyo-root .replyo-meta[data-failed]{color:var(--replyo-danger)}
.replyo-root .replyo-link-button{font-weight:600;text-decoration:underline;text-underline-offset:2px;cursor:pointer}
.replyo-root .replyo-sources{display:flex;flex-wrap:wrap;align-items:center;gap:6px;max-width:100%;padding:0 2px;font-size:12px;color:var(--replyo-muted)}
.replyo-root .replyo-sources li{max-width:100%}
.replyo-root .replyo-sources li+li{padding:2px 9px;border:1px solid var(--replyo-border);border-radius:999px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.replyo-root .replyo-sources a{text-decoration:none}
.replyo-root .replyo-sources a:hover{text-decoration:underline}
.replyo-root .replyo-rate{display:flex;gap:2px}
.replyo-root .replyo-rate button{display:grid;place-items:center;width:28px;height:26px;border-radius:8px;color:var(--replyo-muted);cursor:pointer;transition:background-color .15s,color .15s}
.replyo-root .replyo-rate button:hover,.replyo-root .replyo-rate button[aria-pressed="true"]{background:var(--replyo-surface);color:var(--replyo-text)}
.replyo-root .replyo-rate button[aria-pressed="true"] svg{fill:currentColor;fill-opacity:.25}
.replyo-root .replyo-typing{align-self:flex-start;display:flex;align-items:center;gap:4px;height:38px;padding:0 15px;border-radius:calc(var(--replyo-radius) * 1.4);border-bottom-left-radius:calc(var(--replyo-radius) / 3);background:var(--replyo-surface)}
.replyo-root .replyo-dot{width:7px;height:7px;border-radius:999px;background:var(--replyo-muted);animation:replyo-bounce 1.2s infinite ease-in-out}
.replyo-root .replyo-dot+.replyo-dot{animation-delay:.15s}
.replyo-root .replyo-dot+.replyo-dot+.replyo-dot{animation-delay:.3s}
@keyframes replyo-bounce{0%,60%,100%{opacity:.4;transform:none}30%{opacity:1;transform:translateY(-3px)}}
.replyo-root .replyo-notice{padding:10px 20px 0;font-size:12px;line-height:1.5;text-align:center;color:var(--replyo-muted)}
.replyo-root .replyo-notice a{font-weight:600;white-space:nowrap}
.replyo-root .replyo-check{display:flex;flex-direction:column;gap:10px;margin:0 12px 12px;padding:12px 14px;border-radius:var(--replyo-radius);background:var(--replyo-surface);font-size:13px}
.replyo-root .replyo-composer{display:flex;align-items:flex-end;gap:8px;padding:10px 12px 12px;border-top:1px solid var(--replyo-border)}
.replyo-root .replyo-input{flex:1;display:block;-webkit-appearance:none;appearance:none;resize:none;min-height:44px;max-height:140px;padding:10px 16px;border:1px solid var(--replyo-muted);border-color:color-mix(in srgb,var(--replyo-text) 48%,var(--replyo-background));border-radius:calc(var(--replyo-radius) * 1.85);background:var(--replyo-background);font-size:16px;line-height:1.35;transition:border-color .15s,box-shadow .15s}
.replyo-root .replyo-input::placeholder{color:var(--replyo-muted);opacity:1}
.replyo-root .replyo-input:focus{outline:none;border-color:var(--replyo-accent);box-shadow:0 0 0 3px var(--replyo-surface);box-shadow:0 0 0 3px color-mix(in srgb,var(--replyo-accent) 22%,transparent)}
.replyo-root .replyo-input:disabled{opacity:.6;cursor:not-allowed}
.replyo-root .replyo-send{flex:none;width:44px;height:44px;border-radius:calc(var(--replyo-radius) * 1.85);display:grid;place-items:center;background:var(--replyo-accent);color:var(--replyo-accent-foreground);cursor:pointer;transition:opacity .15s,transform .15s}
.replyo-root .replyo-send:hover:not(:disabled){opacity:.88}
.replyo-root .replyo-send:active:not(:disabled){transform:scale(.94)}
.replyo-root .replyo-send:disabled{opacity:.4;cursor:default}
.replyo-root.replyo-bubble-root{position:fixed;z-index:2147483000;bottom:20px;right:20px}
.replyo-root.replyo-bubble-root[data-position="bottom-left"]{right:auto;left:20px}
.replyo-root .replyo-launcher{width:56px;height:56px;border-radius:999px;background:var(--replyo-accent);color:var(--replyo-accent-foreground);box-shadow:var(--replyo-shadow);display:grid;place-items:center;cursor:pointer;position:relative;transition:transform .15s ease}
.replyo-root .replyo-launcher:hover{transform:scale(1.05)}
.replyo-root .replyo-launcher:active{transform:scale(.96)}
.replyo-root .replyo-badge{position:absolute;top:-3px;right:-3px;min-width:20px;height:20px;padding:0 5px;border-radius:999px;background:#d42020;color:#fff;font-size:12px;font-weight:600;display:grid;place-items:center;box-shadow:0 0 0 2px var(--replyo-background)}
.replyo-root .replyo-window{position:absolute;bottom:72px;right:0;width:380px;height:min(640px,calc(100vh - 120px));border-radius:calc(var(--replyo-radius) + 6px);box-shadow:var(--replyo-shadow);overflow:hidden;border:1px solid var(--replyo-border);transform-origin:bottom right;animation:replyo-rise .2s ease-out}
.replyo-root.replyo-bubble-root[data-position="bottom-left"] .replyo-window{right:auto;left:0;transform-origin:bottom left}
@keyframes replyo-rise{from{opacity:0;transform:translateY(8px) scale(.98)}to{opacity:1;transform:none}}
@media (max-width:480px){.replyo-root .replyo-window{position:fixed;inset:0;width:auto;height:auto;border-radius:0;border:0}.replyo-root.replyo-bubble-root[data-open] .replyo-launcher{display:none}}
@media (prefers-reduced-motion:reduce){.replyo-root *,.replyo-root *::before,.replyo-root *::after{animation:none!important;transition:none!important}}
`;
