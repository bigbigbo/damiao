export function sanitizeProofSegment(value: string, limit: number): string {
  const text = value
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\[([^\]\n]*)\]\s*(?:\([^)]*\)|\[[^\]]*\])/gu, '$1')
    .replace(/https?:\/\/[^\s<>()\[\]。！？、，；]*/giu, '')
    .replace(/[<>]/gu, '')
    .replace(/https?:\/\//giu, '')
    .replace(/\]\s*(?:\(|\[)/gu, ' ')
    .replace(/[。！？]|[.!?](?=\s)/gu, '；')
    .replace(/\s+/gu, ' ')
    .trim()
  return text.length > limit ? `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '').trimEnd()}…` : text
}
