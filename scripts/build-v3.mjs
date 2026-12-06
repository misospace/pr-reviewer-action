import { existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { build } from 'esbuild';
import {
  BUNDLE_BUILD_OPTIONS,
  generateNoticesText,
  noticesAsJsComment,
} from './third-party-notices.mjs';

// #1456: the generated-asset directory is cleared by the build entry point
// (scripts/clean-generated-assets.mjs) before the generators run. A compiled
// shadow next to a source asset wins esbuild's module resolution, so the
// bundle would carry stale bytes; refuse to build when one survived.
if (existsSync('.v3-generated')) {
  for (const entry of readdirSync('.v3-generated')) {
    if (!entry.endsWith('.ts')) {
      throw new Error(`.v3-generated/${entry} is not a source asset; a compiled shadow would shadow it during bundling`);
    }
  }
}

const output = await build({
  ...BUNDLE_BUILD_OPTIONS,
  metafile: true,
});

// #1912: esbuild strips license text the dependencies did not write into their
// own source, so append the generated third-party notices to the bundle. The
// standalone THIRD-PARTY-NOTICES file (kept fresh by its generator) carries the
// same text; this keeps the action bundle and images self-documenting.
const notices = generateNoticesText(output.metafile);

mkdirSync('dist', { recursive: true });
const bundle = output.outputFiles[0].contents;
const noticeFooter = Buffer.from(noticesAsJsComment(notices), 'utf8');
writeFileSync('dist/index.js', Buffer.concat([Buffer.from(bundle), noticeFooter]));

