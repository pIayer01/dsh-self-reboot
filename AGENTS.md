# AGENTS.md — dsh-self-reboot 交接说明

> 给**第一次接触这个项目**的 agent。读完这一份 + `README.md` 就能接手，不需要上一轮对话。
> 版本 `0.1.0`；最近实测 2026-12-12，Kali Rolling（Debian 系）/ node v26.13.1 / dsh 0.3.0-alpha.1。

## 1. 一句话

让 dsh（DeepSeek Harness）在**对话里重启自己**，重启后靠
`@deepseek-ai/dsh-session-auto-resume` **自动接上当前对话**。

用途：改完 dsh 插件 / MCP server / dsh 自身后，重启一次让新代码生效，而不用手动断开重开。

## 2. 两种形态

| 形态 | 入口 | 说明 |
|---|---|---|
| **dsh 插件（主路径）** | `dsh_reboot` 工具 | 宿主内的 cordis 插件，agent 在对话里直接调用；`lib/` 全部是它 |
| **独立脚本** | `dsh-reboot.ps1` / `dsh-reboot.bat`（Windows） | 不装插件时手动/排障用；本轮**没有改动** |

## 3. 硬性规则（违反会丢会话 / 丢进程）

1. **先 dry run**：`dsh_reboot({ dryRun: true, workingDirectory: "<workspace 根>" })`，确认 pid / 端口 / cwd / shell / 窗口 / auto-resume 都对。
2. **真跑会阻塞到 host 被杀**。这是设计，不是卡死：只有回合处于 interrupted，auto-resume 才会续接。
3. **被中断后不要重试**。中断 = 重启已经发生。先读 helper 日志确认。
4. **auto-resume 缺失时不要绕过检查**（不要自己拼 `kill` + 重开）——那样 host 回来了、对话却没了。
5. 杀掉的是**整棵进程树**（含 MCP 子进程），这是让工具改动生效的关键，不要只杀 host。
6. 插件在**宿主进程内**运行，**不经过** agent 的 bash 文件沙箱（read-only 会话里也能重启）。只装可信插件。
7. **确认需要重启才调用**。工具不替你判断"该不该重启"——那由调用方决定。改了 MCP 实现 / 插件 /
   host 代码、且不换新 host 无法生效时才调；不要"试探性重启"、不要因为一条命令失败了一次就重启、
   不要用它清临时错误。不确定就先 `dryRun: true` 并问用户。
8. **Windows 行为必须保持零变化**（用户明确要求，见 §11）。共享代码里的平台分支是**有意**的，不要"顺手简化"。

### 四道门禁（拒绝不是失败）

| 门禁 | 条件 | 不满足 |
|---|---|---|
| G1 目标 | 真 dsh node 进程（argv 位置匹配） | `no running dsh host found` |
| G2 依赖 | auto-resume 在 deps + bundles | `MISSING` → 拒绝 |
| G3 熔断 | 5 分钟内 < 3 次重启 | `circuit breaker ... refusing` |
| G4 其他任务 | 无 job/子代理/定时/其他会话 | `REFUSING TO REBOOT: N other task(s)` |

`force: true` 只覆盖 G3/G4。`dryRun` 会预告每一种拒绝（`WOULD REFUSE: ...`）。

## 4. 执行流程

```
agent 调 dsh_reboot
  └─ reboot()                          lib/reboot-core.js
       ├─ 找 host（WMI / ps -eww）     isDshHostCmdline + isNodeProcess
       ├─ 解析 exe/args/cwd/port
       ├─ 检测原始终端 + 原 shell        POSIX: 父链 / 环境提示 / 持久化
       ├─ 检查 auto-resume              lib/auto-resume.js（缺失则拒绝）
       ├─ 写续接标记                    lib/one-click.js（settled，见 §6）
       └─ 起 detached helper            Windows: WMI；POSIX: spawn detached
            └─ reboot-helper.js
                 ├─ sleep delaySeconds
                 ├─ 杀 host 整棵树       Windows: taskkill /T；POSIX: SIGKILL 后代+host
                 ├─ 等端口释放           net.createServer
                 └─ 重新拉起
                      Windows: cmd /c start "" <shell> -NoExit ...（可见控制台）
                      POSIX:   新终端窗口（konsole/gnome-terminal/… + 原 shell）
                               无显示/无终端: detached + ~/.dsh/logs/dsh-web-*.log
```

