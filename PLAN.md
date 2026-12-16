# dsh-self-reboot — 改进方案（规划）

> 状态：**阶段 1–4 已完成，已回填 public（f15db0b，27 文件）**
> 实验仓：`pIayer01/dsh-self-reboot-archive`（private）
> 公开仓 `pIayer01/dsh-self-reboot` **冻结**，不回填直到方案落地

---

## 1. 收到的反馈

### 1.1 同类项目对比（第一份评价）

| 项 | 评价 |
|---|---|
| **最强项** | **技术坦诚度** — 没有任何项目在该维度全面超过（平台状态、进程级陷阱、反直觉约束都写在明面） |
| 短板 1 | **安全边界与拒绝条件** 不如 `dsh-safety-restart`（它四道闸门 + "拒绝不是失败"） |
| 短板 2 | **使用流程/参数清晰度** 不如 `dsh-autonomous-restart` |
| 短板 3 | **单一难题拆解** 与 `dsh-restart-planner` 相当，但覆盖面更广 |
| 结论 | "用最直接（也最粗糙）的方式证明了自重启可以做" |

### 1.2 核心批评（第二份评价）

| 批评 | 是否成立 |
|---|---|
| "阻塞式自杀"是激进路线 — 当前轮次无法完成，用户看不到回复 | 部分成立。**但这是 auto-resume 的接口要求**（回合必须 interrupted），不是设计偏好 |
| **安全性薄弱** — 安全完全建立在"信任插件"上，缺运行时自我保护 | **成立**：缺熔断、缺多会话保护、缺变更验证 |
| **没有回退** — `ankh-guard` 先证代码好再重启，我们直接干 | **成立** |
| 平台透明度是优势（Windows + Linux 实测、macOS 明确未测） | 成立，但属于"透明"不是"能力" |

### 1.3 项目负责人的判断

> "那个评价其实很高？实则不然……**没有业务上的长处，只好说些次要的**"
> "我们应该优化自己的**安全、稳定性**"
> "我们还应该**考虑其他任务**的事情"

---

## 2. 问题清单（按严重度）

| # | 问题 | 严重度 | 现状 |
|---|---|---|---|
| P1 | **没有重启循环熔断** — agent 改坏东西 → 重启 → 失败 → 再重启，无限循环 | 高 | 无 |
| P2 | **重启会静默打断其他任务** — 其他会话的 turn、jobs、subagents、定时任务全被带走，用户无预警 | 高 | lab 已做只读查询 |
| P3 | **没有启动失败的重试/回退** — 新 host 起不来就完了 | 高 | 8 秒后报错，无重试 |
| P4 | **"阻塞"被误读为激进设计** — 没讲清它是 auto-resume 的接口要求 | 中 | 文档没写 |
| P5 | **拒绝条件没有集中呈现** — 散在排障表里 | 中 | 部分 |
| P6 | **没有业务长处** — 唯二差异化（Windows+dsh web、杀整棵树）都很窄 | 中 | — |
| P7 | 没有变更验证（重启前确认新代码起码能加载） | 低 | 无 |
| P8 | 没有 CI、没有仓库边界检查器 | 低 | 无 |

---

## 3. 功能补充方案

### A. 安全（Safety）— 补 `safety-restart` 的短板

| 编号 | 功能 | 做法 | 参考 |
|---|---|---|---|
| **S1** | **重启循环熔断** | 记录重启时间到 `~/.dsh/logs/dsh-reboot-history.json`；窗口内 ≥N 次 → 拒绝 | `dsh-safety-restart` |
| **S2** | **其他任务感知** | `ctx.waterfall('workspace/session-activity', {sessionId})` → `turn / job / subagent / schedule` 四类 | dsh 原生机制 |
| **S3** | **并发策略** | 有别的任务时：`report` / `refuse`（需 `force`） / `own-only` | 待拍板 |
| **S4** | **变更验证** | 重启前 `node -e "import('<新插件>')"` 轻量校验 | `dsh-ankh-guard` 简化版 |
| **S5** | **四道门禁集中声明** | G1 目标可信 / G2 依赖就绪 / G3 可执行 / G4 用户授权；明确"拒绝不是失败" | `dsh-safety-restart` |

