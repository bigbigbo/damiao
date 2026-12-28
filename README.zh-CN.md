<div align="center">

<img src="apps/web/public/damiao-scenes/idle.gif" alt="大喵桌面伙伴" width="220" />

# Damiao（大喵）

**面向 macOS 的本地优先个人 AI 伙伴——帮你守住注意力、主动跟进事务，并且越用越顺手。**

[![License: MIT](https://img.shields.io/badge/License-MIT-18181b.svg)](LICENSE)
[![Platform: macOS](https://img.shields.io/badge/Platform-macOS-18181b.svg)](#快速开始)
[![Node.js >=24](https://img.shields.io/badge/Node.js-%3E%3D24-18181b.svg)](#快速开始)

[English](README.md) | **简体中文**

</div>

---

https://github.com/user-attachments/assets/f2b8cbd7-2993-4dc8-bf96-c5f9470570b8

---

## 我为什么创建了大喵

今天大多数 AI 工具本质上还是一次性的聊天框。高强度拿它们处理真实日常工作一段时间后，我反复撞上同样五个痛点——于是干脆自己做了 **大喵（Damiao）**。

### 1. Session 带来的注意力丢失

每件事开一个新标签页、新终端、新 Session。半天下来，手里散落着十几个互相不知道对方在干嘛的半成品对话，原本完整的心流和注意力也被切得稀碎。

大喵以**一条连续的主线**承载你当下真正关心的全局上下文与节奏；遇到临时想深挖的话题，随时拉出一条互不干扰的**旁聊**，聊完回到主线，思路不会断。

### 2. 我需要一个 Proactive（主动）的 Agent

真正好用的搭档，不会永远安静地躺在那里，非得你想起来问一句才动一下。

我希望它记住手上正在跟的事、按约定时间自己去巡检，在事情真的有进展、出现卡点、或者需要我拍板的时候主动拍我一下——而不是逼我每天反复去追问同样的状态。

### 3. 连接器 + 感知：从 *Human-in-the-Loop* 切换到 *Human-on-the-Loop*

日常工作里最消耗精力的往往不是做决定，而是当「人肉胶水」：不停在 GitHub PR、Jira、Slack、邮件、日历和后台跑着的 Coding Agent 之间切来切去、搬运上下文。

把只读连接器和持续感知接进大喵（再配合 Herdr 协调后台多个 Coding Agent）之后，盯变化、过滤噪声、先核查事实这些脏活累活交给它，只把真正值得拍板的事情带到我面前——人不再被困在循环里，而是站在循环之上掌舵。

全新 Agent Home 默认不安装任何感知器。要启用预设，可用 `PATCH /v1/v2/connectors/:id` 和 `PATCH /v1/sensors/:id` 分别配置并启用连接器与感知器，例如 `github` / `github-prs`、`jira` / `jira-assigned`。已有显式配置会保留；启用 GitHub 小应用不会替你开启 Proactive 感知。

新动态和定期巡检会唤醒一个独立会话，复用主对话的模型、工具、连接器和 Skills。外部动态只作为线索；模型会通过工具查证现状，有值得提醒的变化才发消息。待办核查可附说明标记完成或淡出，也可从待办历史恢复；不用为每项待办预先绑定核查器。记录待办不等于设置提醒。

可在 `~/.damiao/memory/PROACTIVE_PREFERENCES.md` 的 `## Pause and volume` 下填写 `- Pause: all`（可加 `until YYYY-MM-DD`）、`- Max: 2 per day` 或 `- Max: 5 per week`。文件中的日限（0–100）覆盖应用设置，从本地午夜起计；未配置时，应用日限从本地 04:00 起计。周限按最近七天计数；这些偏好不影响你明确设置的定时任务。

### 4. 我需要它越用越顺手——可读、可改的 Memory

一个每天陪你干活的助手，不该每次打开都像初次见面，也不该把对你的理解藏进看不见、改不了的黑盒。

大喵把性格、工作约定和长期记忆都以**纯文本 Markdown** 保存在本机 `~/.damiao/` 里。合作得越久，它越懂你的习惯、术语、偏好和底线；而且任何时候你都可以直接打开文件看、直接改。

### 5. 随时可以构建的小应用（Mini-Apps）

工作里经常随口冒出一个小念头：「要是有个盯 PR 的小看板就好了」「要是有个像素办公室一眼看出哪个后台 Agent 正在等我回复就好了」。

这些小需求根本不值得另起仓库和折腾部署。在大喵里，你可以随时在工作台内长出一个带本地持久化的轻量化小应用，趁手即用。

---

## 快速开始

想在 macOS 上用一个窗口启动大喵，可以试用 [Electron 桌面版](apps/desktop/README.md)。它会自动启动后台服务并配对。

大喵首发支持 **macOS**，需要 **Node.js `>=24`**、**pnpm `10.34.3`**，以及至少一个可供 Pi 使用的模型提供商凭证（已有 `~/.pi/agent` 配置，或在终端中导出如 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` 等环境变量）。

```sh
git clone https://github.com/bigbigbo/damiao.git
cd damiao
pnpm install --frozen-lockfile
```

在第一个终端启动本地守护进程：

```sh
pnpm start
```

在第二个终端启动 Web 工作台：

```sh
pnpm dev:web
```

浏览器打开 **`http://127.0.0.1:5173`**，在 **设置** 里确认你的模型，就可以开始和大喵对话了。

所有个人状态、记忆与配置都保存在本机 **`~/.damiao/`**，不会写进代码仓库。

> **本地权限提醒：** 大喵在你的 macOS 当前用户权限下本地运行，这样才能真正读文件、执行命令、帮你把活干完。启用外部集成或远程访问前，请先阅读 [SECURITY.md](SECURITY.md)。

---

## 反馈、安全与贡献

- **Bug 反馈与想法建议**：请直接提交 [GitHub Issues](https://github.com/bigbigbo/damiao/issues)。
- **安全漏洞报告**：请勿发公开 Issue，按 [SECURITY.md](SECURITY.md) 私下联系 `zxb141242@gmail.com`。
- **参与贡献**：本地开发与提交前校验见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 致谢

- **特别致谢 Muse**：感谢一路上的启发、点拨与深度讨论，大喵背后许多关键想法都源自这些交流。
- 感谢支撑起这个项目的优秀开源基石，尤其是 [Pi](https://github.com/earendil-works/pi) 与 [Herdr](https://github.com/herdrdev/herdr)（上游许可副本保留在 [`apps/daemon/assets/herdr/LICENSE`](apps/daemon/assets/herdr/LICENSE)）。

## 开源协议

基于 [MIT License](LICENSE) 开源。Copyright (c) 2026 bigbigbo.
