/**
 * Styles for the public booking pages. Every selector is scoped under `.bwb`, so nothing leaks into the CRM.
 * Palette and type follow the welcome page (warm neutrals, serif headings). Text colours meet WCAG AA.
 */
export const bookingStyles = `
.bwb {
  --ink: #2b1d1a; --ink-soft: #5c4a45; --muted: #7a6660; --cream: #fbf7f3; --blush: #f3e3da; --sand: #e9d6c8;
  --accent: #8a4b3c; --accent-deep: #6e3a2e; --gold: #c39a6b; --card: #fff; --line: #eadcd2; --ok: #2f6b45; --err: #a1302a;
  --serif: 'Iowan Old Style', 'Palatino Linotype', Palatino, 'Book Antiqua', Georgia, serif;
  --sans: system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
  min-height: 100vh; color: var(--ink); font-family: var(--sans); line-height: 1.5; -webkit-font-smoothing: antialiased;
  background: radial-gradient(1100px 520px at 90% -10%, var(--blush) 0%, transparent 60%), radial-gradient(800px 480px at -10% 110%, var(--sand) 0%, transparent 55%), var(--cream);
}
.bwb *, .bwb *::before, .bwb *::after { box-sizing: border-box; }
.bwb :focus-visible { outline: 3px solid var(--gold); outline-offset: 2px; border-radius: 8px; }
.bwb button { font: inherit; }
.bwb-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

.bwb-header { max-width: 1180px; margin: 0 auto; padding: 22px 20px 6px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.bwb-brand { font-family: var(--serif); font-size: 1.4rem; font-weight: 600; color: var(--ink); text-decoration: none; }
.bwb-brand small { display: block; font-family: var(--sans); font-size: .78rem; font-weight: 500; color: var(--muted); letter-spacing: .06em; text-transform: uppercase; }
.bwb-zone { font-size: .85rem; color: var(--ink-soft); text-align: right; }

.bwb-steps { max-width: 1180px; margin: 10px auto 0; padding: 0 20px; display: flex; gap: 6px; list-style: none; overflow-x: auto; }
.bwb-steps li { flex: 1 0 auto; min-width: 92px; font-size: .8rem; color: var(--muted); border-top: 3px solid var(--line); padding-top: 6px; }
.bwb-steps li[data-state="done"] { color: var(--ink-soft); border-color: var(--gold); }
.bwb-steps li[data-state="current"] { color: var(--accent-deep); border-color: var(--accent); font-weight: 600; }

.bwb-layout { max-width: 1180px; margin: 0 auto; padding: 18px 20px 120px; display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 24px; align-items: start; }
.bwb-main { min-width: 0; }
.bwb-card { background: var(--card); border: 1px solid var(--line); border-radius: 18px; padding: 22px; box-shadow: 0 10px 30px -22px rgba(43,29,26,.35); }
.bwb-card + .bwb-card { margin-top: 16px; }
.bwb h1 { font-family: var(--serif); font-size: clamp(1.5rem, 3.4vw, 2rem); font-weight: 600; margin: 0 0 4px; }
.bwb h2 { font-family: var(--serif); font-size: 1.25rem; font-weight: 600; margin: 0 0 10px; }
.bwb h3 { font-size: 1rem; margin: 18px 0 8px; }
.bwb p.bwb-lead { color: var(--ink-soft); margin: 0 0 16px; }
.bwb-help { font-size: .85rem; color: var(--muted); }

.bwb-toolbar { display: flex; flex-wrap: wrap; gap: 10px; margin: 6px 0 14px; }
.bwb-search { flex: 1 1 220px; }
.bwb input[type="text"], .bwb input[type="email"], .bwb input[type="tel"], .bwb input[type="date"], .bwb input[type="search"], .bwb select, .bwb textarea {
  width: 100%; padding: 11px 12px; border: 1px solid #d9c6b9; border-radius: 10px; background: #fff; color: var(--ink); font: inherit; min-height: 44px;
}
.bwb textarea { min-height: 84px; resize: vertical; }
.bwb input[aria-invalid="true"], .bwb select[aria-invalid="true"] { border-color: var(--err); }
.bwb-tabs { display: flex; gap: 8px; overflow-x: auto; padding-bottom: 4px; margin-bottom: 12px; }
.bwb-tab { flex: 0 0 auto; border: 1px solid var(--line); background: #fff; color: var(--ink-soft); border-radius: 999px; padding: 8px 14px; cursor: pointer; min-height: 40px; }
.bwb-tab[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: #fff; }

.bwb-services { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; }
.bwb-service { position: relative; display: flex; flex-direction: column; gap: 6px; text-align: left; border: 1px solid var(--line); background: #fff; border-radius: 14px; padding: 14px; cursor: pointer; min-height: 120px; color: var(--ink); }
.bwb-service:hover { border-color: var(--gold); }
.bwb-service[aria-pressed="true"] { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); background: #fffaf7; }
.bwb-service[disabled] { cursor: default; opacity: .9; background: #faf6f3; }
.bwb-service-name { font-weight: 600; padding-right: 26px; }
.bwb-service-desc { font-size: .85rem; color: var(--ink-soft); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.bwb-service-meta { margin-top: auto; display: flex; justify-content: space-between; gap: 8px; font-size: .9rem; }
.bwb-price { font-weight: 600; color: var(--accent-deep); }
.bwb-check { position: absolute; top: 12px; right: 12px; width: 22px; height: 22px; border-radius: 50%; border: 2px solid #d9c6b9; display: grid; place-items: center; font-size: 13px; color: #fff; }
.bwb-service[aria-pressed="true"] .bwb-check { background: var(--accent); border-color: var(--accent); }
.bwb-badge { display: inline-block; font-size: .72rem; font-weight: 600; letter-spacing: .02em; padding: 2px 8px; border-radius: 999px; background: var(--blush); color: var(--accent-deep); }
.bwb-badge.call { background: #efe9e4; color: var(--ink-soft); }

.bwb-techs { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; }
.bwb-tech { display: flex; align-items: center; gap: 12px; border: 1px solid var(--line); background: #fff; border-radius: 14px; padding: 14px; cursor: pointer; min-height: 72px; text-align: left; color: var(--ink); }
.bwb-tech[aria-pressed="true"] { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); background: #fffaf7; }
.bwb-avatar { width: 44px; height: 44px; border-radius: 50%; background: var(--blush); color: var(--accent-deep); display: grid; place-items: center; font-family: var(--serif); font-weight: 600; flex: 0 0 auto; }

.bwb-dt { display: grid; grid-template-columns: minmax(260px, 340px) minmax(0, 1fr); gap: 20px; }
.bwb-cal-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.bwb-cal-head strong { font-family: var(--serif); font-size: 1.05rem; }
.bwb-icon-btn { border: 1px solid var(--line); background: #fff; border-radius: 10px; width: 40px; height: 40px; cursor: pointer; color: var(--ink); }
.bwb-icon-btn[disabled] { opacity: .4; cursor: default; }
.bwb-cal { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 4px; }
.bwb-cal .dow { font-size: .72rem; text-align: center; color: var(--muted); padding: 4px 0; }
.bwb-day { aspect-ratio: 1; min-height: 34px; min-width: 0; padding: 0; border: 1px solid transparent; border-radius: 10px; background: #fff; cursor: pointer; color: var(--ink); font-weight: 600; }
.bwb-day[disabled] { background: transparent; color: #c1b2aa; cursor: default; font-weight: 400; text-decoration: line-through; text-decoration-color: rgba(0,0,0,.12); }
.bwb-day[aria-pressed="true"] { background: var(--accent); color: #fff; }
.bwb-day.blank { visibility: hidden; }
.bwb-slots h3 { margin-top: 4px; }
.bwb-slot-group { display: grid; grid-template-columns: repeat(auto-fill, minmax(96px, 1fr)); gap: 8px; margin-bottom: 14px; }
.bwb-slot { border: 1px solid var(--line); background: #fff; border-radius: 10px; padding: 10px 6px; cursor: pointer; min-height: 44px; color: var(--ink); }
.bwb-slot[aria-pressed="true"] { background: var(--accent); color: #fff; border-color: var(--accent); }

.bwb-grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.bwb-field { display: flex; flex-direction: column; gap: 5px; }
.bwb-field label, .bwb-legend { font-weight: 600; font-size: .92rem; }
.bwb-req { color: var(--err); }
.bwb-opt { font-weight: 400; color: var(--muted); font-size: .82rem; }
.bwb-error { color: var(--err); font-size: .85rem; }
.bwb fieldset { border: 0; padding: 0; margin: 0; }
.bwb-payopt { border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px; align-items: flex-start; cursor: pointer; }
.bwb-payopt[data-checked="true"] { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.bwb-payopt input { margin-top: 3px; }
.bwb-checks { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 8px; }
.bwb-checkline { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; background: #fff; cursor: pointer; min-height: 44px; }
.bwb-checkline input { width: 18px; height: 18px; margin-top: 2px; accent-color: var(--accent); flex: 0 0 auto; }
.bwb-section { border-top: 1px solid var(--line); margin-top: 20px; padding-top: 16px; }
.bwb-verify { background: #fffaf7; border: 1px dashed var(--gold); border-radius: 14px; padding: 14px; margin-bottom: 16px; }
.bwb-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; }
.bwb-row > .bwb-field { flex: 1 1 200px; }

.bwb-btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; border-radius: 12px; padding: 12px 20px; min-height: 46px; border: 1px solid var(--accent); background: var(--accent); color: #fff; font-weight: 600; cursor: pointer; text-decoration: none; }
.bwb-btn:hover { background: var(--accent-deep); }
.bwb-btn[disabled] { opacity: .55; cursor: default; }
.bwb-btn.ghost { background: #fff; color: var(--accent-deep); }
.bwb-btn.link { border: 0; background: none; color: var(--accent-deep); padding: 6px 4px; min-height: 0; text-decoration: underline; }
.bwb-nav { display: flex; justify-content: space-between; gap: 10px; margin-top: 20px; flex-wrap: wrap; }

.bwb-summary { position: sticky; top: 16px; }
.bwb-summary h2 { font-size: 1.1rem; }
.bwb-sum-list { list-style: none; margin: 0; padding: 0; }
.bwb-sum-list li { display: flex; justify-content: space-between; gap: 10px; padding: 8px 0; border-bottom: 1px solid var(--line); font-size: .92rem; }
.bwb-sum-list li span:first-child { min-width: 0; }
.bwb-remove { border: 0; background: none; color: var(--muted); cursor: pointer; padding: 0 0 0 6px; font-size: 1rem; min-width: 24px; }
.bwb-sum-row { display: flex; justify-content: space-between; gap: 10px; font-size: .92rem; margin-top: 8px; }
.bwb-sum-total { font-weight: 700; font-size: 1rem; }
.bwb-empty { color: var(--muted); font-size: .92rem; }

.bwb-alert { border-radius: 12px; padding: 12px 14px; margin: 10px 0; font-size: .92rem; }
.bwb-alert.err { background: #fbeceb; color: #7d231f; border: 1px solid #f0c9c6; }
.bwb-alert.info { background: #f6efe9; color: var(--ink-soft); border: 1px solid var(--line); }
.bwb-alert.ok { background: #ecf5ef; color: #234f34; border: 1px solid #cfe5d6; }
.bwb-skel { height: 14px; border-radius: 7px; background: linear-gradient(90deg, #f2e9e3, #faf5f1, #f2e9e3); background-size: 200% 100%; animation: bwb-sh 1.2s infinite; margin: 8px 0; }
@keyframes bwb-sh { to { background-position: -200% 0; } }
.bwb-spinner { width: 18px; height: 18px; border: 2px solid rgba(255,255,255,.5); border-top-color: #fff; border-radius: 50%; animation: bwb-spin .8s linear infinite; }
@keyframes bwb-spin { to { transform: rotate(360deg); } }
.bwb-dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 0; }
.bwb-dl dt { color: var(--muted); }
.bwb-dl dd { margin: 0; font-weight: 500; }
.bwb-ref { font-family: var(--serif); font-size: 1.6rem; letter-spacing: .06em; color: var(--accent-deep); }

.bwb-mobilebar { display: none; }

@media (max-width: 900px) {
  .bwb-layout { grid-template-columns: 1fr; padding-bottom: 110px; }
  .bwb-summary { position: static; }
  .bwb-aside { display: none; }
  .bwb-dt { grid-template-columns: minmax(0, 1fr); }
  .bwb-dt > * { min-width: 0; }
  .bwb-mobilebar { display: flex; position: fixed; left: 0; right: 0; bottom: 0; z-index: 20; gap: 10px; align-items: center; justify-content: space-between; padding: 12px 16px calc(12px + env(safe-area-inset-bottom)); background: #fff; border-top: 1px solid var(--line); box-shadow: 0 -8px 24px -18px rgba(0,0,0,.4); }
  .bwb-mobilebar .bwb-btn { flex: 0 0 auto; }
  .bwb-mobilebar-info { font-size: .85rem; min-width: 0; }
  .bwb-mobilebar-info strong { display: block; font-size: .95rem; }
}
@media (max-width: 560px) {
  .bwb-grid2 { grid-template-columns: 1fr; }
  .bwb-card { padding: 16px; border-radius: 14px; }
  .bwb-header { padding-top: 16px; }
  .bwb-zone { display: none; }
  .bwb-services { grid-template-columns: 1fr; }
}
@media (max-width: 340px) {
  .bwb-layout { padding-left: 10px; padding-right: 10px; }
  .bwb-slot-group { grid-template-columns: repeat(2, 1fr); }
}
@media (prefers-reduced-motion: reduce) { .bwb-skel, .bwb-spinner { animation: none; } }
`;

export const dialogStyles = `
.bwb-backdrop { position: fixed; inset: 0; background: rgba(43,29,26,.45); display: grid; place-items: center; padding: 16px; z-index: 50; }
.bwb-dialog { background: #fff; border-radius: 18px; max-width: 520px; width: 100%; padding: 22px; max-height: calc(100vh - 32px); overflow: auto; box-shadow: 0 24px 60px -20px rgba(0,0,0,.45); }
`;
