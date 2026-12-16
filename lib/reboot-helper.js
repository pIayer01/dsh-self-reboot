/**
 * Detached reboot helper.
 *
 * This MUST run outside the host's process tree: the reboot kills that whole
 * tree (that is how MCP servers / tool implementations get replaced), so any
 * code living inside it - including the caller - is terminated halfway through.
 *
 * Invoked by reboot() as:  node reboot-helper.js <spec.json>
 *
 * A reboot is a transaction, and this file is the place that sees it through:
 *   pre-flight -> stop -> settle -> start -> verify -> record
 * Every phase records its outcome, and the whole run is persisted to
 * ~/.dsh/logs/dsh-reboot-last.json so the result outlives this process.
 * "Port is listening" alone is not accepted as success - the HTTP surface must
 * answer as well.
 */
import fs from 'node:fs';
import path from 'node:path';
import { listProcesses, stopProcess, waitPortFree, launchHost, isPortListening, logDir, isAlive, isWindows, waitGone } from './reboot-core.js';
import { isHostHealthy, writeResult, resultPath } from './health.js';
import { snapshotChildren, compareSwap, findNewHost } from './verify-swap.js';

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

const startedAt = Date.now();
const record = {
  startedAt,
  hostPidBefore: spec.hostPid ?? null,
  port: spec.port ?? null,
  platform: process.platform,
  checks: {},
  ok: false,
};

const lines = [];
const say = (m) => {
  lines.push(m);
  try {
    fs.appendFileSync(spec.logFile, `[${new Date().toISOString()}] ${m}\n`);
  } catch {
    /* the log file is best effort */
  }
};

const finish = (ok, error) => {
  record.ok = ok;
  record.finishedAt = Date.now();
  record.durationMs = record.finishedAt - startedAt;
  if (error) record.error = String(error).slice(0, 500);
  const wrote = writeResult(record);
  say(`result: ${ok ? 'OK' : 'FAILED'}${wrote ? ` -> ${resultPath()}` : ' (could not write result file)'}`);
  process.exit(ok ? 0 : 1);
};

// ---------------------------------------------------------------- pre-flight
const delay = Number(spec.delaySeconds ?? 5);
say(`helper started (pid ${process.pid}), waiting ${delay}s`);

// Pre-flight facts worth recording even if the restart never happens.
record.preact = { specExe: spec.exe ?? null, cwd: spec.cwd ?? null, shell: spec.shellName || null };
try {
  const { checkAutoResume } = await import('./auto-resume.js');
  const ar = checkAutoResume();
  record.preact.autoResume = ar.installed ? 'installed' : 'MISSING';
  say(`pre-flight: auto-resume ${record.preact.autoResume}`);
} catch (e) {
  record.preact.autoResume = 'check-failed';
  say(`pre-flight: auto-resume check failed: ${e.message}`);
}

await new Promise((r) => setTimeout(r, delay * 1000));

// ---------------------------------------------------------------------- stop
const processes = await listProcesses();
const { isDshHostCmdline } = await import('./reboot-core.js');
const hosts = processes.filter((p) => isDshHostCmdline(p.cmdline));
const target = hosts.find((h) => h.pid === Number(spec.hostPid)) || hosts[0];
if (!target) {
  say('no dsh host found at kill time - nothing to stop');
  record.stopMethod = 'none';
  record.checks.portListening = null;
  record.checks.httpStatus = null;
  record.checks.aliveAfter10s = null;
  finish(false, 'no dsh host found at kill time');
}

record.hostPidBefore = target.pid;

// Snapshot the host's direct children (MCP servers etc.) before killing it:
// after the restart they must be NEW processes, or the edited tool
// implementation never actually took effect.
const beforeChildren = await snapshotChildren(target.pid, processes);
say(`children before: ${beforeChildren.length}`);

const stopStarted = Date.now();
const dupes = processes.filter((p) => p.pid !== target.pid && p.cmdline.trim() === target.cmdline.trim());
for (const p of [target, ...dupes]) {
  say(`stopping host ${p.pid} (tree)`);
  const res = await stopProcess(p.pid, (m) => say('  ' + m), { processes, excludePids: [process.pid], gracefulMs: 3000 });
  if (res && res.method) record.stopMethod = res.method;
}
record.stopMs = Date.now() - stopStarted;
for (const p of [target, ...dupes]) {
  const gone = isWindows ? !(await isAlive(p.pid)) : await waitGone(p.pid, 5000);
  say(gone ? `host ${p.pid} is gone` : `WARNING: host ${p.pid} still alive`);
  if (!gone) finish(false, `host ${p.pid} survived the stop`);
}
say(`stop phase took ${record.stopMs}ms (${record.stopMethod || 'unknown method'})`);

