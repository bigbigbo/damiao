import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync, readdirSync, watch } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { isForwardingHeader, isLoopbackHostHeader, isLoopbackPeer, PairResult } from "@damiao/contracts/local-pairing";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { Schema } from "effect";
import { defineConfig, type Plugin } from "vite";

const PREVIEW_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

function previewGzipPlugin(): Plugin {
  const gzipCache = new Map<string, Buffer>();
  return {
    name: "damiao-preview-gzip",
    configurePreviewServer(server) {
      const distDir = resolve(server.config.root, server.config.build.outDir);
      server.middlewares.use((request, response, next) => {
        if (request.method !== "GET" && request.method !== "HEAD") return next();
        const urlPath = (request.url ?? "/").split("?")[0] ?? "/";
        if (urlPath.startsWith("/v1")) return next();
        const acceptEncoding = String(request.headers["accept-encoding"] ?? "");
        if (!/\bgzip\b/i.test(acceptEncoding)) return next();

        const isAsset = urlPath.startsWith("/assets/");
        const relPath = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
        const ext = extname(relPath).toLowerCase();
        const contentType = PREVIEW_CONTENT_TYPES[ext];
        if (!contentType) return next();

        const filePath = resolve(distDir, relPath);
        if (!filePath.startsWith(distDir + "/")) return next();

        try {
          let compressed = isAsset ? gzipCache.get(filePath) : undefined;
          if (!compressed) {
            compressed = gzipSync(readFileSync(filePath), { level: 6 });
            if (isAsset) gzipCache.set(filePath, compressed);
          }
          response.setHeader("Content-Type", contentType);
          response.setHeader("Content-Encoding", "gzip");
          response.setHeader("Vary", "Accept-Encoding");
          response.setHeader("Content-Length", String(compressed.byteLength));
          response.setHeader(
            "Cache-Control",
            isAsset ? "public, max-age=31536000, immutable" : "no-cache",
          );
          response.statusCode = 200;
          response.end(request.method === "HEAD" ? undefined : compressed);
        } catch {
          next();
        }
      });
    },
  };
}

function localHostTokenInjectPlugin(): Plugin {
  const localDocument = new AsyncLocalStorage<boolean>();
  return {
    name: "damiao-local-token-inject",
    apply: "serve",
    configureServer(server) {
      const { host, allowedHosts } = server.config.server;
      const loopback = ["127.0.0.1", "localhost", "::1"];
      // Vite merges CLI overrides and additional host names into the resolved config.
      if (
        server.config.mode !== "development" || server.config.env.VITE_DAEMON_URL ||
        typeof host !== "string" || !loopback.includes(host) ||
        allowedHosts === true || allowedHosts.some((name) => !loopback.includes(name))
      ) return;

      server.middlewares.use((request, _response, next) => {
        if (!isLocalDocument(request, false)) return next();
        localDocument.run(true, next);
      });
    },
    transformIndexHtml(html) {
      if (!localDocument.getStore()) return html;
      try {
        const token = readLocalHostToken();
        if (token) {
          return html.replace(
            "<head>",
            `<head>\n    <script>window.__DAMIAO_TOKEN__ = ${JSON.stringify(token)};</script>`,
          );
        }
      } catch {
        // Daemon may still be starting; fall back to normal TokenGate flow.
      }
      return html;
    },
  };
}

function isLocalDocument({ method, headers, socket }: IncomingMessage, navigationOnly = true): boolean {
  const site = headers["sec-fetch-site"];
  const mode = headers["sec-fetch-mode"];
  const dest = headers["sec-fetch-dest"];
  return method === "GET" && Boolean(headers.accept?.includes("text/html"))
    && isLoopbackHostHeader(headers.host ?? "") && isLoopbackPeer(socket.remoteAddress)
    && !Object.keys(headers).some(isForwardingHeader)
    && (!site || site === "none" || site === "same-origin")
    && (!navigationOnly || ((!mode || mode === "navigate") && (!dest || dest === "document")))
    && (!headers.origin || headers.origin.toLowerCase() === `http://${headers.host?.toLowerCase()}`);
}

function readLocalHostToken(): string | undefined {
  const stateDir = resolve(process.env.DAMIAO_DIR || join(homedir(), ".damiao"));
  const token = readFileSync(join(stateDir, "token"), "utf8").trim();
  return /^[a-f0-9]{64}$/.test(token) ? token : undefined;
}

function requestPreviewCode(port: string, token: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(`http://127.0.0.1:${port}/v1/auth/pair`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Content-Length": "2" },
      signal: AbortSignal.timeout(500),
      agent: false,
    }, (response) => {
      if (response.statusCode !== 201) { response.resume(); resolve(undefined); return; }
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        raw += chunk;
        if (raw.length > 1024) response.destroy(new Error("Oversized pairing response"));
      });
      response.on("error", reject);
      response.on("end", () => {
        try { resolve(JSON.parse(raw)); } catch (error) { reject(error); }
      });
    });
    request.on("error", reject);
    request.end("{}");
  });
}

