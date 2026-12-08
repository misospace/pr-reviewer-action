import { existsSync, readdirSync } from 'node:fs';

// #1456: a compiled shadow next to a source asset wins esbuild's module
// resolution, so the bundle would carry stale bytes; refuse to build when one
// survived the build entry point's clear step.
export function assertNoCompiledShadows(dir = '.v3-generated') {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith('.ts')) {
      throw new Error(`${dir}/${entry} is not a source asset; a compiled shadow would shadow it during bundling`);
    }
  }
}
