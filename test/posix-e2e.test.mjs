/**
 * POSIX (Linux/macOS) end-to-end reboot test.
 *
 * The shipped fake-host test drives the primitives directly. This one drives the
 * *real* production path on POSIX:
 *
 *   reboot() -> detached node helper -> SIGKILL host tree -> wait port
 *            -> /bin/sh -c 'exec <exe> <args>' -> new host serves again
 *
 * It uses a decoy host pinned by pid, so the real dsh host is never a candidate.
 * DSH_HOME is redirected into a temp directory, so no user state is touched and
 * the auto-resume gate can be exercised both ways (missing -> refuse; present ->
 * proceed).
 *
 * Run: node test/posix-e2e.test.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  reboot,
  findDshHosts,
  listProcesses,
  descendantsOf,
  isPortListening,
  isDshHostCmdline,
  isAlive,
  terminalArgvFor,
} from '../lib/reboot-core.js';
import { checkAutoResume } from '../lib/auto-resume.js';

if (process.platform === 'win32') {
  console.log('posix-e2e: skipped (POSIX-only test)');
  process.exit(0);
}

const PORT = 39_891;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ ok: true, name });
    console.log(`  PASS  ${name}${detail ? ` - ${detail}` : ''}`);
  } catch (e) {
    results.push({ ok: false, name });
    console.log(`  FAIL  ${name} - ${e.message}`);
  }
}
function checkAsync(name, fn) {
  return fn().then(
    (detail) => {
      results.push({ ok: true, name });
      console.log(`  PASS  ${name}${detail ? ` - ${detail}` : ''}`);
    },
    (e) => {
      results.push({ ok: false, name });
      console.log(`  FAIL  ${name} - ${e.message}`);
    },
  );
}
async function waitFor(fn, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(150);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-posix-e2e-'));
const realDshHome = process.env.DSH_HOME;
const tracked = [];

function track(pid) {
  if (pid) tracked.push(Number(pid));
  return Number(pid);
}
function killQuiet(pid) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}
async function cleanup() {
  let procs = [];
  try {
    procs = await listProcesses();
  } catch {
    /* ignore */
  }
  // Anything still carrying our temp path is ours (relaunched decoys included).
  for (const p of procs) if (p.cmdline.includes(tmp)) track(p.pid);
  for (const pid of tracked.reverse()) {
    for (const kid of descendantsOf(pid, procs)) killQuiet(kid);
    killQuiet(pid);
  }
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

// --- decoy host laid out exactly like an installed dsh -----------------------
const dshDir = path.join(tmp, 'node_modules', '@deepseek-ai', 'dsh');
const libDir = path.join(dshDir, 'lib');
fs.mkdirSync(libDir, { recursive: true });
const decoyPath = path.join(libDir, 'bin.js');
fs.writeFileSync(
  decoyPath,
  `const http = require('node:http');
const { spawn } = require('node:child_process');
const port = Number(process.argv.slice(2).find((a) => /^\\d+$/.test(a)));
process.stdout.write('DECOY_TOKEN=secret-' + port + '\\n');
http.createServer((_q, s) => s.end('decoy')).listen(port, '127.0.0.1');
spawn('sleep', ['300'], { stdio: 'ignore' });
spawn('sleep', ['301'], { stdio: 'ignore' });
setInterval(() => {}, 1000);
`,
);

// --- fake DSH homes ---------------------------------------------------------
// Without the resume bundle: reboot must refuse and leave the host alone.
const homeMissing = path.join(tmp, 'home-missing');
fs.mkdirSync(path.join(homeMissing, 'profiles', 'web'), { recursive: true });

// Enabled from the Plugins page: DSH-bundled packages land in bundles only.
const homeBundled = path.join(tmp, 'home-bundled');
fs.mkdirSync(path.join(homeBundled, 'profiles', 'web'), { recursive: true });
fs.writeFileSync(
  path.join(homeBundled, 'profiles', 'web', 'package.json'),
  JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-session-auto-resume'] } },
  }),
);

