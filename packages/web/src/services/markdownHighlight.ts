import type { HighlighterCore, ThemedToken } from 'shiki/core'

const theme = 'github-dark'
const loaders = {
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  dockerfile: () => import('shiki/langs/dockerfile.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  jsonc: () => import('shiki/langs/jsonc.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  lua: () => import('shiki/langs/lua.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  powershell: () => import('shiki/langs/powershell.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  shellscript: () => import('shiki/langs/shellscript.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  vue: () => import('shiki/langs/vue.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
}
type Language = keyof typeof loaders

const aliases: Readonly<Record<string, Language>> = {
  bash: 'shellscript', sh: 'shellscript', shell: 'shellscript', zsh: 'shellscript',
  js: 'javascript', cjs: 'javascript', mjs: 'javascript', ts: 'typescript', mts: 'typescript', cts: 'typescript',
  py: 'python', rb: 'ruby', rs: 'rust', kt: 'kotlin', kts: 'kotlin', yml: 'yaml', md: 'markdown',
  cs: 'csharp', 'c#': 'csharp', 'c++': 'cpp', docker: 'dockerfile', gql: 'graphql', ps1: 'powershell',
}

let highlighter: Promise<HighlighterCore> | undefined
const languages = new Map<string, Promise<void>>()

async function createHighlighter() {
  const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, { default: githubDark }] = await Promise.all([
    import('shiki/core'),
    import('shiki/engine/javascript'),
    import('shiki/themes/github-dark.mjs'),
  ])
  return createHighlighterCore({
    themes: [githubDark], langs: [],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  })
}

export async function highlightMarkdownCode(code: string, language: string): Promise<ThemedToken[][] | null> {
  const lang = Object.hasOwn(aliases, language) ? aliases[language]! : language as Language
  if (!Object.hasOwn(loaders, lang)) return null

  const engine = await (highlighter ??= createHighlighter().catch((error: unknown) => {
    highlighter = undefined
    throw error
  }))
  const grammar = languages.get(lang) ?? loaders[lang]().then(({ default: registrations }) =>
    engine.loadLanguage(...registrations),
  ).catch((error: unknown) => {
    languages.delete(lang)
    throw error
  })
  languages.set(lang, grammar)
  await grammar
  return engine.codeToTokensBase(code, { lang, theme })
}