export function localPreviewPairPlugin(): Plugin {
  const decode = Schema.decodeUnknownSync(PairResult, { onExcessProperty: "error" });
  return {
    name: "damiao-local-preview-pair",
    configurePreviewServer(server) {
      const { host, allowedHosts } = server.config.preview;
      const loopback = ["127.0.0.1", "localhost", "::1"];
      if (server.config.env.VITE_DAEMON_URL
        || typeof host !== "string" || !loopback.includes(host)
        || allowedHosts === true || allowedHosts?.some((name) => !loopback.includes(name))
      ) return;
      const index = resolve(server.config.root, server.config.build.outDir, "index.html");
      server.middlewares.use(async (request, response, next) => {
        const path = (request.url ?? "/").split("?")[0]!;
        if (!isLocalDocument(request) || /^\/(?:v1|assets)(?:\/|$)/.test(path)
          || (extname(path) && !path.endsWith(".html"))) return next();
        let html: string;
        try { html = readFileSync(index, "utf8"); } catch { return next(); }
        try {
          const port = process.env.DAMIAO_WEB_DAEMON_PORT || "17471";
          if (!/^\d{1,5}$/.test(port)) throw new Error("Invalid daemon port");
          const token = readLocalHostToken();
          if (token) {
            const { pairCode } = decode(await requestPreviewCode(port, token));
            html = html.replace("<head>", `<head>\n<script>window.__DAMIAO_PAIR_CODE__=${JSON.stringify(pairCode)};</script>`);
          }
        } catch { /* Daemon unavailable; serve the regular TokenGate entry. */ }
        response.setHeader("Content-Type", PREVIEW_CONTENT_TYPES[".html"]!);
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("X-Frame-Options", "DENY");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("Vary", "Accept-Encoding");
        const gzip = /(?:^|,)\s*gzip\s*(?:;\s*q=(?!0(?:\.0*)?\s*(?:,|$))[\d.]+)?\s*(?:,|$)/i
          .test(request.headers["accept-encoding"] ?? "");
        if (gzip) response.setHeader("Content-Encoding", "gzip");
        response.end(gzip ? gzipSync(html) : html);
      });
    },
  };
}

function findMissingWebDeps(webRoot: string): string[] {
  try {
    const pkg = JSON.parse(readFileSync(join(webRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const declared = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ];
    return declared.filter((name) => !existsSync(join(webRoot, "node_modules", name)));
  } catch {
    return [];
  }
}

function depChangeRestartPlugin(): Plugin {
  return {
    name: "damiao-dep-change-restart",
    apply: "serve",
    configureServer(server) {
      const webRoot = server.config.root;
      const workspaceRoot = resolve(webRoot, "../..");
      const webPackageJson = resolve(webRoot, "package.json");
      server.watcher.add(webPackageJson);

      let timer: ReturnType<typeof setTimeout> | undefined;
      let closed = false;
      let restarting = false;

      const scheduleRestart = () => {
        if (closed || restarting) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (closed || restarting) return;
          const missing = findMissingWebDeps(webRoot);
          if (missing.length > 0) {
            server.config.logger.warn(
              `[web] Waiting for dependencies to finish installing (${missing.join(", ")}); run 'pnpm install' if not already running.`,
              { timestamp: true },
            );
            return;
          }
          restarting = true;
          void server.restart(true).finally(() => {
            restarting = false;
          });
        }, 500);
      };

      // Only warn when package.json changes before node_modules catches up;
      // restarting before `pnpm install` finishes wipes `.vite/deps` and races with Rolldown.
      const onPackageJsonChange = (file: string) => {
        if (resolve(file) !== webPackageJson) return;
        const missing = findMissingWebDeps(webRoot);
        if (missing.length > 0) {
          server.config.logger.warn(
            `[web] package.json added uninstalled dependencies (${missing.join(", ")}); run 'pnpm install' in the main workspace.`,
            { timestamp: true },
          );
        }
      };
      server.watcher.on("change", onPackageJsonChange);

      // pnpm writes `node_modules/.modules.yaml` at the end of install once all symlinks are in place.
      let modulesWatcher: ReturnType<typeof watch> | undefined;
      try {
        modulesWatcher = watch(resolve(workspaceRoot, "node_modules"), (_event, filename) => {
          if (filename === ".modules.yaml") scheduleRestart();
        });
        modulesWatcher.on("error", () => {});
        modulesWatcher.unref();
      } catch {
        // node_modules may not exist yet in unusual environments.
      }

      server.httpServer?.once("close", () => {
        closed = true;
        clearTimeout(timer);
        modulesWatcher?.close();
      });
    },
  };
}

const daemonProxy = {
  "^/v1(?:/|\\?|$)": {
    target: `http://127.0.0.1:${process.env.DAMIAO_WEB_DAEMON_PORT || "17471"}`,
    changeOrigin: false,
  },
};

const host = process.env.DAMIAO_WEB_HOST?.trim() || "127.0.0.1";
const allowedHosts = (process.env.DAMIAO_WEB_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);
if (allowedHosts.some((name) => name.startsWith(".") || name.includes("*"))) {
  throw new Error("DAMIAO_WEB_ALLOWED_HOSTS requires exact host names");
}

// Some distributions ship just the animated GIFs. Avoid a failed media request per scene.
const sceneVideos = readdirSync(join(import.meta.dirname, "public/damiao-scenes"))
  .filter((name) => name.endsWith(".mp4"))
  .map((name) => "/damiao-scenes/" + name);

export default defineConfig({
  define: { __DAMIAO_SCENE_VIDEOS__: JSON.stringify(sceneVideos) },
  plugins: [localHostTokenInjectPlugin(), depChangeRestartPlugin(), localPreviewPairPlugin(), previewGzipPlugin(), react(), tailwindcss()],
  optimizeDeps: {
    // Load lazy standalone ESM packages directly so Vite's dev dep optimizer cannot stall or
    // invalidate in-flight dynamic imports with 504 Outdated Optimize Dep.
    exclude: ["modern-screenshot", "shiki", "mermaid"],
  },
  server: {
    host,
    port: 5173,
    // Local development HTML can contain the daemon credential.
    headers: { "Cache-Control": "no-store" },
    allowedHosts,
    proxy: daemonProxy,
  },
  preview: {
    host,
    port: 5174,
    strictPort: true,
    allowedHosts,
    proxy: daemonProxy,
  },
});
