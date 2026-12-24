export type ChatAmbientMode = 'idle' | 'listening' | 'ambient'

export function resolveChatAmbientMode({
  isRunning,
  isFocused,
}: {
  readonly isRunning: boolean
  readonly isFocused: boolean
}): ChatAmbientMode {
  if (isRunning) return 'ambient'
  if (isFocused) return 'listening'
  return 'idle'
}
