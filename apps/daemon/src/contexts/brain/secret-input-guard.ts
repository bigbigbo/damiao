import { ValidationError } from '@damiao/contracts'

const controlCharacter = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/

export function validateAndEscapeLiteralSecret(raw: string): string {
  if (controlCharacter.test(raw)) {
    throw new ValidationError({ message: '密钥不能包含控制字符或换行符。' })
  }

  const trimmed = raw.trim()
  if (!trimmed) throw new ValidationError({ message: '密钥不能为空。' })
  if (trimmed.startsWith('!')) throw new ValidationError({ message: '不允许保存命令型凭据。' })
  return trimmed.replaceAll('$', () => '$$')
}

export function validatePromptText(raw: string, allowEmpty: boolean): string {
  if (controlCharacter.test(raw)) throw new ValidationError({ message: '输入内容不能包含控制字符或换行符。' })
  const trimmed = raw.trim()
  if (!allowEmpty && !trimmed) throw new ValidationError({ message: '此项为必填内容。' })
  if (trimmed.startsWith('!')) throw new ValidationError({ message: '输入内容不能以 "!" 开头。' })
  return trimmed
}
