import type { JsonValue } from '@damiao/contracts'

export const MINI_APP_SANDBOX_ATTR = 'allow-scripts'
export const TRUSTED_BUILTIN_POPUP_SANDBOX_ATTR = 'allow-scripts allow-popups allow-popups-to-escape-sandbox'

export function getMiniAppSandboxAttr(
  options?: { readonly trustedBuiltinPopups?: boolean; readonly previewOnly?: boolean },
): string {
  if (options?.previewOnly) return MINI_APP_SANDBOX_ATTR
  return options?.trustedBuiltinPopups === true ? TRUSTED_BUILTIN_POPUP_SANDBOX_ATTR : MINI_APP_SANDBOX_ATTR
}

export const MINI_APP_BRIDGE_CHANNEL = 'damiao:mini-app'

export const MINI_APP_IFRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ')

export function createSandboxNonce(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().replace(/-/g, '')
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
}

export interface BridgeRpcRequestMessage {
  readonly kind: 'rpc:request'
  readonly requestId: string
  readonly method: string
  readonly path: string
  readonly query?: Record<string, string>
  readonly body?: JsonValue
}

export interface BridgeRuntimeErrorMessage {
  readonly kind: 'rpc:runtime_error'
  readonly message: string
}

export type ParsedBridgeMessage = BridgeRpcRequestMessage | BridgeRuntimeErrorMessage

const githubPullRequestUrl = /^https:\/\/github\.com\/[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}\/)[a-z0-9_.-]{1,100}\/pull\/[1-9]\d*(?:#[a-z0-9_-]{1,80})?$/i

export function isSafeGithubPrUrl(url: string): boolean {
  return githubPullRequestUrl.test(url)
}

export function parseBridgeMessage(raw: unknown, expectedNonce: string): ParsedBridgeMessage | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const data = raw as Record<string, unknown>
  if (data.channel !== MINI_APP_BRIDGE_CHANNEL) return null
  if (typeof data.nonce !== 'string' || data.nonce !== expectedNonce) return null

  if (data.type === 'rpc:request') {
    if (
      typeof data.requestId !== 'string'
      || data.requestId.length === 0
      || typeof data.method !== 'string'
      || typeof data.path !== 'string'
    ) {
      return null
    }
    const query: Record<string, string> = {}
    if (typeof data.query === 'object' && data.query !== null && !Array.isArray(data.query)) {
      for (const [k, v] of Object.entries(data.query as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          query[k] = String(v)
        }
      }
    }
    return {
      kind: 'rpc:request',
      requestId: data.requestId,
      method: data.method.toUpperCase(),
      path: data.path,
      query,
      body: (data.body as JsonValue | undefined) ?? undefined,
    }
  }

  if (data.type === 'rpc:runtime_error' && typeof data.message === 'string') {
    return { kind: 'rpc:runtime_error', message: data.message }
  }

  return null
}

