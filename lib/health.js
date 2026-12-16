/**
 * Health probe and result record.
 *
 * "The port is listening" is not the same as "the host works": a process can bind
 * the port and still fail to serve. A tool called `reboot` should report a
 * **verified** outcome, not a guess - otherwise the only signal anyone gets is
 * whether the conversation happened to resume.
 *
 * `isHostHealthy` asks the HTTP surface. `writeResult` persists a structured
 * record so the outcome survives the process that produced it.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

export function dshHome() {
  return process.env.DSH_HOME || path.join(homeDir(), '.dsh');
}

/** Where the last reboot result lives. Not TEMP: that gets cleaned. */
export function resultPath() {
  return path.join(dshHome(), 'logs', 'dsh-reboot-last.json');
}

/**
 * Ask the host's HTTP surface whether it is actually serving.
 * 200 = serving; 401 = serving but requires the login token (normal for dsh web).
 * Anything else, or a transport error, is not healthy.
 */
export async function isHostHealthy(port, timeoutMs = 3000) {
  const url = `http://127.0.0.1:${port}/`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    return { ok: res.status === 200 || res.status === 401, status: res.status, url };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e), url };
  }
}

export function readLastResult() {
  try {
    return JSON.parse(fs.readFileSync(resultPath(), 'utf8'));
  } catch {
    return null;
  }
}

export function writeResult(result) {
  try {
    fs.mkdirSync(path.dirname(resultPath()), { recursive: true });
    fs.writeFileSync(resultPath(), JSON.stringify(result, null, 2) + '\n');
    return true;
  } catch {
    return false;
  }
}

/** One-line-per-fact summary of a previous run, for `probe`. */
export function describeLastResult(r) {
  if (!r) return 'last reboot: (no record)';
  const ok = r.ok ? 'OK' : 'FAILED';
  const when = r.finishedAt ? new Date(r.finishedAt).toISOString() : '?';
  const lines = [
    `last reboot : ${ok}  (${when})`,
    `  host      : ${r.hostPidBefore || '?'} -> ${r.hostPidAfter || '?'}`,
    `  stop      : ${r.stopMethod || '?'}${r.stopMs != null ? ` (${r.stopMs}ms)` : ''}`,
    `  downtime  : ${r.downtimeMs != null ? r.downtimeMs + 'ms' : '?'}`,
    `  verify    : port=${r.checks?.portListening} http=${r.checks?.httpStatus ?? r.checks?.httpError} alive10s=${r.checks?.aliveAfter10s}`,
  ];
  if (r.swap) lines.push(`  swap      : before=${r.swap.before} after=${r.swap.after} survived=${r.swap.survived} ok=${r.swap.ok}`);
  if (r.error) lines.push(`  error     : ${r.error}`);
  return lines.join('\n');
}
