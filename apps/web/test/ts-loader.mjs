import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const glassSource = new URL('../src/components/liquid-glass/', import.meta.url).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@tanstack/router-core/isServer') {
      // Let Router detect the DOM at runtime when a Node test mounts it in jsdom.
      return nextResolve(specifier, { ...context, conditions: [...context.conditions, 'development'] })
    }
    const parent = context.parentURL
    // The verbatim upstream sources use Vite-style extensionless imports.
    const sourcePath = specifier.endsWith('.js') ? specifier.slice(0, -3)
      : parent?.startsWith(glassSource) && specifier.startsWith('./') ? specifier
      : null
    if (sourcePath && parent?.startsWith('file://')) {
      for (const extension of ['.ts', '.tsx']) {
        const candidate = new URL(`${sourcePath}${extension}`, parent)
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context)
        }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file://') && url.endsWith('.tsx')) {
      const filename = fileURLToPath(url)
      const source = readFileSync(filename, 'utf8')
      const transpiled = ts.transpileModule(source, {
        fileName: filename,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      })
      return {
        format: 'module',
        shortCircuit: true,
        source: transpiled.outputText,
      }
    }
    return nextLoad(url, context)
  },
})
