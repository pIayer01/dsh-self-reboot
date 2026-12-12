/**
 * Fake dsh host reboot test.
 *
 * The plugin ships no tests, so a real restart is the only way it was ever
 * exercised - and a real restart kills the session doing the testing. This
 * harness spawns a *decoy* host whose command line is shaped exactly like a
 * real one (`node <tmp>/bin/dsh <port>`) with two `sleep` children, then drives
 * the reboot primitives against it.
 *
 * It never scans-and-kills by "newest host": every call is pinned to the decoy
 * pid, and the real dsh host is asserted to still be alive at the end.
 *
 * Run: node test/fake-host.test.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  listProcesses,
  findDshHosts,
  isDshHostCmdline,
  descendantsOf,
  stopProcess,
  waitPortFree,
  launchHost,
  isPortListening,
  reboot,
} from '../lib/reboot-core.js';

const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ ok: true, name, detail });
    console.log(`  PASS  ${name}${detail ? ` - ${detail}` : ''}`);
  } catch (e) {
    results.push({ ok: false, name, detail: e.message });
    console.log(`  FAIL  ${name} - ${e.message}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(150);
  }
  throw new Error(`timeout waiting for ${label}`);
}

/** Port the decoy listens on; nothing else on this box uses it. */
const PORT = 39_887;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fake-host-'));
const binDir = path.join(tmp, 'bin');
fs.mkdirSync(binDir, { recursive: true });

// The decoy is named exactly `bin/dsh` with no extension, which is the layout
// the POSIX shim has, so isDshHostCmdline() has to accept it as a host.
const decoyPath = path.join(binDir, 'dsh');
fs.writeFileSync(
  decoyPath,
  `const http = require('http');
const { spawn } = require('child_process');
const port = Number(process.argv.slice(2).find((a) => /^\\d+$/.test(a)));
http.createServer((_q, s) => s.end('decoy')).listen(port, '127.0.0.1');
spawn('sleep', ['300'], { stdio: 'ignore' });
spawn('sleep', ['301'], { stdio: 'ignore' });
setInterval(() => {}, 1000);
`,
);
fs.chmodSync(decoyPath, 0o755);

const live = [];
function track(pid) {
  if (pid) live.push(pid);
  return pid;
}
function killQuiet(pid) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}
async function cleanup() {
  // Snapshot first: a relaunched decoy spawns its own children, and killing the
  // decoy alone would leak them (plain SIGKILL does not reap a tree).
  let procs = [];
  try {
    procs = await listProcesses();
  } catch {
    /* nothing to go on */
  }
  for (const pid of live.reverse()) {
    for (const kid of descendantsOf(pid, procs)) killQuiet(kid);
    killQuiet(pid);
  }
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

let decoyPid = 0;
let savedShellPref = null;
const shellPrefPath = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'dsh-reboot-shell.json');

try {
  // reboot({dryRun:true}) writes the shell preference even though it claims to
  // change nothing; snapshot it so the test does not leave a trace behind.
  try {
    savedShellPref = fs.readFileSync(shellPrefPath, 'utf8');
  } catch {
    savedShellPref = null;
  }

  console.log('\n[setup] spawning decoy host');
  const decoy = spawn(process.execPath, [decoyPath, '--port', String(PORT)], { cwd: tmp, stdio: 'ignore' });
  decoyPid = track(decoy.pid);
  decoy.on('exit', () => {});
  await waitFor(() => isPortListening(PORT), 8000, 'decoy to listen');

  const before = await listProcesses();
  const realHostsBefore = (await findDshHosts()).filter((h) => h.pid !== decoyPid);
  let decoyKids = descendantsOf(decoyPid, before);
  for (let i = 0; i < 20 && decoyKids.length < 2; i++) {
    await sleep(150);
    decoyKids = descendantsOf(decoyPid, await listProcesses());
  }

  console.log('\n[detection]');
  check('decoy cmdline is recognised as a dsh host', () => {
    const ps = before.find((p) => p.pid === decoyPid);
    assert.ok(ps, 'decoy missing from process snapshot');
    assert.equal(isDshHostCmdline(ps.cmdline), true, `cmdline not matched: ${ps.cmdline}`);
    return ps.cmdline.slice(0, 70);
  });

  const hosts = await findDshHosts();
  check('findDshHosts() includes the decoy precisely once', () => {
    const hits = hosts.filter((h) => h.pid === decoyPid);
    assert.equal(hits.length, 1, `expected 1 hit, got ${hits.length}`);
    return `${hosts.length} host(s) total`;
  });

  check('the test process itself is NOT mistaken for a host', () => {
    assert.equal(
      hosts.some((h) => h.pid === process.pid),
      false,
      'the harness was classified as a dsh host - a real reboot would target it',
    );
    return 'no self-match';
  });

  check('the decoy has children to reap', () => {
    assert.ok(decoyKids.length >= 2, `expected >=2 children, got ${decoyKids.length}`);
    return `children: ${decoyKids.join(', ')}`;
  });

  console.log('\n[planning]');
  const plan = await reboot({ dryRun: true, targetPid: decoyPid, workingDirectory: tmp });
  check('dryRun pins the plan to the decoy, not the real host', () => {
    assert.match(plan.text, new RegExp(`host pid\\s*:\\s*${decoyPid}\\b`), 'plan did not target the decoy');
    for (const h of realHostsBefore) {
      assert.doesNotMatch(plan.text, new RegExp(`host pid\\s*:\\s*${h.pid}\\b`), 'plan targeted the real host');
    }
    assert.equal(plan.ok, true);
    return `port ${PORT}`;
  });

  console.log('\n[teardown]');
  await stopProcess(decoyPid, () => {}, { processes: before });
  await sleep(600);

  check('decoy host was killed', () => {
    assert.equal(isAliveSync(decoyPid), false, 'decoy still alive');
  });
  check('every decoy child was killed too (tree, not single pid)', () => {
    for (const kid of decoyKids) assert.equal(isAliveSync(kid), false, `child ${kid} survived`);
    return `${decoyKids.length} children reaped`;
  });
  check('the caller survived the tree kill (self-exclusion)', () => {
    assert.equal(isAliveSync(process.pid), true, 'the test process killed itself');
    return `pid ${process.pid} alive`;
  });
  check('the real dsh host was left untouched', () => {
    for (const h of realHostsBefore) assert.equal(isAliveSync(h.pid), true, `real host ${h.pid} was killed!`);
    return realHostsBefore.map((h) => h.pid).join(', ') || 'none';
  });

  console.log('\n[relaunch]');
  const freed = await waitPortFree(PORT, 15000);
  check('waitPortFree() sees the port released', () => {
    assert.equal(freed, true, 'port never freed');
  });

  const newPid = launchHost({
    exe: process.execPath,
    args: `"${decoyPath}" --port ${PORT}`,
    cwd: tmp,
    showWindow: false,
    logPath: path.join(tmp, 'relaunch.log'),
  });
  track(newPid);
  const back = await waitFor(() => isPortListening(PORT), 15000, 'relaunched host to serve').then(
    () => true,
    () => false,
  );
  check('launchHost() brought a serving host back', () => {
    assert.equal(back, true, 'nothing listening after relaunch');
    return `new pid ${newPid}`;
  });
} finally {
  await cleanup();
  // Restore the shell-preference file the dryRun touched.
  try {
    if (savedShellPref === null) fs.rmSync(shellPrefPath, { force: true });
    else fs.writeFileSync(shellPrefPath, savedShellPref);
  } catch {
    /* best effort */
  }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);

/** Synchronous liveness probe (the async one is not usable in these assertions). */
function isAliveSync(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