// With the bundle enabled: reboot must proceed and write the marker.
const homeOk = path.join(tmp, 'home-ok');
fs.mkdirSync(path.join(homeOk, 'profiles', 'web'), { recursive: true });
fs.writeFileSync(
  path.join(homeOk, 'profiles', 'web', 'package.json'),
  JSON.stringify(
    {
      name: 'dsh-profile-web',
      private: true,
      dependencies: { '@deepseek-ai/dsh-session-auto-resume': '0.3.0-alpha.1' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-session-auto-resume'] } },
    },
    null,
    2,
  ),
);
const sessionId = 'session-11111111-2222-3333-4444-555555555555';
const sessionDir = path.join(homeOk, 'sessions', '--ws--', sessionId);
fs.mkdirSync(sessionDir, { recursive: true });
fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'x');

// ---------------------------------------------------------------------------
console.log('\n[cmdline recognition]');
check('matches the installed nvm layout', () => {
  const line = process.execPath + ' /home/x/.nvm/versions/node/v26/bin/node_modules/@deepseek-ai/dsh/lib/bin.js web'; // boundary-ignore: synthetic fixture path, not a real user directory
  assert.equal(isDshHostCmdline(line), true);
});
check('matches the POSIX shim layout', () => {
  assert.equal(isDshHostCmdline('/usr/bin/node /usr/local/bin/dsh web'), true);
});
check('rejects a shell wrapper carrying the same text', () => {
  assert.equal(isDshHostCmdline('/bin/bash -c node /x/@deepseek-ai/dsh/lib/bin.js web'), false);
});
  check('rejects unrelated node scripts', () => {
    assert.equal(isDshHostCmdline('/usr/bin/node /srv/app/server.js'), false);
  });
  check('terminal argument shapes are right (konsole --separate -e, gnome-terminal --)', () => {
    assert.deepEqual(terminalArgvFor('konsole', 'pwsh', ['-NoExit']), ['--separate', '-e', 'pwsh', '-NoExit']);
    assert.deepEqual(terminalArgvFor('gnome-terminal', 'bash', ['-c', 'x']), ['--', 'bash', '-c', 'x']);
    assert.deepEqual(terminalArgvFor('wezterm', 'bash', ['-c', 'x']), ['start', '--', 'bash', '-c', 'x']);
  });
check('node -e with the path inside the code is NOT a host (README claim)', () => {
  const line = "node -e require('/x/@deepseek-ai/dsh/lib/bin.js')";
  assert.equal(isDshHostCmdline(line), false, `false positive: ${line}`);
});

