#!/usr/bin/env node
/**
 * verify-repo-boundary.mjs
 *
 * Fail the build if something that must never be committed is in the tree:
 * machine-specific absolute paths, credentials, or runtime artefacts.
 *
 * A line carrying the marker `boundary-ignore` is skipped - use it only for
 * test fixtures that look like paths but are not real.
 *
 * Run: node tools/verify-repo-boundary.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(process.argv[2] || '.');
const SKIP_DIRS = new Set(['.git', 'node_modules', 'test-tmp']);
const SKIP_EXT = new Set(['.png', '.jpg', '.gif', '.webp', '.zip', '.gz', '.tgz']);

const RULES = [
  { name: 'Windows user path',   re: /[A-Za-z]:\\Users\\[^\\\s]+/ },
  { name: 'POSIX home path',     re: /\/home\/[A-Za-z0-9_-]+\// },
  { name: 'macOS user path',     re: /\/Users\/[A-Za-z0-9_-]+\// },
  { name: 'Temp directory path', re: /AppData\\Local\\Temp/ },
  { name: 'GitHub token',        re: /gh[pous]_[A-Za-z0-9]{20,}/ },
  { name: 'generic secret',      re: /(?:api[_-]?key|password|secret)\s*[:=]\s*['"][A-Za-z0-9_\-]{16,}['"]/i },
];

const hits = [];

function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name));
      continue;
    }
    const abs = path.join(dir, e.name);
    if (SKIP_EXT.has(path.extname(e.name).toLowerCase())) continue;
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    const rel = path.relative(ROOT, abs);
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      // An explicit `boundary-ignore` marker on the line exempts fixture data.
      if (lines[i].includes('boundary-ignore')) continue;
      for (const r of RULES) {
        if (r.re.test(lines[i])) hits.push({ rel, line: i + 1, rule: r.name, text: lines[i].trim().slice(0, 120) });
      }
    }
  }
}
walk(ROOT);

if (hits.length === 0) {
  console.log('repo boundary: OK (no absolute paths / credentials found)');
  process.exit(0);
}
console.log('repo boundary: FAILED - ' + hits.length + ' finding(s)');
for (const h of hits) console.log(`  ${h.rel}:${h.line}  [${h.rule}]  ${h.text}`);
process.exit(1);
