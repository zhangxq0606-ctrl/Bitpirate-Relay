[English](README_EN.md)

# Bitpirate-Relay

仅监听本机回环地址的 OpenAI 兼容中继 CLI：把本人合规持有的腾讯 WorkBuddy 共享积分接入 OpenCode、Pi 及其他 OpenAI 兼容客户端，内置前缀缓存规范化、用量账本和双端系统级安全存储。

```text
$ bpr init
Environment: win32 / Node 24.x
Detected clients: OpenCode=yes, Pi=no
...
Setup complete.
Next: run `opencode` (or `bpr run "Summarize this repository"`).
```

## 快速开始

环境要求：Windows 10/11（系统自带 Windows PowerShell 5.1 即可，装有 PowerShell 7 时优先使用）或 macOS 13+、Node.js `24+`，以及 OpenCode `2.x` 或 Pi（仅直连 HTTP 端点时无需客户端）。

### 1. 安装 CLI

```bash
npm install -g bitpirate-relay
```

安装后即可在任意目录运行 `bpr`（或 `bitpirate-relay`）。默认 Provider ID 为 `bitpirate-relay`，默认守护端口为 `17878`，与现有本地配置互不冲突。后续有新版本时，`bpr` 会在后台每 24 小时轻量检测一次并在终端或 `bpr serve doctor` 给出单行升级提示（可用 `BPR_NO_UPDATE_CHECK=1` 关闭）；升级执行 `npm install -g bitpirate-relay@latest && bpr serve restart`。

> 其他安装方式：从 [GitHub Releases](https://github.com/zhangxq0606-ctrl/Bitpirate-Relay/releases) 下载 `.tgz` 后运行 `npm install -g ./bitpirate-relay-<version>.tgz`；或源码安装（`git clone https://github.com/zhangxq0606-ctrl/Bitpirate-Relay.git && cd Bitpirate-Relay && npm ci && npm run build:runtime && npm link`）。

### 2. 一站式初始化

```bash
bpr init
```

向导会自动完成：检测本机客户端 → 浏览器主动完成本人账号 OAuth（已登录自动跳过） → 启动常驻守护并合并写入 OpenCode / Pi 配置（改动前自动备份） → 可选注册登录自启 → 运行 `bpr serve doctor` 体检。非交互脚本可传 `--site cn --client all --autostart --yes`。

完成后直接打开 OpenCode（或 Pi 的 `/model`）选择 `bitpirate-relay/*` 模型即可使用。

## 常用命令

| 命令 | 说明 |
|---|---|
| `bpr init [options]` | 一站式向导：登录授权、起守护、写客户端配置与体检 |
| `bpr [opencode args...]` | 临时回环端口拉起 OpenCode（退出即销毁，不改全局配置；未授权前置提示） |
| `bpr auth login\|refresh\|status\|logout [cn\|intl] [--account <name>]` | 管理默认或自定义命名账号槽位 |
| `bpr serve install [--client opencode\|pi\|all\|none]` | 启动/重启守护并写入 OpenCode 或 Pi 配置（默认 `opencode`） |
| `bpr serve autostart` / `bpr serve off` | 注册或清除登录自启（Windows 无窗口任务 / macOS LaunchAgent） |
| `bpr serve uninstall [--client opencode\|pi\|all]` | 停守护、清自启并摘除客户端配置里的 `bitpirate-relay` 条目 |
| `bpr serve doctor` / `bpr serve print-config <pi\|openai>` | 只读体检 / 输出无密钥客户端配置模板 |
| `bpr usage` | 汇总长期 Token、前缀缓存命中率与积分账本 |
| `bpr models [--raw]` / `bpr config [--dir <path>]` | 查看路由（`--raw` 去掉 Provider 前缀）与配置诊断 |

## 核心特点

- **零运行时依赖与明确合规边界**：纯 Node.js 原生实现，仅监听 `127.0.0.1`；凭据经 Windows DPAPI（兼容 PowerShell 5.1/7）或 macOS Keychain 加密保存并带跨进程互斥刷新锁，日志按白名单脱敏落盘本机，不上传任何数据。
- **前缀缓存规范化与长期账本**：自动对工具定义排序并归一空内容块，避免客户端重排击穿缓存；本地记录命中率、低命中大请求告警与只追加用量账本。
- **流式韧性与严格协议校验**：支持流式/非流式对话、原生工具调用首帧对齐、推理档位校验与受限图片输入（PNG/JPEG/WebP）；断连即中止上游，未吐正文前自动短退避重连，`429 Retry-After` 显式透传。
- **双端一致与无窗口常驻**：Windows 与 macOS 共用同一 `bpr` 入口，自动为国内域名追加 `NO_PROXY` 直连；守护进程支持登录自启与后台 OAuth 预刷新。
- **声明式多账号与可扩展模型**：开箱提供 `cn` / `intl` 默认槽位，支持 `--account <name>` 追加账号（保存前校验 UID 防误覆盖，只允许手动切换、不自动轮换）；模型与默认预算可通过本地 `config.json` 覆盖。

## 合规边界与免责声明

本项目仅面向个人合规持有账号的本地互操作与工程实践研究。它不扫描其他应用数据、不提取既有 Cookie、不伪造设备或客户端指纹、不做自动账号池轮换或风控/计费绕过。

WorkBuddy 模型级聊天接口并非公开稳定 API，上游协议变更或限制可能导致随时不可用；本项目不保证长期兼容性，请勿用于违反上游服务条款的用途。

## 源码开发与文档

```bash
npm run check   # 类型检查 + 编译 + 全量测试（CI 与本地同源命令）
```

- [架构说明](ARCHITECTURE.md)
- [双端运行、配置与排障](docs/OPERATIONS.md)
- [安全说明与漏洞报告](SECURITY.md)
- [MIT License](LICENSE)
