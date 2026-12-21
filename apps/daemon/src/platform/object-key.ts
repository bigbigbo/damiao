/** Exactly one PR URL, optionally followed by its own path, query, or fragment. */
const GH_PR_URL = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#][\w\-.~/?#=&%+]*)?\.?$/i
const GH_PR_REF = /^(?:(?:gh|github):)?(?:pr:)?([\w.-]+\/[\w.-]+)#(\d+)$/i
const JIRA = /^(?:jira:)?(?:https?:\/\/\S+\/browse\/)?([A-Z][A-Z0-9]{0,9}-\d{1,7})$/i

/** Canonical lower-case key for historical object references. */
export function normalizeObjectKey(raw: string): string | null {
  const value = raw.trim().replace(/^`|`$/g, '').replace(/\s+/g, '')
  if (!value) return null
  const url = GH_PR_URL.exec(value)
  if (url) return `gh:pr:${url[1]}#${url[2]}`.toLowerCase()
  const ci = /^gh:ci:([\w.-]+\/[\w.-]+)#(\d+)$/i.exec(value)
  if (ci) return `gh:ci:${ci[1]}#${ci[2]}`.toLowerCase()
  const pr = GH_PR_REF.exec(value)
  if (pr) return `gh:pr:${pr[1]}#${pr[2]}`.toLowerCase()
  const jira = JIRA.exec(value)
  if (jira) return `jira:${jira[1]}`.toLowerCase()
  return /^[a-z][\w-]*:.*[^:\s]$/i.test(value) ? value.toLowerCase() : null
}
