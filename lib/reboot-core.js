/**
 * Cross-platform reboot core.
 *
 * Everything platform-specific is isolated here:
 *   - listing processes   : WMI on Windows, `ps` elsewhere
 *   - stopping a process  : taskkill on Windows, SIGKILL elsewhere
 *   - keeping a child alive after the parent exits:
 *         Windows needs a shell wrapper (visible console, -NoExit / /k so the
 *         user can still Ctrl+C); POSIX just needs detached + ignored stdio.
 *
 * No absolute paths are baked in: the host's own exe/args/cwd are read from the
 * running process, and every helper path is derived from import.meta.url or the
 * user's home directory.
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkAutoResume, describeAutoResume, ensureAutoResume } from './auto-resume.js';
import { readLastResult, describeLastResult } from './health.js';
import { checkCircuitBreaker, recordRebootAttempt, describeBreaker } from './circuit-breaker.js';
import { findCurrentSession, markSessionRunning } from './one-click.js';

const execFileAsync = promisify(execFile);

export const isWindows = process.platform === 'win32';
export const isMac = process.platform === 'darwin';
export const isLinux = process.platform === 'linux';

/** Matches the dsh host entry point in a process command line (Windows path). */
export const DSH_HOST_RE = /@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js/;
/**
 * POSIX: the script token must BE the entry point, not merely contain it.
 * Without the anchor `node -e "require('/x/@deepseek-ai/dsh/lib/bin.js')"`
 * looks like a host, and a tool that kills hosts could target that process.
 * Windows keeps the original unanchored rule so its behavior is unchanged.
 */
const DSH_HOST_RE_POSIX = /@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js$/;

/**
 * True only when this command line really launches the dsh host.
 *
 * The entry script is located positionally (first non-flag argument after the
 * executable) instead of by searching the whole line: another process can carry
 * the host's command line as *data* - a shell wrapper, or `node -e "...bin/dsh
 * web..."` - and those must never be mistaken for the host by a tool that kills
 * processes.
 *
 * Two launch layouts are accepted:
 *   node <...>/@deepseek-ai/dsh/lib/bin.js web     (direct launcher, Windows)
 *   node <...>/bin/dsh web                         (npm/nvm shim, POSIX)
 */
