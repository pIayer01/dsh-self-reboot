/**
 * Post-reboot swap verification.
 *
 * The whole reason this tool kills the process *tree* (not just the host) is
 * that the host's children - MCP servers among them - must be replaced for an
 * edited tool implementation to take effect. Until now nothing checked that
 * this actually happened: the port could answer and the HTTP surface could be
 * healthy while an old child survived or the new host never spawned its
 * children at all.
 *
 * This module answers the question "did the swap really happen?" by comparing
 * the host's direct children before and after the restart:
 *
 *   before: [ { pid: 1040, cmdline: 'node ...mcp-foo.js' } ]
 *   after : [ { pid: 5120, cmdline: 'node ...mcp-foo.js' } ]
 *   -> no pid survived, and the new host has children => swapped
 *
 * Console/terminal hosts are ignored: OpenConsole.exe and friends do not
 * belong to the host's lifetime and would otherwise look like "survived".
 */
import { listProcesses, isDshHostCmdline } from './reboot-core.js';

const CONSOLE_RE = /OpenConsole|conhost|WindowsTerminal|wt\.exe/i;

function isNodeLike(p) {
  const first = String(p.exe || (p.cmdline || '').split(/\s+/)[0] || '');
  const base = first.replace(/\\/g, '/').split('/').pop().toLowerCase();
  return base === 'node' || base === 'node.exe' || (!base.includes('.') && base.startsWith('node'));
}

/** Direct children of a host that are not console/terminal plumbing. */
export async function snapshotChildren(hostPid, processes) {
  const all = processes || (await listProcesses());
  const want = Number(hostPid);
  return all
    .filter((p) => Number(p.ppid) === want)
    .filter((p) => !CONSOLE_RE.test(p.exe || '') && !CONSOLE_RE.test(p.cmdline || ''))
    .map((p) => ({ pid: Number(p.pid), cmdline: String(p.cmdline || '').trim() }))
    .filter((c) => c.cmdline.length > 0);
}

/**
 * Compare the before/after child snapshots.
 *
 * ok === true   -> no old pid survived and the new host has children
 * ok === false  -> an old child survived, or the new host has no children
 * ok === null   -> nothing to judge (the host had no children to begin with)
 */
export function compareSwap(before, after, aliveSet = null) {
  const b = Array.isArray(before) ? before : [];
  const a = Array.isArray(after) ? after : [];
  const afterPids = new Set(a.map((c) => c.pid));
  // "survived" must mean the old process is STILL RUNNING. Checking membership
  // in the new host's child list misses orphans re-parented to init: they are
  // alive but no longer anyone's child.
  const survived = aliveSet
    ? b.filter((c) => aliveSet.has(c.pid))
    : b.filter((c) => afterPids.has(c.pid));
  const out = { before: b.length, after: a.length, survived: survived.length, ok: null };
  if (b.length === 0) out.ok = null;
  else if (survived.length > 0) out.ok = false;
  else out.ok = a.length > 0;
  return out;
}

/** Find the freshly-started host (anything but the old pid). */
export function findNewHost(oldPid, processes) {
  const all = processes || [];
  const old = Number(oldPid);
  return all.find((p) => Number(p.pid) !== old && isDshHostCmdline(p.cmdline) && isNodeLike(p)) || null;
}
