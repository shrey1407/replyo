/**
 * The kit's stylesheet. Every rule starts at `.replyo-root`, every class is `replyo-…`, and
 * values come from `--replyo-*` variables: the host app's CSS can't reach in through element
 * selectors (`* {}`, `button {}`, a reset or Tailwind's preflight lose to our class selectors),
 * and nothing here reaches out (EC-R08). No global styles.
 */
export const KIT_CSS_ID: string = 'replyo-kit-v1';

export const KIT_CSS: string = `
.replyo-root,.replyo-root *,.replyo-root *::before,.replyo-root *::after{box-sizing:border-box;margin:0;padding:0;border:0 solid transparent;font:inherit;color:inherit;background:none;line-height:inherit;letter-spacing:normal;text-transform:none;text-align:inherit;text-decoration:none;list-style:none;min-width:0}
.replyo-root{font-family:var(--replyo-font);font-size:15px;line-height:1.45;color:var(--replyo-text);-webkit-font-smoothing:antialiased;text-align:left}
.replyo-root a{color:inherit;text-decoration:underline;text-underline-offset:2px;cursor:pointer}
.replyo-root :focus-visible{outline:2px solid var(--replyo-accent);outline-offset:2px}
.replyo-sr-only{position:absolute!important;width:1px!important;height:1px!important;padding:0!important;margin:-1px!important;overflow:hidden!important;clip:rect(0,0,0,0)!important;white-space:nowrap!important;border:0!important}
.replyo-root.replyo-panel-root{height:100%;width:100%}
.replyo-root .replyo-panel{display:flex;flex-direction:column;height:100%;width:100%;background:var(--replyo-background);color:var(--replyo-text);overflow:hidden}
.replyo-root .replyo-header{display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid var(--replyo-border)}
.replyo-root .replyo-avatar{flex:none;width:32px;height:32px;border-radius:999px;background:var(--replyo-accent);color:var(--replyo-accent-foreground);display:grid;place-items:center;font-weight:600;font-size:14px}
.replyo-root .replyo-title{font-weight:600;font-size:15px;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.replyo-root .replyo-close{width:32px;height:32px;border-radius:999px;display:grid;place-items:center;cursor:pointer;color:var(--replyo-muted)}
.replyo-root .replyo-close:hover{background:var(--replyo-surface)}
.replyo-root .replyo-log{flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:10px;overscroll-behavior:contain}
.replyo-root .replyo-older{align-self:center;font-size:13px;color:var(--replyo-muted);padding:4px 10px;border-radius:999px;cursor:pointer}
.replyo-root .replyo-older:hover{background:var(--replyo-surface)}
.replyo-root .replyo-row{display:flex;flex-direction:column;max-width:85%;align-self:flex-start;gap:4px}
.replyo-root .replyo-row[data-author="visitor"]{align-self:flex-end;align-items:flex-end}
.replyo-root .replyo-bubble{padding:9px 13px;border-radius:var(--replyo-radius);background:var(--replyo-surface);white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.replyo-root .replyo-row[data-author="visitor"] .replyo-bubble{background:var(--replyo-accent);color:var(--replyo-accent-foreground)}
.replyo-root .replyo-row[data-status="pending"] .replyo-bubble,.replyo-root .replyo-row[data-status="sending"] .replyo-bubble{opacity:.7}
.replyo-root .replyo-row[data-status="failed"] .replyo-bubble{outline:1px solid var(--replyo-danger)}
.replyo-root .replyo-label{font-size:12px;color:var(--replyo-muted)}
.replyo-root .replyo-meta{font-size:12px;color:var(--replyo-muted);display:flex;gap:6px;align-items:center}
.replyo-root .replyo-meta[data-failed]{color:var(--replyo-danger)}
.replyo-root .replyo-link-button{text-decoration:underline;cursor:pointer;color:inherit}
.replyo-root .replyo-sources{font-size:12px;color:var(--replyo-muted);display:flex;flex-wrap:wrap;gap:4px 8px}
.replyo-root .replyo-sources li::after{content:""}
.replyo-root .replyo-rate{display:flex;gap:4px}
.replyo-root .replyo-rate button{border:1px solid transparent;background:none;border-radius:999px;padding:2px 6px;cursor:pointer;font-size:13px;line-height:1;opacity:.55}
.replyo-root .replyo-rate button:hover,.replyo-root .replyo-rate button:focus-visible{opacity:1}
.replyo-root .replyo-rate button[aria-pressed="true"]{opacity:1;border-color:var(--replyo-muted)}
.replyo-root .replyo-typing{align-self:flex-start;display:flex;gap:4px;padding:12px 14px;border-radius:var(--replyo-radius);background:var(--replyo-surface)}
.replyo-root .replyo-dot{width:6px;height:6px;border-radius:999px;background:var(--replyo-muted);animation:replyo-blink 1.2s infinite ease-in-out}
.replyo-root .replyo-dot:nth-child(2){animation-delay:.15s}
.replyo-root .replyo-dot:nth-child(3){animation-delay:.3s}
@keyframes replyo-blink{0%,80%,100%{opacity:.3}40%{opacity:1}}
.replyo-root .replyo-banner{font-size:13px;padding:8px 16px;background:var(--replyo-surface);color:var(--replyo-muted)}
.replyo-root .replyo-banner[role="alert"]{color:var(--replyo-danger)}
.replyo-root .replyo-notice{font-size:12px;color:var(--replyo-muted);padding:8px 16px 0}
.replyo-root .replyo-check{padding:12px 16px;display:flex;flex-direction:column;gap:8px;font-size:13px}
.replyo-root .replyo-composer{display:flex;align-items:flex-end;gap:8px;padding:12px;border-top:1px solid var(--replyo-border)}
.replyo-root .replyo-input{flex:1;resize:none;max-height:140px;min-height:42px;padding:10px 12px;border:1px solid var(--replyo-border);border-radius:var(--replyo-radius);background:var(--replyo-background);font-size:16px;line-height:1.35}
.replyo-root .replyo-input::placeholder{color:var(--replyo-muted);opacity:1}
.replyo-root .replyo-send{flex:none;height:42px;padding:0 16px;border-radius:var(--replyo-radius);background:var(--replyo-accent);color:var(--replyo-accent-foreground);font-weight:600;cursor:pointer}
.replyo-root .replyo-send:disabled{opacity:.5;cursor:default}
.replyo-root.replyo-bubble-root{position:fixed;z-index:2147483000;bottom:20px;right:20px}
.replyo-root.replyo-bubble-root[data-position="bottom-left"]{right:auto;left:20px}
.replyo-root .replyo-launcher{width:56px;height:56px;border-radius:999px;background:var(--replyo-accent);color:var(--replyo-accent-foreground);box-shadow:var(--replyo-shadow);display:grid;place-items:center;cursor:pointer;position:relative;transition:transform .15s ease}
.replyo-root .replyo-launcher:hover{transform:scale(1.05)}
.replyo-root .replyo-badge{position:absolute;top:-2px;right:-2px;min-width:20px;height:20px;padding:0 5px;border-radius:999px;background:var(--replyo-danger);color:#fff;font-size:12px;font-weight:600;display:grid;place-items:center}
.replyo-root .replyo-window{position:absolute;bottom:72px;right:0;width:380px;height:min(620px,calc(100vh - 120px));border-radius:calc(var(--replyo-radius) + 4px);box-shadow:var(--replyo-shadow);overflow:hidden;border:1px solid var(--replyo-border);animation:replyo-rise .18s ease-out}
.replyo-root.replyo-bubble-root[data-position="bottom-left"] .replyo-window{right:auto;left:0}
@keyframes replyo-rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@media (max-width:480px){.replyo-root .replyo-window{position:fixed;inset:0;width:auto;height:auto;border-radius:0;border:0}}
@media (prefers-reduced-motion:reduce){.replyo-root *,.replyo-root *::before,.replyo-root *::after{animation:none!important;transition:none!important}}
`;