export function isDshHostCmdline(cmdline) {
  const tokens = String(cmdline || '').trim().split(/\s+/);
  const script = tokens.slice(1).find((t) => t && !t.startsWith('-')) || '';
  const bare = script.replace(/^["']|["']$/g, '');
  if (!bare) return false;
  if ((isWindows ? DSH_HOST_RE : DSH_HOST_RE_POSIX).test(bare)) return true;
  return /[\\/]bin[\\/]dsh(?![\w.-])$/.test(bare);
}
/** Terminal programs whose identity we want to preserve across a restart. */
const SHELL_NAMES = ['pwsh', 'powershell', 'cmd', 'bash', 'zsh', 'fish', 'sh', 'dash', 'wsl'];
/** GUI terminal emulators a new window can be opened with (Linux). */
const TERMINAL_NAMES = [
  'konsole',
  'gnome-terminal',
  'xfce4-terminal',
  'mate-terminal',
  'lxterminal',
  'tilix',
  'terminator',
  'alacritty',
  'kitty',
  'wezterm',
  'foot',
  'xterm',
  'urxvt',
  'st',
  'kgx',
  'ptyxis',
  'x-terminal-emulator',
];

function basenameNoExe(p) {
  return path.basename(String(p || '')).toLowerCase().replace(/\.exe$/, '');
}

/** Resolve an executable name against $PATH (and the current runtime's dir). */
export async function resolveExecutable(name) {
  const dirs = [path.dirname(process.execPath)];
  for (const d of String(process.env.PATH || '').split(path.delimiter)) if (d) dirs.push(d);
  for (const d of dirs) {
    const c = path.join(d, name);
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

export function dshHome() {
  return process.env.DSH_HOME || path.join(homeDir(), '.dsh');
}

// ------------------------------------------------------------------ processes
async function listWindowsProcesses() {
  const script =
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,ExecutablePath | ConvertTo-Json -Compress';
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout || '[]');
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.map((p) => ({
    pid: Number(p.ProcessId),
    ppid: Number(p.ParentProcessId),
    cmdline: String(p.CommandLine || ''),
    exe: String(p.ExecutablePath || ''),
  }));
}

async function listUnixProcesses() {
  // -o pid=,ppid=,args= is portable across GNU and BSD ps. `-ww` is required:
  // without it ps truncates to $COLUMNS (80 inside tmux), which cuts the long
  // nvm/dsh path out of the line and makes host detection fail.
  const { stdout } = await execFileAsync('ps', ['-eww', '-o', 'pid=,ppid=,args='], { maxBuffer: 16 * 1024 * 1024 });
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const m = line.match(/^(\d+)\s+(\d+)\s+(.*)$/);
      if (!m) return null;
      const cmdline = m[3];
      return { pid: Number(m[1]), ppid: Number(m[2]), cmdline, exe: cmdline.split(/\s+/)[0] || '' };
    })
    .filter(Boolean);
}

export async function listProcesses() {
  return isWindows ? listWindowsProcesses() : listUnixProcesses();
}

/** All running dsh hosts, newest first is the caller's job. */
/** True when the process itself is a node runtime (not a shell wrapping one). */
function isNodeProcess(p) {
  const base = path.basename(p.exe || p.cmdline.split(/\s+/)[0] || '').toLowerCase();
  return base === 'node' || base === 'node.exe' || (!base.includes('.') && base.startsWith('node'));
}

export async function findDshHosts() {
  const all = await listProcesses();
  // A helper shell can carry the same command line (`pwsh -Command "& node ...
  // bin.js web"`), so require the process itself to be node.
  return all.filter((p) => isDshHostCmdline(p.cmdline) && isNodeProcess(p));
}

/**
 * Walk the parent chain and report the terminal that launched the host.
 * Returns { name, path, pid } or null.
 */
export async function detectLauncherShell(pid, processes) {
  const all = processes || (await listProcesses());
  const byPid = new Map(all.map((p) => [p.pid, p]));
  let cur = byPid.get(pid);
  for (let depth = 0; cur && depth < 10; depth++) {
    const raw = cur.exe || cur.cmdline.split(/\s+/)[0] || '';
    const base = basenameNoExe(raw);
    if (SHELL_NAMES.includes(base)) {
      // POSIX argv[0] is often the bare name ("pwsh"), which cannot be persisted
      // usefully - resolve it. Windows keeps the value it always used.
      const resolved = !isWindows && !path.isAbsolute(raw) ? (await resolveExecutable(base)) || raw : raw;
      return { name: base, path: resolved || base, pid: cur.pid };
    }
    cur = byPid.get(cur.ppid);
  }
  return null;
}

/** True when a shell with this name is resolvable on PATH. */
export async function resolveShellPath(name) {
  if (isWindows) {
    const map = {
      pwsh: 'pwsh.exe',
      powershell: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      cmd: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
    };
    if (map[name]) return fs.existsSync(map[name]) ? map[name] : null;
    return null;
  }
  const candidates = name === 'sh' ? ['/bin/sh'] : [`/bin/${name}`, `/usr/bin/${name}`, `/usr/local/bin/${name}`];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  // pwsh and other shells often live outside /bin (/opt/microsoft/powershell/7).
  return resolveExecutable(name);
}

// ------------------------------------------------------------------- stopping
/**
 * Stop the host AND its children.
 *
 * Killing the whole tree is the point: the host owns the MCP server processes,
 * and a host that edits its own tools only picks up new tool code when those
 * children are replaced too. Restarting the host alone would leave stale tool
 * implementations running.
 *
 * /T is not fully reliable though - it has been observed to terminate the
 * children while leaving the host itself alive - so the host is verified and
 * force-killed as a second step.
 */
/**
 * Stop the host AND its children, with escalating fallbacks.
 *
 * Killing the whole tree is the point: the host owns the MCP server processes,
 * and a host that edits its own tools only picks up new tool code when those
 * children are replaced too.
 *
 * /T alone proved unreliable here: it terminates the children (which include the
 * agent's own tool processes) and can leave the host itself running, so the host
 * is verified and force-killed with three escalating methods.
 */
/**
 * Every transitive child of `pid`, from a process snapshot taken beforehand.
 * BFS by ppid; `pid` itself is never included.
 */
export function descendantsOf(pid, processes) {
  const children = new Map();
  for (const p of processes) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p.pid);
  }
  const out = [];
  const seen = new Set([pid]);
  const stack = [...(children.get(pid) || [])];
  while (stack.length) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    out.push(cur);
    for (const c of children.get(cur) || []) stack.push(c);
  }
  return out;
}

