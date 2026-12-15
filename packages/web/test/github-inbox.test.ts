import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { githubInboxUi } from '../../daemon/src/contexts/mini-app/github-inbox-ui.js'

function makeFixtureState(markup = '<img src=x onerror="window.injected=true">') {
  const now = new Date().toISOString()
  const older = new Date(Date.now() - 120_000).toISOString()
  const reply1 = {
    id: 'r1',
    author: 'reviewer',
    kind: 'review_comment',
    body: markup,
    createdAt: older,
    url: 'https://github.com/acme/web/pull/7#discussion_r99',
    path: 'packages/web/src/App.tsx',
    isResolved: false,
    isFromViewer: false,
  }
  const reply2 = {
    id: 'r2',
    author: 'alice',
    kind: 'comment',
    body: '> 引用第一行\n> 引用第二行\n\n请看这段：\n\n```ts\nconst safe = true\n  return safe\n```',
    bodyTruncated: true,
    createdAt: now,
    url: 'javascript:alert(1)',
    isFromViewer: false,
  }
  return {
    viewerLogin: 'damiao',
    repositories: ['acme/web', 'acme/api'],
    counts: { unread: 1, watched: 0, watchedUnread: 0, mine: 1, review: 1, all: 2 },
    watchedClosed: [] as string[],
    errors: [] as unknown[],
    syncedAt: now,
    prs: [
      {
        key: 'acme/web#7',
        repo: 'acme/web',
        number: 7,
        title: markup,
        author: 'damiao',
        headRefName: 'feat/inbox-v2',
        baseRefName: 'main',
        commentCount: 35,
        unresolvedThreadCount: 1,
        hasMoreReplies: true,
        url: 'javascript:alert(1)',
        updatedAt: now,
        replyAt: now,
        seenAt: null as string | null,
        unread: true,
        pending: false,
        watched: false,
        mine: true,
        review: false,
        ci: 'passing',
        reviewers: ['reviewer'],
        latestReply: reply2,
        recentReplies: [reply2, reply1],
        replies: [reply2, reply1],
      },
      {
        key: 'acme/api#12',
        repo: 'acme/api',
        number: 12,
        title: 'Add cursor pagination',
        author: 'bob',
        commentCount: 0,
        unresolvedThreadCount: 0,
        hasMoreReplies: false,
        url: 'https://github.com/acme/api/pull/12',
        updatedAt: older,
        replyAt: null as string | null,
        seenAt: null as string | null,
        unread: false,
        pending: false,
        watched: false,
        mine: false,
        review: true,
        ci: 'pending',
        reviewers: ['damiao'],
        latestReply: null,
        recentReplies: [],
        replies: [],
      },
    ],
  }
}

