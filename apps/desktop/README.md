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

Close the window to leave the daemon running. Click the Dock icon to reopen it. ⌘Q stops the app and its daemon. The app never takes over an existing daemon. Conversations, memory and daemon settings persist. On hide or normal quit, the app saves theme, sidebar collapse state, notification preferences, read markers and unsent text drafts in a per-Agent Home file under the app’s user data directory. These files contain plaintext drafts and use owner-only permissions. The desktop browser session keeps the daemon token in memory and excludes it from the snapshot. A forced termination can lose changes made since the last save.

## Check the staged app

```sh
pnpm desktop:build
pnpm desktop:smoke
```

The smoke test copies the build outside the workspace, checks a local Pi extension and a restricted Mini-App worker, then launches the actual Electron renderer. It checks pairing, an authenticated bootstrap, renderer isolation and lock release on quit. On macOS it also hides and reopens the window. It uses a temporary profile and synthetic data.

## Compare the Web and desktop workbenches

Install the test browser once. If you already have Chromium, set the `CHROMIUM_PATH` environment variable to its executable instead.

```sh
pnpm --filter @damiao/desktop exec playwright install chromium
pnpm desktop:parity
```

This builds both production bundles and runs them in separate Chromium and Electron windows against the same local daemon. Playwright uses a disposable Agent Home, Pi profile and browser profiles. The script checks onboarding, live task changes in both directions, conversations, a sandboxed Mini-App, settings, keyboard search and restoration after a full app restart. Both composers send a message through the daemon and Pi to a loopback-only test provider. Each request must produce one expected reply visible in both windows. It records screenshot pairs and writes `apps/desktop/out/parity/results.json` after a successful run. To repeat the checks on the same builds, use `pnpm --filter @damiao/desktop parity`.

For each screenshot, the test requires the same viewport dimensions and checks for horizontal overflow. It fails if at least 1% of the pixels differ by more than 32 in any RGB channel or if the mean absolute channel difference reaches 1 on a 0–255 scale. The animated companion can be at different points in its loop.

The macOS CI job runs the comparison and smoke test on pull requests and pushes to main. On Linux both windows use Chromium’s headless Ozone backend. These checks do not verify macOS permissions, Dock activation, native notifications, real provider sign-in or the signed installer.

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
