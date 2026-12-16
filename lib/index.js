/**
 * dsh-self-reboot - restart the DeepSeek Harness host from inside a conversation.
 *
 * Cross-platform: the platform-specific work (listing processes, stopping one,
 * keeping the replacement alive) lives in reboot-core.js. Nothing here depends
 * on PowerShell or on an absolute path.
 *
 * Why this tool BLOCKS: @deepseek-ai/dsh-session-auto-resume only continues a
 * session whose last turn was INTERRUPTED. reboot() sleeps delaySeconds before
 * stopping the host, so the host dies while this tool call is still in flight -
 * exactly the state the resume bundle looks for. Do not "fix" this by returning
 * early.
 */
import { reboot } from './reboot-core.js';
import { querySessionActivity, describeActivity, otherActivity } from './activity.js';

export const name = 'dsh-self-reboot';
/** Hard dependency: the tool registry. */
export const inject = ['tools'];

const RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string' },
    isError: { type: 'boolean' },
  },
};

const textRender = (_args, value) => [
  { type: 'text', text: (value && typeof value.text === 'string' ? value.text : '') || '' },
];

export function apply(ctx, config = {}) {
  const defaultDelay = Number(config.delaySeconds ?? 5);
  const isWindows = process.platform === 'win32';

  ctx.tools.register({
    name: 'dsh_reboot',
    description: [
      // PREREQUISITE first: a fresh agent must know this before calling anything.
      'PREREQUISITE: @deepseek-ai/dsh-session-auto-resume must be installed AND enabled',
      '(listed in dsh.profile.bundles) in the web profile. Without it the host restarts but',
      'this conversation is NOT resumed. This tool checks and REFUSES to reboot when missing.',
      'If you get MISSING: tell the user it is required, ask whether to install it, and only',
      'after they agree call again with installAutoResume=true (one click: it enables the',
      'bundle, writes the resume marker, then restarts). Never bypass this check.',
      '',
      'WHEN TO CALL: only after you have CONFIRMED a restart is actually required - you changed',
      'an MCP server implementation, a dsh plugin/profile, or dsh itself, and the change cannot',
      'take effect without a fresh host (dsh never hot-reloads an MCP server and does not respawn',
      'a killed one).',
      '',
      'WHEN NOT TO CALL:',
      '  - speculative restarts ("maybe a restart will help")',
      '  - a command failed once and you have not found out why',
      '  - to clear a transient error, a stuck tool, or a slow response',
      '  - the user did not ask, and you cannot explain why a restart is needed',
      'If unsure: run dryRun=true, report what you found, and ask the user before restarting.',
      '',
      'Restart the dsh host from inside this conversation.',
      '',
      'What happens: prints the plan, waits delaySeconds, kills the host AND its process tree',
      '(so MCP/tool children are replaced too), waits for the port, then relaunches with the',
      // Windows text is kept byte-identical to the original so its behavior is untouched.
      ...(isWindows
        ? [
            'same exe/args and the same shell that launched it. On Windows the new host keeps a',
            'visible console (Ctrl+C works); hideWindow=true logs to ~/.dsh/logs instead.',
          ]
        : [
            'same exe/args and the same shell that launched it.',
            'On Linux a new terminal window opens with the same terminal and shell the host was',
            'started from (konsole/gnome-terminal/... + zsh/pwsh/...), so Ctrl+C and the login',
            'token stay reachable; with no display it detaches and logs to',
            '~/.dsh/logs/dsh-web-<time>.log. hideWindow=true always detaches with that log.',
          ]),
      '',
      'THIS CALL IS INTERRUPTED ON PURPOSE: the host dies while the tool runs, the turn is',
      'recorded as interrupted, and session-auto-resume continues this conversation. Do not',
      'retry after the interruption - the restart already happened.',
      '',
      'dryRun=true only prints the plan and changes nothing.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        delaySeconds: {
          type: 'number',
          description: `Seconds to wait before stopping the host (default ${defaultDelay}). Leave a few seconds so the user can read your message.`,
        },
        workingDirectory: {
          type: 'string',
          description: 'Working directory for the new host. Pass the workspace root explicitly; the current cwd may have been changed by an earlier cd.',
        },
        shell: {
          type: 'string',
          description: 'Force the shell used to relaunch (pwsh, powershell, cmd on Windows; bash, zsh, sh on POSIX). Default: the shell that launched the host, remembered across restarts.',
        },
        hideWindow: {
          type: 'boolean',
          description: isWindows
            ? 'Redirect host output (including the login token) to ~/.dsh/logs/dsh-web-<time>.log instead of a visible console. Default false.'
            : 'Do NOT open a window: detach and write host output (including the login token) to ~/.dsh/logs/dsh-web-<time>.log. Default false, because a hidden host can only be stopped by killing its PID - a window gives Ctrl+C and a close button.',
        },
        dryRun: {
          type: 'boolean',
          description: 'Only print the restart plan; do not stop or start anything.',
        },
        force: {
          type: 'boolean',
          description: 'Override the safety gates: the circuit breaker (too many reboots in a short window) and the other-work gate (jobs/subagents/other sessions are running). ONLY set this when you are certain - the gates exist because a restart kills all of that work.',
        },
        installAutoResume: {
          type: 'boolean',
          description: 'Install @deepseek-ai/dsh-session-auto-resume into the web profile when it is missing. ONLY set this after the user explicitly agreed - it downloads from the npm registry. Without this bundle a restart does not resume the conversation, so the reboot refuses to run until it is present.',
        },
      },
      additionalProperties: false,
    },
    output: { schema: RESULT_SCHEMA, render: textRender },
    // Stopping and relaunching the host is never safe to run concurrently.
    isConcurrencySafe: () => false,
    async execute(args = {}, exec) {
      // "What else is running?" - read the standard workspace/session-activity
      // waterfall so the plan can warn about jobs/subagents that a restart
      // would kill. Read-only: the decision stays with the caller.
      const sessionId = exec && exec.agent && exec.agent.session ? exec.agent.session.id : null;
      const activityItems = await querySessionActivity(ctx, sessionId);
      const activityText = describeActivity(activityItems, sessionId);
      const others = otherActivity(activityItems);
      const otherWork = { count: others.length, kinds: [...new Set(others.map((o) => (o && o.kind) || 'unknown'))] };
      const result = await reboot({
        activityText,
        otherWork,
        delaySeconds: Number(args.delaySeconds ?? defaultDelay),
        workingDirectory: typeof args.workingDirectory === 'string' ? args.workingDirectory.trim() : '',
        shell: typeof args.shell === 'string' ? args.shell.trim() : '',
        showWindow: !args.hideWindow,
        dryRun: Boolean(args.dryRun),
        installAutoResume: Boolean(args.installAutoResume),
        force: Boolean(args.force),
      });
      return { text: result.text, isError: !result.ok };
    },
  });

  ctx.logger?.info?.(`dsh-self-reboot: registered dsh_reboot (platform=${process.platform}, delay=${defaultDelay}s)`);
}