test('GitHub Inbox renders Master-Detail safely, parses Markdown code/quotes, distinguishes anchor labels, and supports watchlist switching', async () => {
  const markup = '<img src=x onerror="window.injected=true">'
  const state = makeFixtureState(markup)
  const calls: Array<{ method: string; path: string; body: unknown }> = []

  const dom = new JSDOM(githubInboxUi, {
    runScripts: 'dangerously',
    beforeParse(window) {
      Object.assign(window, {
        damiao: {
          previewOnly: false,
          async request(method: string, path: string, body?: unknown) {
            calls.push({ method, path, body })
            if (method === 'POST' && path === '/watch') {
              const req = body as { key?: string; watched?: boolean }
              for (const pr of state.prs) {
                if (pr.key === req.key) pr.watched = Boolean(req.watched)
              }
              state.counts.watched = state.prs.filter((pr) => pr.watched).length
              state.counts.watchedUnread = state.prs.filter((pr) => pr.watched && pr.unread).length
            }
            return { ok: true, body: structuredClone(state) }
          },
          onUpdate() {},
        },
      })
    },
  })

  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 30))
    const { document, MouseEvent } = dom.window

    const rows = [...document.querySelectorAll<HTMLElement>('.pr-row')]
    assert.equal(rows.length, 2)
    assert.equal(rows[0]!.querySelector('.row-title')?.textContent, markup)
    assert.equal(document.querySelector('img'), null)

    const titleLink = document.querySelector<HTMLAnchorElement>('.detail-title-link')!
    assert.equal(titleLink.href, 'https://github.com/acme/web/pull/7')
    assert.equal(titleLink.target, '_blank')
    assert.equal(titleLink.rel, 'noopener noreferrer')
    assert.ok(titleLink.querySelector('.title-tail svg'))
    const titleClick = new MouseEvent('click', { bubbles: true, cancelable: true })
    titleLink.dispatchEvent(titleClick)
    assert.equal(titleClick.defaultPrevented, false)

    // 30-reply cap indicator
    assert.match(document.querySelector('.timeline-sub')?.textContent ?? '', /仅展示最近 2 条/)

    // Comment timeline renders quotes, fenced code blocks with preserved indentation, truncation note & distinct aria-labels
    const commentCards = [...document.querySelectorAll<HTMLElement>('.comment-card')]
    assert.equal(commentCards.length, 2)
    assert.equal(commentCards[0]!.querySelector('.comment-body p')?.textContent, markup)
    assert.equal(commentCards[0]!.querySelector('.file-path')?.textContent, 'packages/web/src/App.tsx')
    const anchorLink1 = commentCards[0]!.querySelector<HTMLAnchorElement>('a.comment-link')!
    assert.equal(anchorLink1.href, 'https://github.com/acme/web/pull/7#discussion_r99')
    assert.equal(anchorLink1.getAttribute('aria-label'), '在 GitHub 查看此条评论')

    const anchorLink2 = commentCards[1]!.querySelector<HTMLAnchorElement>('a.comment-link')!
    assert.equal(anchorLink2.href, 'https://github.com/acme/web/pull/7')
    assert.equal(anchorLink2.getAttribute('aria-label'), '在 GitHub 打开此 PR')
    assert.equal(commentCards[1]!.querySelector('blockquote')?.textContent, '引用第一行\n引用第二行')
    assert.equal(commentCards[1]!.querySelector('pre code')?.textContent, 'const safe = true\n  return safe')
    assert.match(commentCards[1]!.querySelector('.comment-truncated')?.textContent ?? '', /正文过长已截断/)

    // Click star button on second PR (#12) to add it to watchlist
    rows[1]!.querySelector<HTMLButtonElement>('.star-btn')!.click()
    await new Promise<void>((resolve) => setTimeout(resolve, 30))
    const watchCall = calls.find((c) => c.method === 'POST' && c.path === '/watch')
    assert.deepEqual(JSON.parse(JSON.stringify(watchCall?.body)), { viewerLogin: 'damiao', key: 'acme/api#12', watched: true })
    assert.equal(document.getElementById('count-watched')?.textContent, '1')

    // Switch to "我的关注" tab and verify only watched PR (#12) is shown
    document.querySelector<HTMLButtonElement>('[data-view="watched"]')!.click()
    const watchedRows = [...document.querySelectorAll<HTMLElement>('.pr-row')]
    assert.equal(watchedRows.length, 1)
    assert.equal(watchedRows[0]!.dataset.key, 'acme/api#12')
    assert.equal(document.querySelector<HTMLAnchorElement>('.detail-title-link')?.href, 'https://github.com/acme/api/pull/12')

    assert.doesNotMatch(githubInboxUi, /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u20E3]/u)
  } finally {
    dom.window.close()
  }
})

test('B4: serialized write queue prevents /read or onUpdate from overwriting a saved /watch', async () => {
  const state = makeFixtureState('Safe title')
  const order: string[] = []
  let onUpdateCb: (() => void) | null = null
  let releaseWatch: (() => void) | null = null

  const dom = new JSDOM(githubInboxUi, {
    runScripts: 'dangerously',
    beforeParse(window) {
      Object.assign(window, {
        damiao: {
          previewOnly: false,
          async request(method: string, path: string, body?: unknown) {
            order.push(`${method} ${path}`)
            if (method === 'POST' && path === '/watch') {
              await new Promise<void>((resolve) => { releaseWatch = resolve })
              const req = body as { key?: string; watched?: boolean }
              for (const pr of state.prs) {
                if (pr.key === req.key) pr.watched = Boolean(req.watched)
              }
              state.counts.watched = state.prs.filter((pr) => pr.watched).length
              state.counts.watchedUnread = state.prs.filter((pr) => pr.watched && pr.unread).length
              return { ok: true, body: structuredClone(state) }
            }
            if (method === 'POST' && path === '/read') {
              for (const pr of state.prs) {
                pr.unread = false
                pr.seenAt = new Date().toISOString()
              }
              state.counts.unread = 0
              state.counts.watchedUnread = 0
              return { ok: true, body: structuredClone(state) }
            }
            return { ok: true, body: structuredClone(state) }
          },
          onUpdate(fn: () => void) { onUpdateCb = fn },
        },
      })
    },
  })

  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 30))
    const { document } = dom.window
    const starBtn = document.querySelectorAll<HTMLElement>('.pr-row')[1]!.querySelector<HTMLButtonElement>('.star-btn')!
    const readAllBtn = document.getElementById('read-all') as HTMLButtonElement

    // Trigger /watch, then immediately click read-all AND fire onUpdate while /watch is still in flight
    starBtn.click()
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    readAllBtn.click()
    onUpdateCb?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    // /read MUST NOT be sent while /watch is still pending
    assert.equal(order.filter((entry) => entry === 'POST /read').length, 0)

    // Release /watch -> queued /read runs next -> queued onUpdate GET /inbox runs after drain
    releaseWatch!()
    await new Promise<void>((resolve) => setTimeout(resolve, 40))

    const tail = order.slice(-3)
    assert.deepEqual(tail, ['POST /watch', 'POST /read', 'GET /inbox'])
    assert.equal(document.getElementById('count-watched')?.textContent, '1')
    assert.equal(document.getElementById('count-unread')?.textContent, '0')
    const updatedStar = document.querySelectorAll<HTMLElement>('.pr-row')[1]!.querySelector<HTMLButtonElement>('.star-btn')!
    assert.equal(updatedStar.getAttribute('aria-pressed'), 'true')
  } finally {
    dom.window.close()
  }
})

