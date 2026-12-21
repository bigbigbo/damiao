import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync, watch } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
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
        const { headers, socket } = request;
        const localHost = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(headers.host ?? "");
        const localPeer = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(socket.remoteAddress ?? "");
        const forwarded = Object.keys(headers).some((name) => /^(forwarded$|x-forwarded-|x-real-ip$|via$|tailscale-)/.test(name));
        const site = headers["sec-fetch-site"];
        if (
          request.method !== "GET" || !headers.accept?.includes("text/html") ||
          !localHost || !localPeer || forwarded ||
          (site && site !== "none" && site !== "same-origin") ||
          (headers.origin && headers.origin !== `http://${headers.host}`)
        ) return next();
        localDocument.run(true, next);
      });
    },
    transformIndexHtml(html) {
      if (!localDocument.getStore()) return html;
      const stateDir = resolve(
        process.env.DAMIAO_DIR || join(homedir(), ".damiao"),
      );
      try {
        const token = readFileSync(join(stateDir, "token"), "utf8").trim();
        if (/^[a-f0-9]{64}$/.test(token)) {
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

export default defineConfig({
  plugins: [localHostTokenInjectPlugin(), depChangeRestartPlugin(), previewGzipPlugin(), react(), tailwindcss()],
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
