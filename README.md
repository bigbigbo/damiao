<div align="center">

<img src="apps/web/public/damiao-scenes/idle.gif" alt="Damiao desk companion" width="220" />

# Damiao

**A local-first personal AI companion for macOS — built to protect your attention, stay proactive, and grow with you.**

*Pronounced **"dah-meow"** — Chinese for "big meow".*

[![License: MIT](https://img.shields.io/badge/License-MIT-18181b.svg)](LICENSE)
[![Platform: macOS](https://img.shields.io/badge/Platform-macOS-18181b.svg)](#quick-start)
[![Node.js >=24](https://img.shields.io/badge/Node.js-%3E%3D24-18181b.svg)](#quick-start)

**English** | [简体中文](README.zh-CN.md)

</div>

---

https://github.com/user-attachments/assets/f2b8cbd7-2993-4dc8-bf96-c5f9470570b8

---

## Why I Built Damiao

Most AI tools today still behave like disposable chat boxes. After using them heavily for real day-to-day work, I kept running into the same five frustrations — so I built **Damiao** for myself.

### 1. Sessions fragment your attention

Every new task means opening another tab, another terminal, another fresh chat session. Halfway through the day you have ten half-finished conversations, none of which know what the others are doing, and your own attention is shredded into pieces.

Damiao centers around **one continuous main timeline** that holds your active context and priorities together. When you want to dive into an ad-hoc question without derailing the main thread, you spin off an isolated **side chat** — and come right back without losing your train of thought.

### 2. I wanted a proactive agent, not a passive chat box

A helpful teammate doesn't sit completely silent until you remember to ping them.

Damiao tracks your open loops, runs scheduled check-ins, and watches what matters in the background. When something actually changes, gets unblocked, or genuinely needs a decision, it taps you on the shoulder — instead of waiting for you to ask the same status question five times a day.

New signals and periodic reviews use the same model, tools, connectors, and skills as the main conversation, in a separate session. Set preferences in `~/.damiao/memory/PROACTIVE_PREFERENCES.md`. Under `## Pause and volume`, `- Pause: all` (optionally `until YYYY-MM-DD`), `- Max: 2 per day`, and `- Max: 5 per week` apply to unsolicited updates, not reminders you scheduled. An explicit Markdown daily limit (0–100) overrides the app limit and counts from local midnight. Without it, the app limit counts from 04:00 local time. Weekly limits use the last seven days.

### 3. Connectors + awareness: moving from *human-in-the-loop* to *human-on-the-loop*

The most exhausting part of modern knowledge work isn't making decisions — it's acting as human glue between GitHub PRs, Jira tickets, Slack channels, calendars, emails, and background coding agents.

By pairing read-only connectors with continuous awareness (plus multi-agent coordination via Herdr), Damiao watches incoming signals, filters out noise, verifies facts first, and brings you only what deserves your judgment. You stop living *inside* the loop and start operating *on* the loop.

### 4. It should get better the longer we work together (Memory)

An assistant you work with every day shouldn't wake up with amnesia — and it shouldn't lock what it knows about you inside an opaque black box either.

Damiao keeps its personality, working rules, and memory as **plain Markdown files** right on your machine (`~/.damiao/`). As you work together, it learns your taste, boundaries, and habits — and you can open, read, or edit any memory file whenever you like.

### 5. Small apps built on the spot

During a workday, tiny tool ideas pop up constantly: a personal PR radar, a clean inbox view, a pixel-art office showing which background coding agents are busy or waiting on you.

None of these deserve spinning up a separate repository and deployment pipeline. With Damiao's **Mini-Apps**, you can propose and build lightweight, stateful little apps right inside your workbench whenever the need strikes.

---

## Quick Start

For a single-window macOS preview, see [Damiao Desktop](apps/desktop/README.md). It runs the daemon and the workbench together.

Damiao currently targets **macOS** and requires **Node.js `>=24`**, **pnpm `10.34.3`**, and at least one model provider configured for Pi (via your `~/.pi/agent` profile or a provider API key such as `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`).

```sh
git clone https://github.com/bigbigbo/damiao.git
cd damiao
pnpm install --frozen-lockfile
```

Start the local daemon in one terminal:

```sh
pnpm start
```

Start the web workbench in a second terminal:

```sh
pnpm dev:web
```

Open **`http://127.0.0.1:5173`** in your browser, pick your model in **Settings**, and say hi.

All personal state, memory, and settings live locally in **`~/.damiao/`** (never inside the repository).

> **Note on local permissions:** Damiao runs locally under your macOS user account so it can actually read files, run commands, and help get real work done. Please read [SECURITY.md](SECURITY.md) before enabling external integrations or remote access.

---

## Feedback, Security & Contributing

- **Bugs & Ideas**: Please open a [GitHub Issue](https://github.com/bigbigbo/damiao/issues).
- **Security Issues**: Please report privately following [SECURITY.md](SECURITY.md) (`zxb141242@gmail.com`).
- **Contributing**: See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup and checks.

---

## Acknowledgements

- **Special thanks to Muse** — for the constant inspiration, sharp thinking, and guidance that shaped so many of the ideas behind Damiao.
- Built on the shoulders of great open-source projects, especially [Pi](https://github.com/earendil-works/pi) and [Herdr](https://github.com/herdrdev/herdr) (whose upstream license is preserved in [`apps/daemon/assets/herdr/LICENSE`](apps/daemon/assets/herdr/LICENSE)).

## License

[MIT License](LICENSE) © 2026 bigbigbo
