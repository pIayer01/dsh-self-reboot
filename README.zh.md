# dsh-self-reboot

[English](README.md) | 中文

让 dsh（DeepSeek Harness）**自己重启自己**，并且重启后**对话自动接上**。

目的是让 dsh 能编辑、测试自己的工具：有时候改完 MCP server 或插件，需要重启一次 dsh 服务，新的工具实现才能生效，这很麻烦，需要手动敲提示词唤醒，而且打断了AI思维路径。这个工具就是为了让AI自己调试的时候能自己重启自己，无需手动干预。

两种形态，**插件是主路径**：

| 形态 | 入口 | 何时用 |
|---|---|---|
| **dsh 插件** | `dsh_reboot` 工具 | agent 在对话里调用，一条就够 |
| 独立脚本 | `dsh-reboot.ps1` / `install-posix.sh` | 不装插件时手动/计划任务/排障 |

---

## ⚠️ 前置依赖（agent 先读这条）

**必须先安装并启用 `@deepseek-ai/dsh-session-auto-resume`**，否则重启后 host 会回来、**对话却不会续接**。

工具会自己检查：读 `~/.dsh/profiles/web/package.json`，确认它在 `dsh.profile.bundles` 里。
`dependencies` 对官方自带包**不是必需**——从插件页开关启用时只写 bundles（0.3.0-alpha.1 实测），
以前要求两者都在，会在插件已经加载的情况下误报 MISSING。缺失时**拒绝重启**（`isError: true`），因为
"重启完发现对话没了"比"不重启"糟糕得多。

agent 的正确反应只有两步：

1. 告诉用户需要这个 bundle，**问是否安装**（安装会访问 npm registry）
2. 用户同意后，带 `installAutoResume=true` 再调一次

**不要**绕过检查，也不要在缺依赖时自己拼 `Stop-Process` + 重开——那样能重启，但会丢会话。

`installAutoResume=true` 是**一键**的：安装或启用 → 写续接标记 → 重启 → 续接，一次调用闭环。

---

## GitHub 一键安装

网络能直连 `github.com` 时，一条命令即可（**装包 + 自动启用**）：

```bash
npx -y @deepseek-ai/dsh plugin --profile web add github:pIayer01/dsh-self-reboot
```

**为什么一步就够**：`dsh plugin add` 转发给 pnpm 装进 `node_modules`，随后 dsh 的
`reconcile()` 会检查新依赖的 `package.json`：

- 有 `dsh.bundle.patch` → **自动加进 `dsh.profile.bundles`**（本项目有）
- 没有 → 只当普通依赖装，并打印 `warning: ... declares no dsh.bundle`

本项目的 `package.json` 声明了 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`，
所以装完就是启用状态。

### 两个前提

| 前提 | 说明 |
|---|---|
| **仓库可见性** | 仓库为 public 时无需凭据；若你 fork 成 private，本机需要 GitHub 凭据（`git credential` 或 SSH key） |
| **网络** | `github.com:443` 必须能走 git 协议。它和 `api.github.com` 不是一回事——本机实测过 `api.github.com:443` 通、`github.com:443` 被重置（`Recv failure: Connection was reset`），这种情况要走代理 |

被墙时给 git 配代理：

```bash
git config --global http.proxy http://127.0.0.1:7897
```

### 离线安装（网络不通时）

```bash
# 在能访问的机器上
npm pack github:pIayer01/dsh-self-reboot
# 拷贝生成的 dsh-self-reboot-0.1.0.tgz 过去，然后
npx -y @deepseek-ai/dsh plugin --profile web add ./dsh-self-reboot-0.1.0.tgz
```

### 装完验证

```bash
npx -y @deepseek-ai/dsh --profile web --dump-config | grep dsh-self-reboot
```

或者直接看 profile：

```bash
cat ~/.dsh/profiles/web/package.json    # 应同时出现在 dependencies 和 dsh.profile.bundles
```

> 装完**必须重启一次 host**，工具才会出现在 agent 的工具列表里（插件代码不热重载；
> 有时 HMR 会先推送新的 schema，但插件本体仍需重启才生效）。

## 插件安装（离线/手动）

`npx -y @deepseek-ai/dsh plugin add` 走 pnpm，而 pnpm 在 Windows 上会把本地绝对路径当包名去 registry 解析
（`file:` / `link:` 都一样失败），所以直接装：

```powershell
$src = "<repo>"
$dst = "$env:USERPROFILE\.dsh\profiles\web\node_modules\dsh-self-reboot"
Remove-Item $dst -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $dst | Out-Null
Copy-Item "$src\package.json","$src\cordis.patch.yml","$src\README.md" $dst -Force
Copy-Item "$src\lib" $dst -Recurse -Force
Copy-Item "$src\scripts" $dst -Recurse -Force

