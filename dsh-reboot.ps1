<#
.SYNOPSIS
    Restart the dsh host from inside dsh, using the shell that originally launched it.

.DESCRIPTION
    A helper started from a dsh tool call is a descendant of dsh, so killing dsh kills it too.
    The helper is therefore created through WMI (Win32_Process.Create): its parent becomes
    WmiPrvSE.exe, outside dsh's process tree, so it survives long enough to relaunch the host.

    The host is stopped with taskkill /T so its MCP children are replaced as well - a host that
    edits its own tools only picks up new implementations when those children restart too.
    The relaunch reuses the original exe/args/cwd and the original shell (pwsh / cmd / bash).

.PARAMETER DelaySeconds
    Grace period before the old host is stopped.

.PARAMETER HoldSeconds
    Keep the calling turn open this long. session-auto-resume only continues a session whose
    last turn was INTERRUPTED; if the turn finishes first, nothing is resumed.

.PARAMETER HideWindow
    Suppress the console; host output goes to a log instead of a visible window.

.PARAMETER DryRun
    Print the plan only. Creates nothing, stops nothing.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File dsh-reboot.ps1 -DelaySeconds 5 -HoldSeconds 30 -WorkingDirectory "D:\work"
#>
[CmdletBinding()]
param(
    [int]$DelaySeconds = 5,
    [int]$HoldSeconds = 0,
    [switch]$HideWindow,
    [switch]$DryRun,
    [switch]$NoRestart,
    [int]$TargetPid = 0,
    [string]$WorkingDirectory = '',
    [string]$Shell = '',
    # ---- stage 2 ----
    [switch]$Execute,
    [string]$SpecFile = ''
)

$ErrorActionPreference = 'Stop'
$PrefFile = Join-Path $env:USERPROFILE '.dsh\dsh-reboot-shell.json'

# CIM is unavailable in some pwsh 7 installs; WMI still works. Probe once.
$script:CimOk = $null
function Get-ProcInfo([string]$Filter) {
    if ($null -eq $script:CimOk) {
        try { $null = Get-CimInstance Win32_Process -Filter "ProcessId=0" -ErrorAction Stop; $script:CimOk = $true }
        catch { $script:CimOk = $false }
    }
    if ($script:CimOk) {
        try { return Get-CimInstance Win32_Process -Filter $Filter -ErrorAction Stop }
        catch { $script:CimOk = $false }
    }
    return Get-WmiObject Win32_Process -Filter $Filter -ErrorAction SilentlyContinue
}

function Write-RebootLog([string]$Message) {
    if (-not $script:logFile) { return }
    Add-Content -LiteralPath $script:logFile -Value ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $Message)
}

function Get-DshHosts {
    if ($TargetPid -gt 0) {
        return @(Get-ProcInfo "ProcessId=$TargetPid" -ErrorAction SilentlyContinue)
    }
    @(Get-ProcInfo "Name='node.exe'" |
        Where-Object { $_.CommandLine -match '@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js' } |
        Sort-Object CreationDate -Descending)
}

function Get-HostShell([int]$ProcessId) {
    $cur = Get-ProcInfo "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
    $depth = 0
    while ($cur -and $depth -lt 8) {
        $n = [string]$cur.Name
        $leaf = $n.ToLowerInvariant()
        if ($leaf -in @('pwsh.exe', 'powershell.exe', 'cmd.exe', 'bash.exe', 'wsl.exe')) {
            # Return plain strings: property access on PSCustomObject inside
            # string interpolation proved unreliable here.
            return @{ shellName = $leaf; shellPath = [string]$cur.ExecutablePath; depth = $depth }
        }
        $parentId = $cur.ParentProcessId
        if (-not $parentId) { break }
        $cur = Get-ProcInfo "ProcessId=$parentId" -ErrorAction SilentlyContinue
        $depth++
    }
    return $null
}

