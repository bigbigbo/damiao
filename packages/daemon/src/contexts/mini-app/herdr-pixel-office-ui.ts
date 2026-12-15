export const herdrPixelOfficeUi = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Herdr 像素办公室</title>
<style>
  :root { color-scheme:light; --ink:#27231f; --muted:#635b51; --line:#e8e1d7; --paper:#faf8f4; }
  * { box-sizing:border-box; }
  [hidden] { display:none !important; }
  body { margin:0; color:var(--ink); background:var(--paper); font:13px/1.5 system-ui,sans-serif; }
  h1, h2, p { margin:0; }
  h1, h2 { font-size:14px; }
  button { color:inherit; font:inherit; cursor:pointer; }
  button:focus-visible, input:focus-visible { outline:2px solid #0e7490; outline-offset:2px; }
  button:disabled { opacity:.5; cursor:default; }
  .bar, .actions, .status, .legend, .roster-title { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
  .bar, .roster-title { justify-content:space-between; }
  .top { padding:9px clamp(10px,2vw,20px); border-bottom:1px solid var(--line); background:#fffdf9; }
  .button, .seat { border:1px solid var(--line); border-radius:6px; background:white; }
  .button { padding:3px 8px; font-size:12px; }
  .button:hover:not(:disabled):not([aria-pressed=true]), .seat:hover { background:#f4f4f5; }
  .button[aria-pressed=true], .seat[aria-pressed=true] { border-color:var(--ink); background:var(--ink); color:white; }
  .actions label, .stats, #notice, #clock { font-size:11px; color:var(--muted); }
  .mono { font-family:ui-monospace,monospace; }
  #connection { border:1px solid #a7f3d0; border-radius:100px; background:#ecfdf5; color:#065f46; padding:2px 7px; font-size:11px; }
  #connection.offline { border-color:#fde68a; background:#fffbeb; color:#92400e; }
  #error { margin-top:6px; color:#9f1239; }
  .layout { display:grid; align-items:start; }
  .office { min-width:0; padding:clamp(8px,2vw,20px); }
  @media (min-width:940px) { .layout { grid-template-columns:minmax(0,1fr) clamp(285px,28vw,360px); } #detail { position:sticky; top:0; border-left:1px solid var(--line); } }
  .scene { border:1px solid var(--line); border-radius:10px; overflow:hidden; background:white; }
  .stage { padding:clamp(4px,1vw,12px); background:#f4f4f5; }
  #canvas { display:block; width:100%; max-width:960px; height:auto; margin:auto; border-radius:5px; image-rendering:pixelated; }
  .legend { padding:7px 10px; border-top:1px solid var(--line); font-size:11px; color:var(--muted); }
  .legend span, .identity { display:flex; align-items:center; gap:5px; min-width:0; }
  .dot { width:7px; height:7px; flex:none; border-radius:1px; background:var(--dot,#71717a); }
  .working { --dot:#0891b2; } .blocked { --dot:#d97706; } .done { --dot:#059669; }
  .roster-title { margin:12px 0 7px; }
  #office, .rooms { display:grid; gap:10px; min-width:0; }
  .room, .front-desk { min-width:0; border-top:1px solid var(--line); padding-top:8px; }
  .room h3 { display:grid; grid-template-columns:auto minmax(0,1fr) auto; align-items:center; gap:8px; margin:0 0 6px; font-size:12px; }
  .room h3 .room-name { max-width:32vw; }
  .room-project, .room-count { font-size:11px; font-weight:400; color:var(--muted); }
  .room-count { padding:0 6px; border-radius:999px; background:#eee8df; }
  .seats { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(210px,100%),1fr)); gap:8px; }
  .seat { display:grid; grid-template-rows:18px 18px 16px; gap:2px; min-width:0; padding:6px 9px; text-align:left; }
  .front-desk .seat { grid-template-rows:18px 16px; background:#f6f1e8; }
  .front-desk .seat[aria-pressed=true] { background:var(--ink); }
  .seat .project, .seat .name, .seat small, .room-name, .room-project { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .seat small { color:var(--muted); }
  .seat[aria-pressed=true] small { color:#d4d4d8; }
  #detail { min-width:0; border-top:1px solid var(--line); background:white; }
  .detail-bar, .detail-body { padding:10px 14px; }
  .detail-bar { border-bottom:1px solid var(--line); }
  .detail-body { display:grid; gap:9px; }
  .cat { width:35px; height:28px; image-rendering:pixelated; }
  #seat-name, #project-name { overflow-wrap:anywhere; }
  #project-name { padding:8px 10px; border:1px solid var(--line); border-radius:7px; background:var(--paper); }
  #project-name span { display:block; color:var(--muted); font-size:11px; }
  #project-name strong { font-size:15px; }
  dl { display:grid; grid-template-columns:auto minmax(0,1fr); gap:5px 10px; margin:0; padding:8px 10px; border:1px solid var(--line); border-radius:7px; font-size:12px; }
  dt { color:var(--muted); }
  dd { margin:0; overflow-wrap:anywhere; }
  .terminal { margin:0; max-height:245px; overflow:auto; background:#18181b; color:#f4f4f5; padding:9px; border-radius:7px; white-space:pre-wrap; overflow-wrap:anywhere; font:11px/1.6 ui-monospace,monospace; }
</style>
</head>
<body>
<section class="top" aria-label="工位连接与快照">
  <div class="bar">
    <div class="status"><span id="connection" role="status">正在连接 Herdr</span><span id="stats" class="stats mono"></span></div>
    <div class="actions"><time id="clock" class="mono"></time><label><input id="poll" type="checkbox" checked> 自动刷新 · 5 秒</label><button id="refresh" class="button">刷新快照</button></div>
  </div>
  <p id="error" role="alert" hidden></p>
</section>
<main class="layout">
  <section class="office" aria-label="办公室工位">
    <div class="scene">
      <div class="stage"><canvas id="canvas" width="960" height="600" aria-label="像素办公室。也可以从工位清单选择成员。"></canvas></div>
      <div class="legend">
        <span class="working"><i class="dot"></i>工作中（双屏代码滚动）</span><span class="blocked"><i class="dot"></i>阻塞（像素警示）</span><span class="done"><i class="dot"></i>已完成（亮绿灯举手）</span><span><i class="dot"></i>茶水间端咖啡待命</span>
        <span id="pages" hidden><button id="previous" class="button" aria-label="上一页">上一页</button><span id="page-number" class="mono" aria-live="polite"></span><button id="next" class="button" aria-label="下一页">下一页</button></span>
      </div>
    </div>
    <div class="roster-title">
      <h2 id="roster-title">在岗成员</h2>
      <div class="actions" role="group" aria-label="按状态筛选">
        <button class="button" data-filter="all" aria-pressed="true">全部</button><button class="button" data-filter="working" aria-pressed="false">工作中</button><button class="button" data-filter="blocked" aria-pressed="false">阻塞</button><button class="button" data-filter="idle" aria-pressed="false">空闲</button>
      </div>
    </div>
    <p id="notice" role="status">正在同步 Herdr 工位…</p>
    <div id="office"></div>
  </section>
  <aside id="detail" aria-labelledby="detail-title">
    <div class="detail-bar bar"><h2 id="detail-title">工位实时检视栏</h2><button id="close" class="button" hidden>切回前台</button></div>
    <div id="reception" class="detail-body">
      <div class="identity"><canvas id="cat" class="cat" width="40" height="32" aria-hidden="true"></canvas><div><h2>前台</h2><p id="reception-status" class="stats">前台值守中</p></div></div>
      <p class="stats">点击像素工位或下方名单，查看项目和近期终端摘要。</p>
    </div>
    <div id="worker" class="detail-body" hidden>
      <h2 id="seat-name"></h2>
      <p id="project-name"><span>项目</span><strong id="project"></strong></p>
      <dl id="fields"></dl>
      <div class="bar"><strong>近期终端摘要</strong><button id="read" class="button">刷新输出</button></div>
      <pre id="output" class="terminal" tabindex="0" aria-live="polite"></pre>
    </div>
  </aside>
</main>
<script>
const OFFICE_SCENE_WIDTH = 480
const OFFICE_SCENE_HEIGHT = 300
const CANVAS_SCALE = 2
const AGENT_PALETTES = {
  agy: {
    key: 'agy',
    label: 'AGY',
    hair: '#1e293b',
    skin: '#f5cfa8',
    shirt: '#0e7490',
    shirtLight: '#22d3ee',
    pants: '#1e293b',
    accent: '#06b6d4',
  },
  codex: {
    key: 'codex',
    label: 'Codex',
    hair: '#27272a',
    skin: '#f3caa1',
    shirt: '#047857',
    shirtLight: '#34d399',
    pants: '#1f2937',
    accent: '#10b981',
  },
  claude: {
    key: 'claude',
    label: 'Claude',
    hair: '#451a03',
    skin: '#f6d2ad',
    shirt: '#b45309',
    shirtLight: '#f59e0b',
    pants: '#292524',
    accent: '#d97706',
  },
  cursor: {
    key: 'cursor',
    label: 'Cursor',
    hair: '#312e81',
    skin: '#f4cda6',
    shirt: '#4338ca',
    shirtLight: '#818cf8',
    pants: '#1e1b4b',
    accent: '#6366f1',
  },
  gemini: {
    key: 'gemini',
    label: 'Gemini',
    hair: '#1e3a8a',
    skin: '#f5d0aa',
    shirt: '#1d4ed8',
    shirtLight: '#60a5fa',
    pants: '#1e293b',
    accent: '#3b82f6',
  },
  pi: {
    key: 'pi',
    label: 'Pi',
    hair: '#18181b',
    skin: '#f5d1ac',
    shirt: '#27272a',
    shirtLight: '#71717a',
    pants: '#18181b',
    accent: '#3f3f46',
  },
  opencode: {
    key: 'opencode',
    label: 'OpenCode',
    hair: '#3f3f46',
    skin: '#f4cca6',
    shirt: '#0f766e',
    shirtLight: '#2dd4bf',
    pants: '#1f2937',
    accent: '#14b8a6',
  },
  secretary: {
    key: 'secretary',
    label: '秘书',
    hair: '#18181b',
    skin: '#f6d3af',
    shirt: '#18181b',
    shirtLight: '#52525b',
    pants: '#09090b',
    accent: '#18181b',
  },
}
const DEFAULT_AGENT_PALETTE = {
  key: 'worker',
  label: 'Worker',
  hair: '#3f3f46',
  skin: '#f3caa1',
  shirt: '#52525b',
  shirtLight: '#a1a1aa',
  pants: '#27272a',
  accent: '#71717a',
}
function getAgentPalette(agentKind) {
  const normalized = agentKind.trim().toLowerCase()
  if (Object.hasOwn(AGENT_PALETTES, normalized))
    return AGENT_PALETTES[normalized]
  if (normalized.includes('cursor'))
    return AGENT_PALETTES.cursor
  if (normalized.includes('claude'))
    return AGENT_PALETTES.claude
  if (normalized.includes('codex'))
    return AGENT_PALETTES.codex
  if (normalized.includes('agy') || normalized.includes('antigravity'))
    return AGENT_PALETTES.agy
  if (normalized.includes('gemini'))
    return AGENT_PALETTES.gemini
  if (normalized.includes('opencode'))
    return AGENT_PALETTES.opencode
  if (normalized.includes('pi'))
    return AGENT_PALETTES.pi
  return DEFAULT_AGENT_PALETTE
}
function computeOfficeSceneLayout(deskWorkers, loungeWorkers) {
  const secretaryRect = {
    id: 'secretary',
    kind: 'secretary',
    x: 162,
    y: 44,
    w: 156,
    h: 56,
    worker: null,
  }
  const deskSlots = []
  for (let index = 0; index < 6; index += 1) {
    const col = index % 3
    const row = Math.floor(index / 3)
    const worker = deskWorkers[index] ?? null
    deskSlots.push({
      id: worker ? worker.id : 'empty-desk-' + index,
      kind: 'desk',
      x: 24 + col * 106,
      y: 122 + row * 84,
      w: 92,
      h: 72,
      worker,
    })
  }
  const loungeSeats = loungeWorkers.map((worker, index) => {
    const col = index % 2
    const row = Math.floor(index / 2)
    return {
      id: worker.id,
      kind: 'lounge',
      x: 359 + col * 56,
      y: 161 + row * 60,
      w: 54,
      h: 57,
      worker,
    }
  })
  const allHitRects = [
    secretaryRect,
    ...deskSlots.filter((slot) => slot.worker !== null),
    ...loungeSeats,
  ]
  return { secretaryRect, deskSlots, loungeSeats, allHitRects }
}
function hitTestOfficeSeat(layout, sceneX, sceneY) {
  for (let i = layout.allHitRects.length - 1; i >= 0; i -= 1) {
    const rect = layout.allHitRects[i]
    if (sceneX >= rect.x
      && sceneX <= rect.x + rect.w
      && sceneY >= rect.y
      && sceneY <= rect.y + rect.h) {
      return rect.id
    }
  }
  return null
}
const SPRITE_TYPING_A = [
  '..HHHHHH..',
  '.HHHHHHHH.',
  '.HSSSSSSH.',
  '.HSEESESH.',
  '..SSSSSS..',
  '..CCWWCC..',
  '.LCCCCCCL.',
  'SCCCCCCCCS',
  '..CCCCCC..',
  '..PP..PP..',
]
const SPRITE_TYPING_B = [
  '..HHHHHH..',
  '.HHHHHHHH.',
  '.HSSSSSSH.',
  '.HSEESESH.',
  '..SSSSSS..',
  '..CCWWCC..',
  'SCCCCCCCCL',
  '.LCCCCCCCS',
  '..CCCCCC..',
  '..PP..PP..',
]
const SPRITE_BLOCKED = [
  '..HHHHHH..',
  '.HHHHHHHH.',
  '.HSSSSSSH.',
  '.HSEESESH.',
  '..SSSSSS..',
  'S.CCWWCC.S',
  'CLCCCCCCLC',
  '..CCCCCC..',
  '..CCCCCC..',
  '..PP..PP..',
]
const SPRITE_DONE_A = [
  '..HHHHHH.S',
  '.HHHHHHHH.',
  '.HSSSSSSHC',
  '.HSEESESHC',
  '..SSSSSSC.',
  '..CCWWCC..',
  '.LCCCCCC..',
  '.SCCCCCC..',
  '..PP..PP..',
  '..PP..PP..',
]
const SPRITE_DONE_B = [
  '..HHHHHHS.',
  '.HHHHHHHHC',
  '.HSSSSSSHC',
  '.HSEESESH.',
  '..SSSSSS..',
  '..CCWWCC..',
  '.LCCCCCC..',
  '.SCCCCCC..',
  '..PP..PP..',
  '..PP..PP..',
]
const SPRITE_COFFEE_A = [
  '..HHHHHH..',
  '.HHHHHHHH.',
  '.HSSSSSSH.',
  '.HSEESESH.',
  '..SSSSSS..',
  '..CCWWCC..',
  '.LCCCCCCM.',
  '.SCCCCCCMM',
  '..PP..PP..',
  '..PP..PP..',
]
const SPRITE_COFFEE_B = [
  '..HHHHHH..',
  '.HHHHHHHH.',
  '.HSSSSSSH.',
  '.HSEESESH.',
  '..SSSSSS..',
  '..CCWWCCM.',
  '.LCCCCCCMM',
  '.SCCCCCC..',
  '..PP..PP..',
  '..PP..PP..',
]
const SPRITE_PLANT = [
  '...GG..G..',
  '..GGGGGG..',
  '.GGLLGGGG.',
  '..GGGGGG..',
  '...GGGG...',
  '..TTTTTT..',
  '..TTTTTT..',
  '...TTTT...',
]
const SPRITE_ALERT_BANG = [
  '.AAAAAAAA.',
  'AAWWWWWWAA',
  'AAWWDDWWAA',
  'AAWWDDWWAA',
  'AAWWDDWWAA',
  'AAWWWWWWAA',
  'AAWWDDWWAA',
  '.AAAAAAAA.',
]
const SPRITE_DONE_CHECK = [
  '.GGGGGGGG.',
  'GGWWWWWWGG',
  'GGWWWWWGGG',
  'GGWWWWGGWG',
  'GGWGGGGGWG',
  'GGWWGGGGWG',
  'GGWWWGGWGG',
  '.GGGGGGGG.',
]
function drawPixelMatrix(ctx, matrix, originX, originY, pixelSize, colorMap) {
  for (let row = 0; row < matrix.length; row += 1) {
    const line = matrix[row]
    for (let col = 0; col < line.length; col += 1) {
      const ch = line[col]
      const color = colorMap[ch]
      if (!color)
        continue
      ctx.fillStyle = color
      ctx.fillRect(Math.round(originX + col * pixelSize), Math.round(originY + row * pixelSize), pixelSize, pixelSize)
    }
  }
}
function fitText(ctx, text, width) {
  if (ctx.measureText(text).width <= width) return text
  let prefix = ''
  for (const char of text) {
    if (ctx.measureText(prefix + char + '…').width > width) break
    prefix += char
  }
  return prefix + '…'
}
function drawSpeechBubble(ctx, centerX, bottomY, text, tone) {
  ctx.font = '7px ui-monospace, SFMono-Regular, Menlo, monospace'
  const label = fitText(ctx, text, 108)
  const measured = Math.ceil(ctx.measureText(label).width)
  const w = Math.max(36, Math.min(118, measured + 10))
  const h = 14
  const x = Math.max(4, Math.min(OFFICE_SCENE_WIDTH - w - 4, Math.round(centerX - w / 2)))
  const y = Math.max(4, Math.round(bottomY - h - 4))
  const border = tone === 'blocked'
    ? '#d97706'
    : tone === 'done'
      ? '#059669'
      : tone === 'working'
        ? '#0e7490'
        : tone === 'secretary'
          ? '#18181b'
          : '#71717a'
  const bg = tone === 'blocked'
    ? '#fffbeb'
    : tone === 'done'
      ? '#ecfdf5'
      : '#ffffff'
  ctx.fillStyle = border
  ctx.fillRect(x, y, w, h)
  ctx.fillStyle = bg
  ctx.fillRect(x + 1, y + 1, w - 2, h - 2)
  const tailX = Math.max(x + 4, Math.min(x + w - 8, Math.round(centerX - 2)))
  ctx.fillStyle = border
  ctx.fillRect(tailX, y + h, 4, 2)
  ctx.fillRect(tailX + 1, y + h + 2, 2, 1)
  ctx.fillStyle = bg
  ctx.fillRect(tailX + 1, y + h - 1, 2, 2)
  ctx.fillStyle = tone === 'blocked' ? '#92400e' : '#18181b'
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'center'
  ctx.fillText(label, Math.round(x + w / 2), Math.round(y + h / 2 + 0.5), w - 6)
}
function drawReticle(ctx, rect, color, dashed) {
  const { x, y, w, h } = rect
  ctx.fillStyle = color
  if (dashed) {
    for (let px = x; px < x + w; px += 6) {
      ctx.fillRect(px, y, 3, 1)
      ctx.fillRect(px, y + h - 1, 3, 1)
    }
    for (let py = y; py < y + h; py += 6) {
      ctx.fillRect(x, py, 1, 3)
      ctx.fillRect(x + w - 1, py, 1, 3)
    }
    return
  }
  const c = 8
  ctx.fillRect(x, y, c, 2)
  ctx.fillRect(x, y, 2, c)
  ctx.fillRect(x + w - c, y, c, 2)
  ctx.fillRect(x + w - 2, y, 2, c)
  ctx.fillRect(x, y + h - 2, c, 2)
  ctx.fillRect(x, y + h - c, 2, c)
  ctx.fillRect(x + w - c, y + h - 2, c, 2)
  ctx.fillRect(x + w - 2, y + h - c, 2, c)
}
function drawBookshelf(ctx, x, y) {
  ctx.fillStyle = '#57534e'
  ctx.fillRect(x, y, 36, 28)
  ctx.fillStyle = '#78716c'
  ctx.fillRect(x + 2, y + 2, 32, 24)
  ctx.fillStyle = '#44403c'
  ctx.fillRect(x + 2, y + 10, 32, 2)
  ctx.fillRect(x + 2, y + 19, 32, 2)
  const bookColors = ['#0e7490', '#b45309', '#047857', '#4338ca', '#52525b', '#be123c']
  for (let shelf = 0; shelf < 3; shelf += 1) {
    const rowY = y + 3 + shelf * 9
    for (let b = 0; b < 6; b += 1) {
      ctx.fillStyle = bookColors[(shelf * 3 + b) % bookColors.length]
      ctx.fillRect(x + 4 + b * 5, rowY, 4, 6)
    }
  }
}
function drawServerRack(ctx, x, y, tick) {
  ctx.fillStyle = '#18181b'
  ctx.fillRect(x, y, 28, 34)
  ctx.fillStyle = '#27272a'
  ctx.fillRect(x + 2, y + 2, 24, 30)
  for (let blade = 0; blade < 4; blade += 1) {
    const by = y + 4 + blade * 7
    ctx.fillStyle = '#3f3f46'
    ctx.fillRect(x + 4, by, 20, 5)
    ctx.fillStyle = '#18181b'
    ctx.fillRect(x + 6, by + 2, 8, 1)
    const activeA = (tick + blade) % 3 !== 0
    const activeB = (tick + blade * 2) % 4 === 0
    ctx.fillStyle = activeA ? '#10b981' : '#064e3b'
    ctx.fillRect(x + 17, by + 2, 2, 2)
    ctx.fillStyle = activeB ? '#38bdf8' : '#f59e0b'
    ctx.fillRect(x + 21, by + 2, 2, 2)
  }
}
function drawCoffeeCorner(ctx, tick) {
  ctx.fillStyle = '#edeae3'
  ctx.fillRect(354, 114, 118, 176)
  ctx.fillStyle = '#e5e0d5'
  for (let gy = 114; gy < 290; gy += 12) {
    for (let gx = 354; gx < 472; gx += 12) {
      if (((gx + gy) / 12) % 2 === 0) {
        ctx.fillRect(gx, gy, 12, 12)
      }
    }
  }
  ctx.fillStyle = '#d4d4d8'
  ctx.fillRect(354, 114, 1, 176)
  ctx.fillRect(354, 114, 118, 1)
  ctx.font = '7px ui-monospace, SFMono-Regular, Menlo, monospace'
  ctx.fillStyle = '#71717a'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'top'
  ctx.fillText('TEA LOUNGE', 407, 120)
  ctx.fillStyle = '#a8a29e'
  ctx.fillRect(362, 134, 98, 22)
  ctx.fillStyle = '#d6d3d1'
  ctx.fillRect(364, 136, 94, 10)
  ctx.fillStyle = '#78716c'
  ctx.fillRect(364, 146, 94, 8)
  const mx = 374
  const my = 122
  ctx.fillStyle = '#27272a'
  ctx.fillRect(mx, my, 20, 18)
  ctx.fillStyle = '#52525b'
  ctx.fillRect(mx + 2, my + 2, 16, 6)
  ctx.fillStyle = '#18181b'
  ctx.fillRect(mx + 4, my + 9, 12, 7)
  ctx.fillStyle = tick % 4 < 2 ? '#10b981' : '#34d399'
  ctx.fillRect(mx + 4, my + 4, 2, 2)
  ctx.fillStyle = '#f59e0b'
  ctx.fillRect(mx + 8, my + 4, 2, 2)
  ctx.fillStyle = '#fafafa'
  ctx.fillRect(mx + 7, my + 12, 5, 4)
  ctx.fillStyle = '#78350f'
  ctx.fillRect(mx + 8, my + 12, 3, 1)
  const steamShift = tick % 6
  ctx.fillStyle = 'rgba(255, 255, 255, 0.85)'
  ctx.fillRect(mx + 8 + (steamShift % 2), my - 2 - steamShift, 2, 2)
  ctx.fillRect(mx + 12 - (steamShift % 2), my - 5 - ((steamShift + 3) % 6), 2, 2)
  ctx.fillStyle = 'rgba(161, 161, 170, 0.55)'
  ctx.fillRect(mx + 10, my - 8 - ((steamShift + 1) % 5), 2, 2)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(410, 136, 6, 5)
  ctx.fillRect(418, 137, 6, 4)
  ctx.fillStyle = '#047857'
  ctx.fillRect(436, 135, 8, 6)
  ctx.fillStyle = '#34d399'
  ctx.fillRect(438, 137, 4, 2)
}
function drawCharacter(ctx, x, y, palette, pose, tick) {
  const frameB = tick % 2 === 1
  const matrix = pose === 'working'
    ? (frameB ? SPRITE_TYPING_B : SPRITE_TYPING_A)
    : pose === 'blocked'
      ? SPRITE_BLOCKED
      : pose === 'done'
        ? (frameB ? SPRITE_DONE_B : SPRITE_DONE_A)
        : (frameB ? SPRITE_COFFEE_B : SPRITE_COFFEE_A)
  const muted = pose === 'offline'
  const colors = {
    H: muted ? '#71717a' : palette.hair,
    S: muted ? '#d4d4d8' : palette.skin,
    E: '#09090b',
    C: muted ? '#a1a1aa' : palette.shirt,
    L: muted ? '#d4d4d8' : palette.shirtLight,
    P: muted ? '#52525b' : palette.pants,
    W: '#f4f4f5',
    M: '#ffffff',
  }
  drawPixelMatrix(ctx, matrix, x, y, 2, colors)
}
function drawCat(ctx, x, y, size, tick) {
  drawPixelMatrix(ctx, [
    '.....K...K..',
    '.....KK.KK..',
    '.....KKKKK..',
    '.....' + (tick % 23 === 22 ? 'KKKKK' : 'KEKEK') + '..',
    '.KK..KKKKK..',
    '.K..KKKKKKK.',
    '.KKKKKKKKKK.',
    '..KKKKKKKKK.',
  ], x, y, size, { K:'#18181b', E:'#f4f4f5' })
}
function drawSecretaryReception(ctx, rect, tick, selected, hovered, status) {
  const { x, y, w } = rect
  const thinking = status === 'working'
  ctx.fillStyle = '#e4e4e7'
  ctx.fillRect(x + 8, y + 6, w - 16, 46)
  drawCharacter(ctx, x + Math.round(w / 2) - 10, y + 4, AGENT_PALETTES.secretary,
    status === 'blocked' ? 'blocked' : 'working', thinking ? tick : 0)
  drawCat(ctx, x + 96, y + 15, 1, tick)
  ctx.fillStyle = '#27272a'
  ctx.fillRect(x + 12, y + 24, w - 24, 24)
  ctx.fillStyle = '#3f3f46'
  ctx.fillRect(x + 14, y + 26, w - 28, 7)
  ctx.fillStyle = '#18181b'
  ctx.fillRect(x + 14, y + 33, w - 28, 13)
  ctx.fillStyle = '#09090b'
  ctx.fillRect(x + 28, y + 17, 20, 12)
  ctx.fillStyle = thinking ? '#0891b2' : '#27272a'
  ctx.fillRect(x + 30, y + 19, 16, 8)
  if (thinking) {
    const offset = tick % 3
    ctx.fillStyle = '#67e8f9'
    ctx.fillRect(x + 32, y + 20 + offset, 10, 1)
    ctx.fillRect(x + 32, y + 23 + ((offset + 1) % 3), 8, 1)
  }
  ctx.fillStyle = '#52525b'
  ctx.fillRect(x + w - 34, y + 21, 8, 6)
  ctx.fillStyle = thinking ? '#38bdf8' : status === 'blocked' ? '#f59e0b' : '#10b981'
  ctx.fillRect(x + w - 32, y + 22, 4, 4)
  ctx.fillStyle = '#27272a'
  ctx.fillRect(x + 32, y + 36, w - 64, 8)
  ctx.font = '6px ui-monospace, SFMono-Regular, Menlo, monospace'
  ctx.fillStyle = '#e4e4e7'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('RECEPTION', Math.round(x + w / 2), y + 40.5)
  if (selected) {
    drawReticle(ctx, rect, '#18181b', false)
  }
  else if (hovered) {
    drawReticle(ctx, rect, '#52525b', true)
  }
}
function drawProjectName(ctx, name, center, top, width, rowHeight) {
  ctx.font = 'bold 8px system-ui, sans-serif'
  ctx.fillStyle = '#fafafa'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  if (ctx.measureText(name).width <= width) {
    ctx.fillText(name, center, top + rowHeight)
    return
  }
  let first = ''
  for (const char of name) {
    if (ctx.measureText(first + char).width > width) break
    first += char
  }
  const breakAt = first.lastIndexOf('-')
  if (breakAt > 0 && (breakAt >= first.length - 4 || ctx.measureText(name.slice(breakAt + 1)).width <= width)) {
    first = first.slice(0, breakAt + 1)
  }
  ctx.fillText(first, center, top + rowHeight / 2)
  ctx.fillText(fitText(ctx, name.slice(first.length), width), center, top + rowHeight * 1.5)
}
function drawWorkstation(ctx, rect, tick, selected, hovered) {
  const { x, y, w, h, worker } = rect
  const activity = worker?.activity ?? null
  ctx.fillStyle = '#d4d4d8'
  ctx.fillRect(x + 4, y + 20, w - 8, 22)
  ctx.fillStyle = '#a1a1aa'
  ctx.fillRect(x + 4, y + 18, w - 8, 20)
  ctx.fillStyle = '#e4e4e7'
  ctx.fillRect(x + 6, y + 20, w - 12, 14)
  ctx.fillStyle = '#27272a'
  ctx.fillRect(x + w - 16, y + 22, 9, 16)
  ctx.fillStyle = activity === 'working' ? '#10b981' : activity === 'blocked' ? '#f59e0b' : '#52525b'
  ctx.fillRect(x + w - 13, y + 25, 3, 2)
  const monY = y + 11
  for (let m = 0; m < 2; m += 1) {
    const mx = x + 12 + m * 24
    ctx.fillStyle = activity === 'blocked' ? '#b45309' : '#18181b'
    ctx.fillRect(mx, monY, 21, 13)
    ctx.fillStyle = activity ? '#09090b' : '#27272a'
    ctx.fillRect(mx + 2, monY + 2, 17, 9)
    ctx.fillStyle = '#52525b'
    ctx.fillRect(mx + 9, monY + 13, 3, 2)
    if (activity === 'working') {
      const codeColors = ['#22d3ee', '#34d399', '#fbbf24', '#a1a1aa']
      for (let line = 0; line < 4; line += 1) {
        const scrollIdx = (line + tick + m) % codeColors.length
        const lineW = 5 + ((line * 5 + tick * 2 + m * 3) % 10)
        ctx.fillStyle = codeColors[scrollIdx]
        ctx.fillRect(mx + 3, monY + 3 + line * 2, lineW, 1)
      }
    }
    else if (activity === 'blocked') {
      ctx.fillStyle = '#f59e0b'
      ctx.fillRect(mx + 4, monY + 4, 13, 2)
      ctx.fillStyle = '#fef3c7'
      ctx.fillRect(mx + 4, monY + 7, 9, 1)
    }
    else if (activity === 'done') {
      ctx.fillStyle = '#10b981'
      ctx.fillRect(mx + 4, monY + 5, 13, 2)
    }
  }
  ctx.fillStyle = '#52525b'
  ctx.fillRect(x + 62, y + 17, 5, 6)
  ctx.fillStyle =
    activity === 'done'
      ? '#10b981'
      : activity === 'blocked'
        ? (tick % 2 === 0 ? '#f59e0b' : '#d97706')
        : activity === 'working'
          ? '#38bdf8'
          : '#71717a'
  ctx.fillRect(x + 63, y + 16, 3, 3)
  ctx.fillStyle = '#3f3f46'
  ctx.fillRect(x + 24, y + 28, 22, 4)
  ctx.fillStyle = '#52525b'
  ctx.fillRect(x + 28, y + 40, 18, 12)
  ctx.fillStyle = '#3f3f46'
  ctx.fillRect(x + 30, y + 42, 14, 8)
  if (worker) {
    const palette = getAgentPalette(worker.agentKind)
    const pose = worker.activity === 'blocked'
      ? 'blocked'
      : worker.activity === 'done'
        ? 'done'
        : 'working'
    drawCharacter(ctx, x + 27, y + 29, palette, pose, tick)
    if (worker.activity === 'blocked') {
      const bobY = tick % 2 === 0 ? -2 : 0
      drawPixelMatrix(ctx, SPRITE_ALERT_BANG, x + 72, y + 3 + bobY, 1.5, {
        A: '#d97706',
        W: '#fef3c7',
        D: '#92400e',
      })
    }
    else if (worker.activity === 'done') {
      drawPixelMatrix(ctx, SPRITE_DONE_CHECK, x + 72, y + 3, 1.5, {
        G: '#059669',
        W: '#ecfdf5',
      })
    }
    const bubbleTone = worker.activity === 'blocked'
      ? 'blocked'
      : worker.activity === 'done'
        ? 'done'
        : 'working'
    drawSpeechBubble(ctx, x + Math.round(w / 2), y + 11, worker.speechBubble, bubbleTone)
    ctx.fillStyle = '#18181b'
    ctx.fillRect(x + 4, y + h - 20, w - 8, 18)
    ctx.fillStyle = palette.accent
    ctx.fillRect(x + 6, y + h - 16, 3, 10)
    drawProjectName(ctx, worker.projectName, x + w / 2 + 3, y + h - 20, w - 18, 9)
  }
  else {
    ctx.font = '6px ui-monospace, SFMono-Regular, Menlo, monospace'
    ctx.fillStyle = '#a1a1aa'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('OPEN SEAT', Math.round(x + w / 2), y + h - 8)
  }
  if (selected) {
    drawReticle(ctx, rect, '#18181b', false)
  }
  else if (hovered) {
    drawReticle(ctx, rect, '#52525b', true)
  }
}
function drawLoungeWorker(ctx, rect, tick, selected, hovered) {
  const worker = rect.worker
  if (!worker)
    return
  const { x, y, w, h } = rect
  const palette = getAgentPalette(worker.agentKind)
  const pose = worker.activity === 'offline' ? 'offline' : 'idle'
  ctx.fillStyle = 'rgba(24, 24, 27, 0.12)'
  ctx.fillRect(x + 17, y + 26, 18, 4)
  drawCharacter(ctx, x + 17, y + 7, palette, pose, tick)
  if (pose === 'idle') {
    const s = tick % 4
    ctx.fillStyle = 'rgba(255, 255, 255, 0.9)'
    ctx.fillRect(x + 36, y + 13 - s, 2, 2)
  }
  ctx.fillStyle = pose === 'offline' ? '#71717a' : '#27272a'
  ctx.fillRect(x + 1, y + h - 24, w - 2, 22)
  drawProjectName(ctx, worker.projectName, x + w / 2, y + h - 23, w - 5, 10)
  if (selected) {
    drawReticle(ctx, rect, '#18181b', false)
  }
  else if (hovered) {
    drawReticle(ctx, rect, '#52525b', true)
  }
}
function renderPixelOfficeFrame(ctx, layout, tick, selectedSeatId, hoveredSeatId, receptionStatus) {
  ctx.save()
  ctx.scale(CANVAS_SCALE, CANVAS_SCALE)
  ctx.imageSmoothingEnabled = false
  const tile = 12
  for (let ty = 42; ty < OFFICE_SCENE_HEIGHT; ty += tile) {
    for (let tx = 0; tx < OFFICE_SCENE_WIDTH; tx += tile) {
      const even = ((tx / tile) + Math.floor(ty / tile)) % 2 === 0
      ctx.fillStyle = even ? '#f4f4f5' : '#ececef'
      ctx.fillRect(tx, ty, tile, tile)
    }
  }
  ctx.fillStyle = '#e4e4e7'
  ctx.fillRect(0, 0, OFFICE_SCENE_WIDTH, 40)
  ctx.fillStyle = '#d4d4d8'
  ctx.fillRect(0, 38, OFFICE_SCENE_WIDTH, 4)
  ctx.fillStyle = '#d4d4d8'
  ctx.fillRect(154, 6, 172, 26)
  ctx.fillStyle = '#f8fafc'
  ctx.fillRect(156, 8, 52, 22)
  ctx.fillRect(214, 8, 52, 22)
  ctx.fillRect(272, 8, 52, 22)
  ctx.fillStyle = '#e2e8f0'
  ctx.fillRect(156, 22, 52, 8)
  ctx.fillRect(214, 22, 52, 8)
  ctx.fillRect(272, 22, 52, 8)
  drawBookshelf(ctx, 22, 8)
  drawBookshelf(ctx, 68, 8)
  ctx.fillStyle = '#27272a'
  ctx.fillRect(120, 12, 14, 14)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(122, 14, 10, 10)
  ctx.fillStyle = '#18181b'
  ctx.fillRect(126, 16, 2, 4)
  ctx.fillRect(126, 19, 4, 1)
  drawServerRack(ctx, 396, 6, tick)
  drawServerRack(ctx, 434, 6, tick + 2)
  const plantColors = { G: '#15803d', L: '#4ade80', T: '#b45309' }
  drawPixelMatrix(ctx, SPRITE_PLANT, 4, 46, 2, plantColors)
  drawPixelMatrix(ctx, SPRITE_PLANT, 332, 46, 2, plantColors)
  drawPixelMatrix(ctx, SPRITE_PLANT, 360, 266, 2, plantColors)
  drawCoffeeCorner(ctx, tick)
  drawSecretaryReception(ctx, layout.secretaryRect, tick, selectedSeatId === 'secretary', hoveredSeatId === 'secretary', receptionStatus)
  for (const slot of layout.deskSlots) {
    drawWorkstation(ctx, slot, tick, selectedSeatId !== null && slot.worker?.id === selectedSeatId, hoveredSeatId !== null && slot.worker?.id === hoveredSeatId)
  }
  for (const seat of layout.loungeSeats) {
    drawLoungeWorker(ctx, seat, tick, selectedSeatId !== null && seat.id === selectedSeatId, hoveredSeatId !== null && seat.id === hoveredSeatId)
  }
  ctx.restore()
}

const node = (id) => document.getElementById(id)
const preview = window.damiao.previewOnly
const statusLabels = { working:'工作中', blocked:'阻塞', idle:'空闲', done:'已完成', unknown:'状态未知' }
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
const canvas = node('canvas')
const ctx = canvas.getContext('2d')
let filter = 'all'
let current = null
let selected = 'secretary'
let hovered = null
let page = 0
let workingSeats = []
let loungeSeats = []
let scene
let signature = null
let loadPending = false
let updateQueued = false
let outputRevision = 0
let timer
let tick = 0
let lastTickAt = -180
let receptionStatus

function clean(value) {
  return String(value ?? '').replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200D\uFE0F\u20E3\u202A-\u202E\u2066-\u2069]/gu, '')
}

function element(tag, value = '', className = '') {
  const item = document.createElement(tag)
  item.textContent = clean(value)
  if (className) item.className = className
  return item
}

async function request(method, path, query) {
  const result = await window.damiao.request({ method, path, query })
  if (!result.ok) throw new Error(result.body?.error ?? result.error ?? '读取失败，请重试。')
  return result.body
}

function seatLabel(seat) { return seat.name || seat.pane_id }

function activeSeat() {
  for (const room of current?.workspaces ?? []) {
    const seat = room.seats.find((row) => row.pane_id === selected)
    if (seat) return { room, seat }
  }
  return null
}

function makeSeat(id, name, project, state, accent, status) {
  const button = element('button', '', 'seat ' + state)
  button.dataset.pane = id
  button.title = clean(project ? name + ' · ' + project : name)
  const identity = element('span', '', 'identity')
  const dot = element('i', '', 'dot')
  dot.style.setProperty('--dot', accent)
  identity.append(dot, element('span', name, 'name'))
  button.append(identity)
  if (project) button.append(element('strong', project, 'project'))
  button.append(element('small', status))
  button.addEventListener('click', () => selectSeat(id, true))
  return button
}

function draw() {
  if (ctx && scene) renderPixelOfficeFrame(ctx, scene, reducedMotion.matches ? 0 : tick, selected, hovered, receptionStatus)
}

function renderPage(nextPage = page) {
  const count = Math.max(1, Math.ceil(workingSeats.length / 6), Math.ceil(loungeSeats.length / 4))
  page = Math.max(0, Math.min(nextPage, count - 1))
  scene = computeOfficeSceneLayout(workingSeats.slice(page * 6, page * 6 + 6), loungeSeats.slice(page * 4, page * 4 + 4))
  node('pages').hidden = count === 1
  node('page-number').textContent = (page + 1) + ' / ' + count
  node('previous').disabled = page === 0
  node('next').disabled = page === count - 1
  hovered = null
  canvas.style.cursor = ''
  draw()
}

function selectSeat(id, fromRoster = false) {
  selected = id
  outputRevision++
  const deskIndex = workingSeats.findIndex((seat) => seat.id === id)
  const loungeIndex = loungeSeats.findIndex((seat) => seat.id === id)
  if (deskIndex >= 0) renderPage(Math.floor(deskIndex / 6))
  else if (loungeIndex >= 0) renderPage(Math.floor(loungeIndex / 4))
  renderSelection()
  if (activeSeat()) {
    void readOutput()
    if (fromRoster && matchMedia('(max-width:939px)').matches) node('detail').scrollIntoView({ block:'nearest' })
  }
}

function renderSelection() {
  const active = activeSeat()
  node('reception').hidden = Boolean(active)
  node('worker').hidden = !active
  node('close').hidden = !active
  for (const button of node('office').querySelectorAll('button[data-pane]')) {
    button.setAttribute('aria-pressed', String(button.dataset.pane === selected))
  }
  draw()
  if (!active) return
  const { room, seat } = active
  node('seat-name').textContent = clean(seatLabel(seat))
  node('project').textContent = clean(seat.projectName)
  node('fields').replaceChildren(...[
    ['类型', seat.agent], ['状态', statusLabels[seat.agent_status]], ['工作区', seat.workspaceLabel],
    ['Pane ID', seat.pane_id], ['工作目录', seat.cwd || room.checkout_path], ['终端标题', seat.terminal_title_stripped],
    ['可交互', seat.interactive_ready ? '就绪' : '未就绪'],
  ].flatMap(([label, value]) => [element('dt', label), element('dd', value || '无', label === 'Pane ID' ? 'mono' : '')]))
}

function renderOffice() {
  const rooms = (current?.workspaces ?? []).map((room) => ({
    ...room, seats: room.seats.filter((seat) => filter === 'all' || seat.agent_status === filter),
  })).filter((room) => room.seats.length)
  const next = JSON.stringify(rooms)
  if (signature !== next) {
    signature = next
    const workers = rooms.flatMap((room) => room.seats.map((seat) => ({
      id:seat.pane_id, activity:seat.agent_status === 'unknown' ? 'offline' : seat.agent_status,
      agentKind:seat.agent, projectName:clean(seat.projectName), speechBubble:statusLabels[seat.agent_status],
    })))
    workingSeats = workers.filter((seat) => seat.activity !== 'idle' && seat.activity !== 'offline')
    loungeSeats = workers.filter((seat) => seat.activity === 'idle' || seat.activity === 'offline')
    renderPage()
    const focusedPane = document.activeElement?.dataset.pane
    const frontDesk = element('div', '', 'front-desk seats')
    frontDesk.append(makeSeat('secretary', '前台', '', 'working', '#18181b', '接待台'))
    const roster = element('div', '', 'rooms')
    roster.append(...rooms.map((room) => {
      const section = element('section', '', 'room')
      const seats = element('div', '', 'seats')
      seats.append(...room.seats.map((seat) => makeSeat(seat.pane_id, seatLabel(seat), seat.projectName, seat.agent_status,
        getAgentPalette(seat.agent).accent, seat.agent + ' · ' + statusLabels[seat.agent_status])))
      const heading = element('h3')
      const name = element('span', room.label, 'room-name')
      const projects = element('span', room.projectName || [...new Set(room.seats.map((seat) => seat.projectName))].join('、'), 'room-project')
      name.title = name.textContent
      projects.title = projects.textContent
      heading.append(name, projects, element('span', room.seats.length + ' 人', 'room-count'))
      section.append(heading, seats)
      return section
    }))
    node('office').replaceChildren(frontDesk, roster)
    if (focusedPane) [...node('office').querySelectorAll('button[data-pane]')]
      .find((button) => button.dataset.pane === focusedPane)?.focus({ preventScroll:true })
  }
  const count = workingSeats.length + loungeSeats.length
  node('roster-title').textContent = '在岗成员 (' + (count + 1) + ')'
  node('notice').hidden = count > 0
  node('notice').textContent = preview ? '只读预览。启用后可以查看实时工位。'
    : !current?.available ? clean(current?.reason || 'Herdr 暂不可用。')
    : current.counts.total ? '这个筛选条件下没有工位。' : '检测到 Coding Agent 后会显示工位。'
  renderSelection()
}

function render(data) {
  const previousSeat = activeSeat()?.seat
  current = data
  const nextSeat = activeSeat()?.seat
  if (previousSeat && (!nextSeat || nextSeat.name !== previousSeat.name || nextSeat.agent !== previousSeat.agent)) {
    selected = 'secretary'
    outputRevision++
  }
  const { working, blocked, done, idle } = data.counts
  node('stats').textContent = '工作中 ' + working + ' · 阻塞 ' + blocked + ' · 已完成 ' + done + ' · 空闲 ' + idle
  node('connection').classList.toggle('offline', !data.available)
  node('connection').textContent = data.available ? 'Herdr 运行中' : 'Herdr 离线'
  node('clock').dateTime = data.refreshedAt
  node('clock').textContent = '更新于 ' + new Date(data.refreshedAt).toLocaleTimeString('zh-CN', { hour12:false })
  receptionStatus = data.workspaces.flatMap((room) => room.seats).find((seat) => seat.agent === 'pi' && seat.name === 'damiao')?.agent_status
  node('reception-status').textContent = !data.available ? '等待 Herdr 连接'
    : receptionStatus === 'working' ? '思考回复中' : receptionStatus === 'blocked' ? '等待处理' : '前台值守中'
  renderOffice()
}

async function load(manual = false) {
  if (preview || loadPending) return
  loadPending = true
  node('refresh').disabled = true
  try {
    render(await request(manual ? 'POST' : 'GET', manual ? '/refresh' : '/snapshot'))
    node('error').hidden = true
  } catch (error) {
    node('error').textContent = clean(error.message)
    node('error').hidden = false
    node('connection').textContent = current ? '刷新失败 · 显示上次快照' : '读取失败'
    node('connection').classList.add('offline')
    if (!current) renderOffice()
  } finally {
    loadPending = false
    node('refresh').disabled = false
    if (updateQueued) {
      updateQueued = false
      void load()
    }
  }
}

async function readOutput() {
  const active = activeSeat()
  if (!active) return
  const revision = ++outputRevision
  node('read').disabled = true
  node('output').textContent = '正在读取近期输出…'
  try {
    const result = await request('GET', '/agent-output', { target:active.seat.pane_id })
    if (revision === outputRevision) node('output').textContent = clean(result.output) || '终端暂无近期输出。'
  } catch (error) {
    if (revision === outputRevision) node('output').textContent = clean(error.message)
  } finally {
    if (revision === outputRevision) node('read').disabled = false
  }
}

function schedule() {
  clearInterval(timer)
  if (!preview && node('poll').checked && !document.hidden) timer = setInterval(() => void load(), 5000)
}

function canvasHit(event) {
  if (!scene) return null
  const bounds = canvas.getBoundingClientRect()
  return hitTestOfficeSeat(scene, (event.clientX - bounds.left) * OFFICE_SCENE_WIDTH / bounds.width,
    (event.clientY - bounds.top) * OFFICE_SCENE_HEIGHT / bounds.height)
}

canvas.addEventListener('pointermove', (event) => {
  const hit = canvasHit(event)
  if (hit === hovered) return
  hovered = hit
  canvas.style.cursor = hit ? 'pointer' : ''
  draw()
})
canvas.addEventListener('pointerleave', () => { hovered = null; draw() })
canvas.addEventListener('click', (event) => {
  const hit = canvasHit(event)
  if (hit) selectSeat(hit)
})
function animate(now) {
  if (!reducedMotion.matches && now - lastTickAt >= 180) {
    tick++
    lastTickAt = now
    draw()
  }
  requestAnimationFrame(animate)
}
requestAnimationFrame(animate)
reducedMotion.addEventListener('change', draw)
const catContext = node('cat').getContext('2d')
if (catContext) drawCat(catContext, 1, 1, 3, 0)

for (const button of document.querySelectorAll('[data-filter]')) {
  button.addEventListener('click', () => {
    filter = button.dataset.filter
    page = 0
    for (const choice of document.querySelectorAll('[data-filter]')) choice.setAttribute('aria-pressed', String(choice === button))
    renderOffice()
    renderPage(0)
  })
}
node('previous').addEventListener('click', () => renderPage(page - 1))
node('next').addEventListener('click', () => renderPage(page + 1))
node('refresh').addEventListener('click', () => void load(true))
node('read').addEventListener('click', () => void readOutput())
node('poll').addEventListener('change', schedule)
document.addEventListener('visibilitychange', schedule)
node('close').addEventListener('click', () => {
  const closedPane = selected
  selectSeat('secretary')
  const desk = [...node('office').querySelectorAll('button[data-pane]')].find((button) => button.dataset.pane === closedPane)
  const focusTarget = desk || node('office').querySelector('button')
  focusTarget?.focus({ preventScroll:true })
})
window.damiao.onUpdate((notice) => {
  if (notice.appId !== 'herdr-pixel-office' || preview) return
  if (loadPending) updateQueued = true
  else void load()
})
renderPage()
if (preview) {
  node('connection').textContent = '只读预览'
  node('poll').disabled = true
  node('refresh').disabled = true
  renderOffice()
} else {
  void load()
  schedule()
}
</script>
</body>
</html>`
