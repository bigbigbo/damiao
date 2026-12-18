import assert from 'node:assert/strict'
import test from 'node:test'
import { summarizeHerdrFocusLabel } from '../src/contexts/brain/infra.js'

test('summarizeHerdrFocusLabel keeps short goals and cleanly trims verbose Herdr goals', () => {
  assert.equal(summarizeHerdrFocusLabel('修复 BLUE-10592 购物车顶部提示'), '修复 BLUE-10592 购物车顶部提示')

  const verbose = '修复 BLUE-10592：彻底移除 PR #2376 引入的 placement="above-footer" 底部遮挡问题，将 OfferAppliedAlert 在 Autoship 与 OTP 两个 Cart Drawer 中改为顶部真正固定悬浮（滚动全程可见、不遮挡 Header 和底部 ADD A PROMO），并通过完整单测；开发完成后由独立 Reviewer 交叉评审。'
  const summarized = summarizeHerdrFocusLabel(verbose)
  assert.equal(summarized, '修复 BLUE-10592：彻底移除 PR #2376 引入的 placement="above-footer" 底部遮挡问题')
  assert.ok(summarized.length <= 72)

  const sentence = '完成 Proactive vNext 合并与推送。随后清理隔离 worktree 并重启 Damiao 服务，确认新数据库升级到 v25 且 gemini-decision-2 正常运行。'
  assert.equal(summarizeHerdrFocusLabel(sentence), '完成 Proactive vNext 合并与推送')
})
