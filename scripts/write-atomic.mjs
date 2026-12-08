// Atomic in-place replace for generated assets: write a temp file on the same
// filesystem, then rename over the target, so a concurrent reader sees either
// the old or the new file complete — never a truncated one. Generators run in
// the repository root across suites that compile against the same
// .v3-generated assets (#1456), so a mid-write partial read breaks an unrelated
// build (#1940 review).
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// The temp file stays out of `.v3-generated`: build-v3 rejects every non-.ts
// entry there, so a sibling temp would fail a concurrent build even while the
// source asset is intact (#1940 review). The parent directory is the same
// filesystem, so the rename remains atomic.
export function atomicTempPath(path) {
  const dir = dirname(path);
  const tmpDir = basename(dir) === '.v3-generated' ? dirname(dir) : dir;
  return join(tmpDir, `.${basename(path)}.${process.pid}.tmp`);
}

export function writeFileAtomic(path, data) {
  const tmp = atomicTempPath(path);
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* the temp file may not have been created */
    }
    throw error;
  }
}