# 登记到 profile（两个地方都要）
$p = "$env:USERPROFILE\.dsh\profiles\web\package.json"
$j = Get-Content $p -Raw | ConvertFrom-Json
$j.dependencies | Add-Member -NotePropertyName 'dsh-self-reboot' -NotePropertyValue '0.1.0' -Force
if ($j.dsh.profile.bundles -notcontains 'dsh-self-reboot') {
  $j.dsh.profile.bundles = @($j.dsh.profile.bundles) + 'dsh-self-reboot'
}
$j | ConvertTo-Json -Depth 10 | Set-Content $p -Encoding utf8
```

POSIX 一行：`bash install-posix.sh`（只读自检，不会重启）。

装完重启一次 host，`dsh_reboot` 就出现在工具列表里了。dsh 有 HMR，改 profile 后有时会自动推送
新的 schema，但**插件代码本身要重启才生效**。

---

## 什么时候该调（什么时候不该）

工具不替你判断"该不该重启"——那是调用方的事。所以调用前请**明确判断**：

**只有确认必须重启时才调**：你改了 MCP server 实现、dsh 插件/profile、或 dsh 本身，
而且不换新 host 这个改动就不可能生效（dsh 不会热重载 MCP server，也不会重新拉起被杀掉的那个）。

**不要因为下面这些理由调用**：

- 觉得"重启一下也许有用"
- 一条命令失败了一次，还没查清原因
- 想清掉临时错误、卡住的工具、或很慢的响应
- 用户没要求，你也说不清为什么需要重启

不确定就先 `dryRun: true`，把看到的结果告诉用户，让他决定。

## 工具 `dsh_reboot`

| 参数 | 默认 | 说明 |
|---|---|---|
| `delaySeconds` | `5` | 停 host 前的宽限期，留给用户读完回复 |
| `workingDirectory` | 当前 cwd | 新 host 的工作目录。**务必显式传 workspace 根目录**，早期 `cd` 过的话 cwd 已经不对了 |
| `shell` | 自动 | 强制指定重启用的 shell（`pwsh`/`powershell`/`cmd`/`bash`/`zsh`），覆盖自动检测 |
| `hideWindow` | `false` | 默认开**可见窗口**（用原来的终端/shell；能 Ctrl+C、能关窗）。设 true 则隐藏：detached，输出写 `~/.dsh/logs/dsh-web-<时间>.log`（token 也在里面）。没有显示环境时自动回退到这个日志 |
| `dryRun` | `false` | 只打印计划（host pid/端口/shell/cwd/依赖状态），什么都不做 |
| `installAutoResume` | `false` | **用户点头后才设**。见上面的前置依赖 |

**工具会阻塞到 host 被杀**——这是设计，不是卡死。原因见「续接：回合必须未完成」。

被中断后**不要重试**，重启已经执行了。

---

## 工作原理

### 杀的是整棵进程树，不是只重启 dsh

MCP server 是 dsh 的**子进程**。只换 host、留着旧的 MCP 子进程，等于**工具改动根本没生效**——
agent 会以为装上了新版本，实际还在跟旧实现对话。

所以重启做两件事：`taskkill /T` 带走整棵树（含 MCP），再用同样的命令行拉起新 host，
让它重新 spawn 全新的子进程。实测一次带走 4 个进程：

```
[02:27:57] stopping host 11428 (tree)
[02:27:58]   taskkill /T: ok
             ├─ PID 40328 (父 43176)
             ├─ PID 22476 (父 11428)   ← MCP server
             ├─ PID 43176 (父 11428)   ← MCP server
             └─ PID 11428 (父 40280)   ← dsh host
