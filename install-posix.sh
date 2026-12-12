#!/usr/bin/env bash
# dsh-self-reboot - POSIX install + self-check.
#
#   bash install-posix.sh              install and run a read-only self-check
#   bash install-posix.sh --uninstall  remove the plugin from the profile
#
# Nothing here restarts dsh. The self-check only reads state.
set -euo pipefail

DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
PROFILE_DIR="$DSH_HOME_DIR/profiles/web"
PLUGIN_DIR="$PROFILE_DIR/node_modules/dsh-self-reboot"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

say() { printf '%s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "node not found in PATH (dsh itself needs it)"
say "node: $(node --version)  |  platform: $(node -p 'process.platform')"

if [[ "${1:-}" == "--uninstall" ]]; then
  rm -rf "$PLUGIN_DIR"
  node -e '
    const fs=require("fs"), p=process.argv[1];
    const j=JSON.parse(fs.readFileSync(p,"utf8"));
    delete j.dependencies["dsh-self-reboot"];
    j.dsh.profile.bundles=j.dsh.profile.bundles.filter(b=>b!=="dsh-self-reboot");
    fs.writeFileSync(p, JSON.stringify(j,null,2)+"\n");
  ' "$PROFILE_DIR/package.json"
  say "uninstalled (restart dsh to unload the plugin)"
  exit 0
fi

[[ -f "$PROFILE_DIR/package.json" ]] || die "no web profile at $PROFILE_DIR - is dsh installed?"

# ---------------------------------------------------------------- 1. copy
mkdir -p "$PLUGIN_DIR"
cp -f "$REPO_DIR/package.json" "$REPO_DIR/cordis.patch.yml" "$REPO_DIR/README.md" "$PLUGIN_DIR/"
rm -rf "$PLUGIN_DIR/lib" "$PLUGIN_DIR/scripts"
cp -rf "$REPO_DIR/lib" "$PLUGIN_DIR/lib"
mkdir -p "$PLUGIN_DIR/scripts"
echo "copied plugin -> $PLUGIN_DIR"

# ---------------------------------------------------------------- 2. register
node -e '
  const fs=require("fs"), p=process.argv[1];
  const j=JSON.parse(fs.readFileSync(p,"utf8"));
  j.dependencies = j.dependencies || {};
  j.dependencies["dsh-self-reboot"] = "0.1.0";
  j.dsh = j.dsh || {}; j.dsh.profile = j.dsh.profile || {}; j.dsh.profile.bundles = j.dsh.profile.bundles || [];
  if (!j.dsh.profile.bundles.includes("dsh-self-reboot")) j.dsh.profile.bundles.push("dsh-self-reboot");
  fs.writeFileSync(p, JSON.stringify(j,null,2)+"\n");
  console.log("registered in " + p);
' "$PROFILE_DIR/package.json"

# ---------------------------------------------------------------- 3. loads?
node --input-type=module -e "
  const m = await import('file://$PLUGIN_DIR/lib/index.js');
  console.log('plugin exports:', Object.keys(m).join(', '), '| name:', m.name, '| inject:', JSON.stringify(m.inject));
" || die "plugin module failed to load"

# ---------------------------------------------------------------- 4. dependency
node --input-type=module -e "
  const { checkAutoResume, describeAutoResume } = await import('file://$PLUGIN_DIR/lib/auto-resume.js');
  const c = checkAutoResume();
  console.log('');
  console.log('--- required dependency ---');
  console.log(describeAutoResume(c));
  if (!c.installed) {
    console.log('');
    console.log('NOTE: dsh_reboot will REFUSE to restart until this bundle is present,');
    console.log('      because the host would come back with the conversation dead.');
    console.log('      With the tool: call dsh_reboot({ installAutoResume: true }) after the user agrees.');
    console.log('      By hand:       npx -y @deepseek-ai/dsh plugin --profile web add @deepseek-ai/dsh-session-auto-resume');
  }
"

# ---------------------------------------------------------------- 5. dry run
say ""
say "--- dry run (read-only, restarts nothing) ---"
node --input-type=module -e "
  const { reboot } = await import('file://$PLUGIN_DIR/lib/reboot-core.js');
  const r = await reboot({ dryRun: true, workingDirectory: process.cwd() });
  console.log(r.text);
  console.log('ok =', r.ok);
" || die "dry run failed - paste the output above"

say ""
say "Next steps:"
say "  1. restart dsh so the plugin loads and dsh_reboot appears as a tool"
say "  2. then: dsh_reboot({ dryRun: true }) to confirm, then a real call to test"
say "  3. real restart on POSIX (blocking, so the turn is interrupted and resumed):"
say "     node --input-type=module -e \"const m=await import('file://$PLUGIN_DIR/lib/reboot-core.js');console.log((await m.reboot({delaySeconds:5,workingDirectory:process.cwd()})).text)\""
say ""
say "Logs: \${TMPDIR:-/tmp}/dsh-reboot-*.log   |   $DSH_HOME_DIR/logs/dsh-web-*.log"