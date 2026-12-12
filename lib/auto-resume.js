/**
 * Dependency check: @deepseek-ai/dsh-session-auto-resume.
 *
 * A host restart without this bundle brings the process back but leaves the
 * conversation dead - the user has to re-open the session by hand, and usually
 * has no idea why. So the reboot refuses to run until:
 *   1. the check reports it is missing, and
 *   2. the caller explicitly passes installAutoResume=true (i.e. the user said yes).
 *
 * This module never installs anything on its own.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const AUTO_RESUME_PACKAGE = '@deepseek-ai/dsh-session-auto-resume';

const WIN = process.platform === 'win32';

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function dshHome() {
  return process.env.DSH_HOME || path.join(homeDir(), '.dsh');
}

function profileDir() {
  return path.join(dshHome(), 'profiles', 'web');
}

/** Inspect the profile: is the resume bundle both a dependency and a bundle? */
export function checkAutoResume() {
  const pkgPath = path.join(profileDir(), 'package.json');
  const result = {
    installed: false,
    inDeps: false,
    inBundles: false,
    storageSeen: false,
    profilePath: pkgPath,
    error: '',
  };
  try {
    const j = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    result.inDeps = Boolean(j.dependencies && j.dependencies[AUTO_RESUME_PACKAGE]);
    const bundles = (j.dsh && j.dsh.profile && j.dsh.profile.bundles) || [];
    result.inBundles = bundles.includes(AUTO_RESUME_PACKAGE);
    // Windows keeps the original rule (dependency AND bundle). On POSIX,
    // `dsh.profile.bundles` is the real signal: DSH ships this package as its
    // own dependency, and enabling it from the Plugins page only adds it to
    // bundles (verified on 0.3.0-alpha.1), so requiring both refused to reboot
    // with the bundle loaded.
    result.installed = WIN ? result.inDeps && result.inBundles : result.inBundles;
  } catch (e) {
    result.error = e.message;
  }
  result.storageSeen = fs.existsSync(path.join(dshHome(), 'storages', 'session_auto_resume.json'));
  return result;
}

/** Human/model readable status, including the exact install command. */
export function describeAutoResume(check) {
  if (check.installed) {
    return `auto-resume: installed (${AUTO_RESUME_PACKAGE}${WIN || check.inDeps ? '' : ', bundled with DSH'})`;
  }
  const missing = [];
  if (!check.inBundles) missing.push('dsh.profile.bundles');
  // `dependencies` is optional for the DSH-bundled package, so it is only worth
  // naming when the bundle is absent from both places (an out-of-tree install).
  if (!check.inDeps && (WIN || !check.inBundles)) missing.unshift('dependencies');
  return [
    `auto-resume: MISSING (${AUTO_RESUME_PACKAGE})`,
    `  profile     : ${check.profilePath}`,
    `  missing from: ${missing.join(', ') || 'unknown'}`,
    '  Effect: the host restarts but this conversation is NOT resumed.',
    '  Ask the user for permission, then call again with installAutoResume=true.',
    `  Manual fix : npx -y @deepseek-ai/dsh plugin --profile web add ${AUTO_RESUME_PACKAGE}`,
  ].join('\n');
}

/**
 * Re-enable an already-installed bundle: put it back into dsh.profile.bundles.
 * This is the cheap path - it needs no download and fixes the very common case
 * where the package is still in dependencies but was dropped from bundles.
 */
export function enableAutoResume() {
  const pkgPath = path.join(profileDir(), 'package.json');
  let j;
  try {
    j = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (e) {
    return { ok: false, error: `cannot read ${pkgPath}: ${e.message}` };
  }
  j.dsh = j.dsh || {};
  j.dsh.profile = j.dsh.profile || {};
  j.dsh.profile.bundles = j.dsh.profile.bundles || [];
  if (!Array.isArray(j.dsh.profile.bundles)) j.dsh.profile.bundles = [j.dsh.profile.bundles];
  if (!j.dsh.profile.bundles.includes(AUTO_RESUME_PACKAGE)) {
    j.dsh.profile.bundles.push(AUTO_RESUME_PACKAGE);
  }
  fs.writeFileSync(pkgPath, JSON.stringify(j, null, 2));
  return { ok: true };
}

/**
 * Make the bundle usable, whichever half is missing:
 *   - not in dependencies  -> real install (npm registry)
 *   - in dependencies but not in bundles -> just add it back (no download)
 */
export async function ensureAutoResume(report = () => {}) {
  let check = checkAutoResume();
  if (check.installed) return { ok: true, check, action: 'already-installed' };

  if (check.inDeps && !check.inBundles) {
    report('package is installed but not enabled - adding it back to dsh.profile.bundles (no download)');
    const r = enableAutoResume();
    if (!r.ok) return { ok: false, error: r.error, action: 'enable' };
    check = checkAutoResume();
    if (check.installed) return { ok: true, check, action: 'enabled' };
    return { ok: false, error: 'still not enabled after editing the profile', action: 'enable' };
  }

  report('package is not installed - installing from the npm registry');
  const r = await installAutoResume(report);
  check = checkAutoResume();
  return { ok: r.ok && check.installed, check, action: 'installed', error: r.error };
}

/**
 * Install the bundle into the profile. Only call after the user agreed: this
 * fetches from the npm registry.
 */
export async function installAutoResume(report = () => {}) {
  report(`installing ${AUTO_RESUME_PACKAGE} (this contacts the npm registry) ...`);

  // Prefer the dsh launcher that belongs to this installation; fall back to PATH.
  const candidates = [];
  const dshBin = process.env.DSH_BIN;
  if (dshBin) candidates.push({ file: process.execPath, args: [dshBin] });
  const appData = process.env.APPDATA;
  if (appData) {
    const guessed = path.join(appData, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    if (fs.existsSync(guessed)) candidates.push({ file: process.execPath, args: [guessed] });
  }
  candidates.push({ file: 'dsh', args: [] });
  // Last resort: dsh may not be on PATH at all. npx resolves the package itself
  // (slower on first use - it may download - but it always finds it).
  candidates.push({ file: 'npx', args: ['-y', '@deepseek-ai/dsh'] });

  let lastError = '';
  for (const c of candidates) {
    try {
      await execFileAsync(c.file, [...c.args, 'plugin', '--profile', 'web', 'add', AUTO_RESUME_PACKAGE], {
        timeout: 180000,
      });
      const after = checkAutoResume();
      if (after.installed) {
        report(`installed: ${AUTO_RESUME_PACKAGE}`);
        return { ok: true, check: after };
      }
      lastError = 'command succeeded but the profile still does not list the bundle';
    } catch (e) {
      lastError = (e.stderr || e.message || '').toString().slice(0, 400);
    }
  }
  report(`install failed: ${lastError}`);
  return { ok: false, error: lastError };
}
