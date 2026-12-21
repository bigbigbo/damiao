export type DamiaoMood = 'idle' | 'thinking' | 'replying' | 'resting'

export const damiaoMoodLabel: Record<DamiaoMood, string> = {
  idle: '待命',
  thinking: '思考中',
  replying: '回复中',
  resting: '等待连接',
}
