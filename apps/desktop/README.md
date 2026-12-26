# Damiao for macOS

This preview runs the existing workbench and a private daemon in one application. The daemon uses Electron's embedded Node runtime. The installed app needs neither a separate Node installation nor a Vite server.

## Run from source

Use Node 24 and pnpm 10.34.3 in the repository root. The first run downloads the matching Electron runtime. Start with an empty Agent Home and Pi profile to try the app alongside a running CLI.

```sh
pnpm install --frozen-lockfile
trial="$(mktemp -d)"
DAMIAO_DIR="$trial/damiao" PI_CODING_AGENT_DIR="$trial/pi" pnpm desktop
```

To use your regular profile, stop the CLI daemon first and run `pnpm desktop`. The default data directory is `~/.damiao`. Two daemons cannot own it at the same time. Back it up before trying a preview. Finder launches do not inherit API keys exported in a terminal. Configure a provider in Settings or use an existing Pi profile.

Close the window to leave the daemon running. Click the Dock icon to reopen it. ⌘Q stops the app and its daemon. The app never takes over an existing daemon. Conversations, memory and daemon settings persist. Browser-only preferences such as theme use an in-memory session and reset on quit.

## Check the staged app

```sh
pnpm desktop:build
pnpm desktop:smoke
```

The smoke test copies the build outside the workspace, checks a local Pi extension and a restricted Mini-App worker, then launches the actual Electron renderer. It checks pairing, an authenticated bootstrap, renderer isolation and lock release on quit. On macOS it also hides and reopens the window. It uses a temporary profile and synthetic data.

## Create a local test build

```sh
pnpm desktop:package arm64 --xz
# For an Intel Mac
pnpm desktop:package x64
```

Look in `apps/desktop/out/` for the application, ZIP, and SHA-256 checksum. The optional `--xz` adds a smaller tar.xz and its checksum. To verify and extract the Apple Silicon archive on a Mac, run the following commands from that folder.

```sh
shasum -a 256 -c Damiao-0.1.0-darwin-arm64.tar.xz.sha256
tar -xJf Damiao-0.1.0-darwin-arm64.tar.xz
```

The Mac build uses an ad hoc signature for local testing and verifies it with `codesign`. Cross-builds lack a valid app signature. For distribution to colleagues, sign the application and nested code with Developer ID, notarize it, staple the ticket, then archive and checksum the signed build. Verify launch on a clean Mac before sharing.

## Runtime and packaging

- The daemon binds a random loopback port. A single-use pairing code arrives over parent IPC and is consumed by the existing web flow. The bearer token stays out of startup URLs and the shipped HTML. The renderer runs sandboxed with Node integration disabled.
- The desktop build bundles and minifies the daemon, copies Pi's loader and runtime resources, and includes only the selected architecture's SQLite binary. Desktop uses the Node-API prebuild from better-sqlite3 13.2.0. The CLI keeps its existing 12.x dependency. The two builds do not rebuild or overwrite each other's native modules.
- Chromium resources retain English and Chinese locales. Optional tools such as Herdr still use the daemon's normal setup. External HTTP(S) links and OAuth pages open in the system browser.
- To reuse an official Electron download, set `ELECTRON_ZIP_DIR` to an absolute directory containing the original ZIP. The build checks its digest against the installed Electron package.
- Review [the security policy](../../SECURITY.md) before enabling connectors. The daemon can run commands and read files with your user permissions. Configured model providers can receive conversation and tool data.