export async function stopProcess(pid, report = () => {}, opts = {}) {
  const gracefulMs = Number(opts.gracefulMs ?? 0);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  if (isWindows) {
    // Graceful first: taskkill without /F asks the process to close. Many node
    // processes have no window and will ignore it - that is fine, the escalation
    // below still applies; what matters is that the method used is recorded.
    if (gracefulMs > 0) {
      report('trying a graceful stop (taskkill without /F)');
      await execFileAsync('taskkill', ['/PID', String(pid)]).catch(() => {});
      const deadline = Date.now() + gracefulMs;
      while (Date.now() < deadline) {
        if (!(await isAlive(pid))) { report('stopped gracefully'); return { method: 'graceful' }; }
        await sleep(250);
      }
      report('graceful stop did not take effect - escalating');
    }
    const run = async (label, file, args) => {
      try {
        // suppress taskkill output: it is localized (GBK on this host) and would
        // turn into mojibake in a UTF-8 log. Success/failure is what matters.
        await execFileAsync(file, args, { timeout: 20000 });
        report(`${label}: ok`);
        return true;
      } catch (e) {
        const raw = (e.stderr || e.message || '').toString();
        const safe = raw.replace(/[^\x20-\x7e]/g, '?').replace(/\s+/g, ' ').trim().slice(0, 160);
        report(`${label} failed: ${safe || 'unknown error'}`);
        return false;
      }
    };

    await run('taskkill /T', 'taskkill', ['/PID', String(pid), '/F', '/T']);
    await new Promise((r) => setTimeout(r, 1000));

    if (await isAlive(pid)) {
      report('host survived /T - forcing single pid');
      await run('taskkill /F', 'taskkill', ['/PID', String(pid), '/F']);
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (await isAlive(pid)) {
      report('host survived again - using Stop-Process');
      await run('Stop-Process', 'powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command', `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`,
      ]);
      await new Promise((r) => setTimeout(r, 1000));
    }
    return { method: 'forced' };
  }
  // POSIX: SIGTERM first, then SIGKILL.
  let gracefulDone = false;
  if (gracefulMs > 0) {
    report('sending SIGTERM');
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    const deadline = Date.now() + gracefulMs;
    while (Date.now() < deadline) {
      try { process.kill(pid, 0); } catch { report('stopped gracefully'); gracefulDone = true; break; }
      await sleep(250);
    }
    if (!gracefulDone) report('SIGTERM did not take effect - escalating to SIGKILL');
  }
  // POSIX: kill the descendants too, but never ourselves. The helper that calls
  // this IS a child of the host, so an unfiltered tree kill would take the
  // helper down together with the host and nothing would ever relaunch it.
  const processes = opts.processes || (await listProcesses());
  const keep = new Set([process.pid, ...(opts.excludePids || []).map(Number)]);
  const victims = descendantsOf(pid, processes).filter((p) => !keep.has(p));
  for (const v of victims) {
    try {
      process.kill(v, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  if (victims.length) report(`killed ${victims.length} child process(es): ${victims.join(', ')}`);
  // After a graceful host exit the children are re-parented to init and keep
  // running - they were already reaped above; the host itself only needs a
  // SIGKILL when graceful did not take effect.
  if (!gracefulDone) {
    try {
      process.kill(pid, 'SIGKILL');
      report(`SIGKILL -> host ${pid}`);
    } catch {
      /* already gone */
    }
  }
  return { method: gracefulDone ? 'graceful' : 'forced' };
}

export async function isAlive(pid) {
  if (isWindows) {
    try {
      const { stdout } = await execFileAsync('tasklist', ['/FI', `PID eq ${pid}`, '/NH']);
      return stdout.includes(String(pid));
    } catch {
      return false;
    }
  }
  // A SIGKILLed process lingers as a zombie until its parent reaps it, and
  // kill(pid, 0) still succeeds for zombies. The helper probes microseconds
  // after the kill, so on Linux the syscall alone reports a dead host as alive
  // ("WARNING: host <pid> still alive" on every successful restart).
  if (isLinux) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      const state = stat.slice(end + 2, end + 3);
      return state !== 'Z' && state !== 'X';
    } catch (e) {
      if (e.code === 'ENOENT') return false;
      // /proc unreadable (hidepid, exotic container) - fall back to the syscall.
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitGone(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isAlive(pid))) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return !(await isAlive(pid));
}

// ---------------------------------------------------------------- port waiting
/** Resolve true once nothing is listening on the port (or the deadline passes). */
export function waitPortFree(port, timeoutMs = 60000, onWait) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    let lastReport = Date.now();
    const attempt = () => {
      const srv = net.createServer();
      srv.once('error', () => {
        if (Date.now() > deadline) return resolve(false);
        if (Date.now() - lastReport > 5000 && onWait) {
          lastReport = Date.now();
          onWait();
        }
        setTimeout(attempt, 500);
      });
      srv.once('listening', () => srv.close(() => resolve(true)));
      srv.listen({ port, host: '127.0.0.1', exclusive: true });
    };
    attempt();
  });
}

