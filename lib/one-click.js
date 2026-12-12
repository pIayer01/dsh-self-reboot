/**
 * One-click enablement helpers.
 *
 * The chicken-and-egg problem: installing @deepseek-ai/dsh-session-auto-resume
 * only takes effect after a host restart, but the OLD host (which lacks the
 * bundle) never records the turn marker that the NEW host needs in order to
 * resume this conversation.
 *
 * So before restarting we write that marker ourselves:
 *   ~/.dsh/storages/session_auto_resume.json -> tables.running[<sessionId>]
 *
 * The new host then sees "this session had an unfinished turn" and continues it.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function dshHome() {
  return process.env.DSH_HOME || path.join(homeDir(), '.dsh');
}

/**
 * Locate the most recently written session log and return its id.
 * Layout: <dsh>/sessions/<workspace-slug>/session-<uuid>/session.v4.jsonl.zstd
 */
export function findCurrentSession() {
  const root = path.join(dshHome(), 'sessions');
  let best = null;
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 4) walk(full, depth + 1);
      } else if (e.name.startsWith('session.') && e.name.includes('jsonl')) {
        try {
          const st = fs.statSync(full);
          if (!best || st.mtimeMs > best.mtimeMs) {
            // the session id is the name of the parent directory
            const id = path.basename(dir);
            best = { id, file: full, mtimeMs: st.mtimeMs };
          }
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(root, 0);
  return best;
}

/** Write the "unfinished turn" marker so the next host resumes this session. */
export function markSessionRunning(sessionId) {
  const file = path.join(dshHome(), 'storages', 'session_auto_resume.json');
  const empty = {
    unit: { name: 'session_auto_resume', version: 1 },
    global: { settled: false },
    tables: { running: {}, runs: {} },
  };
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    data = empty;
  }
  data.unit = data.unit || empty.unit;
  data.global = data.global || { settled: false };
  data.tables = data.tables || { running: {}, runs: {} };
  data.tables.running = data.tables.running || {};
  data.tables.runs = data.tables.runs || {};
  data.tables.running[sessionId] = data.tables.running[sessionId] || {};
  // Windows keeps the original value (false) so its behavior is untouched.
  // POSIX uses true: the next Host reads `settled` to pick its startup policy -
  // true -> `policy` (default "resume", automatic continuation), false ->
  // `unsettledPolicy` (default "ask", a recovery card instead of continuing).
  // A deliberate reboot is a settled run, and the interrupted Turn is resumed.
  data.global.settled = process.platform !== 'win32';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return { file, sessionId, marked: Object.keys(data.tables.running) };
}
