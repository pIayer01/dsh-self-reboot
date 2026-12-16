/**
 * Reboot circuit breaker.
 *
 * The most dangerous failure mode for a self-restarting tool is not one bad
 * restart - it is a *loop*: the agent breaks something, restarts, the restart
 * makes it worse, it restarts again. Nothing in the restart path currently
 * notices that this is the fourth attempt in two minutes.
 *
 * So: every reboot attempt is recorded with a timestamp. Before a new one is
 * allowed, the last WINDOW_MS is inspected. At MAX_IN_WINDOW the breaker trips
 * and the reboot is refused with a retry-after.
 *
 * The record lives in ~/.dsh/logs so it survives the host being replaced.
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

export function historyPath() {
  return path.join(dshHome(), 'logs', 'dsh-reboot-history.json');
}

/** Tunables. Overridable per call for tests. */
export const DEFAULTS = { windowMs: 5 * 60 * 1000, maxInWindow: 3 };

export function readHistory() {
  try {
    const raw = JSON.parse(fs.readFileSync(historyPath(), 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export function writeHistory(list) {
  try {
    fs.mkdirSync(path.dirname(historyPath()), { recursive: true });
    fs.writeFileSync(historyPath(), JSON.stringify(list, null, 2) + '\n');
  } catch {
    /* best effort - a read-only FS must not block a reboot forever */
  }
}

/**
 * @returns {{tripped: boolean, recent: number, retryAfterMs: number, max: number, windowMs: number}}
 */
export function checkCircuitBreaker(opts = {}) {
  const windowMs = Number(opts.windowMs ?? DEFAULTS.windowMs);
  const maxInWindow = Number(opts.maxInWindow ?? DEFAULTS.maxInWindow);
  const now = Number(opts.now ?? Date.now());

  const all = readHistory();
  const recent = all.filter((t) => typeof t === 'number' && now - t < windowMs);
  const tripped = recent.length >= maxInWindow;

  // when tripped, the oldest entry in the window is the one that must age out
  let retryAfterMs = 0;
  if (tripped) {
    const oldest = Math.min(...recent);
    retryAfterMs = Math.max(0, windowMs - (now - oldest));
  }

  return { tripped, recent: recent.length, retryAfterMs, max: maxInWindow, windowMs };
}

/** Record one reboot attempt. Keeps only what the window can still see. */
export function recordRebootAttempt(opts = {}) {
  const windowMs = Number(opts.windowMs ?? DEFAULTS.windowMs);
  const now = Number(opts.now ?? Date.now());
  const all = readHistory();
  const recent = all.filter((t) => typeof t === 'number' && now - t < windowMs);
  recent.push(now);
  writeHistory(recent);
  return recent.length;
}

/** Human-readable message for a tripped breaker (or null when it is closed). */
export function describeBreaker(b) {
  if (!b || !b.tripped) return null;
  const secs = Math.ceil(b.retryAfterMs / 1000);
  return (
    `circuit breaker: ${b.recent} reboots in the last ${Math.round(b.windowMs / 60000)} min ` +
    `(max ${b.max}) - refusing to restart; retry in ~${secs}s`
  );
}
