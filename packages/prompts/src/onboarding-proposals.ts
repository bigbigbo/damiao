import { Schema } from 'effect'
import { definePrompt } from './define.js'

export const onboardingProposalInstructions = definePrompt({
  id: 'onboarding.proposals', domain: 'onboarding', description: 'Rules for conversational configuration previews',
  inputSchema: Schema.Struct({
    pending: Schema.Array(Schema.Struct({
      kind: Schema.Literals(['profile_update', 'orchestration_setup']),
      id: Schema.String, version: Schema.Int, editable: Schema.Boolean,
    })),
  }),
  render: ({ pending }) => [
    'When the user wants to settle your name, tone, their preferred form of address or collaboration preferences, use propose_profile_update once you have enough information.',
    'When the user wants to set up subagent orchestration or save dispatch rules, use propose_orchestration_setup. Keep runtime availability, skill enablement and CLI login separate; do not assume installed means logged in.',
    'These tools create a preview for user confirmation, never write the configuration. Do not ask the user to write Markdown or navigate to settings instead. Never write these configuration files directly to bypass confirmation.',
    'Keep unrelated existing preferences. When explicitly refining a previous draft, supply its decision ID and version as supersedes. Do not guess the ID, replace unrelated drafts, or claim the draft has taken effect.',
    ...(pending.length ? [`Pending main-conversation drafts (only editable drafts can be superseded): ${JSON.stringify(pending)}`] : []),
  ].join('\n'),
})

export const onboardingProposalToolPrompt = definePrompt({
  id: 'onboarding.proposal-tool', domain: 'onboarding', description: 'Tool descriptions and user-facing preview lead-ins',
  inputSchema: Schema.Struct({
    kind: Schema.Literals(['profile', 'orchestration']),
    usage: Schema.Literals(['description', 'message']),
  }),
  render: ({ kind, usage }) => usage === 'description'
    ? kind === 'profile'
      ? 'Propose assistant name and tone, and the user’s form of address and short collaboration preferences. Creates a versioned preview only.'
      : 'Propose orchestration rules and an optional Herdr skill enablement. Creates a versioned preview only; does not start or install Herdr.'
    : kind === 'profile' ? '我把称呼、语气和协作偏好整理成了草稿。你确认后才会写入。'
      : '我把子代理编排规则整理成了草稿。你可以只保存规则，也可以同时启用 Herdr 派工技能。',
})
