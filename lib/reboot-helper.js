/**
 * Detached reboot helper.
 *
 * This MUST run outside the host's process tree: the reboot kills that whole
 * tree (that is how MCP servers / tool implementations get replaced), so any
 * code living inside it - including the caller - is terminated halfway through.
 *
 * Invoked by reboot() as:  node reboot-helper.js <spec.json>
 * Never talks to the host; its only output is the log file named in the spec.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  listProcesses,
  stopProcess,
  waitPortFree,
  launchHost,
  isPortListening,
  waitGone,
  isAlive,
  isWindows,
} from './reboot-core.js';

const specPath = process.argv[2];
if (!specPath) {
  process.stderr.write('reboot-helper: missing spec path\n');
  process.exit(2);
}

let spec;
try {
  spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
} catch (e) {
  process.stderr.write(`reboot-helper: cannot read spec: ${e.message}\n`);
  process.exit(2);
}

const lines = [];
const say = (m) => {
  lines.push(m);
  try {
    fs.appendFileSync(spec.logFile, `[${new Date().toISOString()}] ${m}\n`);
  } catch {
    /* the log file is best effort */
  }
};

const delay = Number(spec.delaySeconds ?? 5);
say(`helper started (pid ${process.pid}), waiting ${delay}s`);
await new Promise((r) => setTimeout(r, delay * 1000));

// Re-resolve the host: the pid from the spec may be stale by now.
const processes = await listProcesses();
const { isDshHostCmdline } = await import('./reboot-core.js');
const hosts = processes.filter((p) => {
  const base = path.basename(p.exe || p.cmdline.split(/\s+/)[0] || '').toLowerCase();
  const isNode = base === 'node' || base === 'node.exe';
  return isDshHostCmdline(p.cmdline) && isNode;
});
const target = hosts.find((h) => h.pid === Number(spec.hostPid)) || hosts[0];
if (!target) {
  say('no dsh host found at kill time - nothing to stop');
} else {
  const dupes = processes.filter((p) => p.pid !== target.pid && p.cmdline.trim() === target.cmdline.trim());
  for (const p of [target, ...dupes]) {
    say(`stopping host ${p.pid} (tree)`);
    await stopProcess(p.pid, (m) => say('  ' + m), { processes, excludePids: [process.pid] });
  }
  for (const p of [target, ...dupes]) {
    // Windows keeps its original single check. On POSIX SIGKILL is asynchronous
    // (the process can still be a zombie its parent has not reaped), so poll
    // briefly instead of logging "still alive" on a restart that actually worked.
    const gone = isWindows ? !(await isAlive(p.pid)) : await waitGone(p.pid, 5000);
    say(gone ? `host ${p.pid} is gone` : `WARNING: host ${p.pid} still alive`);
  }
}

const freed = await waitPortFree(spec.port, 60000, () => say(`port ${spec.port} still busy, waiting...`));
if (!freed) {
  say(`ERROR: port ${spec.port} never freed - not starting a second host`);
  process.exit(1);
}
say(`port ${spec.port} released`);

const webLog = spec.webLog;
if (!isWindows) {
  say(
    `launch mode: ${
      !spec.showWindow
        ? 'hidden (output -> log)'
        : spec.terminalPath
          ? `${spec.terminalName} window (shell=${spec.shellName || 'default'})`
          : 'detached (no window, output -> log)'
    }`,
  );
}
let pid;
try {
  pid = launchHost({
    exe: spec.exe,
    args: spec.args,
    cwd: spec.cwd,
    shellName: spec.shellName,
    shellPath: spec.shellPath,
    showWindow: spec.showWindow,
    logPath: webLog,
    terminalName: spec.terminalName,
    terminalPath: spec.terminalPath,
    // The spawn error arrives asynchronously; without this the helper would die
    // silently after the old host is already gone, leaving nothing running.
    onError: (e) => say(`ERROR: cannot launch the new host: ${e.message}`),
  });
} catch (e) {
  say(`ERROR: cannot launch the new host: ${e.message}`);
  process.exit(1);
}
say(pid ? `launched new host (spawn pid ${pid})` : 'launch did not start (see error above)');
await new Promise((r) => setTimeout(r, 8000));
const listening = await isPortListening(spec.port);
say(listening ? `OK: port ${spec.port} is being served` : `ERROR: nothing listening on ${spec.port} after 8s`);
process.exit(listening ? 0 : 1);
