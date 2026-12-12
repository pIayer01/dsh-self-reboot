# 交接提示词

> 把本文件整段粘贴给一个**没接触过本项目**的 agent。它应该先读 `AGENTS.md` 和 `README.md`，再动手。

---

你接手的是 **`dsh-self-reboot`**：让 DeepSeek Harness（dsh）在**对话里重启自己**，并靠
`@deepseek-ai/dsh-session-auto-resume` 在重启后**自动续接当前对话**的 dsh 插件。

## 动手前必读

1. `AGENTS.md` — 项目全貌、硬性规则（§3）、平台差异（§6）、已知坑（§10）
2. `README.md` — 面向用户的文档（安装、工具参数、原理、排障）

读完再动手，**不要凭印象改代码**。

## 环境

- 运行环境：Windows / Linux（macOS 未实测）；dsh `0.3.x`；node ≥ 22.19
- 插件主路径：`lib/`（cordis 插件）
- Windows 独立脚本：`dsh-reboot.ps1` / `dsh-reboot.bat`（**不要改**）
- 当前版本 `0.1.0`

## 当前验证状态

| 平台 | 状态 |
|---|---|
| Windows | ✅ 真机验证（杀整棵树 + 原 shell 重启 + 续接 `resumed`） |
| Linux | ✅ 真机验证（Kali Rolling / node 26.13.1，konsole + zsh / pwsh 都验过） |
| macOS | ⚠️ 走同一 POSIX 分支，未实测 |

测试：`node test/fake-host.test.mjs`（11 例，POSIX 向）、`node test/posix-e2e.test.mjs`（25 例，win32 自动跳过）。

## 绝对不要做

1. **没装 / 没启用 `@deepseek-ai/dsh-session-auto-resume` 时重启宿主** —— host 会回来，对话会丢。
2. **绕过 `dsh_reboot` 的检查**自己拼 `kill` + 重开 —— 同上。
3. **真跑前不做 `dryRun: true`**。
4. **改 `dsh-reboot.ps1` / `.bat`**，或把 Windows 平台守卫合并掉（用户明确要求 Windows 零变化）。
5. **在用户没要求时重启宿主** —— 会中断当前对话。
6. **武断重启** —— 只有确认"改了 MCP/插件/host 且不重启不生效"时才调；不要试探性重启，
   不要因为一条命令失败一次就重启，不要用它清临时错误。不确定就先 `dryRun: true` 并问用户。

## 常用命令

```bash
# 只读自检 / 安装（不重启）
bash install-posix.sh

# 测试
node test/fake-host.test.mjs
node test/posix-e2e.test.mjs

# dsh 不在 PATH 时，用全称
npx -y @deepseek-ai/dsh plugin --profile web add <pkg>
npx -y @deepseek-ai/dsh web
```

## 第一步（只读）

1. 读 `AGENTS.md` §3（硬性规则）、§6（平台差异）、§10（已知坑）
2. 跑测试确认基线
3. 向用户复述：你理解的约束 + 当前状态，然后**等具体任务**

## 用户可能给你的任务

- 继续平台适配（macOS / `--host` / `--port 0`，见 AGENTS.md §10）
- 修 `install-posix.sh` 的本地依赖登记问题
- 检查某次重启的 helper 日志 / 续接结果
- 发布前 review、bump 版本