let decoyPid = 0;
try {
  console.log('\n[setup] spawning decoy host');
  const decoy = spawn(process.execPath, [decoyPath, 'web', '--port', String(PORT)], {
    cwd: tmp,
    stdio: 'ignore',
  });
  decoyPid = track(decoy.pid);
  decoy.on('exit', () => {});
  await waitFor(() => isPortListening(PORT), 8000, 'decoy to listen');

  const snapshot = await listProcesses();
  let decoyKids = descendantsOf(decoyPid, snapshot);
  for (let i = 0; i < 20 && decoyKids.length < 2; i++) {
    await sleep(150);
    decoyKids = descendantsOf(decoyPid, await listProcesses());
  }

  check('decoy is found as a dsh host (real @deepseek-ai path)', () => {
    const hits = snapshot.filter((p) => p.pid === decoyPid && isDshHostCmdline(p.cmdline));
    assert.equal(hits.length, 1);
    return snapshot.find((p) => p.pid === decoyPid).cmdline.slice(0, 80);
  });
  check('decoy has children to reap', () => {
    assert.ok(decoyKids.length >= 2, `children: ${decoyKids.join(', ')}`);
    return decoyKids.join(', ');
  });
  // tmux and some shells export COLUMNS; without `ps -ww` the line is cut at 80
  // columns and this long path never reaches the matcher.
  await checkAsync('host detection survives an exported COLUMNS (tmux)', async () => {
    process.env.COLUMNS = '80';
    try {
      const hits = await findDshHosts();
      assert.ok(
        hits.some((h) => h.pid === decoyPid),
        'decoy missed when COLUMNS=80 - ps output was truncated',
      );
    } finally {
      delete process.env.COLUMNS;
    }
    return 'ps -eww';
  });

  check('a bundle enabled from the Plugins page counts as installed (bundles only)', () => {
    process.env.DSH_HOME = homeBundled;
    try {
      const c = checkAutoResume();
      assert.equal(c.inBundles, true);
      assert.equal(c.inDeps, false);
      assert.equal(c.installed, true, 'bundles-only enablement was not recognised');
    } finally {
      process.env.DSH_HOME = homeMissing;
    }
  });

  // --- gate 1: missing auto-resume must refuse -----------------------------
  console.log('\n[gate] auto-resume missing');
  process.env.DSH_HOME = homeMissing;
  const refused = await reboot({ targetPid: decoyPid, delaySeconds: 1, workingDirectory: tmp });
  check('reboot refuses when the bundle is absent', () => {
    assert.equal(refused.ok, false);
    assert.match(refused.text, /REFUSING TO REBOOT/);
  });
  await checkAsync('refusal did not kill the host', async () => {
    assert.equal(await isAlive(decoyPid), true);
    return `pid ${decoyPid} alive`;
  });

  // --- full reboot ---------------------------------------------------------
  console.log('\n[reboot] default settings, no display (window fallback -> log)');
  process.env.DSH_HOME = homeOk;
  // No display here: exercise the detached+log fallback instead of opening real
  // terminal windows on the desktop running the tests.
  const savedDisplay = process.env.DISPLAY;
  const savedWayland = process.env.WAYLAND_DISPLAY;
  delete process.env.DISPLAY;
  delete process.env.WAYLAND_DISPLAY;
  const started = Date.now();
  const run1 = await reboot({ targetPid: decoyPid, delaySeconds: 1, workingDirectory: tmp });
  if (savedDisplay !== undefined) process.env.DISPLAY = savedDisplay;
  if (savedWayland !== undefined) process.env.WAYLAND_DISPLAY = savedWayland;
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  check('plan names the decoy, its port, cwd and detected shell', () => {
    assert.match(run1.text, new RegExp(`host pid\\s*:\\s*${decoyPid}\\b`));
    assert.match(run1.text, new RegExp(`port\\s*:\\s*${PORT}`));
    assert.match(run1.text, new RegExp(`cwd\\s*:\\s*${tmp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(run1.text, /shell\s*:\s*bash \[parent chain\]/);
    assert.match(run1.text, /platform\s*:\s*linux/);
    assert.match(run1.text, /window\s*:\s*no display\/terminal found/);
    return `blocked ${elapsed}s as designed`;
  });

  check('a marker for the current session was written', () => {
    const f = path.join(homeOk, 'storages', 'session_auto_resume.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.equal(j.unit.name, 'session_auto_resume');
    assert.equal(j.global.settled, true);
    assert.ok(j.tables.running[sessionId], 'session missing from running table');
    return sessionId;
  });

  check('shell preference was persisted', () => {
    const j = JSON.parse(fs.readFileSync(path.join(homeOk, 'dsh-reboot-shell.json'), 'utf8'));
    assert.equal(j.name, 'bash');
    return j.path;
  });

  const helperLogPath = path.join(os.tmpdir(), `dsh-reboot-${decoyPid}.log`);
  await waitFor(() => fs.existsSync(helperLogPath), 5000, 'helper log');
  const helperLog = fs.readFileSync(helperLogPath, 'utf8');

  check('helper killed the host tree', () => {
    assert.match(helperLog, new RegExp(`stopping host ${decoyPid} \\(tree\\)`));
    // A node host exits on SIGTERM (graceful path); the forced SIGKILL path is
    // the fallback. Either is fine as long as children were reaped too.
    assert.match(helperLog, /stopped gracefully|SIGKILL -> host /);
    assert.match(helperLog, /killed \d+ child process\(es\)/);
  });
  // isAlive() must treat a not-yet-reaped zombie as dead: the helper checks
  // microseconds after SIGKILL, before the host's parent has reaped it.
  check('helper logs the host as gone (zombie-aware liveness)', () => {
    assert.match(helperLog, new RegExp(`host ${decoyPid} is gone`));
  });
  await checkAsync('the killed children really are gone', async () => {
    for (let i = 0; i < 20; i++) {
      const alive = await Promise.all(decoyKids.map((k) => isAlive(k)));
      if (alive.every((a) => !a)) return `${decoyKids.length} children reaped`;
      await sleep(150);
    }
    assert.match(helperLog, /killed \d+ child process\(es\)/);
    throw new Error(`children survived: ${decoyKids.join(', ')}`);
  });
  check('helper waited for the port and relaunched', () => {
    assert.match(helperLog, new RegExp(`port ${PORT} released`));
    assert.match(helperLog, /launched new host \(spawn pid \d+\)/);
    assert.match(helperLog, /verify: port=true .* alive10s=true/);
  });

  const newPid = Number(helperLog.match(/launched new host \(spawn pid (\d+)\)/)?.[1]);
  track(newPid);
  check('the relaunched host is serving again', () => {
    assert.ok(newPid > 0);
    assert.notEqual(newPid, decoyPid);
    return `old ${decoyPid} -> new ${newPid}`;
  });
  await checkAsync('the relaunched host survived the helper exit', async () => {
    assert.equal(await isAlive(newPid), true);
    const procs = await listProcesses();
    const p = procs.find((x) => x.pid === newPid);
    assert.ok(p, 'new host missing from ps');
    assert.match(p.cmdline, /@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js/);
    assert.match(p.cmdline, new RegExp(`--port ${PORT}`));
    return p.cmdline.slice(0, 90);
  });
  await checkAsync('the relaunched host is detached (no controlling terminal)', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const { stdout } = await run('ps', ['-o', 'tty=,ppid=', '-p', String(newPid)]);
    const [tty, ppid] = stdout.trim().split(/\s+/);
    assert.equal(tty, '?', `new host kept tty ${tty}`);
    return `tty=${tty} ppid=${ppid}`;
  });
  let defaultLogName = '';
  check('default mode keeps the new host output (POSIX has no console)', () => {
    const logs = fs.existsSync(path.join(homeOk, 'logs'))
      ? fs.readdirSync(path.join(homeOk, 'logs')).filter((f) => f.startsWith('dsh-web-'))
      : [];
    assert.equal(logs.length, 1, `logs: ${logs.join(', ')}`);
    defaultLogName = logs[0];
    const text = fs.readFileSync(path.join(homeOk, 'logs', defaultLogName), 'utf8');
    assert.match(text, /DECOY_TOKEN=secret-/);
    return defaultLogName;
  });

  // --- second reboot with output redirected --------------------------------
  console.log('\n[reboot] hideWindow=true (output -> log file)');
  const run2 = await reboot({ targetPid: newPid, delaySeconds: 1, workingDirectory: tmp, showWindow: false });
  check('second reboot targeted the new host', () => {
    assert.match(run2.text, new RegExp(`host pid\\s*:\\s*${newPid}\\b`));
    assert.match(run2.text, /window\s*:\s*hidden/);
  });

  const webLogs = fs.existsSync(path.join(homeOk, 'logs'))
    ? fs.readdirSync(path.join(homeOk, 'logs')).filter((f) => f.startsWith('dsh-web-'))
    : [];
  check('hidden mode captured the new host output', () => {
    assert.equal(webLogs.length, 2, `logs: ${webLogs.join(', ')}`);
    const fresh = webLogs.find((f) => f !== defaultLogName);
    assert.ok(fresh, 'no new log for the second host');
    const text = fs.readFileSync(path.join(homeOk, 'logs', fresh), 'utf8');
    assert.match(text, /DECOY_TOKEN=secret-/);
    return fresh;
  });
} finally {
  await cleanup();
  if (realDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = realDshHome;
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