test('B5 & initial error: list star keyboard activation toggles watch without opening detail, row Enter/Space opens detail only, initial error clears loading text', async () => {
  const state = makeFixtureState('Safe title')
  const watchCalls: unknown[] = []

  const dom = new JSDOM(githubInboxUi, {
    runScripts: 'dangerously',
    beforeParse(window) {
      Object.assign(window, {
        damiao: {
          previewOnly: false,
          async request(method: string, path: string, body?: unknown) {
            if (method === 'POST' && path === '/watch') {
              watchCalls.push(body)
              const req = body as { key?: string; watched?: boolean }
              for (const pr of state.prs) {
                if (pr.key === req.key) pr.watched = Boolean(req.watched)
              }
              state.counts.watched = state.prs.filter((pr) => pr.watched).length
            }
            return { ok: true, body: structuredClone(state) }
          },
          onUpdate() {},
        },
      })
    },
  })

  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 30))
    const { document, KeyboardEvent } = dom.window
    const secondRow = document.querySelectorAll<HTMLElement>('.pr-row')[1]!
    const secondStar = secondRow.querySelector<HTMLButtonElement>('.star-btn')!

    // Pressing Enter or Space while focused on the star button must NOT be intercepted by row keydown or open PR #12
    secondStar.focus()
    const enterOnStar = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    secondStar.dispatchEvent(enterOnStar)
    assert.equal(enterOnStar.defaultPrevented, false)
    assert.equal(document.querySelector<HTMLAnchorElement>('.detail-title-link')?.href, 'https://github.com/acme/web/pull/7')
    const spaceOnStar = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
    secondStar.dispatchEvent(spaceOnStar)
    assert.equal(spaceOnStar.defaultPrevented, false)
    assert.equal(document.querySelector<HTMLAnchorElement>('.detail-title-link')?.href, 'https://github.com/acme/web/pull/7')

    // Native button activation triggers /watch only and still does not switch detail PR
    secondStar.click()
    await new Promise<void>((resolve) => setTimeout(resolve, 30))
    assert.equal(watchCalls.length, 1)
    assert.equal(document.querySelector<HTMLAnchorElement>('.detail-title-link')?.href, 'https://github.com/acme/web/pull/7')

    // Pressing Enter on the PR row itself opens PR #12 detail without triggering /watch
    const rowAfterRender = document.querySelectorAll<HTMLElement>('.pr-row')[1]!
    rowAfterRender.focus()
    const enterOnRow = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    rowAfterRender.dispatchEvent(enterOnRow)
    assert.equal(enterOnRow.defaultPrevented, true)
    assert.equal(watchCalls.length, 1)
    assert.equal(document.querySelector<HTMLAnchorElement>('.detail-title-link')?.href, 'https://github.com/acme/api/pull/12')
  } finally {
    dom.window.close()
  }

  // Initial load failure clears "正在加载…"
  const failDom = new JSDOM(githubInboxUi, {
    runScripts: 'dangerously',
    beforeParse(window) {
      Object.assign(window, {
        damiao: {
          previewOnly: false,
          async request() {
            return { ok: false, status: 500, body: { error: 'daemon offline' } }
          },
          onUpdate() {},
        },
      })
    },
  })
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 30))
    assert.equal(failDom.window.document.getElementById('result-count')?.textContent, '加载失败')
    assert.match(failDom.window.document.getElementById('notice-text')?.textContent ?? '', /daemon offline/)
  } finally {
    failDom.window.close()
  }
})