function Read-ShellPref {
    if (-not (Test-Path -LiteralPath $PrefFile)) { return $null }
    try { return Get-Content -LiteralPath $PrefFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
}

function Save-ShellPref($shell) {
    if (-not $shell -or -not $shell.name -or -not $shell.path) { return }
    try {
        @{ name = $shell.name; path = $shell.path; savedAt = (Get-Date).ToString('s') } |
            ConvertTo-Json -Compress | Set-Content -LiteralPath $PrefFile -Encoding utf8
    } catch {}
}

# Build the Start-Process arguments that relaunch the host inside a shell.
# $logPath non-empty means: redirect host output there (implies hidden window).
function Get-LaunchSpec([string]$shellName, [string]$shellPath, [string]$nodeExe, [string]$nodeArgs, [string]$logPath) {
    $redir = if ($logPath) { ' > "' + $logPath + '" 2>&1' } else { '' }
    $leaf = if ($shellName) { [IO.Path]::GetFileNameWithoutExtension($shellName).ToLowerInvariant() } else { '' }

    if ($leaf -eq 'pwsh' -or $leaf -eq 'powershell') {
        # -NoExit keeps the window usable after the host stops (Ctrl+C friendly).
        $inner = "& '$nodeExe' $nodeArgs$redir"
        return [pscustomobject]@{ exe = $shellPath; args = "-NoExit -NoProfile -Command `"$inner`""; kind = $leaf }
    }
    if ($leaf -eq 'cmd') {
        # /k keeps the window open after the host exits.
        $inner = "`"$nodeExe`" $nodeArgs$redir"
        return [pscustomobject]@{ exe = $shellPath; args = "/k `"$inner`""; kind = 'cmd' }
    }
    if ($leaf -eq 'bash' -or $leaf -eq 'wsl') {
        $inner = "`"$nodeExe`" $nodeArgs$redir"
        return [pscustomobject]@{ exe = $shellPath; args = "-c `"$inner`""; kind = $leaf }
    }
    # No shell known: use cmd purely to get the redirection.
    $inner = "`"$nodeExe`" $nodeArgs$redir"
    return [pscustomobject]@{ exe = "$env:SystemRoot\System32\cmd.exe"; args = "/c `"$inner`""; kind = 'cmd-direct' }
}

# ============================================================== stage 2
if ($Execute) {
    if (-not (Test-Path -LiteralPath $SpecFile)) { throw "helper: spec file not found: $SpecFile" }
    $spec = Get-Content -LiteralPath $SpecFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $OldPid = [int]$spec.oldPid
    $DelaySeconds = [int]$spec.delay
    $Exe = [string]$spec.exe
    $HostArgs = [string]$spec.args
    $WorkingDirectory = [string]$spec.cwd
    $Port = [int]$spec.port
    $DoNotRestart = [bool]$spec.noRestart
    $ShellName = [string]$spec.shellName
    $ShellPath = [string]$spec.shellPath
    $TargetCmd = [string]$spec.targetCmdLine
    $HideWindow = [bool]$spec.hideWindow

    $script:logFile = Join-Path $env:TEMP ('dsh-reboot-' + $OldPid + '.log')
    Write-RebootLog ("helper started (pid {0}, waiting {1}s)" -f $PID, $DelaySeconds)
    Start-Sleep -Seconds $DelaySeconds

    $targets = @()
    if (Get-Process -Id $OldPid -ErrorAction SilentlyContinue) { $targets += $OldPid }
    if ($TargetCmd) {
        $stray = Get-ProcInfo "Name='node.exe'" |
            Where-Object { $_.ProcessId -ne $OldPid -and ([string]$_.CommandLine).Trim() -eq $TargetCmd.Trim() }
        foreach ($s in $stray) { $targets += [int]$s.ProcessId; Write-RebootLog ("duplicate host from the same command line: pid {0}" -f $s.ProcessId) }
    }
    foreach ($t in ($targets | Select-Object -Unique)) {
        Write-RebootLog "stopping host $t"
        try { Stop-Process -Id $t -Force -ErrorAction Stop } catch { Write-RebootLog ("stop failed: " + $_.Exception.Message) }
    }
    foreach ($t in ($targets | Select-Object -Unique)) {
        for ($i = 0; $i -lt 20; $i++) {
            if (-not (Get-Process -Id $t -ErrorAction SilentlyContinue)) { break }
            Start-Sleep -Milliseconds 250
        }
        if (Get-Process -Id $t -ErrorAction SilentlyContinue) { Write-RebootLog "WARNING: host $t still alive after 5s" }
    }
    if ($targets.Count -eq 0) { Write-RebootLog 'no host was running' } else { Write-RebootLog 'all hosts stopped' }

    if ($Port -gt 0) {
        $released = $false
        for ($i = 0; $i -lt 120; $i++) {
            $busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
            if (-not $busy) { $released = $true; break }
            if ($i -gt 0 -and $i % 10 -eq 0) {
                $holderPid = ($busy | Select-Object -First 1).OwningProcess
                $holderName = (Get-Process -Id $holderPid -ErrorAction SilentlyContinue).ProcessName
                Write-RebootLog ("port {0} still held by {1}({2}), waiting ({3}s)" -f $Port, $holderName, $holderPid, [int]($i / 2))
            }
            Start-Sleep -Milliseconds 500
        }
        if ($released) { Write-RebootLog "port $Port released" }
        else { Write-RebootLog "WARNING: port $Port still busy after 60s - likely EADDRINUSE" }
    }

    if ($DoNotRestart) { Write-RebootLog 'NoRestart set - stopping here'; return }

    $logDir = Join-Path $env:USERPROFILE '.dsh\logs'
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    $webLog = if ($HideWindow) { Join-Path $logDir ('dsh-web-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log') } else { '' }
    $launch = Get-LaunchSpec $ShellName $ShellPath $Exe $HostArgs $webLog
    Write-RebootLog ("starting new host via {0}" -f $launch.kind)
    Write-RebootLog ("  exe : {0}" -f $launch.exe)
    Write-RebootLog ("  args: {0}" -f $launch.args)
    if ($webLog) { Write-RebootLog ("  output -> {0}" -f $webLog) }

    $windowStyle = if ($HideWindow) { 'Hidden' } else { 'Normal' }
    try {
        $proc = Start-Process -FilePath $launch.exe -ArgumentList $launch.args -WorkingDirectory $WorkingDirectory -WindowStyle $windowStyle -PassThru
        Write-RebootLog ("new host launched pid={0} (shell={1}, window={2})" -f $proc.Id, $launch.kind, $windowStyle)
        Start-Sleep -Seconds 10
        if (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue) { Write-RebootLog ("OK: still alive after 10s (pid {0})" -f $proc.Id) }
        else { Write-RebootLog ("ERROR: died within 10s - check {0}" -f $(if ($webLog) { $webLog } else { 'the console output' })) }
        if ($webLog -and (Test-Path -LiteralPath $webLog)) {
            $tail = Get-Content -LiteralPath $webLog -Tail 5 -ErrorAction SilentlyContinue
            foreach ($l in $tail) { Write-RebootLog ("  | " + $l) }
        }
    }
    catch { Write-RebootLog ("launch failed: " + $_.Exception.Message) }
    return
}

# ============================================================== stage 1
$hosts = Get-DshHosts
$dsh = $hosts | Select-Object -First 1
if (-not $dsh) { throw 'no running dsh host found (node.exe with @deepseek-ai/dsh/lib/bin.js)' }

$cmdline = [string]$dsh.CommandLine
$exe = [string]$dsh.ExecutablePath
if (-not $exe) { $exe = (Get-Command node.exe -ErrorAction SilentlyContinue).Source; if (-not $exe) { throw 'cannot locate node.exe - pass -Exe explicitly' } }
$argsPart = $cmdline.Substring($cmdline.IndexOf($exe) + $exe.Length).Trim()
if ($argsPart.StartsWith('"')) { $argsPart = $argsPart.Substring(1) }
if ($argsPart.EndsWith('"')) { $argsPart = $argsPart.Substring(0, $argsPart.Length - 1) }
$port = if ($cmdline -match '--port[= ](\d+)') { [int]$Matches[1] } else { 3080 }
$cwd = if ([string]::IsNullOrWhiteSpace($WorkingDirectory)) { (Get-Location).Path } else { $WorkingDirectory }

$shellName = ''
$shellPath = ''
$shellSource = 'none'
if (-not [string]::IsNullOrWhiteSpace($Shell)) {
    $exePath = switch ($Shell.ToLowerInvariant()) {
        'pwsh' { (Get-Command pwsh.exe -ErrorAction SilentlyContinue).Source }
        'powershell' { "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" }
        'cmd' { "$env:SystemRoot\System32\cmd.exe" }
        'bash' { (Get-Command bash.exe -ErrorAction SilentlyContinue).Source }
        default { $null }
    }
    if ($exePath) { $shellName = $Shell.ToLowerInvariant() + '.exe'; $shellPath = $exePath; $shellSource = 'flag' }
}
if (-not $shellName) {
    $detected = Get-HostShell ([int]$dsh.ProcessId)
    if ($detected) { $shellName = $detected.shellName; $shellPath = $detected.shellPath; $shellSource = 'parent chain' }
}
if (-not $shellName) {
    $pref = Read-ShellPref
    if ($pref -and $pref.path -and (Test-Path -LiteralPath $pref.path)) {
        $shellName = [string]$pref.name; $shellPath = [string]$pref.path; $shellSource = 'persisted preference'
    }
}
if ($shellName -and $shellPath) { Save-ShellPref @{ name = $shellName; path = $shellPath } }

Write-Host ''
Write-Host '  dsh reboot plan' -ForegroundColor Cyan
Write-Host '  ----------------'
Write-Host ("  host pid   : {0}" -f $dsh.ProcessId)
Write-Host ("  started    : {0}" -f $dsh.CreationDate)
Write-Host ("  port       : {0}" -f $port)
Write-Host ("  exe        : {0}" -f $exe)
Write-Host ("  args       : {0}" -f $argsPart)
Write-Host ("  cwd        : {0}" -f $cwd)
Write-Host ("  shell      : {0}" -f $(if ($shellName) { "$shellName [$shellSource]" } else { 'none - will use cmd' }))
Write-Host ("  window     : {0}" -f $(if ($HideWindow) { 'hidden (output -> ~/.dsh/logs/dsh-web-*.log)' } else { 'visible (shell stays open: -NoExit / /k)' }))
Write-Host ("  delay/hold : {0}s / {1}s" -f $DelaySeconds, $HoldSeconds)
Write-Host ("  restart    : {0}" -f (-not $NoRestart))
if ($hosts.Count -gt 1) { Write-Host ("  NOTE       : {0} dsh hosts running; duplicates of this command line will be stopped" -f $hosts.Count) -ForegroundColor Yellow }
Write-Host ''

if ($DryRun) {
    Write-Host '  DRY RUN - nothing was created, nothing will be stopped.' -ForegroundColor Yellow
    return
}

$specPath = Join-Path $env:TEMP ('dsh-reboot-{0}.json' -f $dsh.ProcessId)
@{
    oldPid        = $dsh.ProcessId
    delay         = $DelaySeconds
    exe           = $exe
    args          = $argsPart
    cwd           = $cwd
    port          = $port
    noRestart     = [bool]$NoRestart
    shellName     = $shellName
    shellPath     = $shellPath
    targetCmdLine = $cmdline
    hideWindow    = [bool]$HideWindow
} | ConvertTo-Json -Compress | Set-Content -LiteralPath $specPath -Encoding utf8

$helperArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath, '-Execute', '-SpecFile', $specPath)
Write-Host '  launching detached helper ...' -ForegroundColor Cyan
$h = Start-Process -FilePath 'powershell.exe' -ArgumentList $helperArgs -WindowStyle Hidden -PassThru
Write-Host ("  helper pid {0} - host restarts in {1}s." -f $h.Id, $DelaySeconds) -ForegroundColor Green
Write-Host ("  helper log : {0}" -f (Join-Path $env:TEMP ('dsh-reboot-' + $dsh.ProcessId + '.log'))) -ForegroundColor DarkGray
Write-Host ("  helper spec: {0}" -f $specPath) -ForegroundColor DarkGray

if ($HoldSeconds -gt 0) {
    Write-Host ("  holding this turn for {0}s so the restart interrupts it (required for auto-resume)..." -f $HoldSeconds) -ForegroundColor Yellow
    Start-Sleep -Seconds $HoldSeconds
}
