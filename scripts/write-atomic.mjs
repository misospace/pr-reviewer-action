// Atomic in-place replace for generated assets: write a sibling temp file in
// the same directory, then rename over the target, so a concurrent reader sees
// either the old or the new file complete — never a truncated one. Generators
// run in the repository root across suites that compile against the same
// .v3-generated assets (#1456), so a mid-write partial read breaks an unrelated
// build (#1940 review).
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';

export function writeFileAtomic(path, data) {
  const tmp = `${path}.${process.pid}.tmp`;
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