test('R2.3 & focus: queued watch, markRead, and pruneClosed cancel on Alice -> Bob account switch; keyboard nav restores focus and spaceless CJK title tail stays short', async () => {
  const aliceState = makeFixtureState('这是一个没有任何空格的超长中文标题用来验证箭头绑定不会导致整体溢出')
  aliceState.viewerLogin = 'alice'
  aliceState.watchedClosed = ['acme/web#99']
  aliceState.prs[0]!.watched = true
  aliceState.counts.watched = 1

  const bobState = makeFixtureState('Bob PR title')
  bobState.viewerLogin = 'bob'
  bobState.watchedClosed = ['acme/web#88']
  bobState.prs[0]!.watched = false
  bobState.counts.watched = 0

  let releaseSync: (() => void) | null = null
  const mutationsSent: Array<{ method: string; path: string; body: unknown }> = []
  let syncCalls = 0

  const dom = new JSDOM(githubInboxUi, {
    runScripts: 'dangerously',
    beforeParse(window) {
      Object.assign(window, {
        damiao: {
          previewOnly: false,
          async request(method: string, path: string, body?: unknown) {
            if (method === 'GET' && path === '/inbox') {
              return { ok: true, body: structuredClone(aliceState) }
            }
            if (method === 'POST' && path === '/sync') {
              syncCalls++
              if (syncCalls === 1) return { ok: true, body: structuredClone(aliceState) }
              await new Promise<void>((resolve) => { releaseSync = resolve })
              return { ok: true, body: structuredClone(bobState) }
            }
            mutationsSent.push({ method, path, body: JSON.parse(JSON.stringify(body ?? null)) })
            return { ok: true, body: structuredClone(bobState) }
          },
          onUpdate() {},
        },
      })
    },
  })

  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 40))
    const { document, KeyboardEvent } = dom.window

    // Non-blocking: spaceless CJK title keeps .title-tail short (<= 4 chars)
    const tailText = document.querySelector('.detail-title-link .title-tail')?.textContent ?? ''
    assert.ok([...tailText].length > 0 && [...tailText].length <= 4)

    // Non-blocking: ArrowDown when focus is in a PR row moves selection AND restores focus to the new active row
    const firstRow = document.querySelectorAll<HTMLElement>('.pr-row')[0]!
    firstRow.focus()
    assert.equal(document.activeElement, firstRow)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    const activeRowAfterKey = document.querySelector<HTMLElement>('.pr-row.selected')!
    assert.equal(activeRowAfterKey.dataset.key, 'acme/api#12')
    assert.equal(document.activeElement, activeRowAfterKey)

    // Switch to watched tab so #prune-closed is rendered, then start a /sync that will switch viewer Alice -> Bob
    document.querySelector<HTMLButtonElement>('[data-view="watched"]')!.click()
    document.getElementById('refresh')!.click()
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
    assert.ok(releaseSync, 'expected second /sync to be in flight')

    // Queue all 3 mutations while Alice's UI is visible during the pending /sync:
    // 1) toggleWatch, 2) markRead (read-all), 3) pruneClosedWatched
    document.querySelector<HTMLButtonElement>('.pr-row .star-btn')!.click()
    document.getElementById('read-all')!.click()
    document.getElementById('prune-closed')!.click()

    // Release /sync returning Bob's snapshot -> all 3 Alice-queued mutations MUST cancel and never send!
    releaseSync!()
    await new Promise<void>((resolve) => setTimeout(resolve, 40))

    assert.deepEqual(mutationsSent, [])
    assert.match(document.getElementById('sync-status')?.textContent ?? '', /@bob/)
    assert.equal(document.getElementById('count-watched')?.textContent, '0')
  } finally {
    dom.window.close()
  }
})

