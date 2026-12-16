---
description: "Restart the DeepSeek Harness host from inside a conversation and have the conversation continue by itself through @deepseek-ai/dsh-session-auto-resume."
kind: "package-bundle"
---

# dsh-self-reboot

English | [中文](README.zh.md)

## Summary

Let the DeepSeek Harness (dsh) **restart itself from inside a conversation**, and have the
conversation **continue automatically** afterwards via `@deepseek-ai/dsh-session-auto-resume`.

The point is to let dsh edit and test its own tooling. Changing an MCP server or a dsh
plugin only takes effect after the dsh service restarts — which used to mean typing a wake-up
prompt by hand, interrupting the model’s train of thought. This tool lets the model restart
itself while debugging, with no manual intervention.

Two forms; the plugin is the main path:

| Form | Entry point | When to use |
|---|---|---|
| **dsh plugin** | the `dsh_reboot` tool | the agent calls it from a conversation; one call is enough |
| standalone script | `dsh-reboot.ps1` / `install-posix.sh` | no plugin installed, scheduled jobs, manual recovery |

## Table of Contents

- [Prerequisite](#prerequisite)
- [Install](#install)
- [The `dsh_reboot` tool](#the-dsh_reboot-tool)
- [How it works](#how-it-works)
- [Resume: the turn must be unfinished](#resume-the-turn-must-be-unfinished)
- [Platforms and permissions](#platforms-and-permissions)
- [Troubleshooting](#troubleshooting)
- [Agent checklist](#agent-checklist)

-----

<a id="prerequisite"></a>
## Prerequisite

**`@deepseek-ai/dsh-session-auto-resume` must be installed and enabled.** Without it the host
comes back but the conversation does not — the user has to reopen the session by hand and
usually has no idea why.

The tool checks this itself: it reads `~/.dsh/profiles/web/package.json` and requires the
bundle to appear in **both** `dependencies` and `dsh.profile.bundles`. When it is missing the
tool **refuses to reboot** (`isError: true`) instead of silently losing the session.

The only correct agent reaction is two steps:

1. Tell the user the bundle is required and **ask whether to install it** (it comes from npm).
2. After they agree, call again with `installAutoResume=true`.

`installAutoResume=true` is **one-click**: enable or install the bundle, write the resume
marker, then restart — the conversation continues with no further user action.

Do not bypass the check, and do not reboot without the bundle.

<a id="install"></a>
## Install

### One command (network can reach `github.com` over git)

```bash
npx -y @deepseek-ai/dsh plugin --profile web add github:pIayer01/dsh-self-reboot
```

That is genuinely one step: `dsh plugin add` forwards to pnpm to place the package in
`node_modules`, and dsh's `reconcile()` then inspects each new dependency's `package.json`:

- it declares `dsh.bundle.patch` → it is **added to `dsh.profile.bundles`** automatically
- it does not → it is installed as a plain dependency, with a
  `warning: ... declares no dsh.bundle` line

This package declares `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`, so installing
it also enables it.

If `dsh` is not on your `PATH`, the full `npx -y @deepseek-ai/dsh ...` form above works anyway;
the plugin's own installer falls back to `npx` as well.

### Manual / offline

```powershell
$src = "<repo>"
$dst = "$env:USERPROFILE\.dsh\profiles\web\node_modules\dsh-self-reboot"
Remove-Item $dst -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $dst | Out-Null
Copy-Item "$src\package.json","$src\cordis.patch.yml","$src\LICENSE" $dst -Force
Copy-Item "$src\lib" $dst -Recurse -Force

$p = "$env:USERPROFILE\.dsh\profiles\web\package.json"
$j = Get-Content $p -Raw | ConvertFrom-Json
$j.dependencies | Add-Member -NotePropertyName 'dsh-self-reboot' -NotePropertyValue '0.1.0' -Force
if ($j.dsh.profile.bundles -notcontains 'dsh-self-reboot') {
  $j.dsh.profile.bundles = @($j.dsh.profile.bundles) + 'dsh-self-reboot'
}
$j | ConvertTo-Json -Depth 10 | Set-Content $p -Encoding utf8
```

On POSIX (`bash install-posix.sh`) does the same thing and then runs a read-only self-check.

Either way, **restart the host once** afterwards so the plugin loads and `dsh_reboot` shows up
in the tool list.

<a id="the-dsh_reboot-tool"></a>
## When to call it (and when not to)

The tool does not decide on its own whether a restart is a good idea; that judgement belongs to
the caller. So make it explicitly, before calling:

**Call it only when you have confirmed a restart is required** — you changed an MCP server
implementation, a dsh plugin/profile, or dsh itself, and the change cannot take effect without
a fresh host. dsh never hot-reloads an MCP server and does not respawn a killed one.

**Do not call it because:**

- a restart *might* help ("try restarting it")
- one command failed and you have not found out why
- you want to clear a transient error, a stuck tool, or a slow response
- the user did not ask, and you cannot explain why a restart is needed

If you are unsure, run `dryRun: true` first, report what you found, and let the user decide.

## The `dsh_reboot` tool

| Parameter | Default | Meaning |
|---|---|---|
| `delaySeconds` | `5` | grace period before the host is stopped |
| `workingDirectory` | current cwd | cwd for the new host. **Pass the workspace root explicitly** — an earlier `cd` may have moved it |
| `shell` | auto | force the shell used to relaunch (`pwsh`/`powershell`/`cmd`/`bash`/`zsh`), overriding detection |
| `hideWindow` | `false` | default is a **visible** console you can Ctrl+C. `true` suppresses it and sends output to `~/.dsh/logs/dsh-web-<time>.log` |
| `dryRun` | `false` | print the plan only (pid/port/shell/cwd/dependency state), change nothing |
| `installAutoResume` | `false` | only after the user agrees. See [Prerequisite](#prerequisite) |

**The call blocks until the host dies** — that is by design, not a hang. See
[Resume](#resume-the-turn-must-be-unfinished). Do **not** retry after the interruption; the
restart already happened.

<a id="how-it-works"></a>
## How it works

### It kills the whole process tree, not just the host

MCP servers are **children** of dsh. Replacing only the host leaves stale tool implementations
running, so edits appear not to take effect. The restart therefore does both: `taskkill /T`
takes down the tree (MCP children included), then the host is relaunched with the same command
line so it spawns fresh children. One measured run took four processes down at once:

```
[02:27:57] stopping host 11428 (tree)
[02:27:58]   taskkill /T: ok
             ├─ PID 40328 (parent 43176)
             ├─ PID 22476 (parent 11428)   ← MCP server
             ├─ PID 43176 (parent 11428)   ← MCP server
             └─ PID 11428 (parent 40280)   ← dsh host
```

### The helper must be launched through WMI

This is the least obvious part, and the one that caused the most trouble.

**The tree kill would also kill the code performing the restart.** A helper spawned with
`spawn(detached: true)` still dies with dsh, for **two independent reasons**:

1. `detached` only detaches the console — the parent/child link remains, so `taskkill /T` ...
   takes the helper down with the tree.
2. **Windows job objects.** The harness runs inside a job object; children inherit it, and
   closing the job kills every member regardless of parentage. Measured on a live host:
   `IsProcessInJob` returns `true` for dsh itself and for most of its children. `detached`
   does not leave the job.

The result either way: dsh dies, the helper dies, **nothing starts a new host**, and the
machine is left without a harness.

The fix is to create the helper through WMI: its parent becomes **`WmiPrvSE.exe`**, which is
outside dsh's tree **and**, crucially, the new process is created outside the job:

```powershell
Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = '"C:\path\node.exe" "C:\path\reboot-helper.js" "C:\temp\spec.json"'
}
```

> An earlier attempt concluded "WMI does not work". That was wrong: what failed was launching a
> **PowerShell script** via `-File` from Session 0. WMI launching `node.exe` works fine — node is
> an executable and needs no script-host initialization. The cross-platform core therefore
> launches a node helper through WMI.

### Parameters travel as a JSON file

The host's own command line contains quotes and spaces (`"node.exe" "...bin.js" web`), which do
not survive `Start-Process` argument quoting. Stage 1 writes exe/args/cwd/port to `spec.json`;
the helper reads that file, so the command line only carries two paths.

### The window: visible by default, Ctrl+C works

The default relaunch opens a **visible** console and keeps the shell alive afterwards
(`-NoExit` for pwsh, `/k` for cmd): you can see the token, press Ctrl+C, and land back on a
prompt when the host exits.

An earlier version defaulted to a hidden window — that was a bad idea, because **there was no
way to Ctrl+C the process**. Hiding is now opt-in via `hideWindow=true`, which sends output
(including the login token) to `~/.dsh/logs/dsh-web-<time>.log`.

### Shell inheritance

dsh is launched from some terminal (pwsh 7, Windows PowerShell, cmd, bash, zsh). A bare
`Start-Process node` would silently change the user's environment — PATH, profile, encoding,
window styling. The script walks the host's **parent chain** to find the launching shell, saves
it to `~/.dsh/dsh-reboot-shell.json`, and reuses it from then on. (A restarted host is an
orphan, so the parent chain cannot be consulted — hence the persisted preference.)

<a id="resume-the-turn-must-be-unfinished"></a>
## Resume: the turn must be unfinished

`@deepseek-ai/dsh-session-auto-resume` only continues a session whose **last turn was
interrupted**. If the reply is already written and the turn ended normally (`turn/end`) before
the host dies, the bundle concludes "nothing to resume" and sends nothing — the conversation is
simply over.

So `dsh_reboot` **blocks on purpose**: the host dies while the tool call is still in flight, the
turn is recorded as `interrupted`, and only then does the resume happen.

```
t=0   tool starts, prints the plan
t=5   old host is stopped   ← the call is still running, turn state = interrupted
t=6   new host starts, loads auto-resume
t=~10 it finds the marker and continues this session ✅
```

The plugin also **writes the resume marker itself before every restart**
(`~/.dsh/storages/session_auto_resume.json`). "Listed in the profile" and "loaded by the running
host" are different things: a freshly installed or newly enabled host never wrote a marker, so
the next host would have nothing to resume. The current session is located by scanning
`~/.dsh/sessions/<workspace>/session-<uuid>/session.v4.jsonl.zstd` and taking the newest
`mtime`; the directory name is the session id.

<a id="platforms-and-permissions"></a>
## Non-goals & Limitations

**Not goals (by design):**

- **Deciding whether a restart is a good idea.** That judgement belongs to the caller.
- **Coordinating across sessions.** G4 refuses when other work is running, but it does not negotiate or wait.
- **Rolling back.** There is no previous-version snapshot.
- **Waiting for the turn to finish.** Blocking is required by auto-resume's interrupted-turn rule (below).

**Known limits:**

- **Resume is best-effort.** `auto-resume` continues the session, but a tool call interrupted mid-flight has an **unknown** outcome — the caller must retry or verify it.
- **We write the resume marker ourselves.** If `session_auto_resume.json` changes shape, resuming silently stops working.
- **Finding the current session uses mtime.** Several workspaces active at once can pick the wrong one.
- **No change validation.** We do not verify that the new code even loads — that is `dsh-ankh-guard`'s job.
- **Terminal detection is a short list.** VS Code terminal / tmux fall back to the log.
- **Job-object escape is Windows-only** (WMI). POSIX uses detached spawn.
- **One host per DSH_HOME.** Marker and result files are per-home.

## Why the call blocks

`dsh_reboot` blocks until the host dies. This is not a design preference — it is required:

`@deepseek-ai/dsh-session-auto-resume` only continues a session whose **last turn was interrupted**.
If the tool returned immediately and the turn ended normally, the host would restart afterwards and
the conversation would simply be over.

So the tool holds the turn open, the host is killed mid-call, the turn is recorded as `interrupted`,
and only then does the resume happen. **The cost: the caller cannot deliver a reply in the same turn.**
Say what you need to say before calling.

## What a reboot does

A reboot is a transaction. Every phase records what it did:

1. **Pre-flight** — record exe/args/cwd/shell, auto-resume state, and the host's direct
   children (MCP servers and the like) **before** anything is killed.
2. **Stop** — graceful first (`taskkill` without `/F`; `SIGTERM` on POSIX), then forced.
   The method actually used is recorded (`stopMethod`).
3. **Settle** — wait for the port to be released (`downtimeMs`).
4. **Start** — relaunch with the same exe/args and the same shell.
5. **Verify** — three checks that must all pass:
   `portListening` (socket binds) + `httpStatus` (HTTP answers: 200 or 401) + `aliveAfter10s`.
   On failure the launch is **retried once**.
6. **Swap** — compare the host's children before vs. after. No old pid may have survived,
   and the new host must have children. This is the proof that an edited MCP/tool
   implementation actually took effect — not just "the port came back".
7. **Record** — `~/.dsh/logs/dsh-reboot-last.json` holds the whole outcome; the next
   `dryRun` prints it back.

## Safety gates

A reboot is refused unless four gates pass. **A refusal is not a failure — it is a gate doing its job.**

| Gate | Condition | If it fails |
|---|---|---|
| **G1 · Target** | the process is a real dsh **node** host — the entry script sits in argv position, so a shell wrapper carrying the same command line does not count | `no running dsh host found` |
| **G2 · Dependency** | `@deepseek-ai/dsh-session-auto-resume` appears in both `dependencies` and `dsh.profile.bundles` | `auto-resume: MISSING …` → reboot refused |
| **G3 · Circuit breaker** | fewer than **3 reboots in the last 5 minutes** | `circuit breaker: N reboots in the last 5 min (max 3) - refusing to restart; retry in ~Ns` |
| **G4 · Other work** | no background jobs, subagents, scheduled work, or other sessions mid-turn | `REFUSING TO REBOOT: N other task(s) running (job, subagent)` |

`force: true` overrides **G3 and G4** only. G1 has nothing to restart; G2 would silently lose the conversation.

`dryRun: true` predicts every refusal — the plan ends with `WOULD REFUSE: …` when a real call would be blocked.

## Platforms and permissions

### Platform support

| Platform | Status |
|---|---|
| **Windows** | ✅ verified end to end — fake-host test plus repeated real restarts (4 processes killed, new host in the original shell, conversation resumed, `runs.status: resumed`) |
| **Linux** | ✅ verified on real hardware — Kali Rolling, node 26.13.1; original terminal reused (konsole + zsh, konsole + pwsh) |
| **macOS** | ⚠️ uses the same POSIX branch, not tested |

| Capability | Windows | Linux / macOS |
|---|---|---|
| list processes | WMI `Get-CimInstance Win32_Process` | `ps -eww` |
| host match | unanchored regex (unchanged) | anchored regex + positional entry-script check |
| stop | `taskkill /PID /F /T` + single-kill + `Stop-Process` fallbacks | `process.kill(pid,'SIGKILL')` |
| liveness | `tasklist /FI` | `/proc/<pid>/stat` |
| wait for port | `net.createServer().listen()` | same |
| relaunch | `cmd /c start` (a real console is required) | original terminal emulator (konsole, gnome-terminal, …) |
| shell inheritance | pwsh / powershell / cmd | bash / zsh / fish / sh |

On Windows, `spawn(shell, {stdio:'ignore'})` **does not work** — the child gets no console and
`-NoExit` is ineffective; only `cmd /c start` creates a real console. That is a measured result,
not a guess.

### It is not subject to the `read-only` file policy

`dsh_reboot` is a **cordis plugin running inside the host**, not one of the agent's shell tools:

| | agent's `bash` / `pwsh` | `dsh_reboot` plugin |
|---|---|---|
| execution | child process wrapped by `dsh-bash-local` + `dsh-sandbox` | plugin calls `execFileAsync()` directly |
| goes through sandbox | ✅ | ❌ |
| usable under `read-only` | writes rejected | **works normally** |

Measured in a `read-only` session: the restart succeeded, the marker was written, the
conversation resumed. In the same session the agent's own `curl.exe` was blocked by the
sandbox — **two sets of rules inside one process**.

This is intentional: restarting is a host-level operation (kill a process tree, write host
state, spawn a process) and has nothing to do with writing workspace files. Making it honour
`read-only` would mean a read-only session can never restart dsh.

**Security implication:** any dsh plugin tool can bypass the file sandbox, because it runs
inside the host process. Only install plugins you trust — `read-only` protects the agent's tool
calls, not host-side code.

<a id="troubleshooting"></a>
## Troubleshooting

Two logs to check first:

```powershell
# helper log
Get-ChildItem $env:TEMP -Filter 'dsh-reboot-*.log' | Sort-Object LastWriteTime -Descending | Select-Object -First 1 | Get-Content -Tail 30
# new host startup log (hidden mode only)
Get-ChildItem "$env:USERPROFILE\.dsh\logs" -Filter 'dsh-web-*.log' | Sort-Object LastWriteTime -Descending | Select-Object -First 1 | Get-Content -Tail 30
```

| Symptom | Meaning / fix |
|---|---|
| `auto-resume: MISSING` and the reboot is refused | dependency absent or not enabled. After consent use `installAutoResume=true`, or add it back to `dsh.profile.bundles` |
| `port 3080 still held by node(1234)` | old host has not exited. The helper waits 60 s; otherwise `Stop-Process -Id 1234 -Force` and start again |
| new host dies, `ERROR: nothing is listening ... after 8s` | read the newest `startup-*.log`; most often `EADDRINUSE: 127.0.0.1:3080` |
| `port ... never freed - not starting a second host` | protective abort: a second instance would fight the first |
| conversation not resumed | ① the turn ended before the kill (the blocking design prevents this) ② the old host started before the bundle was installed ③ `settled: false` with policy `ask` (check the web recovery card) |
| `no running dsh host found` | matcher needs `@deepseek-ai/dsh/lib/bin.js` **and** the process itself must be node; adjust `DSH_HOST_RE` for a different install path |
| MCP tools all report `stdio process closed` | an early build killed dsh with `taskkill /T` and took the MCP children down without stopping the host. Now `/T` is applied to the host's tree and the helper aborts if the port never frees |
| `Get-CimInstance` throws `Microsoft.Management.Infrastructure...` under pwsh 7 | CIM is broken on that machine; the code probes once and falls back to `Get-WmiObject` |
| new host never appears | start it manually: `& '<node.exe>' '<...>\@deepseek-ai\dsh\lib\bin.js' web` with cwd = workspace root |

<a id="agent-checklist"></a>
## Agent checklist

1. The user says "restart dsh" → run **`dryRun: true`** first and confirm pid / port / shell / cwd.
2. Then the real call, **passing `workingDirectory`** explicitly (the workspace root).
3. Do not write long output afterwards — the host disappears when the turn ends.
4. **Do not retry after the interruption** — the restart already happened.
5. When the user says "it is back", read the helper log to confirm; do not guess.
6. If you are yourself a resumed instance (you received
   `The Harness was restarted while you were working...`), the resume worked — carry on with the
   previous task.