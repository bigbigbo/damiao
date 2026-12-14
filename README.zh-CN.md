<div align="center">

<img src="packages/web/public/damiao-scenes/idle.gif" alt="大喵桌面伙伴" width="220" />

# Damiao（大喵）

**面向 macOS 的本地优先个人 AI 幕僚宿主与多 Coding Agent 编排工作台。**

[![License: MIT](https://img.shields.io/badge/License-MIT-18181b.svg)](LICENSE)
[![Platform: macOS](https://img.shields.io/badge/Platform-macOS-18181b.svg)](#运行环境要求macos)
[![Node.js >=24](https://img.shields.io/badge/Node.js-%3E%3D24-18181b.svg)](#运行环境要求macos)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-18181b.svg)](#系统架构)

[English](README.md) | **简体中文**

</div>

---

## 项目简介

**Damiao（大喵）** 是一款为 macOS 日常工程与知识工作打造的本地优先、自托管个人 AI 助手宿主（Chief of Staff）。

它把原本散落在临时浏览器标签页和多个终端窗口里的上下文收拢到同一个私有 Agent Home（`~/.damiao/`）：由仅监听本机回环地址的守护进程（`@damiao/daemon`）驱动，搭配简洁克制的 React 工作台（`@damiao/web`），统一承载持续对话、纯文本记忆、注意力待办与定时巡检、只读工作流连接器、受限 Mini-App 以及多 Coding Agent 编排。

---

## 核心特性

- **原生 Pi 主脑与本机工具**：内嵌 [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi)，具备原生文件读写、检索与 Bash 执行能力，支持流式输出、图片附件（单张最大 15 MiB）、可定制角色档案（`SOUL.md`，默认伙伴为 **Milo**）以及 `SKILL.md` 技能扩展。
- **主线对话 + 隔离旁聊（Side Threads）**：持续事务留在主时间线，临时问题可随时拉起独立旁聊（`/threads/:threadId`）。旁聊默认不加载 `memory/FOCUS.md` 与主动提醒偏好，仅在用户明确要求时才写回共享记忆。
- **本地记忆、注意力引擎与定时任务**：基于纯文本 Markdown 的可审计记忆体系（`AGENTS.md`、`SOUL.md`、`memory/USER.md`、`memory/MEMORY.md`、`memory/GOALS.md`、`memory/FOCUS.md`、`memory/journal/`），结合 SQLite 驱动的注意力工作台（`/focus`），支持待办闭环跟踪、巡检日志、决策卡与周期性定时查询。
- **Herdr 多 Coding Agent 编排与像素办公室**：通过 [Herdr](https://github.com/herdrdev/herdr) 调度并协调本机多种编码 CLI（Claude Code、Codex、Cursor Agent、Antigravity、Gemini CLI、OpenCode、GitHub Copilot），并内置 **Herdr 像素办公室（Pixel Office）** Mini-App 实时查看各工位与 Agent 状态。
- **只读连接器、感知器、Composio 与 MCP**：内置只读连接器与轮询感知器，覆盖 **GitHub**（`gh`）、**Jira**（HTTP + 可选 `twg` 连通性检测）、**Slack**（Token + 频道白名单）与本机文件监控；可选接入 **Composio**（**Gmail**、**Google Calendar**、**Notion**、**Linear**）；支持对本机 `stdio` 与远程 HTTP **MCP** 服务的只读发现与显式导入。
- **受限 Mini-App 运行时与资料库**：内置 **PR Radar**、**GitHub Inbox**、**Herdr 像素办公室** 等小应用，界面运行在沙盒 iframe 中，服务端运行在独立 Node 子进程（启用 `--permission`、剥离宿主环境变量并按 manifest 校验宿主能力）；配套 **资料库（Library）**（`/library`）统一浏览交付物与附件。
- **macOS 原生体验**：支持通过 `osascript` 发送系统桌面通知，并提供 `pnpm launchd:plist` 一键生成 `launchd` 后台常驻配置。
- **回环优先的安全默认项**：Daemon 固定监听 `127.0.0.1:17471` 并以 `0600` 权限生成 64 位十六进制 Bearer Token（`~/.damiao/token`）；Web 开发与预览服务默认仅监听 `127.0.0.1`，远程访问需通过环境变量显式开启。

---

## 系统架构

```mermaid
flowchart LR
  subgraph Web["@damiao/web (React 19 + Vite)"]
    UI["主线 / 旁聊 / Focus 注意力台 / Library 资料库 / Mini-App 宿主"]
    State["TanStack Query（服务端缓存） + XState v5（UI 与 SSE 生命周期）"]
  end

  subgraph Contracts["@damiao/contracts"]
    Schema["Effect Schema 品牌 ID、命令、查询、SSE 事件与领域错误"]
  end

  subgraph Daemon["@damiao/daemon (Hono 边缘 + Effect 4 内核)"]
    Gateway["HTTP / SSE 网关 (127.0.0.1:17471, Bearer 鉴权)"]
    Brain["Brain 主脑 (Pi SDK + MCP + Herdr 编排)"]
    Attention["Attention 注意力引擎 + Schedules + 记忆代谢"]
    Connectors["只读连接器与感知器 (GitHub / Jira / Slack / Composio)"]
    MiniApp["Mini-App 宿主 (Node --permission 子进程)"]
    Store[("SQLite + Agent Home (~/.damiao)")]
  end

  UI --> State
  State -- "HTTP /v1 + SSE" --> Gateway
  Schema -. "共享编解码契约" .-> State
  Schema -. "共享编解码契约" .-> Gateway
  Gateway --> Brain
  Gateway --> Attention
  Gateway --> Connectors
  Gateway --> MiniApp
  Brain --> Store
  Attention --> Store
  Connectors --> Store
  MiniApp --> Store
```

### 三包职责划分

| Workspace 包 | 路径 | 职责说明 |
| --- | --- | --- |
| `@damiao/contracts` | `packages/contracts` | 纯 `effect` `Schema` 构建的共享协议契约（强类型 ID、命令/查询/SSE 事件模型与 `Schema.TaggedError` 领域错误），不依赖 Node 或浏览器专属 API。 |
| `@damiao/daemon` | `packages/daemon` | 边缘为轻量 Hono HTTP/SSE 网关，内核全量基于 `effect@^4.1.5` 划分限界上下文（`conversation`、`brain`、`attention`、`connectors`、`mini-app`、`schedules`、`assets`、`platform`），持久化使用 SQLite（`better-sqlite3`）。 |
| `@damiao/web` | `packages/web` | React 19 + Vite 8 + Tailwind CSS v4 + Base UI（`@base-ui/react`）+ Lucide 图标工作台；TanStack Query 负责唯一服务端缓存，TanStack Router 负责视图路由，XState v5 负责纯 UI 交互与连接状态机。 |

---

## 运行环境要求（macOS）

- **操作系统**：macOS（桌面通知与 `launchd` 面向 macOS；核心 Daemon 与 Web 基于 Node.js）
- **Node.js**：`>=24`
- **包管理器**：`pnpm@10.34.3`
- **Pi 模型提供商配置**：至少为一个模型提供商配置好 `@earendil-works/pi-coding-agent` 可识别的凭证（例如已有 `~/.pi/agent` 全局配置，或在启动 Daemon 的终端中导出 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` 等环境变量）

---

## 快速开始

### 1. 克隆仓库并安装依赖

```sh
git clone https://github.com/bigbigbo/damiao.git
cd damiao
pnpm install --frozen-lockfile
```

### 2. 为 Pi 准备模型凭证

大喵通过内嵌的 Pi SDK（`@earendil-works/pi-coding-agent`）发现和调用模型。启动 Daemon 前，请确保满足以下任一条件：

- 本机已有可用的 `~/.pi/agent` 配置（也可通过 `PI_CODING_AGENT_DIR` 指定隔离目录）；**或**
- 在启动 Daemon 的终端里导出模型提供商 API Key（如 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`）。

进入 Web 工作台后，随时可在 **设置 → 模型** 中切换默认模型与思考强度（保存到 `~/.damiao/brain-config.json`）。

### 3. 启动本地 Daemon（终端 1）

```sh
pnpm start
```

首次启动会自动初始化 `~/.damiao/` 目录，生成 `0600` 权限的 64 位十六进制 Token（`~/.damiao/token`）以及默认的 `SOUL.md`、`AGENTS.md` 和 `memory/USER.md`，并监听 `http://127.0.0.1:17471`。

> **提示（临时隔离试用）：** 如不想写入默认的 `~/.damiao/`，可在两个终端同时指定临时目录：
> ```sh
> export DAMIAO_DIR="$(mktemp -d)"
> ```

### 4. 启动 Web 工作台（终端 2）

```sh
pnpm dev:web
```

在浏览器打开 **`http://127.0.0.1:5173`**。

在本机回环开发模式下，Vite 会将 `/v1` 代理至 `http://127.0.0.1:17471`，且仅对直接来自 `127.0.0.1` / `localhost` 且不含代理转发头的请求自动注入本地 `~/.damiao/token`。打开 **设置** 确认模型后，即可在主线发送第一条消息。

---

## 配置、远程访问与后台常驻

### Agent Home 状态目录

所有运行状态默认存放在仓库之外的 `~/.damiao/`（可通过 `DAMIAO_DIR` 覆盖）：

```text
~/.damiao/
├── token                  # 0600 权限的 64 位十六进制 Bearer 访问凭证
├── damiao.db              # SQLite 数据库（对话、注意力账本、定时任务、资料索引）
├── brain-config.json      # 当前模型、思考强度与判定模型配置
├── SOUL.md                # 助手名称与性格定义（YAML frontmatter + Markdown）
├── AGENTS.md              # Agent Home 运行宪章
├── mcp.json               # 0600 权限的已导入 MCP 服务配置
├── memory/                # USER.md、MEMORY.md、GOALS.md、FOCUS.md、journal/、archive/
├── sessions/              # Pi 会话记录
├── skills/                # 本机 SKILL.md 技能目录
├── connectors/            # 连接器注册表与感知器配置
├── apps/                  # Mini-App 代码包与独立数据目录
└── artifacts/             # 交付产出物（在资料库视图中展示）
```

### 核心环境变量

| 变量名 | 默认值 | 生效范围 | 说明 |
| --- | --- | --- | --- |
| `DAMIAO_DIR` | `~/.damiao` | Daemon & Vite | Agent Home 状态目录路径。 |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Daemon（Pi SDK） | 可选的独立 Pi 凭证与全局配置目录。 |
| `DAMIAO_WEB_DAEMON_PORT` | `17471` | Vite 代理 | `/v1` 代理指向的本机 `127.0.0.1` Daemon 端口。 |
| `DAMIAO_WEB_HOST` | `127.0.0.1` | Vite dev / preview | Web 服务监听地址；非显式私有网络部署请保持 `127.0.0.1`。 |
| `DAMIAO_WEB_ALLOWED_HOSTS` | *（空）* | Vite dev / preview | 逗号分隔的**完整精确主机名**白名单（拒绝 `.ts.net` 前缀或 `*` 通配符）。 |
| `VITE_DAEMON_URL` | *（空，走同源 `/v1`）* | Web 构建 / 开发 | 可选显式 Daemon 地址；设置后将关闭本机开发态自动 Token 注入。 |
| `HERDR_BIN_PATH` | *（自动探测）* | Daemon | 自定义 `herdr` 可执行文件绝对路径。 |
| `HERDR_SOCKET_PATH` | `~/.config/herdr/herdr.sock` | Daemon | 自定义 Herdr Unix Socket 路径。 |

### 可选远程访问（如 Tailscale）

Daemon 始终只监听 `127.0.0.1:17471`。如需从个人手机或另一台受信任设备访问：

1. 使用构建后的预览服务（端口 `5174`）并显式指定精确主机名白名单：
   ```sh
   DAMIAO_WEB_HOST=127.0.0.1 \
   DAMIAO_WEB_ALLOWED_HOSTS=my-mac.tailnet-example.ts.net \
   pnpm preview:web
   ```
   *（若未在本机通过 `tailscale serve` 反代，可将 `DAMIAO_WEB_HOST` 设为你的私有 Tailnet 网卡 IP。）*
2. 在前端前置 **HTTPS（TLS）** 代理（如 `tailscale serve`），并确保 `/v1/events/stream` 的 SSE 流不被代理缓冲。
3. 在远端浏览器打开该 HTTPS 地址，将 `~/.damiao/token` 中的 64 位凭证粘贴到 **TokenGate** 登录界面完成认证。

> **远程访问安全提示：**
> - 自动注入 Token 仅在直接访问本机回环的 `pnpm dev:web` 生效；一旦走 `preview`、反向代理或远程主机，均强制手动输入 Token 登录。
> - 凭证仅通过 `Authorization: Bearer` 请求头传输（绝不写入 URL），并按浏览器源隔离保存。请仅在私有网络、TLS 与受信任设备上使用。

### 使用 `launchd` 作为 macOS 后台常驻服务

生成指向当前仓库路径与 Node 可执行文件的 plist 并加载：

```sh
pnpm launchd:plist > ~/Library/LaunchAgents/local.damiao.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/local.damiao.plist
```

停止并卸载：

```sh
launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/local.damiao.plist
```

*（如使用自定义 `DAMIAO_DIR`，在运行 `pnpm launchd:plist` 前先导出该变量，生成的 plist 会自动写入 `EnvironmentVariables`。）*

---

## 可选外部集成

所有外部集成均为按需开启，可在 Web 工作台的 **设置** 面板中配置：

- **GitHub（只读）**：复用本机 [`gh`](https://cli.github.com/) 登录态（`gh auth login`）并限定只读命令白名单，驱动 PR Radar、GitHub Inbox 与注意力感知。
- **Jira（只读）**：通过 Jira HTTP 地址、邮箱与 API Token 定时拉取；可选探测本机 [`twg`](https://developer.atlassian.com/cloud/twg-cli/getting-started/installation/) CLI 连通性。
- **Slack（只读）**：使用用户配置的 Token、显式频道白名单与可选提及标识，仅调用只读接口。
- **Composio（可选云端 OAuth / MCP）**：通过 `@composio/core`（已设置 `allowTracking: false`）接入 **Gmail**、**Google Calendar**、**Notion** 与 **Linear**；其中 Gmail 与 Google Calendar 内置精选只读轮询感知器。
- **MCP 服务**：对本机已有 MCP 配置进行只读发现（不自动启动外部进程，快照中脱敏全部凭据），需用户手动确认导入并启用后才生效（支持 `stdio` 与远程 HTTP）。
- **Herdr 多 Agent 编排**：按 `HERDR_BIN_PATH` → 系统 `PATH` → 托管下载固定版本 `v0.9.5`（内置 SHA-256 校验）顺序解析。具体子 Agent CLI（`claude`、`codex`、`cursor-agent`、`agy`、`gemini`、`opencode`、`copilot`）的安装、鉴权与审批策略仍由各工具自身管理。

---

## 安全与信任边界

大喵是一个**面向本机单用户的强能力宿主**，并非多租户沙盒。启用外部工具或远程访问前请了解以下真实边界（完整说明见 [SECURITY.md](SECURITY.md)）：

| 组件 | 真实信任边界 |
| --- | --- |
| **主对话与 Pi 原生工具** | 原生文件读写与 Bash 工具以你的 **macOS 当前用户权限** 执行。请像审查代码一样审查 `AGENTS.md`、`SKILL.md` 与外部提示词。 |
| **模型提供商** | 系统提示、对话内容、记忆片段与工具结果会发送至你在 Pi 中选择的模型服务商。 |
| **Daemon Token 与 Web UI** | 任何持有 `~/.damiao/token` 的人都能通过助手执行操作。请保持 Daemon 仅监听 `127.0.0.1` 并妥善保护 `~/.damiao/` 及其备份。若 Token 泄露：停止 Daemon → 删除 `~/.damiao/token` → 重启生成新 Token → 重新登录。 |
| **MCP 与 Composio** | 本机 `stdio` MCP 会以你的系统账号启动子进程；远程 MCP 与 Composio 云端服务会处理授权及工具调用流量。 |
| **Mini-App 运行时** | 前端位于沙盒 iframe + CSP 中，后端运行于带 `--permission`、剥离宿主环境变量并校验 manifest 权限的独立 Node 子进程。该隔离属于**有限隔离**，仅运行已审查的代码。 |
| **Herdr Worker** | 每个 Coding CLI 各自持有独立凭证、文件系统权限与审批策略，终端输出中也可能包含敏感信息。 |

---

## 开发与测试

在仓库根目录运行三道本地验证门禁：

```sh
pnpm typecheck
pnpm verify
pnpm build
```

- `pnpm typecheck`：对 `contracts`、`daemon`、`web` 三个包执行 TypeScript 类型检查。
- `pnpm verify`：使用 Node 原生测试运行器执行 Daemon 与 Web 全部自动化测试。
- `pnpm build`：构建前端生产产物（`packages/web/dist`）。

使用隔离临时状态目录做手工验证的完整流程，请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 问题反馈、安全报告与贡献

- **Bug 反馈与功能建议**：请统一提交至 [GitHub Issues](https://github.com/bigbigbo/damiao/issues)。
- **安全漏洞披露**：请勿在公开 Issue 中披露，按 [SECURITY.md](SECURITY.md) 私下发送至 `zxb141242@gmail.com`。
- **参与贡献**：请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 了解架构边界、脱敏规范与 PR 验收流程。

### 上游致谢

大喵基于以下优秀的开源项目构建：

- [Pi（`@earendil-works/pi-coding-agent`）](https://github.com/earendil-works/pi) — 内嵌式编码 Agent SDK（MIT）
- [Herdr](https://github.com/herdrdev/herdr) — Coding Agent 工作区编排器（Apache-2.0，上游许可副本保留在 [`packages/daemon/assets/herdr/LICENSE`](packages/daemon/assets/herdr/LICENSE)）
- [Effect](https://effect.website/)、[Hono](https://hono.dev/)、[TanStack](https://tanstack.com/)、[XState](https://stately.ai/docs/xstate)、[Base UI](https://base-ui.com/) 以及 [Model Context Protocol](https://modelcontextprotocol.io/)

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。Copyright (c) 2026 bigbigbo.