/** True when something is listening on the port (used as the liveness check). */
export function isPortListening(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(true)); // EADDRINUSE => occupied => listening
    srv.once('listening', () => srv.close(() => resolve(false)));
    srv.listen({ port, host: '127.0.0.1', exclusive: true });
  });
}

/**
 * Launch a detached process whose parent is WmiPrvSE.exe rather than us.
 *
 * Windows only. A normal spawn(detached:true) still keeps the parent/child
 * link, so `taskkill /T` on the host would kill the helper too - and the host
 * must be killed with /T so its MCP children (the tool implementations) are
 * replaced. WMI re-parents the process to WmiPrvSE.exe, which is outside that
 * tree, so the helper survives long enough to do its job.
 */
export async function spawnViaWmi(exe, scriptPath, specPath) {
  if (!isWindows) throw new Error("spawnViaWmi is Windows-only");
  const cmdline = `"${exe}" "${scriptPath}" "${specPath}"`;
  const quoted = cmdline.replace(/'/g, "''");
  const ps = [
    "Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '" + quoted + "' }",
    "| Select-Object ProcessId,ReturnValue | ConvertTo-Json -Compress",
  ].join(" ");
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 30000 });
  const parsed = JSON.parse((stdout || "{}").trim() || "{}");
  if (Number(parsed.ReturnValue) !== 0) throw new Error(`WMI Create failed: ReturnValue=${parsed.ReturnValue}`);
  return Number(parsed.ProcessId);
}

