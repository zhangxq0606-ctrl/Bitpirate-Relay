[English](README_EN.md)

# Bitpirate-Relay

仅监听本机回环地址的 OpenAI 兼容中继 CLI：把本人合规持有的腾讯 WorkBuddy 共享积分接入 OpenCode 与其他 OpenAI 兼容客户端，内置前缀缓存规范化、用量账本和双端系统级安全存储。

```text
$ bpr auth login cn
$ bpr serve install
$ bpr usage
Ledger: .../BitpirateRelay/usage.jsonl
Total:  42 req | in 182,400 | cached 164,160 (90.0%) | out 9,210 | credit 1.42
```

## 快速开始

环境要求：Windows 或 macOS、Node.js `24+`、OpenCode `2.x`（仅使用标准 HTTP 端点时无需 OpenCode）。

### 1. 安装 CLI

```bash
git clone https://github.com/zhangxq0606-ctrl/Bitpirate-Relay.git
cd Bitpirate-Relay
npm ci
npm run build:runtime
npm link
```

安装后即可在任意目录运行 `bpr`（或 `bitpirate-relay`）。默认 Provider ID 为 `bitpirate-relay`，默认守护端口为 `17878`，与原有自用配置互不冲突。

### 2. 登录授权并启动

```bash
# 浏览器主动完成本人账号 OAuth（国内默认槽位 cn，国际槽位 intl）
bpr auth login cn

# 方式 A：临时回环中继一键启动 OpenCode（退出即销毁，不改全局配置）
bpr run -m bitpirate-relay/workbuddy-cn/kimi-k3.2-flash "总结当前项目结构"

# 方式 B：安装常驻守护并合并写入全局 OpenCode 配置（桌面端与直连 opencode 共用）
bpr serve install
bpr serve autostart   # 可选：注册登录自启（Windows 无窗口任务 / macOS LaunchAgent）
bpr serve doctor      # 只读体检：守护、配置对齐、自启与授权槽位
```

其他 OpenAI 兼容客户端（含 Pi）可直连 `http://127.0.0.1:17878/v1`，执行 `bpr serve print-config pi` 或 `bpr serve print-config openai` 输出无密钥连接模板，Bearer 密钥保存在本机数据目录的 `runtime/service-key.json`。

| 命令 | 说明 |
|---|---|
| `bpr [opencode args...]` | 临时端口一键拉起 OpenCode |
| `bpr auth login\|refresh\|status\|logout [cn\|intl] [--account <name>]` | 管理默认或自定义命名账号槽位 |
| `bpr serve install\|start\|stop\|restart\|status\|autostart\|off\|doctor\|print-config` | 管理常驻守护、自启与客户端配置模板 |
| `bpr usage` | 汇总长期 Token、前缀缓存命中率与积分账本 |
| `bpr models [--raw]` / `bpr config [--dir <path>]` | 查看路由（`--raw` 去掉 Provider 前缀）与配置诊断 |

## 核心特点

- **零运行时依赖与明确合规边界**：纯 Node.js 原生实现，仅监听 `127.0.0.1`；凭据经 Windows DPAPI 或 macOS Keychain 加密保存并带跨进程互斥刷新锁，日志按白名单脱敏落盘本机，不上传任何数据。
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