新 host 启动 → 加载 auto-resume → 读到标记 → 给本会话发续接消息（agent 会看到
`The Harness was restarted while you were working in this session...`）。

## 5. 文件地图

| 文件 | 作用 | 注意 |
|---|---|---|
| `lib/index.js` | 注册 `dsh_reboot` 工具（参数/描述/执行） | 描述按平台分叉，Windows 文本逐字保留原样 |
| `lib/reboot-core.js` | **所有平台相关逻辑**：列进程、杀进程、判活、等端口、启动、窗口 | 改动集中在这里 |
| `lib/reboot-helper.js` | 脱离宿主树的 helper，执行"杀→等→拉起" | 不能放进 host 的进程树 |
| `lib/auto-resume.js` | 检查/启用/安装 auto-resume bundle | 平台规则不同，见 §6 |
| `lib/one-click.js` | 找当前 session、写续接标记 | `settled` 平台不同，见 §6 |
| `test/fake-host.test.mjs` | decoy host 的单元/半集成测试 | 用 `sleep`，POSIX 向 |
| `test/posix-e2e.test.mjs` | POSIX 端到端（真实 helper/杀树/重启） | Windows 上自动跳过；不碰真 host |
| `install-posix.sh` | POSIX 安装 + 只读自检 | 不重启；`--uninstall` |
| `dsh-reboot.ps1` / `.bat` / `scripts/dsh-reboot.ps1` | Windows 独立脚本 | **未改动** |
| `cordis.patch.yml` | bundle patch：插入工具行 | — |
| `README.md` | 面向用户的完整文档（中文） | 平台表、窗口策略、排障 |

## 6. 平台差异（重要，别改错）

| 能力 | Windows | Linux / macOS |
|---|---|---|
| 列进程 | WMI `Get-CimInstance Win32_Process` | `ps -eww -o pid=,ppid=,args=`（`-ww` 必须，否则 tmux 的 `COLUMNS=80` 会截断长路径） |
| 停进程 | `taskkill /T` + 单杀 + `Stop-Process` | `SIGKILL` 后代 + host（排除 helper 自己） |
| 判存活 | `tasklist /FI` | 读 `/proc/<pid>/stat`，`Z` 算已死；失败才退回 `kill(pid,0)` |
| 启动 | `cmd /c start`，可见控制台，`-NoExit`/`/k` | 新终端窗口（konsole 用 `--separate`，其他用各自 `-e`/`--`），原 shell；无显示回退 detached + 日志 |
| 窗口 | 总是 `cmd /c start`（可见） | `detectTerminalEmulator`：持久化偏好 → 环境提示（`KONSOLE_VERSION` 等）→ 父链 → 桌面默认 → `x-terminal-emulator`/`xterm` |
| shell 继承 | 父链找 pwsh/powershell/cmd，持久化 | 父链找 zsh/bash/pwsh/…，持久化；裸名解析成绝对路径 |
| auto-resume 检测 | `dependencies` **且** `dsh.profile.bundles`（原规则） | 只看 `dsh.profile.bundles` |
| 续接标记 `settled` | `false`（原规则，可能弹"选会话"卡片） | `true`（走 `policy: resume`，自动续接） |
| 杀后判活 | 单次 `isAlive`（原规则） | `waitGone` 轮询 5s（避免僵尸误报） |

**为什么 POSIX 的 `settled` 是 true**：auto-resume 0.3.x 里
`settled:true → policy（默认 resume）`；`settled:false → unsettledPolicy（默认 ask）`，
ask 会弹右上角"会话恢复"卡片让用户手动勾选，不是自动续接。
Windows 保持 `false` 是因为用户要求 Windows 零变化、不想再验证。