// ------------------------------------------------------------------- settle
const settleStarted = Date.now();
const freed = await waitPortFree(spec.port, 60000, () => say(`port ${spec.port} still busy, waiting...`));
record.downtimeMs = Date.now() - settleStarted;
if (!freed) {
  finish(false, `port ${spec.port} never freed after 60s`);
}
say(`port ${spec.port} released after ${record.downtimeMs}ms`);

// -------------------------------------------------------------------- start
// One launch + verify cycle. Failure of the first attempt is retried once:
// a fresh host can lose a race on the port, or die on a transient startup error.
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

async function aliveOf(children) {
  const set = new Set();
  for (const c of children) if (await isAlive(c.pid)) set.add(c.pid);
  return set;
}

async function attemptLaunch(attemptNo) {
  const launchStarted = Date.now();
  let pid = null;
  try {
    pid = launchHost({
      exe: spec.exe,
      args: spec.args,
      cwd: spec.cwd,
      shellName: spec.shellName,
      shellPath: spec.shellPath,
      showWindow: spec.showWindow,
      logPath: spec.showWindow ? '' : spec.webLog,
      onError: (e) => say(`ERROR: cannot launch the new host: ${e.message}`),
    });
  } catch (e) {
    return { attempt: attemptNo, pid: null, ok: false, error: `launch threw: ${e.message}` };
  }

  say(`attempt ${attemptNo}: launched new host (spawn pid ${pid}) in ${Date.now() - launchStarted}ms`);

  await sleepMs(8000);
  const portOk = await isPortListening(spec.port);
  const health = await isHostHealthy(spec.port, 4000);

  // "Still alive" is measured the same way as "healthy": the pid returned by
  // launchHost is a launcher (cmd.exe on Windows) that exits immediately, so
  // probing it says nothing about the host. Re-probe the HTTP surface.
  await sleepMs(2000);
  const again = await isHostHealthy(spec.port, 4000);

  const ok = Boolean(portOk && health.ok && again.ok);
  return {
    attempt: attemptNo,
    pid,
    ok,
    portOk,
    httpStatus: health.ok ? health.status : null,
    httpError: health.ok ? null : health.error,
    alive10s: Boolean(again.ok),
  };
}

let result = await attemptLaunch(1);

if (!result.ok) {
  say(`attempt 1 failed (port=${result.portOk} http=${result.httpStatus ?? result.httpError} alive10s=${result.alive10s}) - cleaning up and retrying once`);
  if (result.pid) {
    try { await stopProcess(result.pid, () => {}); } catch { /* already gone */ }
  }
  await waitPortFree(spec.port, 15000);
  result = await attemptLaunch(2);
}

record.attempts = result.attempt;
record.hostPidAfter = result.pid;
record.checks = {
  portListening: result.portOk,
  httpStatus: result.httpStatus,
  aliveAfter10s: result.alive10s,
};
if (result.httpError) record.checks.httpError = result.httpError;

say(`verify: port=${record.checks.portListening} http=${record.checks.httpStatus ?? record.checks.httpError} alive10s=${record.checks.aliveAfter10s} (attempt ${result.attempt})`);

// ---------------------------------------------------------- swap verification
let swap = null;
if (beforeChildren.length > 0) {
  let procsAfter = await listProcesses();
  let newHost = findNewHost(target.pid, procsAfter);
  let afterChildren = newHost ? await snapshotChildren(newHost.pid, procsAfter) : [];
  swap = compareSwap(beforeChildren, afterChildren, await aliveOf(beforeChildren));

  // A fresh host may need a moment to spawn its children.
  if (swap.ok === false && result.ok) {
    say('swap not settled yet - waiting 5s and re-checking');
    await sleepMs(5000);
    procsAfter = await listProcesses();
    newHost = findNewHost(target.pid, procsAfter);
    afterChildren = newHost ? await snapshotChildren(newHost.pid, procsAfter) : [];
    swap = compareSwap(beforeChildren, afterChildren);
  }

  record.swap = swap;
  say(`swap: before=${swap.before} after=${swap.after} survived=${swap.survived} ok=${swap.ok}`);
  if (result.ok && swap.ok === false) {
    result.ok = false;
    say('swap verification FAILED: ' + (swap.survived > 0
      ? `${swap.survived} old child process(es) survived the restart`
      : 'the new host did not spawn any children'));
  }
}

if (result.ok) {
  finish(true);
} else {
  // R6: an explicit degradation note. Whoever reads this log (or the result
  // file) must be able to tell what state the machine is in and how to recover
  // by hand - not just "it failed".
  say('--- recovery ---');
  say(`the host is NOT serving port ${spec.port} after ${result.attempt} attempt(s).`);
  say(`manual start: "${spec.exe}" ${spec.args}`);
  say(`cwd: ${spec.cwd}`);
  say(`startup log: ${spec.showWindow ? '(visible console)' : spec.webLog || '(none)'}`);
  say('also check ~/.dsh/logs/startup-*.log for the boot error');
  finish(false, `health verification failed after ${result.attempt} attempt(s)`);
}
