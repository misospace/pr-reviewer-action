// #1912: generate THIRD-PARTY-NOTICES from the bundle's own dependency tree.
// Usage:
//   node scripts/generate-third-party-notices.mjs           # write the committed copies
//   node scripts/generate-third-party-notices.mjs --check    # fail if a copy is stale
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  BUNDLE_BUILD_OPTIONS,
  BUNDLE_PREREQUISITES,
  generateNoticesText,
} from './third-party-notices.mjs';

// Every artifact family that ships the runtime bundle carries the same notices
// text: the action bundle (repo root) and the Helm chart (its own copy, so
// `helm package` includes it without a source checkout).
const OUTPUT_PATHS = ['THIRD-PARTY-NOTICES', 'deploy/charts/pr-reviewer/THIRD-PARTY-NOTICES'];

// The bundle graph imports generated assets that only the generators write, so
// the documented refresh command works on a fresh checkout. A generator runs
// when ANY asset it owns is missing — a partial asset set (e.g. only the
// contract written) would otherwise fail at resolve time. Clearing the shared
// directory is never an option: it would delete assets concurrent suites
// compile against (#1456). A generator that runs here may race the node suite's
// own invocation of the same script, so each writes its assets atomically
// (scripts/write-atomic.mjs) and the build below never reads a partial file
// (#1940 review).
for (const { script, assets } of BUNDLE_PREREQUISITES) {
  if (assets.some((asset) => !existsSync(asset))) execFileSync(process.execPath, [script]);
}

const result = await build({ ...BUNDLE_BUILD_OPTIONS, metafile: true });
const text = generateNoticesText(result.metafile);

const check = process.argv.slice(2).includes('--check');

if (!check) {
  for (const path of OUTPUT_PATHS) writeFileSync(path, text);
  process.stdout.write(`wrote ${OUTPUT_PATHS.length} third-party notices file(s)\n`);
} else {
  const stale = [];
  for (const path of OUTPUT_PATHS) {
    if (!existsSync(path)) {
      stale.push(`${path} is missing`);
      continue;
    }
    if (readFileSync(path, 'utf8') !== text) stale.push(`${path} is stale`);
  }
  if (stale.length) {
    process.stderr.write(`${stale.join('\n')}\nRun: node scripts/generate-third-party-notices.mjs\n`);
    process.exit(1);
  }
  process.stdout.write('third-party notices are up to date\n');
}