```

### helper 必须由 WMI 拉起

这是最反直觉的一点，也踩坑最多：

**杀树会把执行重启的代码自己也杀掉。** helper 哪怕是 `spawn(detached: true)` 也逃不掉，**两个独立原因**：

1. `detached` 只是脱离控制台，**父子关系还在**，`taskkill /T` 会把它连树带走。
2. **Windows Job Object。** dsh 运行在一个 job 里，子进程会继承它；关闭 job 时成员全部被杀，
   **与父子关系无关**。在运行中的宿主上实测：`IsProcessInJob` 对 dsh 本身和它大部分子进程都返回 `true`，
   `detached` 不会让你离开 job。

两种原因的结果一样：dsh 死了、helper 也死了、**没人启动新 host**，只能人工恢复。

解法：用 WMI 创建 helper——父进程变成 **`WmiPrvSE.exe`**，既不在 dsh 的树里，**关键的是新进程是在 job 之外创建的**。

```powershell
Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = '"C:\path\node.exe" "C:\path\reboot-helper.js" "C:\temp\spec.json"'
}
```

> 早先误判过"WMI 不可用"：当时是用 WMI 启动 **PowerShell 脚本**（`powershell.exe -File x.ps1`），
> 在 Session 0 下起不来。**WMI 启动 node.exe 完全正常**——node 是 exe，不需要脚本宿主初始化。
> 所以 `lib/reboot-core.js` 直接用 WMI 起 node helper。

### 参数用 JSON 文件传，不拼命令行

host 自己的命令行里含引号空格（`"node.exe" "...bin.js" web`），塞进 `Start-Process` 的参数引用会被
拆坏。所以 stage 1 把 exe/args/cwd/port 写成 `spec.json`，helper 读文件，命令行只剩两个路径。

### 窗口：默认可见、能 Ctrl+C

默认开可见窗口，并用 `-NoExit`（pwsh）/ `/k`（cmd）让 **shell 在 dsh 退出后继续留着**：
能看到 token、能 Ctrl+C、退出后停在提示符可以继续敲命令。

早先版本默认隐藏窗口，结果**没法 Ctrl+C 结束进程**——坏设计，已改回可见。
隐藏只在自动化场景有意义，用 `hideWindow=true`，输出改写到 `~/.dsh/logs/dsh-web-<时间>.log`（token 也在里面）。

**POSIX 也默认开窗口**：用宿主原来的**终端模拟器**（konsole / gnome-terminal / xfce4-terminal /
kitty / wezterm / xterm…）和原来的 **shell**（zsh / bash / pwsh…；pwsh 用 `-NoExit` 保留窗口，
其他 shell 在 host 退出后回到交互提示符）。新 host 跑在窗口里：能看 token、能 Ctrl+C、
退出后停在 shell 提示符。没有显示环境或找不到终端时才回退成 detached + 日志。

为什么默认开窗口而不是隐藏：**隐藏的 dsh 没法 Ctrl+C、也没有窗口可关，只能去查 PID 杀进程**，
对用户太不友好。隐藏只在无人值守场景用 `hideWindow=true`。
代价和 Windows 一样：每次重启多一个窗口，旧窗口会停在提示符；不想要就 `hideWindow=true`。

### Shell 继承

dsh 是从某个终端启动的（Windows: pwsh 7 / Windows PowerShell / cmd；POSIX: zsh / bash / pwsh…）。
直接拉起 node 会让新 host 的外壳变成默认 conhost / 没有 TTY，用户环境（PATH、profile、编码、
窗口样式）就悄悄变了。

脚本沿 host 的**父进程链**找第一个 shell，记进 `~/.dsh/dsh-reboot-shell.json`；POSIX 还把终端
模拟器记进 `~/.dsh/dsh-reboot-window.json`，之后每次沿用。（重启后的 host 是孤儿、父链查不到，
所以必须持久化。POSIX 的 argv[0] 常常是裸名 `pwsh`，会先解析成绝对路径再存。）

**不绑定某个固定 shell**：原来用 zsh 就用 zsh、用 pwsh 就用 pwsh，检测到什么用什么。

---

## 续接：回合必须未完成

`@deepseek-ai/dsh-session-auto-resume` 只续接**最后回合被中断**（interrupted）的会话。
如果回复已经写完、回合正常结束（`turn/end`），然后 host 才被杀，插件会判定"这轮已结束，没什么可续的"，
**不发续接消息**——对话就断了。

所以 `dsh_reboot` **故意阻塞**：host 在工具调用期间被杀，回合状态是 `interrupted`，续接才会发生。

```
t=0   工具开始执行，输出计划
t=5   旧 host 被杀   ← 此刻工具调用仍在进行，回合状态 interrupted
t=6   新 host 启动，加载 auto-resume
t=~10 读到标记 → 续接本会话 ✅
```

另外，**每次重启前插件都会自己写一次标记**（`~/.dsh/storages/session_auto_resume.json`）。
因为"配置里有没有装"和"当前 host 有没有加载"是两回事——刚装上/刚启用的 host 不会写标记，
新 host 就没东西可续。找当前会话的方式：扫 `~/.dsh/sessions/<workspace>/session-<uuid>/session.v4.jsonl.zstd`，
取 mtime 最新的，目录名就是 session id。

---

## 非目标与已知限制

**不做的事（有意为之）：**

- **判断"该不该重启"** —— 那是调用方的事。
- **跨会话协调** —— G4 会在有其他任务时拒绝，但不会协商或等待。
- **回滚** —— 没有上一版快照。
- **等当前回合说完** —— 阻塞是 auto-resume 的"回合被中断"规则要求的（见下）。

**已知限制：**

- **续接是尽力而为**：`auto-resume` 会拉起会话，但被打断的那次工具调用结果**未知**，调用方要自己重试或校验。
- **续接标记是我们自己写的**：`session_auto_resume.json` 一旦改结构，续接会静默失效。
- **找当前会话靠 mtime**：多个 workspace 同时活跃时可能选错。
- **没有变更验证**：不检查新代码能不能加载（那是 `dsh-ankh-guard` 的事）。
- **终端检测是个短名单**：VS Code 终端 / tmux 会回退到日志。
- **逃出 job object 是 Windows 专属**（WMI）；POSIX 用 detached spawn。
- **一个 DSH_HOME 一个 host**：标记和结果文件是按 home 存的。

## 为什么调用会阻塞

`dsh_reboot` 会一直阻塞到 host 死掉。这不是设计偏好，而是**被迫的**：

`@deepseek-ai/dsh-session-auto-resume` 只续接**最后一个回合被中断**的会话。如果工具立刻返回、回合正常结束，
host 之后才重启，那对话就彻底结束了。

所以工具把回合**一直按住**，host 在调用中途被杀，回合被记成 `interrupted`，续接才会发生。
**代价：调用方没法在同一个回合里把回复送出去。** 要说什么，请在调用前说完。

## 一次重启做什么

重启是一个事务，每个阶段都留下记录：

1. **预检** —— 记录 exe/args/cwd/shell、auto-resume 状态，以及**杀掉之前** host 的直接子进程（MCP server 等）。
2. **停止** —— 先温和（`taskkill` 不带 `/F`；POSIX 发 `SIGTERM`），再强杀。实际用了哪种方式会记下来（`stopMethod`）。
3. **等端口** —— 等端口释放（`downtimeMs`）。
4. **启动** —— 用原 exe/args/原 shell 拉起新 host。
5. **验证** —— 三项都要通过：`portListening`（端口在听）+ `httpStatus`（HTTP 有响应：200 或 401）+ `aliveAfter10s`。失败会**重试一次**。
6. **换代验证（swap）** —— 对比重启前后的子进程：不能有旧 pid 活着，新 host 必须有子进程。这才是"改过的 MCP/工具实现真的生效了"的证据，而不只是"端口回来了"。
7. **记录** —— `~/.dsh/logs/dsh-reboot-last.json` 保存完整结果；下次 `dryRun` 会把它念出来。

## 安全门禁

重启前必须通过四道门禁。**拒绝不是失败——那是门禁在干活。**

| 门禁 | 条件 | 不满足时 |
|---|---|---|
| **G1 · 目标可信** | 是真正的 dsh **node** 进程（入口脚本在 argv 位置，带同样命令行的 shell 包装不算） | `no running dsh host found` |
| **G2 · 依赖就绪** | `@deepseek-ai/dsh-session-auto-resume` 同时出现在 `dependencies` 和 `dsh.profile.bundles` | `auto-resume: MISSING …` → 拒绝重启 |
| **G3 · 重启熔断** | 最近 **5 分钟内少于 3 次**重启 | `circuit breaker: N reboots in the last 5 min (max 3) - refusing to restart; retry in ~Ns` |
| **G4 · 其他任务** | 没有后台 job / 子代理 / 定时任务 / 其他会话正在跑 | `REFUSING TO REBOOT: N other task(s) running (job, subagent)` |

`force: true` 只能越过 **G3 和 G4**。G1 没什么可重启的；G2 越过就会静默丢掉对话。

`dryRun: true` 会预告每一种拒绝——计划末尾出现 `WOULD REFUSE: …` 就说明真跑会被拦。

## 平台与权限

### 平台支持状态

| 平台 | 状态 |
|---|---|
| **Windows** | ✅ 端到端实测：假 host 测试 + 多次真重启（杀 4 进程、新 host 起在原 shell、对话续接、`runs.status: resumed`） |
| **Linux** | ✅ 端到端实测（Kali Rolling / Debian, node v26.13.1, procps 4.0.6）：假 host 杀树 → 等端口释放 → `ps -eww` 识别 → **新窗口重启（konsole + 原 shell）** → 输出在窗口 → 真实会话续接（auto-resume `resumed`，两次）。zsh / pwsh 两种原 shell 都验过 |
| **macOS** | ⚠️ 未实测：走同一 POSIX 分支，`ps -eww` 兼容 BSD，但没有 macOS 环境 |

平台的差异点：

| 能力 | Windows | Linux / macOS |
|---|---|---|
| 列进程 | WMI `Get-CimInstance Win32_Process` | `ps -eww -o pid=,ppid=,args=`（`-ww` 必须：tmux 里 `COLUMNS=80` 会把命令行截断） |
| 停进程 | `taskkill /PID /F /T`（树）+ 单杀 + `Stop-Process` 三重兜底 | `process.kill(pid,'SIGKILL')` |
| 判存活 | `tasklist /FI` | 读 `/proc/<pid>/stat` 的 state（`Z` 算已死），失败才退回 `kill(pid, 0)` |
| 等端口 | `net.createServer().listen()` | 同左 |
| 启动 | `cmd /c start`（必须有真控制台） | 打开**新终端窗口**（konsole / gnome-terminal / xfce4-terminal / kitty / wezterm / xterm…）；无显示或找不到终端时回退 detached + 日志 |
| 终端/shell 继承 | pwsh / powershell / cmd | 从父链检测**原始终端和原 shell**（如 konsole + zsh/pwsh），持久化后复用；不绑定某个固定 shell |

Windows 上 `spawn(shell, {stdio:'ignore'})` **起不来**（子进程没有控制台，`-NoExit` 失效），
只有 `cmd /c start` 能创建真正的控制台——这是实测结论，不是猜测。

### POSIX 实测（Debian / Kali）

```
node test/fake-host.test.mjs    # 11/11  原有用例
node test/posix-e2e.test.mjs    # 25/25  真实生产路径：reboot() → detached helper → 杀树 → 等端口 → 重启
```

第二套用假 host（命令行形状 = 装好的 `@deepseek-ai/dsh/lib/bin.js`）跑完整闭环，覆盖
杀子树、等端口释放、重启后在服、helper 退出后新 host 仍活着、无显示时回退 `tty=?` + 日志、
续接标记、缺 auto-resume 时拒绝重启、各终端模拟器的参数形状。真机另外验了两次
**新窗口重启**（konsole + pwsh / konsole + zsh）和 auto-resume。这轮实测修掉的 POSIX 问题：

1. `ps` 输出受 `COLUMNS` 截断（tmux 里是 80）→ 长 nvm 路径被切掉，找不到 host。改用 `ps -eww`。
2. `kill(pid, 0)` 把**僵尸**当活进程 → 每次成功重启都误报 `WARNING: host ... still alive`。改读 `/proc/<pid>/stat`。
3. `node -e "require('.../lib/bin.js')"` 会被当成 host → 可能误杀无关进程。正则加 `$` 锚定。
4. POSIX 默认把输出丢进 `/dev/null`，token 丢失。改为总是写 `~/.dsh/logs/dsh-web-<时间>.log`。
5. POSIX 原来默认 detached、没有窗口 → 用户只能查 PID 杀 dsh。改成默认开**原终端 + 原 shell** 的新窗口（无显示才回退日志）。
6. 官方 auto-resume 从插件页启用时只写 `bundles`、不写 `dependencies`，旧检查会误报 MISSING。改为以 `bundles` 为准。
7. 新版 auto-resume 里 `settled:false` 走 `ask`（弹卡片），不是自动续接。续接标记改写成 `settled:true`。

已知限制（POSIX，未修）：

- 只支持能重新拉起的 GUI 终端模拟器（konsole / gnome-terminal / xfce4-terminal / kitty / wezterm / xterm 等）。VS Code 集成终端、tmux 会话这类"没有独立 emulator 可拉"的终端检测不到，会回退到桌面默认或日志。
- 每次重启会多一个窗口，旧窗口停在提示符（和 Windows 一样）；不想累积就用 `hideWindow=true`。
- 端口探测固定用 `127.0.0.1`：`--host 192.168.x.x` / `--host ::1` 会误判；`--port 0`（系统分配）会报 `nothing listening`。
- `findCurrentSession()` 取全机 mtime 最新的 session 日志；多 workspace / 多标签页同时活跃时可能标错会话。
- 路径含空格或单引号时，`cmdline.split(/\s+/)` 与 `exec '<exe>' ${args}` 会拆坏。

### 不受 read-only 文件策略限制（实测）

`dsh_reboot` 是**宿主内的 cordis 插件**，不是 agent 的 shell 工具：

| | agent 的 `bash` / `pwsh` | `dsh_reboot` 插件 |
|---|---|---|
| 执行方式 | `dsh-bash-local` + `dsh-sandbox` 包装的子进程 | 插件直接 `execFileAsync()` |
| 经过 sandbox | ✅ | ❌ |
| read-only 下 | 写操作被拒 | **照常工作** |

实测（会话权限 `read-only`）重启成功、标记写入成功、对话续接：

```
[11:09:50] stopping host 42460 (tree)
[11:09:51]   taskkill /T: ok
[11:09:54] host 42460 is gone
[11:09:54] port 3080 released
[11:10:02] OK: port 3080 is being served
```

同一次会话里 agent 的 `curl.exe` 却被沙箱拦了——**同一个进程里两套规则**。

这是有意的：重启是宿主级操作（杀进程、写宿主状态、拉新进程），跟"能不能写工作区文件"无关。
如果让它守 `read-only`，只读会话就永远无法重启 dsh。

**安全含义**：任何 dsh 插件工具都能绕过文件沙箱（它们在宿主进程里跑）。
所以只装可信插件——`read-only` 保护的是 agent 的工具调用，不是宿主内代码。

---

## 排障

先看两个日志：

```powershell
# helper 的运行日志
Get-ChildItem $env:TEMP -Filter 'dsh-reboot-*.log' | Sort-Object LastWriteTime -Descending | Select-Object -First 1 | Get-Content -Tail 30
# 新 host 的启动日志（隐藏模式）
Get-ChildItem "$env:USERPROFILE\.dsh\logs" -Filter 'dsh-web-*.log' | Sort-Object LastWriteTime -Descending | Select-Object -First 1 | Get-Content -Tail 30
```

| 现象 | 原因 / 处理 |
|---|---|
| `auto-resume: MISSING` 且拒绝重启 | 依赖没装/没启用。授权后带 `installAutoResume=true`；或在 profile 的 `dsh.profile.bundles` 里加回 |
| 日志里 `port 3080 still held by node(1234)` | 旧 host 没完全退出。脚本等 60s；仍失败就手动 `Stop-Process -Id 1234 -Force` 再启 |
| 新 host 起来就死，`ERROR: nothing is listening ... after 8s` | 看 `~/.dsh/logs` 最新 `startup-*.log`，最常见是 `EADDRINUSE: 127.0.0.1:3080` |
| `port ... never freed - not starting a second host` | 保护性中止：端口没释放就不硬启第二个，避免双实例打架 |
| 重启后对话没接上 | ① 回合已经正常结束才杀 host（工具阻塞逻辑就是防这个）② 旧 host 启动早于 bundle 安装 ③ `settled: false` 且策略是 `ask`（看 Web 恢复卡片） |
| `no running dsh host found` | 匹配规则是 `@deepseek-ai/dsh/lib/bin.js` + 进程本身必须是 node；换了安装路径就改 `DSH_HOST_RE` |
| MCP 工具全报 `stdio process closed` | 早期版本用 `taskkill /T` 杀 host 时连带杀掉 MCP 却没杀掉 host。现在只用 `/T` 杀 host 一棵树，且端口不释放就中止 |
| `Get-CimInstance` 在 pwsh 7 报 `Microsoft.Management.Infrastructure...` | 本机 pwsh 7 的 CIM 坏了。代码已做探测 + 回退到 `Get-WmiObject`，两种都能跑 |
| 新 host 完全没起来 | 手动启动：`& '<node.exe>' '<...>\@deepseek-ai\dsh\lib\bin.js' web`（cwd 用 workspace 根） |

---

## 给 agent 的执行要点

1. 用户说"重启 dsh" → **先 `dryRun: true`**，确认 pid/端口/shell/cwd 对不对
2. 确认无误 → 真跑，**显式传 `workingDirectory`**（workspace 根目录）
3. 调用后**不要**再输出长内容，本回合一结束 host 就该消失了
4. 被中断后**不要重试**——重启已经执行了
5. 用户下次提到"重启好了" → **去读 helper 日志**确认结果，不要猜
6. 如果你自己是"被恢复"的（收到 `The Harness was restarted while you were working...`），
   说明续接成功，接着把之前的工作做完
