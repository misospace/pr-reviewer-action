// #1912: generate THIRD-PARTY-NOTICES from the bundle's own dependency tree.
// Usage:
//   node scripts/generate-third-party-notices.mjs           # write the committed copies
//   node scripts/generate-third-party-notices.mjs --check    # fail if a copy is stale
import { build } from 'esbuild';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  BUNDLE_BUILD_OPTIONS,
  generateNoticesText,
} from './third-party-notices.mjs';

// Every artifact family that ships the runtime bundle carries the same notices
// text: the action bundle (repo root) and the Helm chart (its own copy, so
// `helm package` includes it without a source checkout).
const OUTPUT_PATHS = ['THIRD-PARTY-NOTICES', 'deploy/charts/pr-reviewer/THIRD-PARTY-NOTICES'];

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