**为什么 Windows 保留无锚定正则**：POSIX 把
`/@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js/` 锚定成 `$`，防止
`node -e "require('.../lib/bin.js')"` 被误判成 host；Windows 保留原规则。

## 7. 当前验证状态

| 平台 | 状态 |
|---|---|
| **Linux (Kali Rolling / Debian 系)** | ✅ 真机验证：`konsole + pwsh`、`konsole + zsh` 两次新窗口重启；auto-resume 两次 `status: resumed`；新 host 跑在 `pts/N`，父链 `konsole → shell → node`，PATH/nvm 完整；端口 3080 正常 |
| **Windows** | ⚠️ **本轮未验证**（用户要求零变化、不再去 Windows 验证）。Windows 代码路径已按平台守卫恢复原样；独立 ps1/bat 未动 |
| **macOS** | ⚠️ 未测（走 POSIX 分支，`ps -eww` 兼容 BSD；没有 macOS 环境） |

测试：`fake-host` **11/11**、`posix-e2e` **25/25**（2026-12-12，本机）。

## 8. 跑测试

```bash
node test/fake-host.test.mjs    # 11 项：decoy host 的检测/杀树/重启原语
node test/posix-e2e.test.mjs    # 25 项：真实 reboot()→helper→杀树→等端口→重启
```

- 都**不会**碰真实 host：每次调用都按 decoy pid 定点，测试结束清理自己的进程。
- `posix-e2e` 在 `win32` 自动跳过；`fake-host` 用 `sleep`，Windows 上跑不了（**本轮未改**）。
- POSIX 端到端会临时指向假 `DSH_HOME`，不写用户 `~/.dsh`；窗口分支通过 unset `DISPLAY`/`WAYLAND_DISPLAY` 走日志回退，测试时不会弹窗。

## 9. 安装 / 卸载

### POSIX

```bash
bash install-posix.sh              # 复制到 ~/.dsh/profiles/web/node_modules/dsh-self-reboot
                                   # 并登记 dependencies + dsh.profile.bundles；跑只读自检；不重启
bash install-posix.sh --uninstall  # 卸载（之后重启一次才真正卸载）
```

装完要**重启一次 dsh** 插件才加载；也可以用 dsh 的 HMR/插件页，但不要假设一定热加载。

### Windows

按 `README.md` 的 PowerShell 片段：复制 `package.json` / `cordis.patch.yml` / `README.md` /
`lib` / `scripts` 到 `%USERPROFILE%\.dsh\profiles\web\node_modules\dsh-self-reboot`，
再在 profile 的 `package.json` 里同时登记 `dependencies` 和 `dsh.profile.bundles`。
`npx -y @deepseek-ai/dsh plugin add` 在 Windows 上处理本地路径不可靠（pnpm 会把绝对路径当包名）。

## 10. 已知问题 / 坑

1. **`install-posix.sh` 把 `"dsh-self-reboot": "0.1.0"` 写进 dependencies**，这是本地包、npm 上没有；以后跑 `npx -y @deepseek-ai/dsh plugin ...`（pnpm install）可能尝试从 registry 拉 0.1.0 而失败。建议改成 `link:`/`file:` 或不写依赖（bundles-only 就够）。
2. **端口探测固定 `127.0.0.1`**：`--host 192.168.x.x` / `--host ::1` 会误判；`--port 0`（系统分配）会报 `nothing listening`。
3. **`findCurrentSession()` 取全机 mtime 最新的 session 日志**：多 workspace / 多标签页同时活跃时可能标错会话。
4. **路径含空格/单引号**：`cmdline.split(/\s+/)` 与 `exec '<exe>' ${args}` 会拆坏。
5. **窗口会累积**：每次重启开一个新窗口，旧窗口停在提示符；不想累积用 `hideWindow=true`。
6. **VS Code 集成终端 / tmux** 没有独立 emulator 可拉，检测不到，会回退桌面默认或日志。
7. **Windows 重启后可能弹"选会话"卡片**（因为 `settled=false`，见 §6），这是当前有意的行为。
8. **不要在 Windows 上跑 `fake-host`**（`sleep` 不存在）。

