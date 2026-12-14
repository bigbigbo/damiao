export const githubInboxUi = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GitHub Inbox</title>
<style>
  :root {
    color-scheme: light;
    --paper: #faf8f5;
    --linen: #f3f0ea;
    --panel: #fcfbf9;
    --card: #ffffff;
    --ink: #1c1917;
    --ink-2: #44403c;
    --muted: #78716c;
    --subtle: #a8a29e;
    --border: rgba(28, 25, 23, 0.085);
    --border-strong: rgba(28, 25, 23, 0.15);
    --hover: rgba(28, 25, 23, 0.045);
    --amber: #b45309;
    --amber-dot: #d97706;
    --amber-bg: #fef3c7;
    --amber-border: rgba(217, 119, 6, 0.28);
    --star: #d97706;
    --star-bg: rgba(217, 119, 6, 0.11);
    --green: #166534;
    --green-dot: #16a34a;
    --green-bg: #ecfdf3;
    --red: #991b1b;
    --red-dot: #dc2626;
    --red-bg: #fef2f2;
    --stone-bg: rgba(28, 25, 23, 0.055);
    --shadow-pill: 0 1px 2px rgba(28, 25, 23, 0.06), 0 2px 6px -2px rgba(28, 25, 23, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.9);
    --shadow-row: 0 1px 3px rgba(28, 25, 23, 0.07), 0 0 0 1px rgba(28, 25, 23, 0.085), inset 0 1px 0 rgba(255, 255, 255, 0.92);
    --shadow-card: 0 1px 2px rgba(28, 25, 23, 0.035), 0 4px 14px -6px rgba(28, 25, 23, 0.05);
    --font-sans: "Geist", "Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    --font-mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --ease: cubic-bezier(0.22, 1, 0.36, 1);
  }

  * { box-sizing: border-box; }
  [hidden] { display: none !important; }

  html, body {
    height: 100%;
    margin: 0;
    padding: 0;
    background: var(--paper);
    color: var(--ink);
    font: 13.5px/1.55 var(--font-sans);
    -webkit-font-smoothing: antialiased;
    font-feature-settings: "cv02", "cv03", "cv04", "cv11";
    overflow: hidden;
  }

  h1, h2, h3, p { margin: 0; }
  button, input, select { font: inherit; color: inherit; }
  button { cursor: pointer; }
  button:disabled { opacity: 0.45; cursor: default; }
  :focus-visible { outline: 2px solid var(--amber-dot); outline-offset: 2px; }

  ::-webkit-scrollbar { width: 6px; height: 6px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: rgba(28, 25, 23, 0.14); border-radius: 999px; }
  ::-webkit-scrollbar-thumb:hover { background: rgba(28, 25, 23, 0.25); }

  .shell {
    display: flex;
    flex-direction: column;
    height: 100dvh;
    width: 100%;
    max-width: 100vw;
    min-height: 0;
    overflow-x: hidden;
    background: var(--paper);
  }

  /* ─── Top Toolbar ────────────────────────────────────────────── */
  .topbar {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    row-gap: 8px;
    column-gap: 10px;
    padding: 9px 16px;
    border-bottom: 1px solid var(--border);
    background: rgba(250, 248, 245, 0.92);
    backdrop-filter: blur(12px);
    z-index: 10;
  }

  .tabs {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 3px;
    border-radius: 10px;
    background: var(--linen);
    border: 1px solid rgba(28, 25, 23, 0.05);
    max-width: 100%;
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .tabs::-webkit-scrollbar { display: none; }

  .tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 29px;
    padding: 0 10px;
    border: 0;
    border-radius: 7.5px;
    background: transparent;
    color: var(--muted);
    font-size: 12.5px;
    font-weight: 500;
    white-space: nowrap;
    transition: background 140ms var(--ease), color 140ms var(--ease), box-shadow 140ms var(--ease);
  }
  .tab:hover { color: var(--ink); background: rgba(255, 255, 255, 0.45); }
  .tab[aria-pressed="true"] {
    background: var(--card);
    color: var(--ink);
    font-weight: 600;
    box-shadow: var(--shadow-pill);
  }
  .tab svg { width: 13px; height: 13px; flex: none; }
  .tab[data-view="watched"][aria-pressed="true"] svg { color: var(--star); fill: rgba(217, 119, 6, 0.18); }

  .tab-count {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 17px;
    padding: 0 5px;
    border-radius: 999px;
    background: rgba(28, 25, 23, 0.07);
    color: var(--muted);
    font: 600 10.5px/1 var(--font-mono);
    font-variant-numeric: tabular-nums;
  }
  .tab[aria-pressed="true"] .tab-count {
    background: rgba(28, 25, 23, 0.08);
    color: var(--ink);
  }
  .tab-count.has-unread {
    background: var(--amber-bg);
    color: var(--amber);
  }
  .tab-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--amber-dot);
    flex: none;
  }

  .toolbar-right {
    display: flex;
    align-items: center;
    gap: 7px;
    margin-left: auto;
    min-width: 0;
  }

  .repo-select {
    height: 32px;
    max-width: 172px;
    min-width: 112px;
    padding: 0 26px 0 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--card);
    color: var(--ink-2);
    font-size: 12.5px;
    appearance: none;
    background-image: linear-gradient(45deg, transparent 50%, var(--muted) 50%), linear-gradient(135deg, var(--muted) 50%, transparent 50%);
    background-position: calc(100% - 13px) 13px, calc(100% - 9px) 13px;
    background-size: 4px 4px, 4px 4px;
    background-repeat: no-repeat;
    cursor: pointer;
    transition: border-color 140ms var(--ease);
  }
  .repo-select:hover { border-color: var(--border-strong); }

  .search-wrap {
    position: relative;
    display: flex;
    align-items: center;
    min-width: 0;
  }
  .search-wrap svg {
    position: absolute;
    left: 9px;
    width: 13.5px;
    height: 13.5px;
    color: var(--subtle);
    pointer-events: none;
  }
  .search-input {
    height: 32px;
    width: 184px;
    min-width: 0;
    padding: 0 10px 0 29px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--card);
    color: var(--ink);
    font-size: 12.5px;
    transition: border-color 140ms var(--ease), box-shadow 140ms var(--ease), width 160ms var(--ease);
  }
  .search-input::placeholder { color: var(--subtle); }
  .search-input:hover { border-color: var(--border-strong); }
  .search-input:focus {
    outline: none;
    border-color: rgba(28, 25, 23, 0.28);
    box-shadow: 0 0 0 3px rgba(28, 25, 23, 0.05);
  }

  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 32px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--card);
    color: var(--ink-2);
    font-size: 12.5px;
    font-weight: 500;
    white-space: nowrap;
    text-decoration: none;
    transition: background 140ms var(--ease), border-color 140ms var(--ease), color 140ms var(--ease);
  }
  .btn svg { width: 14px; height: 14px; flex: none; }
  .btn:hover:not(:disabled) { background: var(--linen); border-color: var(--border-strong); color: var(--ink); }

  .btn-ghost {
    border-color: transparent;
    background: transparent;
    color: var(--muted);
  }
  .btn-ghost:hover:not(:disabled) {
    background: var(--hover);
    border-color: transparent;
    color: var(--ink);
  }

  .btn-primary {
    background: var(--ink);
    border-color: var(--ink);
    color: #faf8f5;
  }
  .btn-primary:hover:not(:disabled) {
    background: #2f2b27;
    border-color: #2f2b27;
    color: #ffffff;
  }

  .btn-star.active {
    background: var(--star-bg);
    border-color: var(--amber-border);
    color: var(--amber);
  }
  .btn-star.active svg { fill: var(--star); color: var(--star); }

  .spin { animation: spin 0.85s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* ─── Notice Banner ──────────────────────────────────────────── */
  .notice-bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 16px;
    border-bottom: 1px solid var(--amber-border);
    background: #fdf6e9;
    color: var(--amber);
    font-size: 12.5px;
    line-height: 1.45;
    overflow-wrap: anywhere;
  }
  .notice-bar svg { width: 14px; height: 14px; flex: none; }

  /* ─── Master-Detail Workspace ────────────────────────────────── */
  .workspace {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(310px, 384px) minmax(0, 1fr);
    overflow: hidden;
  }

  /* Left PR Rail */
  .list-pane {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    background: var(--linen);
    border-right: 1px solid var(--border);
  }

  .rail-header {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 9px 14px;
    border-bottom: 1px solid rgba(28, 25, 23, 0.055);
    font-size: 11.5px;
    color: var(--muted);
  }
  .rail-count { font-weight: 500; color: var(--ink-2); }
  .rail-sync {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--subtle);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .closed-bar {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin: 8px 8px 0;
    padding: 7px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: rgba(255, 255, 255, 0.65);
    font-size: 11.5px;
    color: var(--muted);
  }
  .closed-bar button {
    border: 0;
    background: transparent;
    padding: 2px 6px;
    border-radius: 5px;
    color: var(--amber);
    font-size: 11.5px;
    font-weight: 600;
  }
  .closed-bar button:hover { background: var(--star-bg); }

  .pr-list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .pr-row {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 10px 11px 10px 13px;
    border-radius: 10px;
    border: 1px solid transparent;
    background: transparent;
    cursor: pointer;
    text-align: left;
    transition: background 120ms var(--ease), box-shadow 140ms var(--ease), border-color 140ms var(--ease);
  }
  .pr-row:hover {
    background: rgba(255, 255, 255, 0.58);
  }
  .pr-row.selected {
    background: var(--card);
    box-shadow: var(--shadow-row);
  }
  .pr-row.selected::before {
    content: "";
    position: absolute;
    left: 3px;
    top: 10px;
    bottom: 10px;
    width: 2.5px;
    border-radius: 999px;
    background: var(--ink);
  }
  .pr-row.unread.selected::before {
    background: var(--amber-dot);
  }

  .row-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    min-width: 0;
  }
  .row-ident {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .unread-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    flex: none;
    background: transparent;
  }
  .unread-dot.is-unread {
    background: var(--amber-dot);
    box-shadow: 0 0 0 2.5px rgba(217, 119, 6, 0.16);
  }
  .unread-dot.is-pending {
    border: 1.5px solid var(--amber-dot);
    background: transparent;
  }

  .repo-tag {
    font: 500 11.5px/1.2 var(--font-mono);
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .pr-num {
    font: 500 11.5px/1.2 var(--font-mono);
    color: var(--subtle);
    flex: none;
  }

  .row-right {
    display: flex;
    align-items: center;
    gap: 4px;
    flex: none;
  }
  .row-time {
    font: 500 11px/1 var(--font-mono);
    color: var(--subtle);
    font-variant-numeric: tabular-nums;
  }

  .star-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--subtle);
    transition: background 120ms var(--ease), color 120ms var(--ease), transform 120ms var(--ease);
  }
  .star-btn svg { width: 14px; height: 14px; }
  .star-btn:hover { background: var(--hover); color: var(--ink-2); }
  .star-btn[aria-pressed="true"] { color: var(--star); }
  .star-btn[aria-pressed="true"] svg { fill: var(--star); }
  .star-btn:active { transform: scale(0.92); }

  .row-title {
    padding-left: 13px;
    font-size: 13.5px;
    font-weight: 500;
    line-height: 1.38;
    letter-spacing: -0.015em;
    color: var(--ink);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  .pr-row.unread .row-title { font-weight: 600; }

  .row-meta {
    padding-left: 13px;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    font-size: 11.5px;
    color: var(--muted);
  }

  .ci-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    flex: none;
  }
  .ci-dot.passing { background: var(--green-dot); }
  .ci-dot.failing { background: var(--red-dot); }
  .ci-dot.pending { background: #d97706; }

  .micro-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1.5px 6px;
    border-radius: 5px;
    font-size: 11px;
    font-weight: 550;
    line-height: 1.35;
    background: var(--stone-bg);
    color: var(--ink-2);
  }
  .micro-pill.passing { background: var(--green-bg); color: var(--green); }
  .micro-pill.failing { background: var(--red-bg); color: var(--red); }
  .micro-pill.amber { background: var(--amber-bg); color: var(--amber); }
  .micro-pill.muted { color: var(--muted); }
  .micro-pill svg { width: 11px; height: 11px; flex: none; }

  .row-stat {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .row-stat svg { width: 11.5px; height: 11.5px; }
  .row-author {
    margin-left: auto;
    font-size: 11px;
    color: var(--subtle);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 110px;
  }

  .list-empty {
    margin: auto;
    padding: 36px 24px;
    text-align: center;
    max-width: 280px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
  }
  .list-empty-icon {
    width: 40px;
    height: 40px;
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.72);
    border: 1px solid var(--border);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
  }
  .list-empty-icon svg { width: 18px; height: 18px; }
  .list-empty h3 { font-size: 14px; font-weight: 600; color: var(--ink); }
  .list-empty p { font-size: 12.5px; color: var(--muted); line-height: 1.5; }

  /* ─── Right Detail Pane ──────────────────────────────────────── */
  .detail-pane {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    background: var(--paper);
    overflow-y: auto;
  }

  .mobile-back-bar {
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 9px 14px;
    border-bottom: 1px solid var(--border);
    background: rgba(250, 248, 245, 0.96);
    position: sticky;
    top: 0;
    z-index: 6;
  }
  .mobile-back-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    border: 0;
    background: transparent;
    padding: 4px 6px 4px 2px;
    border-radius: 7px;
    color: var(--ink);
    font-size: 13px;
    font-weight: 550;
  }
  .mobile-back-btn:hover { background: var(--hover); }
  .mobile-back-btn svg { width: 16px; height: 16px; }

  .detail-header {
    position: sticky;
    top: 0;
    z-index: 4;
    padding: 20px 28px 16px;
    border-bottom: 1px solid var(--border);
    background: rgba(250, 248, 245, 0.92);
    backdrop-filter: blur(12px);
  }

  .detail-eyebrow {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 8px;
  }
  .detail-repo {
    font: 600 12px/1.3 var(--font-mono);
    color: var(--muted);
    letter-spacing: -0.01em;
  }
  .branch-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 100%;
    padding: 2px 8px;
    border-radius: 6px;
    background: var(--linen);
    border: 1px solid rgba(28, 25, 23, 0.06);
    font: 500 11px/1.35 var(--font-mono);
    color: var(--ink-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .branch-chip svg { width: 11.5px; height: 11.5px; color: var(--muted); flex: none; }

  .detail-title-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
  }

  .detail-title-link {
    display: inline;
    color: var(--ink);
    text-decoration: none;
    font-size: 19px;
    font-weight: 620;
    line-height: 1.35;
    letter-spacing: -0.025em;
    overflow-wrap: anywhere;
    transition: color 140ms var(--ease);
  }
  .detail-title-link:hover { color: var(--amber); }
  .detail-title-link svg {
    display: inline-block;
    width: 15px;
    height: 15px;
    margin-left: 6px;
    vertical-align: -0.14em;
    color: var(--subtle);
    transition: transform 160ms var(--ease), color 140ms var(--ease);
  }
  .detail-title-link:hover svg {
    color: var(--amber);
    transform: translate(2px, -2px);
  }
  .title-tail { white-space: nowrap; }

  .detail-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 7px;
    flex: none;
  }

  .detail-meta-strip {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 13px;
    font-size: 12px;
    color: var(--muted);
  }
  .meta-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--card);
    font-size: 11.5px;
    font-weight: 500;
    color: var(--ink-2);
  }
  .meta-pill.passing { background: var(--green-bg); border-color: rgba(22, 163, 74, 0.22); color: var(--green); }
  .meta-pill.failing { background: var(--red-bg); border-color: rgba(220, 38, 38, 0.22); color: var(--red); }
  .meta-pill.amber { background: var(--amber-bg); border-color: var(--amber-border); color: var(--amber); }
  .meta-pill svg { width: 12px; height: 12px; flex: none; }

  /* ─── Comments Timeline ──────────────────────────────────────── */
  .detail-body {
    padding: 20px 28px 44px;
    max-width: 860px;
    width: 100%;
  }

  .timeline-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 16px;
  }
  .timeline-heading {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .timeline-heading h2 {
    font-size: 13.5px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--ink);
  }
  .timeline-sub {
    font-size: 12px;
    color: var(--muted);
  }

  .sort-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 28px;
    padding: 0 9px;
    border: 1px solid var(--border);
    border-radius: 7px;
    background: var(--card);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 500;
  }
  .sort-btn:hover { color: var(--ink); border-color: var(--border-strong); background: var(--linen); }
  .sort-btn svg { width: 12.5px; height: 12.5px; }

  .timeline {
    position: relative;
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .timeline::before {
    content: "";
    position: absolute;
    left: 23px;
    top: 18px;
    bottom: 18px;
    width: 1.5px;
    background: rgba(28, 25, 23, 0.08);
    pointer-events: none;
  }

  .comment-card {
    position: relative;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 13px 16px 14px;
    box-shadow: var(--shadow-card);
    overflow-wrap: anywhere;
  }
  .comment-card.is-unread {
    border-color: var(--amber-border);
    box-shadow: inset 3px 0 0 var(--amber-dot), var(--shadow-card);
    background: #fffdf9;
  }

  .comment-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 9px;
  }
  .comment-author-group {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 7px;
    min-width: 0;
  }

  .avatar {
    width: 24px;
    height: 24px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font: 600 10.5px/1 var(--font-mono);
    letter-spacing: 0.01em;
    flex: none;
    border: 1px solid rgba(28, 25, 23, 0.08);
  }
  .comment-author {
    font-size: 13px;
    font-weight: 600;
    color: var(--ink);
  }
  .viewer-chip {
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--linen);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 550;
  }

  .comment-right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: none;
  }
  .comment-time {
    font: 500 11.5px/1 var(--font-mono);
    color: var(--subtle);
    font-variant-numeric: tabular-nums;
  }
  .comment-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 7px;
    border-radius: 6px;
    color: var(--muted);
    text-decoration: none;
    font-size: 11.5px;
    font-weight: 500;
    transition: background 120ms var(--ease), color 120ms var(--ease);
  }
  .comment-link svg { width: 12px; height: 12px; flex: none; }
  .comment-link:hover {
    background: var(--linen);
    color: var(--ink);
  }

  .comment-context {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    min-width: 0;
    max-width: 100%;
    margin: -2px 0 9px 31px;
  }
  .file-path {
    display: block;
    max-width: 100%;
    min-width: 0;
    padding: 2px 7px;
    border-radius: 5px;
    background: var(--linen);
    color: var(--ink-2);
    font: 500 11px/1.4 var(--font-mono);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .comment-body {
    padding-left: 31px;
    font-size: 13.5px;
    line-height: 1.62;
    color: var(--ink-2);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .comment-body p {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .comment-body blockquote {
    margin: 0;
    padding: 6px 11px;
    border-left: 2.5px solid rgba(28, 25, 23, 0.16);
    background: rgba(243, 240, 234, 0.55);
    border-radius: 0 6px 6px 0;
    color: var(--muted);
    white-space: pre-wrap;
  }
  .comment-body pre {
    margin: 0;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--linen);
    font: 12px/1.55 var(--font-mono);
    color: var(--ink);
    overflow-x: auto;
    white-space: pre;
  }
  .comment-truncated {
    margin-top: 8px;
    padding-left: 31px;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    font-size: 11.5px;
    color: var(--muted);
  }
  .comment-truncated a {
    color: var(--amber);
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .empty-comments {
    padding: 28px 22px;
    border-radius: 12px;
    border: 1px dashed var(--border-strong);
    background: rgba(243, 240, 234, 0.45);
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    color: var(--muted);
  }
  .empty-comments p { font-size: 13px; }

  .detail-placeholder {
    margin: auto;
    padding: 40px 28px;
    max-width: 360px;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
  }
  .detail-placeholder-icon {
    width: 46px;
    height: 46px;
    border-radius: 14px;
    background: var(--linen);
    border: 1px solid var(--border);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
  }
  .detail-placeholder-icon svg { width: 20px; height: 20px; }
  .detail-placeholder h2 { font-size: 15px; font-weight: 600; color: var(--ink); }
  .detail-placeholder p { font-size: 13px; color: var(--muted); line-height: 1.55; }

  /* ─── Responsive Mobile (< 768px) ────────────────────────────── */
  @media (max-width: 767px) {
    .topbar {
      flex-direction: column;
      flex-wrap: nowrap;
      align-items: stretch;
      gap: 7px;
      padding: 8px 10px;
      width: 100%;
    }
    .tabs { width: 100%; }
    .tab { padding: 0 8px; font-size: 12px; gap: 5px; }
    .toolbar-right {
      margin-left: 0;
      width: 100%;
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1.3fr) 32px 32px;
      gap: 6px;
    }
    .toolbar-right .btn { padding: 0; width: 32px; }
    .repo-select { max-width: none; min-width: 0; width: 100%; font-size: 12.5px; }
    .search-input { width: 100%; font-size: 12.5px; }
    .btn .btn-label-hide-sm { display: none; }

    .workspace {
      grid-template-columns: minmax(0, 1fr);
    }
    .shell[data-mobile-pane="list"] .detail-pane { display: none; }
    .shell[data-mobile-pane="detail"] .list-pane { display: none; }
    .shell[data-mobile-pane="detail"] .topbar { display: none; }
    .shell[data-mobile-pane="detail"] .mobile-back-bar { display: flex; }

    .list-pane { border-right: 0; }
    .detail-header {
      position: static;
      padding: 14px 14px 13px;
    }
    .detail-title-row {
      flex-direction: column;
      gap: 11px;
    }
    .detail-title-link { font-size: 17px; }
    .detail-body { padding: 14px 14px 32px; }
    .timeline::before { display: none; }
    .comment-card { padding: 12px 13px; }
    .comment-body, .comment-context, .comment-truncated { padding-left: 0; margin-left: 0; }
    .file-path {
      white-space: normal;
      word-break: break-all;
      overflow: visible;
      text-overflow: clip;
    }
  }
</style>
</head>
<body>
<div class="shell" id="shell" data-mobile-pane="list">
  <header class="topbar">
    <nav class="tabs" role="group" aria-label="PR 视图">
      <button class="tab" type="button" data-view="all" aria-pressed="true"><span>全部</span><span class="tab-count" id="count-all">0</span></button>
      <button class="tab" type="button" data-view="unread" aria-pressed="false"><span>有新回复</span><span class="tab-count" id="count-unread">0</span></button>
      <button class="tab" type="button" data-view="watched" aria-pressed="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg><span>我的关注</span><span class="tab-count" id="count-watched">0</span><span class="tab-dot" id="watched-unread-dot" hidden></span></button>
      <button class="tab" type="button" data-view="mine" aria-pressed="false"><span>我开的</span><span class="tab-count" id="count-mine">0</span></button>
      <button class="tab" type="button" data-view="review" aria-pressed="false"><span>待我 Review</span><span class="tab-count" id="count-review">0</span></button>
    </nav>
    <div class="toolbar-right">
      <select class="repo-select" id="repositories" aria-label="按仓库筛选"><option value="">全部仓库</option></select>
      <div class="search-wrap">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        <input class="search-input" id="search" type="search" aria-label="搜索 PR" placeholder="搜索 PR、仓库或作者">
      </div>
      <button class="btn btn-ghost" id="read-all" type="button" disabled title="将所有未读标为已读" aria-label="全部已读">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 7 17l-5-5"/><path d="m22 10-7.5 7.5L13 16"/></svg>
        <span class="btn-label-hide-sm">全部已读</span>
      </button>
      <button class="btn btn-primary" id="refresh" type="button" title="同步所有仓库的开放 PR" aria-label="刷新">
        <svg id="refresh-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
        <span class="btn-label-hide-sm" id="refresh-label">刷新</span>
      </button>
    </div>
  </header>

  <div class="notice-bar" id="notice-bar" role="alert" hidden>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
    <span id="notice-text"></span>
  </div>

  <div class="workspace">
    <aside class="list-pane" aria-label="PR 列表">
      <div class="rail-header">
        <span class="rail-count" id="result-count" aria-live="polite">正在加载…</span>
        <span class="rail-sync" id="sync-status" role="status"></span>
      </div>
      <div class="closed-bar" id="closed-bar" hidden>
        <span id="closed-text"></span>
        <button type="button" id="prune-closed">清理</button>
      </div>
      <div class="pr-list" id="pr-list" role="listbox" aria-label="Pull Request 列表"></div>
    </aside>

    <section class="detail-pane" id="detail-pane" aria-label="PR 详情与评论">
      <div class="mobile-back-bar" id="mobile-back-bar">
        <button class="mobile-back-btn" id="mobile-back" type="button">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>
          <span>返回列表</span>
        </button>
        <span class="detail-repo" id="mobile-back-ref"></span>
      </div>
      <div id="detail-content"></div>
    </section>
  </div>
</div>

<script>
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const byId = (id) => document.getElementById(id)
  const clean = (value) => String(value ?? '').replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u20E3\u200D\u{E0020}-\u{E007F}]/gu, '')
  const GITHUB_PR_URL_RE = /^https:\/\/github\.com\/[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}\/)[a-z0-9_.-]{1,100}\/pull\/[1-9]\d*(?:#[a-z0-9_-]{1,80})?$/i

  function el(tag, className = '', text = '') {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== '') node.textContent = clean(text)
    return node
  }

  function svgIcon(paths, opts = {}) {
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('fill', opts.fill ?? 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', String(opts.strokeWidth ?? 1.8))
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.setAttribute('aria-hidden', 'true')
    for (const def of paths) {
      const shape = document.createElementNS(SVG_NS, def[0])
      for (const [k, v] of Object.entries(def[1])) shape.setAttribute(k, v)
      svg.append(shape)
    }
    return svg
  }

  const iconStar = (filled = false) => svgIcon(
    [['polygon', { points: '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2' }]],
    { fill: filled ? 'currentColor' : 'none' },
  )
  const iconExternal = () => svgIcon([
    ['path', { d: 'M7 17 17 7' }],
    ['path', { d: 'M8 7h9v9' }],
  ])
  const iconMessage = () => svgIcon([
    ['path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }],
  ])
  const iconBranch = () => svgIcon([
    ['line', { x1: '6', y1: '3', x2: '6', y2: '15' }],
    ['circle', { cx: '18', cy: '6', r: '3' }],
    ['circle', { cx: '6', cy: '18', r: '3' }],
    ['path', { d: 'M18 9a9 9 0 0 1-9 9' }],
  ])
  const iconCheck = () => svgIcon([
    ['polyline', { points: '20 6 9 17 4 12' }],
  ])
  const iconSort = () => svgIcon([
    ['path', { d: 'm3 16 4 4 4-4' }],
    ['path', { d: 'M7 20V4' }],
    ['path', { d: 'm21 8-4-4-4 4' }],
    ['path', { d: 'M17 4v16' }],
  ])
  const iconInbox = () => svgIcon([
    ['polyline', { points: '22 12 16 12 14 15 10 15 8 12 2 12' }],
    ['path', { d: 'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z' }],
  ])

  const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
  const relative = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' })
  function ago(value) {
    const ms = Date.parse(value)
    if (!Number.isFinite(ms)) return ''
    const minutes = Math.max(0, Math.floor((Date.now() - ms) / 60000))
    if (minutes < 1) return '刚刚'
    if (minutes < 60) return relative.format(-minutes, 'minute')
    if (minutes < 1440) return relative.format(-Math.floor(minutes / 60), 'hour')
    return relative.format(-Math.floor(minutes / 1440), 'day')
  }

  function safePrUrl(pr) {
    const canonical = 'https://github.com/' + pr.repo + '/pull/' + pr.number
    return GITHUB_PR_URL_RE.test(canonical) ? canonical : null
  }

  function safeReplyLink(reply, pr) {
    const fallback = safePrUrl(pr)
    if (typeof reply?.url === 'string' && GITHUB_PR_URL_RE.test(reply.url)) {
      const prefix = ('https://github.com/' + pr.repo + '/pull/' + pr.number).toLowerCase()
      const candidate = reply.url.toLowerCase()
      if (candidate.startsWith(prefix + '#')) return { href: reply.url, isAnchor: true }
      if (candidate === prefix) return { href: reply.url, isAnchor: false }
    }
    return { href: fallback, isAnchor: false }
  }

  function externalLink(href, className, label) {
    const a = el('a', className)
    if (href) {
      a.href = href
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
    }
    if (label) a.append(el('span', '', label))
    return a
  }

  const AVATAR_PALETTES = [
    { bg: '#efe8dd', fg: '#5b4631' },
    { bg: '#e6eee9', fg: '#29513c' },
    { bg: '#e8ebf2', fg: '#334463' },
    { bg: '#f4e8e4', fg: '#783c2f' },
    { bg: '#eee9f4', fg: '#4b3b67' },
    { bg: '#f2edd9', fg: '#6b531f' },
  ]
  function avatarTone(name) {
    const text = name || '?'
    let hash = 0
    for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0
    return AVATAR_PALETTES[hash % AVATAR_PALETTES.length]
  }
  function initials(name) {
    const cleaned = clean(name || '?').replace(/^@/, '').trim()
    if (!cleaned) return '?'
    const parts = cleaned.split(/[-_.\s]+/).filter(Boolean)
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
    return cleaned.slice(0, 2).toUpperCase()
  }

  const REVIEW_LABELS = {
    APPROVED: 'Approved',
    CHANGES_REQUESTED: 'Changes Requested',
    REVIEW_REQUIRED: 'Review Required',
  }

  const BACKTICK = String.fromCharCode(96)
  const OPEN_FENCE_RE = new RegExp('^ {0,3}(' + BACKTICK + '{3,}|~{3,})([^\\n]*)$')
  const CLOSE_BACKTICK_FENCE_RE = new RegExp('^ {0,3}(' + BACKTICK + '{3,})[ \\t]*$')
  const CLOSE_TILDE_FENCE_RE = /^ {0,3}(~{3,})[ \t]*$/

  function matchOpenFence(line) {
    const match = OPEN_FENCE_RE.exec(line)
    if (!match) return null
    const marker = match[1]
    const info = match[2]
    if (marker[0] === BACKTICK && info.includes(BACKTICK)) return null
    return { char: marker[0], len: marker.length }
  }

  function isCloseFence(line, openFence) {
    const match = openFence.char === BACKTICK
      ? CLOSE_BACKTICK_FENCE_RE.exec(line)
      : CLOSE_TILDE_FENCE_RE.exec(line)
    return Boolean(match && match[1].length >= openFence.len)
  }

  function renderRichText(container, rawText) {
    const text = String(rawText ?? '').replace(/\r\n?/g, '\n')
    if (!text.trim()) {
      container.append(el('p', '', '无正文内容'))
      return
    }
    const appendProse = (proseLines) => {
      const segment = proseLines.join('\n').trim()
      if (!segment) return
      const blocks = segment.split(/\n{2,}/)
      for (const rawBlock of blocks) {
        const block = rawBlock.trim()
        if (!block) continue
        const lines = block.split('\n')
        let cursor = 0
        while (cursor < lines.length) {
          if (/^\s*>/.test(lines[cursor])) {
            const quoteLines = []
            while (cursor < lines.length && /^\s*>/.test(lines[cursor])) {
              quoteLines.push(lines[cursor].replace(/^\s*>\s?/, ''))
              cursor++
            }
            const cleanedQuote = clean(quoteLines.join('\n'))
            if (!cleanedQuote.trim()) continue
            const quote = el('blockquote')
            quote.textContent = cleanedQuote
            container.append(quote)
          } else {
            const paraLines = []
            while (cursor < lines.length && !/^\s*>/.test(lines[cursor])) {
              paraLines.push(lines[cursor])
              cursor++
            }
            const cleanedPara = clean(paraLines.join('\n'))
            if (!cleanedPara.trim()) continue
            const p = el('p')
            p.textContent = cleanedPara
            container.append(p)
          }
        }
      }
    }
    const appendCode = (codeLines) => {
      const pre = el('pre')
      const code = el('code')
      code.textContent = clean(codeLines.join('\n'))
      pre.append(code)
      container.append(pre)
    }

    const lines = text.split('\n')
    let openFence = null
    let proseLines = []
    let codeLines = []
    for (const line of lines) {
      if (!openFence) {
        const opened = matchOpenFence(line)
        if (opened) {
          appendProse(proseLines)
          proseLines = []
          openFence = opened
          codeLines = []
        } else {
          proseLines.push(line)
        }
      } else if (isCloseFence(line, openFence)) {
        appendCode(codeLines)
        openFence = null
        codeLines = []
      } else {
        codeLines.push(line)
      }
    }
    if (openFence) {
      appendCode(codeLines)
    } else {
      appendProse(proseLines)
    }
    if (container.childNodes.length === 0) {
      container.append(el('p', '', '无正文内容'))
    }
  }

  const preview = Boolean(window.damiao.previewOnly)
  const shell = byId('shell')
  const reposSelect = byId('repositories')
  const searchInput = byId('search')
  const prListEl = byId('pr-list')
  const detailContentEl = byId('detail-content')
  const detailPaneEl = byId('detail-pane')

  let view = 'all'
  let data = null
  let selectedKey = null
  let mobilePane = 'list'
  let sortAsc = true
  let activeOp = null
  let pendingOps = 0
  let opChain = Promise.resolve()
  let pendingUpdateReload = false
  let error = ''

  function isMobileViewport() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 767px)').matches
  }

  function repoShort(repo) {
    const parts = String(repo ?? '').split('/')
    return parts[1] || repo
  }

  function prReplies(pr) {
    const list = Array.isArray(pr.replies) && pr.replies.length > 0
      ? pr.replies
      : (Array.isArray(pr.recentReplies) ? pr.recentReplies : [])
    const ordered = [...list].sort((a, b) => {
      const diff = (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0)
      return sortAsc ? diff : -diff
    })
    return ordered
  }

  function isReplyUnread(pr, reply) {
    if (!pr.unread || reply.isFromViewer || !reply.author) return false
    const created = Date.parse(reply.createdAt)
    if (!Number.isFinite(created)) return false
    if (!pr.seenAt) return true
    return created > Date.parse(pr.seenAt)
  }

  function filterPrs() {
    if (!data) return []
    const term = searchInput.value.trim().toLowerCase()
    const repoFilter = reposSelect.value
    return data.prs.filter((pr) => {
      if (view !== 'all' && !pr[view]) return false
      if (repoFilter && pr.repo !== repoFilter) return false
      if (!term) return true
      const haystack = (pr.title + ' ' + pr.repo + ' #' + pr.number + ' ' + (pr.author ?? '')).toLowerCase()
      return haystack.includes(term)
    })
  }

  function buildPrRow(pr, isSelected) {
    const row = el('div', 'pr-row' + (pr.unread ? ' unread' : '') + (isSelected ? ' selected' : ''))
    row.setAttribute('role', 'option')
    row.setAttribute('aria-selected', String(isSelected))
    row.tabIndex = 0
    row.dataset.key = pr.key

    const top = el('div', 'row-top')
    const ident = el('div', 'row-ident')
    const dot = el('span', 'unread-dot' + (pr.unread ? ' is-unread' : pr.pending ? ' is-pending' : ''))
    if (pr.unread) dot.title = '有新回复'
    else if (pr.pending) dot.title = '有未解决对话'
    const repoEl = el('span', 'repo-tag', repoShort(pr.repo))
    repoEl.title = pr.repo
    ident.append(dot, repoEl, el('span', 'pr-num', '#' + pr.number))
    if (pr.isDraft) ident.append(el('span', 'micro-pill muted', 'Draft'))

    const right = el('div', 'row-right')
    const activityAt = pr.latestReply?.createdAt && Date.parse(pr.latestReply.createdAt) > Date.parse(pr.updatedAt)
      ? pr.latestReply.createdAt
      : pr.updatedAt
    const timeEl = el('span', 'row-time', ago(activityAt))
    timeEl.title = shortDate.format(new Date(activityAt))

    const star = el('button', 'star-btn')
    star.type = 'button'
    star.disabled = preview || !data?.viewerLogin
    star.setAttribute('aria-pressed', String(Boolean(pr.watched)))
    star.setAttribute('aria-label', pr.watched ? '取消关注 ' + pr.key : '关注 ' + pr.key)
    star.title = !data?.viewerLogin ? '未识别当前 GitHub 账号' : (pr.watched ? '取消关注' : '加入我的关注')
    star.append(iconStar(Boolean(pr.watched)))
    star.addEventListener('click', (event) => {
      event.stopPropagation()
      void toggleWatch(pr)
    })

    right.append(timeEl, star)
    top.append(ident, right)

    const title = el('div', 'row-title', pr.title)

    const meta = el('div', 'row-meta')
    const ciDot = el('span', 'ci-dot ' + (pr.ci || 'pending'))
    ciDot.title = 'CI: ' + (pr.ci === 'passing' ? 'Passing' : pr.ci === 'failing' ? 'Failing' : pr.ci === 'none' ? 'No checks' : 'Pending')
    meta.append(ciDot)

    if (pr.reviewDecision === 'APPROVED') {
      meta.append(el('span', 'micro-pill passing', 'Approved'))
    } else if (pr.reviewDecision === 'CHANGES_REQUESTED') {
      meta.append(el('span', 'micro-pill failing', 'Changes'))
    }

    if (pr.unresolvedThreadCount > 0) {
      const unresolved = el('span', 'micro-pill amber')
      unresolved.append(iconMessage(), el('span', '', pr.unresolvedThreadCount + (pr.hasOlderReviewThreads ? '+' : '') + ' 未解决'))
      meta.append(unresolved)
    }

    const replyCount = Math.max(pr.commentCount || 0, prReplies(pr).length)
    if (replyCount > 0) {
      const stat = el('span', 'row-stat')
      stat.append(iconMessage(), el('span', '', String(replyCount)))
      stat.title = replyCount + ' 条评论与评审'
      meta.append(stat)
    }

    if (pr.author) meta.append(el('span', 'row-author', '@' + pr.author))

    row.append(top, title, meta)

    const activate = () => {
      selectedKey = pr.key
      mobilePane = 'detail'
      render()
      detailPaneEl.scrollTop = 0
      if (isMobileViewport()) byId('mobile-back')?.focus()
    }
    row.addEventListener('click', activate)
    row.addEventListener('keydown', (event) => {
      if (event.target !== row && event.target && typeof event.target.closest === 'function' && event.target.closest('button, a, input, select, textarea')) {
        return
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        activate()
      }
    })
    return row
  }

  function buildCommentCard(pr, reply) {
    const unread = isReplyUnread(pr, reply)
    const item = el('li', 'comment-card' + (unread ? ' is-unread' : ''))
    const head = el('div', 'comment-head')
    const left = el('div', 'comment-author-group')

    const tone = avatarTone(reply.author || '?')
    const av = el('span', 'avatar', initials(reply.author || '?'))
    av.style.background = tone.bg
    av.style.color = tone.fg
    left.append(av, el('span', 'comment-author', reply.author ? '@' + reply.author : '未知账号'))
    if (reply.isFromViewer) left.append(el('span', 'viewer-chip', '我'))

    if (reply.kind === 'review' && reply.state === 'APPROVED') {
      left.append(el('span', 'micro-pill passing', 'Approved'))
    } else if (reply.kind === 'review' && reply.state === 'CHANGES_REQUESTED') {
      left.append(el('span', 'micro-pill failing', 'Changes Requested'))
    } else if (reply.kind === 'review') {
      left.append(el('span', 'micro-pill', 'Review'))
    } else if (reply.kind === 'review_comment') {
      left.append(el('span', 'micro-pill', '行内评审'))
    } else {
      left.append(el('span', 'micro-pill muted', '评论'))
    }

    if (unread) left.append(el('span', 'micro-pill amber', '新回复'))

    const right = el('div', 'comment-right')
    const timeEl = el('span', 'comment-time', ago(reply.createdAt))
    if (Number.isFinite(Date.parse(reply.createdAt))) {
      timeEl.title = shortDate.format(new Date(reply.createdAt))
    }
    right.append(timeEl)

    const { href, isAnchor } = safeReplyLink(reply, pr)
    if (href) {
      const link = externalLink(href, 'comment-link')
      const linkLabel = isAnchor ? '在 GitHub 查看此条评论' : '在 GitHub 打开此 PR'
      link.title = linkLabel
      link.setAttribute('aria-label', linkLabel)
      link.append(iconExternal())
      right.append(link)
    }

    head.append(left, right)
    item.append(head)

    if (reply.path || typeof reply.isResolved === 'boolean') {
      const ctx = el('div', 'comment-context')
      if (reply.path) {
        const pathChip = el('span', 'file-path', reply.path)
        pathChip.title = reply.path
        ctx.append(pathChip)
      }
      if (typeof reply.isResolved === 'boolean') {
        ctx.append(el('span', 'micro-pill ' + (reply.isResolved ? 'passing' : 'amber'), reply.isResolved ? '已解决' : '未解决'))
      }
      item.append(ctx)
    }

    const bodyWrap = el('div', 'comment-body')
    const rawBody = typeof reply.body === 'string' ? reply.body : ''
    if (rawBody.trim().length > 0) {
      renderRichText(bodyWrap, rawBody)
    } else if (reply.state && REVIEW_LABELS[reply.state]) {
      bodyWrap.append(el('p', '', '提交了 ' + REVIEW_LABELS[reply.state] + ' 评审。'))
    } else {
      bodyWrap.append(el('p', '', '无正文内容'))
    }
    item.append(bodyWrap)

    if (reply.bodyTruncated) {
      const note = el('div', 'comment-truncated')
      note.append(el('span', '', '正文过长已截断'))
      if (href) {
        const fullLink = externalLink(href, '', '在 GitHub 查看完整内容')
        note.append(fullLink)
      }
      item.append(note)
    }
    return item
  }

  function renderDetail(pr) {
    byId('mobile-back-ref').textContent = pr ? clean(repoShort(pr.repo) + ' #' + pr.number) : ''
    if (!pr) {
      const placeholder = el('div', 'detail-placeholder')
      const iconBox = el('div', 'detail-placeholder-icon')
      iconBox.append(view === 'watched' ? iconStar(false) : iconInbox())
      placeholder.append(
        iconBox,
        el('h2', '', view === 'watched' ? '暂无已关注的 PR' : '选择一个 PR 查看详情'),
        el('p', '', view === 'watched'
          ? '在左侧任意 PR 旁点击星标即可加入「我的关注」，随时切换回来单独跟进讨论与评审进展。'
          : '点击左侧列表中的 PR，即可在这里浏览完整评论、代码评审与行内讨论，并一键直达 GitHub。'),
      )
      detailContentEl.replaceChildren(placeholder)
      return
    }

    const frag = document.createDocumentFragment()
    const prHref = safePrUrl(pr)

    // Detail Header
    const header = el('header', 'detail-header')
    const eyebrow = el('div', 'detail-eyebrow')
    eyebrow.append(el('span', 'detail-repo', pr.repo + ' #' + pr.number))
    if (pr.headRefName) {
      const branch = el('span', 'branch-chip')
      branch.append(iconBranch(), el('span', '', pr.headRefName + (pr.baseRefName ? ' -> ' + pr.baseRefName : '')))
      branch.title = pr.headRefName + (pr.baseRefName ? ' -> ' + pr.baseRefName : '')
      eyebrow.append(branch)
    }
    if (pr.stale) eyebrow.append(el('span', 'micro-pill amber', '上次同步数据'))
    header.append(eyebrow)

    const titleRow = el('div', 'detail-title-row')
    if (prHref) {
      const titleLink = externalLink(prHref, 'detail-title-link')
      const cleanedTitle = clean(pr.title).trim()
      const tailMatch = cleanedTitle.match(/^(.*?)(\S+)$/s)
      const tailWord = tailMatch ? tailMatch[2] : cleanedTitle
      if (tailMatch && tailWord.length <= 12 && /^[A-Za-z0-9_#.-]+$/.test(tailWord)) {
        if (tailMatch[1]) titleLink.append(document.createTextNode(tailMatch[1]))
        const tail = el('span', 'title-tail')
        tail.append(document.createTextNode(tailWord), iconExternal())
        titleLink.append(tail)
      } else {
        const allChars = [...cleanedTitle]
        const keepTail = Math.min(4, Math.max(1, allChars.length))
        const headText = allChars.slice(0, allChars.length - keepTail).join('')
        const tailText = allChars.slice(allChars.length - keepTail).join('')
        if (headText) titleLink.append(document.createTextNode(headText))
        const tail = el('span', 'title-tail')
        tail.append(document.createTextNode(tailText), iconExternal())
        titleLink.append(tail)
      }
      titleLink.title = '在 GitHub 打开 #' + pr.number
      titleRow.append(titleLink)
    } else {
      titleRow.append(el('h1', 'detail-title-link', pr.title))
    }

    const actions = el('div', 'detail-actions')
    const watchBtn = el('button', 'btn btn-star' + (pr.watched ? ' active' : ''))
    watchBtn.type = 'button'
    watchBtn.disabled = preview || !data?.viewerLogin
    watchBtn.setAttribute('aria-pressed', String(Boolean(pr.watched)))
    watchBtn.append(iconStar(Boolean(pr.watched)), el('span', '', pr.watched ? '已关注' : '关注'))
    watchBtn.addEventListener('click', () => void toggleWatch(pr))
    actions.append(watchBtn)

    if (pr.unread || pr.pending) {
      const readBtn = el('button', 'btn')
      readBtn.type = 'button'
      readBtn.disabled = preview
      readBtn.append(iconCheck(), el('span', '', '标为已读'))
      readBtn.addEventListener('click', () => void markRead([pr]))
      actions.append(readBtn)
    }

    if (prHref) {
      const openBtn = externalLink(prHref, 'btn')
      openBtn.append(el('span', '', '在 GitHub 打开'), iconExternal())
      actions.append(openBtn)
    }
    titleRow.append(actions)
    header.append(titleRow)

    // Metadata strip
    const meta = el('div', 'detail-meta-strip')
    meta.append(el('span', 'meta-pill', (pr.author ? '@' + pr.author : '未知作者')))
    const ciLabel = pr.ci === 'passing' ? 'CI Passing' : pr.ci === 'failing' ? 'CI Failing' : pr.ci === 'none' ? 'No CI checks' : 'CI Pending'
    const ciPill = el('span', 'meta-pill ' + (pr.ci === 'passing' ? 'passing' : pr.ci === 'failing' ? 'failing' : ''))
    ciPill.append(el('span', 'ci-dot ' + (pr.ci || 'pending')), el('span', '', ciLabel))
    meta.append(ciPill)

    if (pr.isDraft) meta.append(el('span', 'meta-pill', 'Draft'))
    if (pr.reviewDecision && REVIEW_LABELS[pr.reviewDecision]) {
      const tone = pr.reviewDecision === 'APPROVED' ? 'passing' : pr.reviewDecision === 'CHANGES_REQUESTED' ? 'failing' : ''
      meta.append(el('span', 'meta-pill ' + tone, REVIEW_LABELS[pr.reviewDecision]))
    }
    if (pr.unresolvedThreadCount > 0) {
      meta.append(el('span', 'meta-pill amber', pr.unresolvedThreadCount + (pr.hasOlderReviewThreads ? '+ 条' : ' 条') + '未解决对话'))
    }
    if (Array.isArray(pr.reviewers) && pr.reviewers.length > 0) {
      meta.append(el('span', 'meta-pill', 'Reviewers: ' + pr.reviewers.map((name) => '@' + name).join(', ')))
    }
    const updatedSpan = el('span', '', '更新于 ' + ago(pr.updatedAt))
    if (Number.isFinite(Date.parse(pr.updatedAt))) {
      updatedSpan.title = shortDate.format(new Date(pr.updatedAt))
    }
    meta.append(updatedSpan)
    header.append(meta)
    frag.append(header)

    // Comments & Reviews Timeline
    const body = el('div', 'detail-body')
    const replies = prReplies(pr)
    const bar = el('div', 'timeline-bar')
    const heading = el('div', 'timeline-heading')
    heading.append(el('h2', '', '评论与评审'))
    const summaryText = replies.length
      ? (pr.hasMoreReplies
        ? '仅展示最近 ' + replies.length + ' 条' + (pr.commentCount > replies.length ? ' · 共 ' + pr.commentCount + ' 条评论' : '')
        : pr.commentCount > replies.length
          ? '展示最近 ' + replies.length + ' 条 · 共 ' + pr.commentCount + ' 条评论'
          : '共 ' + replies.length + ' 条记录')
      : '暂无记录'
    heading.append(el('span', 'timeline-sub', summaryText))
    bar.append(heading)

    if (replies.length > 1) {
      const sortBtn = el('button', 'sort-btn')
      sortBtn.type = 'button'
      sortBtn.append(iconSort(), el('span', '', sortAsc ? '时间正序' : '最新在前'))
      sortBtn.addEventListener('click', () => {
        sortAsc = !sortAsc
        render()
      })
      bar.append(sortBtn)
    }
    body.append(bar)

    if (replies.length > 0) {
      const timeline = el('ol', 'timeline')
      timeline.setAttribute('aria-label', '评论与评审时间线')
      for (const reply of replies) timeline.append(buildCommentCard(pr, reply))
      body.append(timeline)
    } else {
      const emptyBox = el('div', 'empty-comments')
      emptyBox.append(el('p', '', '这个 PR 还没有拉取到评论或评审记录。'))
      if (prHref) {
        const ghLink = externalLink(prHref, 'btn')
        ghLink.append(el('span', '', '去 GitHub 查看完整 PR'), iconExternal())
        emptyBox.append(ghLink)
      }
      body.append(emptyBox)
    }

    frag.append(body)
    detailContentEl.replaceChildren(frag)
  }

  function render() {
    shell.dataset.mobilePane = mobilePane

    const syncingNow = activeOp === 'sync'
    byId('refresh').disabled = preview || syncingNow
    byId('refresh-label').textContent = syncingNow ? '同步中' : '刷新'
    byId('refresh-icon').classList.toggle('spin', syncingNow)

    const noticeMsg = clean([error, data?.syncError, ...(data?.errors ?? []).map(({ message }) => message)].filter(Boolean).join(' '))
    byId('notice-bar').hidden = !noticeMsg
    byId('notice-text').textContent = noticeMsg

    if (!data) {
      if (preview) {
        byId('result-count').textContent = '预览模式'
        byId('sync-status').textContent = '只读 GitHub 仓库'
        const box = el('div', 'list-empty')
        const iconBox = el('div', 'list-empty-icon')
        iconBox.append(iconInbox())
        box.append(iconBox, el('h3', '', 'GitHub Inbox'), el('p', '', '启用后，这里会展示已配置仓库的开放 PR、我的关注列表和完整评论时间线。'))
        prListEl.replaceChildren(box)
        renderDetail(null)
      } else if (error && pendingOps === 0) {
        byId('result-count').textContent = '加载失败'
        byId('sync-status').textContent = '等待重试'
        const box = el('div', 'list-empty')
        const iconBox = el('div', 'list-empty-icon')
        iconBox.append(iconInbox())
        const retryBtn = el('button', 'btn', '重试加载')
        retryBtn.type = 'button'
        retryBtn.addEventListener('click', () => void refresh())
        box.append(iconBox, el('h3', '', '暂时无法读取收件箱'), el('p', '', error), retryBtn)
        prListEl.replaceChildren(box)
        renderDetail(null)
      }
      return
    }

    const counts = data.counts ?? { all: 0, unread: 0, watched: 0, watchedUnread: 0, mine: 0, review: 0 }
    byId('count-all').textContent = String(counts.all ?? 0)
    byId('count-unread').textContent = String(counts.unread ?? 0)
    byId('count-unread').classList.toggle('has-unread', (counts.unread ?? 0) > 0)
    byId('count-watched').textContent = String(counts.watched ?? 0)
    byId('watched-unread-dot').hidden = !(counts.watchedUnread > 0)
    byId('count-mine').textContent = String(counts.mine ?? 0)
    byId('count-review').textContent = String(counts.review ?? 0)

    const syncParts = []
    if (data.viewerLogin) syncParts.push('@' + data.viewerLogin)
    syncParts.push(data.syncedAt ? ago(data.syncedAt) + '同步' : '尚未同步')
    byId('sync-status').textContent = clean(syncParts.join(' · '))
    if (data.syncedAt) byId('sync-status').title = '上次同步：' + shortDate.format(new Date(data.syncedAt))

    const prevRepo = reposSelect.value
    const repoOptions = (data.repositories ?? []).map((repo) => {
      const opt = el('option', '', repo)
      opt.value = repo
      return opt
    })
    const allOpt = el('option', '', '全部仓库 (' + (data.repositories?.length ?? 0) + ')')
    allOpt.value = ''
    reposSelect.replaceChildren(allOpt, ...repoOptions)
    reposSelect.value = (data.repositories ?? []).includes(prevRepo) ? prevRepo : ''

    const shown = filterPrs()
    byId('result-count').textContent = shown.length + ' / ' + data.prs.length + ' 条 PR'
    byId('read-all').disabled = preview || !data.prs.some((pr) => pr.unread || pr.pending)

    const closed = Array.isArray(data.watchedClosed) ? data.watchedClosed : []
    const showClosedBar = view === 'watched' && closed.length > 0
    byId('closed-bar').hidden = !showClosedBar
    if (showClosedBar) {
      byId('closed-text').textContent = closed.length + ' 个已关注 PR 已合并或关闭'
      byId('prune-closed').disabled = preview || !data.viewerLogin
    }

    const isMobile = isMobileViewport()
    let activePr = shown.find((pr) => pr.key === selectedKey) ?? null
    if (!activePr && shown.length > 0 && !isMobile) {
      activePr = shown[0]
      selectedKey = activePr.key
    } else if (!activePr) {
      selectedKey = null
      if (isMobile) mobilePane = 'list'
      shell.dataset.mobilePane = mobilePane
    }

    const prevScroll = prListEl.scrollTop
    if (shown.length > 0) {
      prListEl.replaceChildren(...shown.map((pr) => buildPrRow(pr, pr.key === selectedKey)))
    } else {
      const box = el('div', 'list-empty')
      const iconBox = el('div', 'list-empty-icon')
      iconBox.append(view === 'watched' ? iconStar(false) : iconInbox())
      let heading = '没有符合条件的 PR'
      let desc = '调整筛选条件或点击右上角刷新重试。'
      if (!data.syncedAt && syncingNow) {
        heading = '正在同步开放 PR…'
        desc = '正在拉取已配置仓库的最新 PR 与评论。'
      } else if (!data.repositories?.length) {
        heading = '尚未配置 GitHub 仓库'
        desc = '前往设置的 GitHub 连接器添加仓库，然后回来刷新即可。'
      } else if (view === 'watched') {
        heading = '还没有关注的 PR'
        desc = '点击任意 PR 旁的星标即可加入关注列表，集中跟踪进展。'
      } else if (view === 'unread') {
        heading = '所有回复都已读完'
        desc = '目前没有未读的新回复。'
      }
      box.append(iconBox, el('h3', '', heading), el('p', '', desc))
      if (view === 'watched' && data.prs.length > 0) {
        const goAll = el('button', 'btn', '浏览全部 PR')
        goAll.type = 'button'
        goAll.addEventListener('click', () => setView('all'))
        box.append(goAll)
      }
      prListEl.replaceChildren(box)
    }
    prListEl.scrollTop = prevScroll

    renderDetail(activePr)
  }

  function setView(nextView) {
    view = nextView
    document.querySelectorAll('[data-view]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.view === nextView))
    })
    render()
  }

  async function send(method, path, body) {
    try {
      const response = await window.damiao.request(method, path, body)
      if (!response.ok) throw new Error(response.body?.error ?? response.error ?? '请求失败，请重试。')
      data = response.body
      error = ''
    } catch (failure) {
      error = failure?.message || '请求失败，请重试。'
    }
  }

  function enqueue(kind, taskFn) {
    if (preview) return Promise.resolve()
    pendingOps++
    const run = opChain.then(async () => {
      activeOp = kind
      render()
      try {
        await taskFn()
      } finally {
        pendingOps--
        if (pendingOps === 0) {
          activeOp = null
          if (pendingUpdateReload) {
            pendingUpdateReload = false
            void enqueue('load', () => send('GET', '/inbox'))
          }
        }
        render()
      }
    })
    opChain = run.catch(() => {})
    return run
  }

  const sameViewer = (left, right) => (left ? String(left).toLowerCase() : null) === (right ? String(right).toLowerCase() : null)

  function refresh() {
    if (preview || activeOp === 'sync') return Promise.resolve()
    return enqueue('sync', () => send('POST', '/sync'))
  }

  function markRead(rowsOrSelector) {
    if (preview || !data) return Promise.resolve()
    const expectedViewer = data.viewerLogin ?? null
    return enqueue('read', async () => {
      if (!data || !sameViewer(data.viewerLogin, expectedViewer)) return
      const rows = typeof rowsOrSelector === 'function' ? rowsOrSelector(data) : rowsOrSelector
      if (!Array.isArray(rows) || rows.length === 0) return
      await send('POST', '/read', {
        viewerLogin: expectedViewer,
        items: rows.map(({ key, replyAt }) => ({ key, replyAt })),
      })
    })
  }

  function toggleWatch(pr) {
    if (preview || !data || !data.viewerLogin) return Promise.resolve()
    const expectedViewer = data.viewerLogin
    const targetKey = pr.key
    const desired = !pr.watched
    return enqueue('watch', async () => {
      if (!data || !sameViewer(data.viewerLogin, expectedViewer)) return
      await send('POST', '/watch', {
        viewerLogin: expectedViewer,
        key: targetKey,
        watched: desired,
      })
    })
  }

  function pruneClosedWatched() {
    if (preview || !data || !data.viewerLogin) return Promise.resolve()
    const expectedViewer = data.viewerLogin
    return enqueue('watch', async () => {
      if (!data || !sameViewer(data.viewerLogin, expectedViewer)) return
      await send('POST', '/watch', {
        viewerLogin: expectedViewer,
        pruneClosed: true,
      })
    })
  }

  document.querySelectorAll('[data-view]').forEach((button) => {
    button.addEventListener('click', () => setView(button.dataset.view))
  })
  reposSelect.addEventListener('change', render)
  searchInput.addEventListener('input', render)
  byId('refresh').addEventListener('click', () => void refresh())
  byId('read-all').addEventListener('click', () => {
    void markRead((latest) => latest.prs.filter((pr) => pr.unread || pr.pending))
  })
  byId('prune-closed').addEventListener('click', () => void pruneClosedWatched())
  byId('mobile-back').addEventListener('click', () => {
    mobilePane = 'list'
    render()
    if (selectedKey) {
      const targetRow = [...prListEl.querySelectorAll('.pr-row')].find((node) => node.dataset.key === selectedKey)
      targetRow?.focus()
    }
  })

  document.addEventListener('keydown', (event) => {
    if (event.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(event.target.tagName)) return
    if (event.key !== 'j' && event.key !== 'k' && event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const shown = filterPrs()
    if (!shown.length) return
    const idx = shown.findIndex((pr) => pr.key === selectedKey)
    const step = event.key === 'j' || event.key === 'ArrowDown' ? 1 : -1
    const nextIdx = idx < 0 ? 0 : Math.min(shown.length - 1, Math.max(0, idx + step))
    if (shown[nextIdx] && shown[nextIdx].key !== selectedKey) {
      event.preventDefault()
      const focusWasInList = Boolean(document.activeElement && prListEl.contains(document.activeElement))
      selectedKey = shown[nextIdx].key
      render()
      detailPaneEl.scrollTop = 0
      const activeRow = prListEl.querySelector('.pr-row.selected')
      if (activeRow) {
        if (typeof activeRow.scrollIntoView === 'function') activeRow.scrollIntoView({ block: 'nearest' })
        if (focusWasInList && typeof activeRow.focus === 'function') activeRow.focus({ preventScroll: true })
      }
    }
  })

  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(max-width: 767px)')
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', () => {
        if (mq.matches) mobilePane = 'list'
        render()
      })
    }
  }

  window.damiao.onUpdate(() => {
    if (preview) return
    if (pendingOps > 0) {
      pendingUpdateReload = true
    } else {
      void enqueue('load', () => send('GET', '/inbox'))
    }
  })

  if (preview) {
    render()
  } else {
    void enqueue('load', () => send('GET', '/inbox')).then(() => refresh())
  }
</script>
</body>
</html>`
