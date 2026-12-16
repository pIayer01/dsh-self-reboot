/**
 * "What else is running right now?"
 *
 * A restart kills the whole host process tree. That does not only interrupt the
 * session that asked for it - it also kills background jobs, subagents, and
 * scheduled work owned by *other* sessions, and the user gets no warning.
 *
 * dsh already has a standard way to ask this: the `workspace/session-activity`
 * waterfall. Each provider appends its own family:
 *   dsh-agent     -> { kind: 'turn' }        (a session is inside a turn)
 *   dsh-jobs      -> running / stopping jobs
 *   dsh-subagent  -> running subagent descendants
 *   dsh-schedule  -> scheduled work
 *
 * We only read it. Whether to refuse is a policy decision the caller makes.
 */

/**
 * @param ctx - the plugin context (needs `waterfall`)
 * @param sessionId - the session to inspect
 * @returns {Promise<Array<object>|null>} the activity items, or null if the
 *          query itself is unavailable (older host, missing service).
 */
export async function querySessionActivity(ctx, sessionId) {
  if (!ctx || typeof ctx.waterfall !== 'function' || !sessionId) return null;
  try {
    const items = await ctx.waterfall(
      'workspace/session-activity',
      { sessionId },
      () => Promise.resolve([]),
    );
    return Array.isArray(items) ? items : null;
  } catch {
    return null;
  }
}

/** The `{ kind: 'turn' }` item is the caller's own turn - not "other work". */
export function otherActivity(items) {
  if (!Array.isArray(items)) return [];
  return items.filter((it) => !it || it.kind !== 'turn');
}

/** Human/model readable summary of what else is running. */
export function describeActivity(items, sessionId) {
  if (items === null) return 'other work : (activity query unavailable)';
  const others = otherActivity(items);
  if (others.length === 0) return 'other work : none';
  const kinds = others.map((it) => (it && it.kind) || 'unknown');
  const counts = {};
  for (const k of kinds) counts[k] = (counts[k] || 0) + 1;
  const summary = Object.entries(counts).map(([k, n]) => `${k}${n > 1 ? ' x' + n : ''}`).join(', ');
  return `other work : ${others.length} active (${summary}) - a restart will interrupt them${sessionId ? '' : ''}`;
}