// ------------------------------------------------------------------ launching
// ------------------------------------------------------------- windowing
/** True when a GUI session can display a terminal window. */
function hasDisplay() {
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

/**
 * Pick the terminal emulator to open the new host in.
 *
 * The host's parent chain no longer reaches the original terminal once the host
 * has been restarted by the helper, so the choice is persisted. Otherwise:
 * hints the current terminal left in the environment, the terminal still in the
 * parent chain (first restart), the desktop's own emulator, then a probe.
 */
export async function detectTerminalEmulator(pid, processes) {
  if (isWindows || !hasDisplay()) return null;
  const saved = readTerminalPref();
  if (saved && saved.path && fs.existsSync(saved.path)) {
    return { name: saved.name, path: saved.path, source: 'persisted preference' };
  }
  const env = process.env;
  const hints = [];
  if (env.KONSOLE_VERSION) hints.push('konsole');
  if (env.GNOME_TERMINAL_SCREEN) hints.push('gnome-terminal');
  if (env.WEZTERM_PANE || /wezterm/i.test(env.TERM_PROGRAM || '')) hints.push('wezterm');
  if (env.ALACRITTY_WINDOW_ID) hints.push('alacritty');
  if (env.KITTY_WINDOW_ID) hints.push('kitty');
  if (env.VTE_VERSION) hints.push('gnome-terminal');

  const all = processes || (await listProcesses());
  const byPid = new Map(all.map((p) => [p.pid, p]));
  let cur = byPid.get(pid);
  const chain = [];
  for (let depth = 0; cur && depth < 10; depth++) {
    const base = basenameNoExe(cur.exe || cur.cmdline.split(/\s+/)[0] || '');
    if (TERMINAL_NAMES.includes(base)) chain.push(base);
    cur = byPid.get(cur.ppid);
  }

  const desktop = (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase();
  const desktopDefault = /kde/.test(desktop)
    ? 'konsole'
    : /gnome|unity|cinnamon|mate/.test(desktop)
      ? 'gnome-terminal'
      : /xfce/.test(desktop)
        ? 'xfce4-terminal'
        : '';
  const order = [...new Set([...hints, ...chain, desktopDefault, 'x-terminal-emulator', 'xterm'].filter(Boolean))];
  for (const name of order) {
    const p = await resolveExecutable(name);
    if (p) {
      const source = chain.includes(name) ? 'parent chain' : hints.includes(name) ? 'environment' : 'probe';
      return { name, path: p, source };
    }
  }
  return null;
}

function posixQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * The command a new window runs: the original shell, kept open after the host
 * exits, so the output (login token included) stays readable and Ctrl+C still
 * reaches the host.
 */
export function windowShell({ exe, args, shellPath }) {
  const shell = shellPath && fs.existsSync(shellPath) ? shellPath : process.env.SHELL || '/bin/sh';
  const base = basenameNoExe(shell);
  if (base === 'pwsh' || base === 'powershell') {
    return { file: shell, argv: ['-NoExit', '-NoProfile', '-Command', `& '${exe}' ${args}`] };
  }
  return {
    file: shell,
    argv: [
      '-c',
      `${posixQuote(exe)} ${args}; printf '\\n[dsh host exited - close the window or keep using this shell]\\n'; exec ${posixQuote(shell)} -i`,
    ],
  };
}

/** Turn (file, argv) into the emulator's own argument shape. */
export function terminalArgvFor(name, file, argv) {
  switch (name) {
    case 'konsole':
      // --separate keeps the new window in its own process, so it inherits this
      // host's environment instead of the long-lived konsole server's.
      return ['--separate', '-e', file, ...argv];
    case 'gnome-terminal':
    case 'kgx':
    case 'ptyxis':
      return ['--', file, ...argv];
    case 'xfce4-terminal':
      return ['-x', file, ...argv];
    case 'kitty':
    case 'foot':
      return [file, ...argv];
    case 'wezterm':
      return ['start', '--', file, ...argv];
    default:
      return ['-e', file, ...argv];
  }
}

/**
 * Start the host so that it survives this process.
 *
 * Windows: wrap in the original shell so the user keeps a real console they can
 * Ctrl+C (the shell stays alive afterwards via -NoExit / /k).
 * POSIX:   open a real terminal window (same shell) when a display and an
 *          emulator exist; otherwise detach with ignored stdio and a log file.
 *          A window matters: a hidden host can only be stopped by hunting its
 *          PID, while a window gives the user Ctrl+C and a close button.
 */
export function launchHost({ exe, args, cwd, shellName, shellPath, showWindow, logPath, terminalName, terminalPath, onError }) {
  if (isWindows) {
    // spawn(shell, {stdio:'ignore'}) does NOT produce a working console: the
    // child ends up with no console and -NoExit misbehaves, so the host never
    // starts (verified). `cmd /c start` creates a real console window - that is
    // the only form that worked in testing.
    const redir = showWindow || !logPath ? '' : ` > "${logPath}" 2>&1`;
    const inner = `& '${exe}' ${args}${redir}`;
    let startArgs;
    if (/cmd/i.test(shellName || '')) {
      startArgs = ['/c', 'start', '""', 'cmd.exe', '/k', `"${exe}" ${args}${redir}`];
    } else {
      const shell = shellPath || 'powershell.exe';
      startArgs = ['/c', 'start', '""', shell, '-NoExit', '-NoProfile', '-Command', inner];
    }
    const child = spawn('cmd.exe', startArgs, { cwd, detached: true, stdio: 'ignore' });
    child.unref();
    return child.pid;
  }

  // POSIX: a window is what the user actually watches (output, token, Ctrl+C).
  if (showWindow && terminalPath) {
    const shell = windowShell({ exe, args, shellPath });
    const argv = terminalArgvFor(terminalName || 'x-terminal-emulator', shell.file, shell.argv);
    const child = spawn(terminalPath, argv, { cwd, detached: true, stdio: 'ignore', env: process.env });
    child.on('error', (e) => {
      try {
        onError?.(e);
      } catch {
        /* best effort */
      }
    });
    child.unref();
    return child.pid;
  }

  // No display/emulator (or hideWindow): detach and keep the output (login token
  // included) in the log rather than discarding it into /dev/null.
  const out = logPath ? fs.openSync(logPath, 'a') : 'ignore';
  // Do NOT split args on whitespace: a path can contain spaces. Let /bin/sh
  // parse the original command line instead (the args come from the host
  // process's own command line, not from model input).
  const cmdline = `exec '${exe}' ${args}`;
  const child = spawn('/bin/sh', ['-c', cmdline], {
    cwd,
    detached: true,
    stdio: ['ignore', out, out],
    env: process.env,
  });
  child.on('error', (e) => {
    try {
      onError?.(e);
    } catch {
      /* best effort */
    }
  });
  child.unref();
  return child.pid;
}

// -------------------------------------------------------------------- reboot
export function shellPrefPath() {
  return path.join(dshHome(), 'dsh-reboot-shell.json');
}

export function readShellPref() {
  try {
    return JSON.parse(fs.readFileSync(shellPrefPath(), 'utf8'));
  } catch {
    return null;
  }
}

export function saveShellPref(shell) {
  if (!shell || !shell.name || !shell.path) return;
  try {
    fs.mkdirSync(path.dirname(shellPrefPath()), { recursive: true });
    fs.writeFileSync(shellPrefPath(), JSON.stringify({ name: shell.name, path: shell.path, savedAt: new Date().toISOString() }));
  } catch {
    /* best effort */
  }
}

export function terminalPrefPath() {
  return path.join(dshHome(), 'dsh-reboot-window.json');
}

export function readTerminalPref() {
  try {
    return JSON.parse(fs.readFileSync(terminalPrefPath(), 'utf8'));
  } catch {
    return null;
  }
}

function saveTerminalPref(term) {
  if (!term || !term.name || !term.path) return;
  try {
    fs.mkdirSync(path.dirname(terminalPrefPath()), { recursive: true });
    fs.writeFileSync(terminalPrefPath(), JSON.stringify({ name: term.name, path: term.path, savedAt: new Date().toISOString() }));
  } catch {
    /* best effort */
  }
}

export function logDir() {
  return path.join(dshHome(), 'logs');
}

/**
 * Full reboot: plan → stop hosts → wait port → relaunch.
 * Returns a human readable report; never throws for ordinary failures.
 */
export async function reboot(opts = {}) {
  const delaySeconds = Number(opts.delaySeconds ?? 5);
  const holdSeconds = Number(opts.holdSeconds ?? 30);
  const showWindow = opts.showWindow !== false;
  const dryRun = Boolean(opts.dryRun);
  const log = [];
  const say = (m) => log.push(m);

  const processes = await listProcesses();
  const hosts = processes.filter((p) => isDshHostCmdline(p.cmdline) && isNodeProcess(p)).sort((a, b) => b.pid - a.pid);
  const target = opts.targetPid ? hosts.find((h) => h.pid === Number(opts.targetPid)) : hosts[0];
  if (!target) return { ok: false, text: 'no running dsh host found (no process matching @deepseek-ai/dsh/lib/bin.js)' };

  const cmdline = target.cmdline;
  // On POSIX `ps` does not report an absolute executable path - it only reprints
  // the command line, so target.exe is usually the bare word "node". Relaunching
  // with `exec 'node' ...` would then depend on PATH surviving into the detached
  // shell, so prefer a real absolute path and fall back to our own runtime.
  const firstToken = cmdline.split(/\s+/)[0] || '';
  const exe = path.isAbsolute(target.exe || '')
    ? target.exe
    : path.isAbsolute(firstToken)
      ? firstToken
      : process.execPath;
  const idx = cmdline.indexOf(exe);
  let hostArgs = idx >= 0 ? cmdline.slice(idx + exe.length).trim() : cmdline.slice(cmdline.indexOf(' ') + 1).trim();
  // The exe may itself be quoted in the command line, leaving a stray leading
  // quote once it is sliced off. Normalise either side.
  hostArgs = hostArgs.replace(/^"+/, '').trim();
  if (hostArgs.endsWith('"') && !hostArgs.slice(0, -1).includes('"')) hostArgs = hostArgs.slice(0, -1).trim();
  const portMatch = cmdline.match(/--port[= ](\d+)/);
  const port = portMatch ? Number(portMatch[1]) : 3080;
  const cwd = opts.workingDirectory || process.cwd();

  let shell = null;
  let source = 'none';
  if (opts.shell) {
    const p = await resolveShellPath(String(opts.shell).replace(/\.exe$/i, ''));
    if (p) {
      shell = { name: String(opts.shell), path: p };
      source = 'flag';
    }
  }
  if (!shell) {
    const detected = await detectLauncherShell(target.pid, processes);
    if (detected) {
      shell = detected;
      source = 'parent chain';
    }
  }
  if (!shell) {
    const pref = readShellPref();
    // Windows keeps the original rule (a usable stored path only). POSIX also
    // accepts the bare argv[0] older versions stored ("pwsh") and resolves it.
    const prefPath =
      pref && pref.path && fs.existsSync(pref.path)
        ? pref.path
        : !isWindows && pref && pref.name
          ? await resolveShellPath(pref.name)
          : '';
    if (pref && pref.name && prefPath) {
      shell = { name: pref.name, path: prefPath };
      source = 'persisted preference';
    }
  }
  if (shell) saveShellPref(shell);

  // A visible window is the POSIX default: pick the emulator here so dryRun
  // reports exactly what a real call would do, and remember the choice (after
  // the first restart the parent chain no longer reaches the original terminal).
  let terminal = null;
  if (!isWindows && showWindow) {
    terminal = await detectTerminalEmulator(target.pid, processes);
    if (terminal) saveTerminalPref(terminal);
  }

  say('dsh reboot plan');
  say('----------------');
  say(`host pid   : ${target.pid}`);
  say(`platform   : ${process.platform}`);
  say(`port       : ${port}`);
  say(`exe        : ${exe}`);
  say(`args       : ${hostArgs}`);
  say(`cwd        : ${cwd}`);
  say(`shell      : ${shell ? `${shell.name} [${source}]` : 'none - detached process'}`);
  const windowText = !showWindow
    ? `hidden -> ${path.join(logDir(), 'dsh-web-<time>.log')}`
    : isWindows
      ? 'visible (shell stays open: -NoExit / /k)'
      : terminal
        ? `${terminal.name} [${terminal.source}] + ${shell ? shell.name : process.env.SHELL || 'sh'} (new window)`
        : `no display/terminal found -> ${path.join(logDir(), 'dsh-web-<time>.log')}`;
  say(`window     : ${windowText}`);
  say(`delay      : ${delaySeconds}s`);

  // The outcome of the previous reboot: without this, the only evidence anyone
  // has is whether the conversation happened to resume.
  const lastRun = readLastResult();
  say(lastRun ? describeLastResult(lastRun) : 'last reboot : (no record yet)');
  if (opts.activityText) say(opts.activityText);

  // Report the breaker in the plan as well: dryRun must be honest about whether a
  // real call would be refused.
  const breaker = checkCircuitBreaker();
  say(breaker.tripped ? describeBreaker(breaker) : 'circuit breaker : closed');

  // A restart without the resume bundle silently loses the conversation, so
  // this is a hard gate: report it, and only install after the user agrees.
  let resume = checkAutoResume();
  say(describeAutoResume(resume));
  if (!resume.installed) {
    if (!dryRun && opts.installAutoResume) {
      const r = await ensureAutoResume((m) => say('  ' + m));
      if (!r.ok) {
        say('ERROR: auto-resume is still missing - refusing to reboot');
        return { ok: false, text: log.join('\n') };
      }
      resume = checkAutoResume();
      if (!resume.installed) {
        say('ERROR: install reported success but the profile still lacks the bundle');
        return { ok: false, text: log.join('\n') };
      }

    } else if (!dryRun) {
      say('REFUSING TO REBOOT: the conversation would not resume.');
      say('Tell the user this bundle is required, then call again with installAutoResume=true.');
      return { ok: false, text: log.join('\n') };
    }
  }

  if (dryRun) {
    // dryRun must be honest: say now whether a real call would be refused.
    if (opts.otherWork && opts.otherWork.count > 0 && !opts.force) {
      const kinds = (opts.otherWork.kinds || []).join(', ') || 'unknown';
      say(`WOULD REFUSE: ${opts.otherWork.count} other task(s) running (${kinds}) - pass force=true to override`);
    }
    if (breaker.tripped && !opts.force) {
      say('WOULD REFUSE: circuit breaker is tripped - pass force=true to override');
    }
    say('DRY RUN - nothing was created, nothing will be stopped.');
    return { ok: true, text: log.join('\n') };
  }

  // Other-work gate: a restart kills the whole host tree, which takes down
  // background jobs, subagents, scheduled work and other sessions' turns.
  // Default is to refuse; force=true overrides (and the caller owns the
  // consequences). The activity snapshot comes from the standard
  // workspace/session-activity waterfall in index.js.
  if (opts.otherWork && opts.otherWork.count > 0 && !opts.force) {
    const kinds = (opts.otherWork.kinds || []).join(', ') || 'unknown';
    say(`REFUSING TO REBOOT: ${opts.otherWork.count} other task(s) running (${kinds})`);
    say('a restart kills the whole host tree and would interrupt them.');
    say('pass force=true to restart anyway (only if you are certain).');
    return { ok: false, text: log.join('\n') };
  }

  // Circuit breaker: refuse when this would be the Nth reboot in a short window.
  // A self-restarting tool can otherwise loop: broken change -> restart -> still broken -> restart.
  if (breaker.tripped) {
    const msg = describeBreaker(breaker);
    if (!opts.force) {
      say(msg);
      say('pass force=true to override (only if you are certain)');
      return { ok: false, text: log.join('\n') };
    }
    say(msg + ' - OVERRIDDEN by force=true');
  }

  // The reboot itself must run OUTSIDE this host's process tree: stopping the
  // host kills the whole tree (that is how tool/MCP implementations get
  // replaced), which would otherwise kill the code doing the restart.
  fs.mkdirSync(logDir(), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const specPath = path.join(os.tmpdir(), `dsh-reboot-${target.pid}.json`);
  const logFile = path.join(os.tmpdir(), `dsh-reboot-${target.pid}.log`);
  // Always keep a log: on POSIX there is no visible console, so this is the only
  // place the new host's URL/token can be read from.
  const webLog = path.join(logDir(), `dsh-web-${stamp}.log`);
  fs.writeFileSync(specPath, JSON.stringify({
    hostPid: target.pid, delaySeconds, port, exe, args: hostArgs, cwd,
    shellName: shell && shell.name, shellPath: shell && shell.path,
    terminalName: terminal && terminal.name, terminalPath: terminal && terminal.path,
    // A visible window only exists when there is a terminal to open it in. With
    // no terminal (headless/CI) this must fall through to the detached+log path,
    // otherwise the new host's URL/token is silently discarded.
    showWindow: showWindow && (isWindows || Boolean(terminal)), webLog, logFile,
  }));

  // Always record the resume marker before restarting. A host that does not
  // have the bundle loaded (freshly installed / freshly enabled) never writes
  // it itself, and then the next host would have nothing to resume.
  try {
    const sess = findCurrentSession();
    if (sess) {
      const m = markSessionRunning(sess.id);
      say(`resume marker written: ${m.sessionId}`);
    } else {
      say('WARNING: no session log found - the new host may not resume this conversation');
    }
  } catch (e) {
    say(`WARNING: could not write the resume marker: ${e.message}`);
  }

  recordRebootAttempt();
  const helperPath = fileURLToPath(new URL('./reboot-helper.js', import.meta.url));
  let helperPid;
  if (isWindows) {
    // Parent will be WmiPrvSE.exe, so killing the host's tree cannot kill it.
    helperPid = await spawnViaWmi(process.execPath, helperPath, specPath);
  } else {
    const helper = spawn(process.execPath, [helperPath, specPath], {
      detached: true, stdio: 'ignore', cwd,
    });
    helper.unref();
    helperPid = helper.pid;
  }

  say(`detached helper started (pid ${helperPid})`);
  say(`  spec: ${specPath}`);
  say(`  log : ${logFile}`);
  say(`  host stops in ${delaySeconds}s; this call stays blocked until then.`);

  // Stay blocked so the host dies mid-call: only an INTERRUPTED turn is resumed
  // by @deepseek-ai/dsh-session-auto-resume.
  await new Promise((r) => setTimeout(r, (delaySeconds + 15) * 1000));

  // Still alive => the host was never stopped (otherwise this process is gone).
  let helperLog = '';
  try { helperLog = fs.readFileSync(logFile, 'utf8'); } catch { helperLog = '(helper log not found)'; }
  say('this process is still alive - the host was NOT stopped');
  return { ok: false, text: log.join('\n') + '\n--- helper log ---\n' + helperLog };

}