function buildBridgeScript(nonce: string, previewOnly: boolean): string {
  const safeNonce = JSON.stringify(nonce)
  const safeChannel = JSON.stringify(MINI_APP_BRIDGE_CHANNEL)
  const safePreview = JSON.stringify(previewOnly)
  return `<script>
(function () {
  var CHANNEL = ${safeChannel};
  var NONCE = ${safeNonce};
  var PREVIEW_ONLY = ${safePreview};
  var hasOwn = Object.prototype.hasOwnProperty;
  var reqCounter = 0;
  var pending = new Map();
  var updateListeners = new Set();

  function copySafeQuery(source) {
    var target = Object.create(null);
    if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
    var keys = Object.keys(source);
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (!hasOwn.call(source, key) || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      var value = source[key];
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        target[key] = String(value);
      }
    }
    return target;
  }

  window.addEventListener('message', function (event) {
    var msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.channel !== CHANNEL || msg.nonce !== NONCE) return;
    if (msg.type === 'rpc:response') {
      var waiter = pending.get(msg.requestId);
      if (!waiter) return;
      pending.delete(msg.requestId);
      if (msg.error && !msg.ok) {
        waiter.resolve({ status: msg.status || 500, ok: false, body: msg.body || null, error: msg.error, code: msg.code });
      } else {
        waiter.resolve({ status: msg.status || 200, ok: Boolean(msg.ok), body: msg.body, code: msg.code });
      }
      return;
    }
    if (msg.type === 'host:app_updated') {
      updateListeners.forEach(function (fn) {
        try { fn(msg.payload || {}); } catch (_e) {}
      });
    }
  });

  window.addEventListener('error', function (event) {
    window.parent.postMessage({
      channel: CHANNEL,
      nonce: NONCE,
      type: 'rpc:runtime_error',
      message: event.message || 'Mini-App script error'
    }, '*');
  });

  window.addEventListener('unhandledrejection', function (event) {
    var reason = event.reason;
    var text = reason && typeof reason === 'object' && 'message' in reason ? String(reason.message) : String(reason || 'Unhandled rejection');
    window.parent.postMessage({
      channel: CHANNEL,
      nonce: NONCE,
      type: 'rpc:runtime_error',
      message: text
    }, '*');
  });

  window.damiao = Object.freeze({
    previewOnly: PREVIEW_ONLY,
    request: function (arg0, arg1, arg2, arg3) {
      if (PREVIEW_ONLY) {
        return Promise.resolve({
          status: 403,
          ok: false,
          body: { error: 'Preview mode disables live API calls until this version is enabled.' },
          error: 'Preview mode disables live API calls until this version is enabled.'
        });
      }
      var method = 'GET';
      var rawPath = '/';
      var body = null;
      var query = Object.create(null);
      if (arg0 && typeof arg0 === 'object' && !Array.isArray(arg0)) {
        method = String(arg0.method || 'GET').toUpperCase();
        rawPath = String(arg0.path || arg0.url || '/');
        body = arg0.body === undefined ? null : arg0.body;
        query = copySafeQuery(arg0.query);
      } else if (typeof arg0 === 'string' && arg0.charAt(0) === '/' && (arg1 === undefined || (arg1 && typeof arg1 === 'object' && !Array.isArray(arg1)))) {
        rawPath = arg0;
        var opts = arg1 || {};
        method = String(opts.method || 'GET').toUpperCase();
        body = opts.body === undefined ? null : opts.body;
        query = copySafeQuery(opts.query);
      } else {
        method = String(arg0 || 'GET').toUpperCase();
        rawPath = String(arg1 || '/');
        body = arg2 === undefined ? null : arg2;
        query = copySafeQuery(arg3);
      }
      var qIdx = rawPath.indexOf('?');
      var cleanPath = qIdx >= 0 ? (rawPath.slice(0, qIdx) || '/') : (rawPath || '/');
      if (qIdx >= 0) {
        var searchParams = new URLSearchParams(rawPath.slice(qIdx + 1));
        searchParams.forEach(function (v, k) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') return;
          if (!hasOwn.call(query, k)) query[k] = v;
        });
      }
      if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch (_e) {}
      }
      var requestId = 'rpc-' + (++reqCounter);
      return new Promise(function (resolve) {
        pending.set(requestId, { resolve: resolve });
        window.parent.postMessage({
          channel: CHANNEL,
          nonce: NONCE,
          type: 'rpc:request',
          requestId: requestId,
          method: method,
          path: cleanPath,
          body: body,
          query: query
        }, '*');
      });
    },
    onUpdate: function (listener) {
      if (typeof listener !== 'function') return function () {};
      updateListeners.add(listener);
      return function () { updateListeners.delete(listener); };
    }
  });
})();
</script>`
}

export function buildSandboxedSrcDoc(
  rawHtml: string,
  nonce: string,
  options?: { readonly previewOnly?: boolean },
): string {
  const previewOnly = Boolean(options?.previewOnly)
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${MINI_APP_IFRAME_CSP}">`
  // A srcdoc inherits the desktop document's CSP in addition to the sandbox's
  // stricter policy. Authorize inline scripts only, never external scripts.
  const host = globalThis as { document?: { querySelector(selector: string): { nonce?: string } | null } }
  const scriptNonce = host.document?.querySelector('script[data-damiao-desktop]')?.nonce
  const inlineScripts = (html: string) => scriptNonce
    ? html.replace(/<script(?=[\s>])(?![^>]*\bsrc\s*=)/gi, `<script nonce="${scriptNonce}"`)
    : html
  const bridge = inlineScripts(buildBridgeScript(nonce, previewOnly))
  const injection = `${cspMeta}\n${bridge}`

  // Remove any untrusted CSP meta tag before prepending our strict host CSP.
  const stripped = inlineScripts(rawHtml.replace(
    /<meta\b[^>]*http-equiv=["']?Content-Security-Policy["']?[^>]*>/gi,
    '',
  ))

  if (/<head\b[^>]*>/i.test(stripped)) {
    return stripped.replace(/<head\b[^>]*>/i, (match) => `${match}\n${injection}`)
  }
  if (/<html\b[^>]*>/i.test(stripped)) {
    return stripped.replace(/<html\b[^>]*>/i, (match) => `${match}\n<head>\n${injection}\n</head>`)
  }
  return `<!doctype html><html><head>\n${injection}\n</head><body>\n${stripped}\n</body></html>`
}
