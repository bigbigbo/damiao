import { definePrompt, noPromptInput } from './define.js'

export const modelConnectivityPrompt = definePrompt({
  id: 'model.connectivity',
  domain: 'model',
  description: 'Tiny explicit model connectivity probe with no user context.',
  inputSchema: noPromptInput,
  render: () => 'Reply with OK only.',
})
