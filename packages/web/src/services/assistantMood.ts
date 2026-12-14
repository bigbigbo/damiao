export type MiloMood = 'idle' | 'thinking' | 'replying' | 'resting'

export const miloMoodLabel: Record<MiloMood, string> = {
  idle: '待命',
  thinking: '思考中',
  replying: '回复中',
  resting: '等待连接',
}