### B. 稳定（Reliability）— 让 reboot 配得上这个名字

| 编号 | 功能 | 状态 |
|---|---|---|
| R1 | 事务性六阶段 `pre-flight → stop → settle → start → verify → record` | ✅ lab 已做 |
| R2 | HTTP 健康检查（不是只看端口） | ✅ lab 已做 |
| R3 | 结果落盘 + 可查询（`dsh-reboot-last.json` + plan 显示） | ✅ lab 已做 |
| R4 | 优雅停止 → 强杀，返回用了哪种方式 | ✅ lab 已做 |
| **R5** | **启动失败重试一次** | ❌ 待做 |
| **R6** | **失败时的降级说明**（什么失败、现在什么状态、怎么手动恢复） | ❌ 待做 |

### C. 边界与文档

| 编号 | 功能 | 来源 |
|---|---|---|
| **D1** | `Non-goals & Limitations` 章节 | `dsh-smart-restart` 的写法 |
| **D2** | 把"阻塞是 auto-resume 接口要求"写成设计说明 | 我们的分析 |
| **D3** | 仓库边界检查器 | `dsh-self-restart` |
| **D4** | CI（GitHub Actions） | `dsh-smart-restart` |

### D. 业务长处（差异化）— 最难的一格

目前唯一站得住的差异化：**Windows + dsh web 能跑**（别人分别是 systemd / 桌面端）。

**唯一可能做成"业务长处"的方向**：

> **没人验证"重启之后，新实现真的生效了吗"**
>
> - `ankh-guard` 问"代码是好的吗"（重启**前**）
> - `safety-restart` 问"现在安全吗"
> - `smart-restart` 问"重启后 agent 知道吗"
> - **没有人问："重启之后，新的 MCP 实现真的在跑吗？"**

做法：重启后重新拉一次 MCP 的 `tools/list`，对比重启前后的工具清单/版本，证明换代成功。

---

## 4. 分阶段计划

| 阶段 | 内容 | 产出 |
|---|---|---|
| **阶段 0**（已完成，在 lab） | 事务性重启 + HTTP 健康检查 + 结果落盘 | `health.js`、helper 六阶段 |
| **阶段 1 · 安全** | S1 熔断 → S3 并发策略 → S5 门禁声明 | 补"安全边界"短板 |
| **阶段 2 · 稳定** | R5 重试 → R6 降级说明 | 补"稳定性" |
| **阶段 3 · 文档** | D1 Non-goals → D2 阻塞说明 → D3 边界检查 | 补"边界清晰" |
| **阶段 4 · 差异化** | 生效验证（tools/list 前后对比） | **业务长处** |

---

## 5. 待决策

| # | 决策 | 选项 | 状态 |
|---|---|---|---|
| **1** | **并发策略** | **B 默认拒绝（`force` 放行）** | ✅ 已定 |
| **2** | **熔断参数** | **5 分钟 3 次** | ✅ 已定 |
| **3** | **要不要做"生效验证"** | **做**（阶段 4） | ✅ 已定 |
| **4** | **动手顺序** | **1 → 2 → 3 → 4** | ✅ 已定 |
| **5** | **public 什么时候回填** | **全部完成后一次回填** | ✅ 已定 |

---

## 6. 已有资产（lab 内，未回填 public）

| 文件 | 作用 |
|---|---|
| `lib/health.js` | HTTP 探活 + 结果落盘（`dsh-reboot-last.json`） |
| `lib/activity.js` | 读 `workspace/session-activity` waterfall，报告其他任务 |
| `lib/reboot-helper.js` | 事务性六阶段（含 verify / record） |
| `lib/reboot-core.js` | 优雅停止 → 强杀（返回 method）；plan 里显示上次结果和其他任务 |
| `lib/index.js` | `execute(args, exec)` 用 `exec.agent.session.id` 查 activity |

### 已验证

- 事务性重启：`ok=true` 时 `checks = { portListening, httpStatus, aliveAfter10s }` 全绿
- 其他任务感知：`ctx.waterfall` 存在时返回 `3 active (job x2, subagent)`；不存在时 `(activity query unavailable)`

### 未验证

- 真 dsh 环境里 `ctx.waterfall` 的实际返回（需要重载插件）
- POSIX 的 graceful 路径
