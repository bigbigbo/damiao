import { ValidationError } from '@damiao/contracts'

export function validateAndEscapeLiteralSecret(raw: string): string {
  if (/[\x00-\x1f\x7f-\x9f]/.test(raw)) {
    throw new ValidationError({ message: '密钥不能包含控制字符或换行符。' })
  }
  const trimmed = raw.trim()
  if (!trimmed) throw new ValidationError({ message: '密钥不能为空。' })
  if (trimmed.startsWith('!')) throw new ValidationError({ message: '不允许保存命令型凭据。' })
  return trimmed.replaceAll('$', () => '$$')
}
