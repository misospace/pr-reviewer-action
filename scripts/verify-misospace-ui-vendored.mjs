#!/usr/bin/env node
/**
 * #1977 maintainer workflow: verify the vendored Misospace UI assets against
 * the pinned misospace/ui v0.1.0 release archive.
 *
 * Usage:
 *   node scripts/verify-misospace-ui-vendored.mjs [archive-path]
 *
 * With a path, that local archive is verified; without one, the v0.1.0
 * release tarball is downloaded from GitHub and verified. The check runs the
 * same workflow the dashboard test suite enforces: the pinned archive digest
 * is verified before extraction, the upstream manifest.json is validated per
 * file, and the extracted bytes must equal the vendored constants.
 *
 * The production TS modules are bundled with esbuild — the same pattern as
 * validate-chart-instance-config.mjs — because node's type stripping does
 * not map dashboard.ts's `.js` import specifiers back to `.ts` sources.
 */
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { build } from "esbuild";

const RELEASE_URL = "https://github.com/misospace/ui/releases/download/v0.1.0/misospace-ui-0.1.0.tar.gz";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main() {
  const argument = process.argv[2];
  let source;
  let bytes;
  if (argument !== undefined) {
    source = argument;
    bytes = readFileSync(argument);
  } else {
    source = RELEASE_URL;
    const response = await fetch(RELEASE_URL, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`release archive download failed: HTTP ${response.status}`);
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > 1_000_000) throw new Error(`release archive download too large: ${declared} bytes`);
    bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > 1_000_000) throw new Error(`release archive download too large: ${bytes.byteLength} bytes`);
  }
  const bundle = await build({
    stdin: {
      contents:
        'export { verifyMisospaceUiRelease } from "./src/admin/misospace-ui-integrity.ts";\n' +
        'export { MISOSPACE_UI_TOKENS_CSS, MISOSPACE_UI_PRIMITIVES_CSS, MISOSPACE_UI_THEME_JS } from "./src/admin/dashboard.ts";\n',
      resolveDir: repoRoot,
      sourcefile: "verify-misospace-ui-entry.ts",
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    tsconfig: path.join(repoRoot, "tsconfig.build.json"),
    write: false,
  });
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "misospace-ui-verify-"));
  try {
    const entry = path.join(tempDir, "entry.mjs");
    writeFileSync(entry, bundle.outputFiles[0].contents);
    const { verifyMisospaceUiRelease, MISOSPACE_UI_TOKENS_CSS, MISOSPACE_UI_PRIMITIVES_CSS, MISOSPACE_UI_THEME_JS } =
      await import(pathToFileURL(entry).href);
    const manifest = verifyMisospaceUiRelease(bytes, {
      tokens: MISOSPACE_UI_TOKENS_CSS,
      primitives: MISOSPACE_UI_PRIMITIVES_CSS,
      theme: MISOSPACE_UI_THEME_JS
    });
    const digest = `sha256-${createHash("sha256").update(bytes).digest("hex")}`;
    console.log(`misospace/ui vendored assets verified against ${source}`);
    console.log(`  source: ${manifest.source} ${manifest.version} (${manifest.license})`);
    console.log(`  archive digest: ${digest}`);
    for (const [file, sri] of Object.entries(manifest.files)) {
      console.log(`  ${file}: ${sri}`);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});