## 11. 本轮改动清单（相对原始 Windows 版）

仅列**影响行为**的；文档/注释不计。

**纯 POSIX 新增（Windows 不执行）**

- `ps -eww`（`reboot-core.js` `listUnixProcesses`）
- `/proc/<pid>/stat` 判活（`isAlive`，`isLinux` 守卫）
- POSIX 新终端窗口：`detectTerminalEmulator` / `windowShell` / `terminalArgvFor` /
  `dsh-reboot-window.json` 持久化；`launchHost` 的窗口分支在 Windows `return` 之后
- `resolveExecutable` / `resolveShellPath` 的 PATH 兜底（裸名 `pwsh` → 绝对路径）
- `waitGone` 轮询（helper 判活）
- `launchHost` POSIX 分支的 `spawn` error 监听

**共享代码，按平台守卫**

- `DSH_HOST_RE`：Windows 用原版无锚定；POSIX 用 `$` 锚定版（`DSH_HOST_RE_POSIX`）
- `checkAutoResume`：Windows `deps && bundles`；POSIX `bundles`
- `markSessionRunning` 的 `settled`：Windows `false`；POSIX `true`
- helper 判活：Windows 单次 `isAlive`；POSIX `waitGone`
- helper 的 `launch mode` 日志：仅 POSIX 打印
- `dsh_reboot` 工具描述 / `hideWindow` 说明：按平台分叉，Windows 文本逐字保留原样

**未改**

- Windows 的 WMI / `taskkill` / `tasklist` / `cmd /c start` 分支
- `dsh-reboot.ps1`、`dsh-reboot.bat`、`scripts/dsh-reboot.ps1`
- `spawnViaWmi`

## 12. 常见排障

| 现象 | 处理 |
|---|---|
| `no running dsh host found` | 检查 host 命令行是否真的匹配 `@deepseek-ai/dsh/lib/bin.js` 或 `bin/dsh`；POSIX 下确认 `ps` 没被 `COLUMNS` 截断（已用 `-eww`） |
| `REFUSING TO REBOOT` / `auto-resume: MISSING` | 到插件页启用 `Session auto-resume`（官方自带，不是从"添加插件"装） |
| 重启后没续接 | 看 helper 日志（`$TMPDIR/dsh-reboot-<pid>.log`）和新 host 日志（`~/.dsh/logs/dsh-web-*.log`）；确认 `settled`（POSIX 应为 true）和回合是否 interrupted |
| `port 3080 still held` | 旧 host 没退；helper 等 60s，仍失败就手动杀残留 |
| 新 host 没起来 | 看 `~/.dsh/logs/startup-*.log`，常见 `EADDRINUSE` |
| 窗口没出现 | 确认 `DISPLAY`/`WAYLAND_DISPLAY`、终端模拟器存在、`KONSOLE_VERSION` 等提示；`dsh_reboot` dry run 的 `window:` 行会说明 |

助手日志位置：`$TMPDIR/dsh-reboot-<hostPid>.log`；隐藏/回退模式的输出：`~/.dsh/logs/dsh-web-<time>.log`（含 token）。

## 13. 建议的下一步

1. （可选）Windows 上 `dry run` + 真跑各一次，确认零变化假设（用户目前不想做）。
2. 修 `install-posix.sh` 的本地依赖写法（`link:`/`file:`/省略）。
3. 发布前 bump 版本（0.1.0 → 0.1.1）。
4. macOS 实测（`ps -eww`、Terminal.app 开窗方式）。
5. 如需支持 `--host` / `--port 0`，把端口探测改成用 host 的实际绑定地址/配置探测。