test('R3.2 DOM: renders truncated close-fence, 4-backtick nested fence with trailing spaces, and non-closing fence line cleanly', async () => {
  const now = new Date().toISOString()
  const state = makeFixtureState('Code fence boundary PR')
  state.prs[0]!.replies = [
    {
      id: 'close-overflow',
      author: 'frank',
      kind: 'comment',
      body: '```js\n' + 'x'.repeat(1188) + '\n```\n…',
      bodyTruncated: true,
      createdAt: new Date(Date.now() - 30_000).toISOString(),
      url: 'https://github.com/acme/web/pull/7#issuecomment-1',
      isFromViewer: false,
    },
    {
      id: 'nested-four',
      author: 'heidi',
      kind: 'comment',
      body: '````md\n```js\nconst nested = 1   \n```\n````',
      createdAt: new Date(Date.now() - 20_000).toISOString(),
      url: 'https://github.com/acme/web/pull/7#issuecomment-2',
      isFromViewer: false,
    },
    {
      id: 'close-with-prose',
      author: 'judy',
      kind: 'comment',
      body: '```js\nconst a = 1\n``` not a close\nconst b = 2   \n```',
      createdAt: now,
      url: 'https://github.com/acme/web/pull/7#issuecomment-3',
      isFromViewer: false,
    },
  ]

  const dom = new JSDOM(githubInboxUi, {
    runScripts: 'dangerously',
    beforeParse(window) {
      Object.assign(window, {
        damiao: {
          previewOnly: false,
          async request() {
            return { ok: true, body: structuredClone(state) }
          },
          onUpdate() {},
        },
      })
    },
  })

  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 30))
    const cards = [...dom.window.document.querySelectorAll<HTMLElement>('.comment-card')]
    assert.equal(cards.length, 3)

    // 1) Truncated close-fence: pre code has PURE code (no ``` or …), and … renders as prose outside <pre>
    const code1 = cards[0]!.querySelector('pre code')?.textContent ?? ''
    assert.equal(code1, 'x'.repeat(1188))
    assert.equal(code1.includes('```'), false)
    assert.equal(code1.includes('…'), false)
    assert.equal(cards[0]!.querySelector('.comment-body p')?.textContent, '…')

    // 2) 4-backtick outer fence preserves inner 3-backtick fence AND trailing spaces inside single <pre><code>
    const codes2 = cards[1]!.querySelectorAll('pre code')
    assert.equal(codes2.length, 1)
    assert.equal(codes2[0]!.textContent, '```js\nconst nested = 1   \n```')

    // 3) Line with non-whitespace text after ``` does NOT close fence
    const codes3 = cards[2]!.querySelectorAll('pre code')
    assert.equal(codes3.length, 1)
    assert.equal(codes3[0]!.textContent, 'const a = 1\n``` not a close\nconst b = 2   ')
  } finally {
    dom.window.close()
  }
})

test('R4.4 DOM: parses raw fences before Emoji stripping, enforces 0-3 space indent, and keeps unclosed trailing spaces', async () => {
  const now = new Date().toISOString()
  const state = makeFixtureState('R4.4 Fence Edge Cases')
  state.prs[0]!.replies = [
    {
      id: 'emoji-pseudo-close',
      author: 'mia',
      kind: 'comment',
      body: '```js\nfirst\n```' + String.fromCodePoint(0x1f512) + '\n  still code  \n```\nAfter',
      createdAt: new Date(Date.now() - 30_000).toISOString(),
      url: 'https://github.com/acme/web/pull/7#issuecomment-10',
      isFromViewer: false,
    },
    {
      id: 'indent-four-close',
      author: 'kate',
      kind: 'comment',
      body: '```js\n    ```\nstill code   \n```',
      createdAt: new Date(Date.now() - 20_000).toISOString(),
      url: 'https://github.com/acme/web/pull/7#issuecomment-11',
      isFromViewer: false,
    },
    {
      id: 'unclosed-trailing-ws',
      author: 'leo',
      kind: 'comment',
      body: '```js\nconst keep = 1  ',
      createdAt: now,
      url: 'https://github.com/acme/web/pull/7#issuecomment-12',
      isFromViewer: false,
    },
  ]

  const dom = new JSDOM(githubInboxUi, {
    runScripts: 'dangerously',
    beforeParse(window) {
      Object.assign(window, {
        damiao: {
          previewOnly: false,
          async request() {
            return { ok: true, body: structuredClone(state) }
          },
          onUpdate() {},
        },
      })
    },
  })

  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 30))
    const cards = [...dom.window.document.querySelectorAll<HTMLElement>('.comment-card')]
    assert.equal(cards.length, 3)

    // 1) Pseudo-close fence with U+1F512 stays inside ONE code block, Emoji stripped on textContent, "After" is prose
    const codes1 = cards[0]!.querySelectorAll('pre code')
    assert.equal(codes1.length, 1)
    assert.equal(codes1[0]!.textContent, 'first\n```\n  still code  ')
    assert.equal(cards[0]!.querySelector('.comment-body p')?.textContent, 'After')

    // 2) 4-space indented ``` stays inside ONE code block (does NOT close early)
    const codes2 = cards[1]!.querySelectorAll('pre code')
    assert.equal(codes2.length, 1)
    assert.equal(codes2[0]!.textContent, '    ```\nstill code   ')

    // 3) Unclosed code block preserves trailing 2 spaces on final line
    const codes3 = cards[2]!.querySelectorAll('pre code')
    assert.equal(codes3.length, 1)
    assert.equal(codes3[0]!.textContent, 'const keep = 1  ')
  } finally {
    dom.window.close()
  }
})
