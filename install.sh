#!/usr/bin/env bash
# One-line installer for dsh-self-reboot.
#
#   curl -fsSL https://raw.githubusercontent.com/pIayer01/dsh-self-reboot/main/install.sh | bash
#
# Installs the plugin into the given dsh profile and verifies it is enabled.
# It does NOT restart the host - that would kill the conversation you run it from.
set -euo pipefail

REPO="${DSH_SELF_REBOOT_REPO:-pIayer01/dsh-self-reboot}"
PKG="dsh-self-reboot"
PROFILE="${DSH_PROFILE:-web}"

say()  { printf '%s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# ---- prerequisites ---------------------------------------------------------
command -v node >/dev/null 2>&1 || die "node not found in PATH (dsh itself needs it)"
command -v npx  >/dev/null 2>&1 || die "npx not found in PATH (ships with npm)"
say "node: $(node --version)  |  platform: $(node -p 'process.platform')  |  profile: $PROFILE"

DSH="npx -y @deepseek-ai/dsh"

# ---- install ---------------------------------------------------------------
say ""
say "installing $PKG from github:$REPO ..."
# `dsh plugin add` forwards to pnpm; it writes dependencies, then dsh's reconcile()
# promotes the package into dsh.profile.bundles because it declares dsh.bundle.patch.
$DSH plugin --profile "$PROFILE" add "github:$REPO"

# ---- verify ----------------------------------------------------------------
say ""
say "verifying ..."
PROFILE_JSON="${DSH_HOME:-$HOME/.dsh}/profiles/$PROFILE/package.json"
[[ -f "$PROFILE_JSON" ]] || die "profile manifest not found at $PROFILE_JSON"

node --input-type=module -e "
  const fs = require('node:fs');
  const j = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
  const inDeps = Boolean(j.dependencies && j.dependencies['$PKG']);
  const bundles = (j.dsh && j.dsh.profile && j.dsh.profile.bundles) || [];
  const inBundles = bundles.includes('$PKG');
  console.log('  dependencies : ' + (inDeps ? 'yes' : 'NO'));
  console.log('  bundles      : ' + (inBundles ? 'yes' : 'NO'));
  if (!inDeps || !inBundles) process.exit(1);
" "$PROFILE_JSON" || die "$PKG installed but not enabled - check $PROFILE_JSON"

# ---- dependency of the dependency -----------------------------------------
if node --input-type=module -e "
  const j = require('node:fs');
  const p = process.argv[1];
  const m = JSON.parse(require('node:fs').readFileSync(p,'utf8'));
  const b = (m.dsh && m.dsh.profile && m.dsh.profile.bundles) || [];
  process.exit(b.includes('@deepseek-ai/dsh-session-auto-resume') ? 0 : 1);
" "$PROFILE_JSON" 2>/dev/null; then
  say ""
  say "  @deepseek-ai/dsh-session-auto-resume: enabled"
else
  say ""
  warn "@deepseek-ai/dsh-session-auto-resume is NOT enabled."
  warn "dsh_reboot will REFUSE to restart until it is, because the host would come back"
  warn "with the conversation dead. Install it with:"
  warn "  $DSH plugin --profile $PROFILE add @deepseek-ai/dsh-session-auto-resume"
fi

# ---- done ------------------------------------------------------------------
say ""
say "installed. NEXT STEP: restart the dsh host once so the plugin loads."
say "  (dsh never hot-reloads a plugin; until the restart, dsh_reboot will not appear)"
say ""
say "After the restart, from a conversation:  dsh_reboot({ dryRun: true })"