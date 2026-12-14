<div align="center">

<img src="packages/web/public/damiao-scenes/idle.gif" alt="Damiao desk companion" width="220" />

# Damiao (大喵)

**A local-first personal AI chief of staff and multi-coding-agent workbench for macOS.**

[![License: MIT](https://img.shields.io/badge/License-MIT-18181b.svg)](LICENSE)
[![Platform: macOS](https://img.shields.io/badge/Platform-macOS-18181b.svg)](#prerequisites-macos)
[![Node.js >=24](https://img.shields.io/badge/Node.js-%3E%3D24-18181b.svg)](#prerequisites-macos)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-18181b.svg)](#architecture)

**English** | [简体中文](README.zh-CN.md)

</div>

---

## Overview

**Damiao (大喵)** is a self-hosted, local-first personal AI assistant host designed to live alongside your daily engineering work on macOS.

Instead of scattering context across ephemeral browser tabs and isolated CLI windows, Damiao runs a loopback-only local daemon (`@damiao/daemon`) paired with a calm React workbench (`@damiao/web`). It keeps your conversations, Markdown memory, tracked open loops, scheduled check-ins, read-only workplace sensors, sandboxed Mini-Apps, and multi-agent coding sessions in one private Agent Home (`~/.damiao/`).

---

## Key Features

- **Native Pi Brain & Local Tools** — Embeds [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) with native file reading, editing, search, and Bash execution, streaming responses, image attachments (up to 15 MiB), customizable persona (`SOUL.md`, default companion **Milo**), and `SKILL.md` skills.
- **Main Timeline + Isolated Side Threads** — Keep continuous work on the main timeline while branching ad-hoc questions into focused side threads (`/threads/:threadId`). Side threads do not load `memory/FOCUS.md` or proactive rules and only write back to shared memory when you explicitly ask.
- **Local Memory, Attention Engine & Schedules** — Plain-text Markdown memory (`AGENTS.md`, `SOUL.md`, `memory/USER.md`, `memory/MEMORY.md`, `memory/GOALS.md`, `memory/FOCUS.md`, `memory/journal/`) combined with a SQLite-backed Attention Desk (`/focus`) for tracked loops, patrol journals, decision cards, and recurring scheduled queries.
- **Herdr Multi-Agent Orchestration & Pixel Office** — Dispatch and coordinate local coding agents (Claude Code, Codex, Cursor Agent, Antigravity, Gemini CLI, OpenCode, GitHub Copilot) via [Herdr](https://github.com/herdrdev/herdr), with a live **Herdr Pixel Office** Mini-App to inspect workspaces and agent seats.
- **Read-Only Connectors, Sensors, Composio & MCP** — Built-in read-only connectors and polling sensors for **GitHub** (`gh`), **Jira** (HTTP + optional `twg` probe), **Slack** (token + channel allowlist), and local filesystem watch sensors; optional **Composio** OAuth/MCP integrations (**Gmail**, **Google Calendar**, **Notion**, **Linear**); plus explicit discovery and import of local `stdio` and remote HTTP **MCP** servers.
- **Restricted Mini-App Runtime & Library** — Run bundled or local Mini-Apps (including **PR Radar**, **GitHub Inbox**, and **Herdr Pixel Office**) in a sandboxed iframe UI backed by a separate Node child process (`--permission`, stripped environment, manifest-checked host plugins), plus a **Library** view (`/library`) for saved artifacts and assets.
- **macOS Native Integration** — Native desktop notifications via `osascript` and a `launchd` plist generator (`pnpm launchd:plist`) for always-on background operation.
- **Loopback-First Security** — The daemon binds strictly to `127.0.0.1:17471` with a `0600` 64-character hex Bearer token (`~/.damiao/token`), and the web dev/preview servers default to `127.0.0.1` with explicit opt-in configuration for remote access.

---

## Architecture

```mermaid
flowchart LR
  subgraph Web["@damiao/web (React 19 + Vite)"]
    UI["Main Timeline / Side Threads / Focus / Library / Mini-App Host"]
    State["TanStack Query (server cache) + XState v5 (UI & SSE lifecycle)"]
  end

  subgraph Contracts["@damiao/contracts"]
    Schema["Effect Schema IDs, Commands, Queries, SSE Events, TaggedErrors"]
  end

  subgraph Daemon["@damiao/daemon (Hono Edge + Effect 4 Core)"]
    Gateway["HTTP / SSE Gateway (127.0.0.1:17471, Bearer Auth)"]
    Brain["Brain (Pi SDK + MCP + Herdr Dispatch)"]
    Attention["Attention Engine + Schedules + Memory"]
    Connectors["Read-Only Connectors & Sensors (GitHub / Jira / Slack / Composio)"]
    MiniApp["Mini-App Host (Node --permission worker)"]
    Store[("SQLite + Agent Home (~/.damiao)")]
  end

  UI --> State
  State -- "HTTP /v1 + SSE" --> Gateway
  Schema -. "shared decode/encode" .-> State
  Schema -. "shared decode/encode" .-> Gateway
  Gateway --> Brain
  Gateway --> Attention
  Gateway --> Connectors
  Gateway --> MiniApp
  Brain --> Store
  Attention --> Store
  Connectors --> Store
  MiniApp --> Store
```

### Workspace Packages

| Package | Path | Responsibility |
| --- | --- | --- |
| `@damiao/contracts` | `packages/contracts` | Runtime-agnostic shared protocol schemas built with `effect` `Schema` (branded IDs, commands, queries, SSE events, `Schema.TaggedError` domain errors). |
| `@damiao/daemon` | `packages/daemon` | Thin Hono HTTP/SSE edge over an `effect@^4.1.5` core (`conversation`, `brain`, `attention`, `connectors`, `mini-app`, `schedules`, `assets`, `platform`) backed by SQLite (`better-sqlite3`). |
| `@damiao/web` | `packages/web` | React 19 + Vite 8 + Tailwind CSS v4 + Base UI (`@base-ui/react`) + Lucide workbench using TanStack Query for server cache, TanStack Router for views, and XState v5 for UI/connection state machines. |

---

## Prerequisites (macOS)

- **OS**: macOS (desktop notifications and `launchd` integration target macOS; the daemon and web app run on Node.js)
- **Node.js**: `>=24`
- **Package Manager**: `pnpm@10.34.3` (via Corepack or standalone install)
- **Model Provider for Pi**: At least one model provider configured for `@earendil-works/pi-coding-agent` (for example, provider credentials in `~/.pi/agent` or standard provider API key environment variables such as `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` in the daemon shell)

---

## Quick Start

### 1. Clone and install dependencies

```sh
git clone https://github.com/bigbigbo/damiao.git
cd damiao
pnpm install --frozen-lockfile
```

### 2. Ensure a model provider is available to Pi

Damiao discovers available models through the embedded Pi SDK (`@earendil-works/pi-coding-agent`). Before starting the daemon, make sure Pi can see at least one model provider:

- Reuse your existing Pi profile in `~/.pi/agent` (or point `PI_CODING_AGENT_DIR` to an isolated profile), **or**
- Export a provider API key (for example `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`) in the terminal where you launch the daemon.

You can choose or switch the active model and thinking level anytime in the Web UI (**Settings → Model**), which saves to `~/.damiao/brain-config.json`.

### 3. Start the local daemon (Terminal 1)

```sh
pnpm start
```

On first start, Damiao scaffolds `~/.damiao/`, generates a private `0600` Bearer token at `~/.damiao/token`, initializes `SOUL.md` / `AGENTS.md` / `memory/USER.md`, and listens on `http://127.0.0.1:17471`.

> **Tip (clean sandbox run):** To try Damiao without touching `~/.damiao/`, export a temporary state directory in both terminals:
> ```sh
> export DAMIAO_DIR="$(mktemp -d)"
> ```

### 4. Start the web workbench (Terminal 2)

```sh
pnpm dev:web
```

Open **`http://127.0.0.1:5173`** in your browser.

In loopback-only development mode, Vite proxies `/v1` to `http://127.0.0.1:17471` and automatically injects the local `~/.damiao/token` for direct `127.0.0.1` / `localhost` requests without forwarding headers. Open **Settings** to confirm your model selection, then send your first message on the main timeline.

---

## Configuration & Remote Access

### Agent Home Directory

By default, Damiao stores all state outside the repository in `~/.damiao/` (override with `DAMIAO_DIR`):

```text
~/.damiao/
├── token                  # 0600 64-hex Bearer token for the daemon HTTP/SSE API
├── damiao.db              # SQLite store (conversations, attention ledger, schedules, assets)
├── brain-config.json      # Selected provider, model, thinking level, and judge model
├── SOUL.md                # Assistant name and personality (YAML frontmatter + Markdown)
├── AGENTS.md              # Local Agent Home operating charter
├── mcp.json               # 0600 explicitly imported MCP servers
├── memory/                # USER.md, MEMORY.md, GOALS.md, FOCUS.md, journal/, archive/
├── sessions/              # Pi session history
├── skills/                # Local SKILL.md skills
├── connectors/            # Connector registry & sensor configs
├── apps/                  # Mini-App bundles & isolated app data directories
└── artifacts/             # Saved deliverables surfaced in the Library view
```

### Environment Variables

| Variable | Default | Scope | Description |
| --- | --- | --- | --- |
| `DAMIAO_DIR` | `~/.damiao` | Daemon & Vite | Agent Home state directory. |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Daemon (Pi SDK) | Optional isolated Pi credentials and global settings directory. |
| `DAMIAO_WEB_DAEMON_PORT` | `17471` | Vite proxy | Target loopback port on `127.0.0.1` for the `/v1` proxy. |
| `DAMIAO_WEB_HOST` | `127.0.0.1` | Vite dev / preview | Bind address for the web server. Keep `127.0.0.1` unless explicitly exposing on a private network. |
| `DAMIAO_WEB_ALLOWED_HOSTS` | *(empty)* | Vite dev / preview | Comma-separated **exact** hostnames allowed by Vite (leading dots like `.ts.net` and wildcards `*` are rejected). |
| `VITE_DAEMON_URL` | *(empty — same-origin `/v1`)* | Web build / dev | Optional explicit daemon base URL; setting this disables local dev auto-token injection. |
| `HERDR_BIN_PATH` | *(auto-detect)* | Daemon | Absolute path to a custom `herdr` binary. |
| `HERDR_SOCKET_PATH` | `~/.config/herdr/herdr.sock` | Daemon | Custom Unix socket path for Herdr. |

### Optional Remote / Tailscale Access

The daemon always stays on `127.0.0.1:17471`. To access the web UI from another trusted device (for example over a private Tailscale tailnet):

1. Build and run the preview server (`http://<host>:5174`) with explicit host and exact hostname allowlisting:
   ```sh
   DAMIAO_WEB_HOST=127.0.0.1 \
   DAMIAO_WEB_ALLOWED_HOSTS=my-mac.tailnet-example.ts.net \
   pnpm preview:web
   ```
   *(Or bind `DAMIAO_WEB_HOST` to your private tailnet interface IP if not terminating TLS locally via `tailscale serve`.)*
2. Terminate **HTTPS (TLS)** in front of `127.0.0.1:5174` (for example with `tailscale serve`) and preserve streaming for SSE (`/v1/events/stream`, no response buffering).
3. On the remote device, open your HTTPS origin and paste the 64-character token from `~/.damiao/token` into the **TokenGate** sign-in screen.

> **Security notes for remote access:**
> - Local auto-token injection is active **only** during direct loopback `pnpm dev:web` requests without proxy/forwarding headers. Preview builds, proxied requests, and remote hosts always require manual Bearer token sign-in.
> - Tokens are sent via the `Authorization: Bearer` header (never in URLs) and stored per browser origin. Use a dedicated origin, TLS, and trusted devices only.

### Run as a macOS Background Service (`launchd`)

Generate a ready-to-use `launchd` plist pointing to your checkout and current Node binary:

```sh
pnpm launchd:plist > ~/Library/LaunchAgents/local.damiao.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/local.damiao.plist
```

To stop and unload it:

```sh
launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/local.damiao.plist
```

*(If you use a custom `DAMIAO_DIR`, export it before running `pnpm launchd:plist` so it is embedded in `EnvironmentVariables`.)*

---

## Optional Integrations

All external integrations are opt-in and configurable from the Web UI **Settings** dialog:

- **GitHub (read-only)** — Uses your local [`gh`](https://cli.github.com/) CLI login (`gh auth login`) with a read-only command allowlist to feed PR Radar, GitHub Inbox, and attention sensors.
- **Jira (read-only)** — Configured via Jira HTTP base URL, email, and API token (with an optional read-only [`twg`](https://developer.atlassian.com/cloud/twg-cli/getting-started/installation/) CLI connectivity probe).
- **Slack (read-only)** — Configured via a user-supplied token, explicit channel allowlist, and optional mention handles; polls read-only APIs only.
- **Composio (opt-in cloud OAuth / MCP)** — Connects **Gmail**, **Google Calendar**, **Notion**, and **Linear** via `@composio/core` (`allowTracking: false`). Gmail and Google Calendar include curated read-only polling sensors.
- **MCP Servers** — Discovers MCP server definitions from local configurations without executing them, redacts credentials in snapshots, and only imports/enables servers after you explicitly choose to do so (`stdio` or remote HTTP).
- **Herdr Multi-Agent Orchestration** — Detects `HERDR_BIN_PATH`, system `herdr` on `PATH`, or downloads the pinned `v0.9.5` release binary with hardcoded SHA-256 verification into Agent Home. Worker CLIs (`claude`, `codex`, `cursor-agent`, `agy`, `gemini`, `opencode`, `copilot`) keep their own installation, auth, and approval policies.

---

## Security & Trust Boundaries

Damiao is a **local power-user host**, not a multi-tenant sandbox. Please understand the real boundaries before enabling tools or remote access (see [SECURITY.md](SECURITY.md) for full details):

| Component | Trust Boundary |
| --- | --- |
| **Main Chat & Pi Tools** | Native file and Bash tools execute with your **macOS user account permissions**. Review `AGENTS.md`, `SKILL.md`, and prompts as code. |
| **Model Providers** | System prompts, conversation turns, memory excerpts, and tool outputs are sent to whichever model provider you configure in Pi. |
| **Daemon Token & Web UI** | Anyone holding `~/.damiao/token` can act through the assistant. Keep the daemon on `127.0.0.1` and protect `~/.damiao/` (and backups). To rotate a leaked token: stop the daemon, delete `~/.damiao/token`, restart the daemon, and re-authenticate. |
| **MCP & Composio** | Local `stdio` MCP servers spawn processes under your OS account; remote MCP servers and Composio cloud endpoints receive requests and tool traffic. |
| **Mini-Apps** | UI runs in a sandboxed iframe with CSP; server code runs in a separate Node process with `--permission`, stripped environment variables, and manifest-checked host plugins. This provides **limited isolation** — run reviewed code only. |
| **Herdr Workers** | Each coding CLI runs with its own credentials, filesystem access, and approval rules. Terminal output may contain sensitive data. |

---

## Development & Testing

Run all three verification gates from the repository root:

```sh
pnpm typecheck
pnpm verify
pnpm build
```

- `pnpm typecheck` — TypeScript `--noEmit` across `contracts`, `daemon`, and `web`.
- `pnpm verify` — Runs daemon and web test suites with Node's native test runner.
- `pnpm build` — Builds the production web bundle (`packages/web/dist`).

For manual UI testing against a clean state directory, see [CONTRIBUTING.md](CONTRIBUTING.md).

---

## Support, Security & Contributing

- **Bugs & Feature Requests**: Open an issue on [GitHub Issues](https://github.com/bigbigbo/damiao/issues).
- **Security Vulnerabilities**: Report privately following [SECURITY.md](SECURITY.md) (`zxb141242@gmail.com`). Never post suspected vulnerabilities or real credentials in public issues.
- **Contributing**: See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, architecture boundaries, and PR verification requirements.

### Acknowledgments

Damiao builds on great open-source foundations, including:

- [Pi (`@earendil-works/pi-coding-agent`)](https://github.com/earendil-works/pi) — embedded coding agent SDK (MIT)
- [Herdr](https://github.com/herdrdev/herdr) — coding agent workspace orchestrator (Apache-2.0; upstream license preserved in [`packages/daemon/assets/herdr/LICENSE`](packages/daemon/assets/herdr/LICENSE))
- [Effect](https://effect.website/), [Hono](https://hono.dev/), [TanStack](https://tanstack.com/), [XState](https://stately.ai/docs/xstate), [Base UI](https://base-ui.com/), and the [Model Context Protocol](https://modelcontextprotocol.io/)

## License

Licensed under the [MIT License](LICENSE). Copyright (c) 2026 bigbigbo.
