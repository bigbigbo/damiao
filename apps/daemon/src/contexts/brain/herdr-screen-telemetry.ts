const amount = String.raw`\d+(?:\.\d+)?`
const duration = `${amount}[ \t]*(?:ms|h|m|s)`
const elapsed = new RegExp(`^${duration}(?:[ \t]+${duration}){0,3}$`, 'u')
const clock = /^\d{2}:[0-5]\d:[0-5]\d$/u
const counter = new RegExp(`^${amount}(?:[kKmMbB]?[ \t]+tok(?:ens?)?|[ \t]*[KMGT]i?B|[ \t]*%)$`, 'u')
const sessionUsage = new RegExp(`^(Session:[ \t]+)${amount}([ \t]+AIC[ \t]+used)$`, 'u')
const spinner = /^[ \t]*[\u2801-\u28ff](?:[ \t]+|$)/u
const optionPrefix = /^[ \t]*(?:[>❯›▶][ \t]*)?(?:\d+[.):]|[A-Za-z][.)]|\[[ A-Za-z0-9]\]|[-+*])[ \t]+|^[ \t]*[>❯›▶][ \t]*/u
const separator = /((?<!\S)[·|](?!\S))/u
const reading = '\0' // Not present in ANSI-stripped screen text.

function isReading(field: string) {
  return field.length <= 128 && field.split(',').every((part) => {
    const value = part.trim()
    return elapsed.test(value) || clock.test(value) || counter.test(value)
  })
}

function normalizeField(field: string) {
  const value = field.trim()
  if (isReading(value)) return reading
  const usage = value.length <= 128 && sessionUsage.exec(value)
  return usage ? `${usage[1]}${reading}${usage[2]}` : field
}

export function normalizeHerdrScreenLine(raw: string): string {
  const line = raw.trimEnd()
  const option = optionPrefix.exec(line)
  if (option) {
    // Inside a menu label, only a padded right-hand time column is telemetry.
    const label = line.slice(option[0].length)
    const columns = label.split(/([ \t]{2,}|\t)/u)
    const last = columns.at(-1)!
    if (columns.length < 3 || isReading(label) || last.length > 128 || !(elapsed.test(last) || clock.test(last))) return line
    return option[0] + columns.slice(0, -2).join('') + reading
  }

  const body = line.replace(spinner, '')
  if (!body && body !== line) return reading
  const whole = normalizeField(body)
  if (whole !== body) return whole

  const fields = body.split(separator)
  // Bordered tables with multiple cells can contain measurements as data.
  if (fields.length > 5 && body.trimStart().startsWith('|') && body.endsWith('|')) return line
  let changed = false
  for (let index = 2; index < fields.length; index += 2) {
    const field = fields[index]!
    const normalized = normalizeField(field)
    fields[index] = normalized
    changed ||= normalized !== field
  }
  return changed ? fields.join('') : line
}
