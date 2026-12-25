/**
 * #1977 archive-verification workflow: the pinned release archive digest
 * (`MISOSPACE_UI_MANIFEST.archiveDigest`) is checked before extraction, the
 * upstream `manifest.json` is validated per file, and the extracted bytes
 * must equal the vendored constants; re-vendoring updates the version,
 * digests, and constants together.
 */
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

/** #1977: independent integrity manifest for the three vendored Misospace UI
 * assets (constants in dashboard.ts). The file digests are the published misospace/ui v0.1.0
 * digests (SRI `sha256-<base64>`), recorded as literals rather than
 * recomputed from the constants, so editing a vendored file moves its
 * computed hash away from this manifest and fails the pin. `archiveDigest`
 * is the validated v0.1.0 release tarball digest; re-vendoring updates the
 * version, digests, and constants together. */
const MISOSPACE_UI_VENDORED_DIGESTS: Readonly<Record<string, string>> = Object.freeze({
  "design/tokens.css": "sha256-2kAdxA1CnRGYQ7W/daFmR8xXkxnR7+K6F+NgXdMDIlw=",
  "design/primitives.css": "sha256-wcjbbQIB5y6d0MnUlcUomAt6lpcKE4wmRY0Mnca6Bg0=",
  "design/theme.js": "sha256-Bn61KJ2HO20FwijODSUj5U52v6pKY2zrAg8dub+2YVE="
});
export const MISOSPACE_UI_MANIFEST = Object.freeze({
  source: "misospace/ui",
  version: "v0.1.0",
  license: "AGPL-3.0-only",
  archiveDigest: "sha256-60750a10f8c28a197ac0a038c412ddee7c5aeafb0379a8cce577baa092c75347",
  files: MISOSPACE_UI_VENDORED_DIGESTS
});
/** #1977: verify the vendored Misospace UI assets against the integrity
 * manifest. Returns the manifest when every file digest matches; otherwise
 * throws listing each mismatch. The caller supplies the bytes, so the test
 * suite runs this against the real vendored set and against tampered input:
 * a drifted or wrong-digest asset fails the build instead of shipping. */
export function verifyVendoredMisospaceUi(assets: {
  readonly tokens: string;
  readonly primitives: string;
  readonly theme: string;
}): typeof MISOSPACE_UI_MANIFEST {
  const computed: Record<string, string> = {
    "design/tokens.css": `sha256-${createHash("sha256").update(assets.tokens, "utf8").digest("base64")}`,
    "design/primitives.css": `sha256-${createHash("sha256").update(assets.primitives, "utf8").digest("base64")}`,
    "design/theme.js": `sha256-${createHash("sha256").update(assets.theme, "utf8").digest("base64")}`
  };
  const mismatches: string[] = [];
  for (const [file, expected] of Object.entries(MISOSPACE_UI_MANIFEST.files)) {
    if (computed[file] !== expected) mismatches.push(`${file}: manifest expects ${expected}, assets compute ${computed[file]}`);
  }
  if (mismatches.length > 0) throw new Error(`vendored Misospace UI assets failed integrity verification: ${mismatches.join("; ")}`);
  return MISOSPACE_UI_MANIFEST;
}

/** #1977: the pinned archive digest gate — runs before any extraction. */
export function verifyMisospaceUiArchiveDigest(archive: Uint8Array): void {
  const actual = createHash("sha256").update(archive).digest("hex");
  const pinned = MISOSPACE_UI_MANIFEST.archiveDigest.replace(/^sha256[-:]/, "").toLowerCase();
  if (actual !== pinned) {
    throw new Error(`misospace/ui archive digest mismatch: pinned ${pinned}, archive computes ${actual}`);
  }
}

/** #1977: minimal ustar reader — gunzip, then walk 512-byte headers,
 * keeping only regular files. Throws on truncated or malformed input. */
export function extractMisospaceUiArchive(archive: Uint8Array): ReadonlyMap<string, Uint8Array> {
  const tar = gunzipSync(Buffer.from(archive));
  const files = new Map<string, Uint8Array>();
  let offset = 0;
  while (offset < tar.length) {
    if (offset + 512 > tar.length) throw new Error("misospace/ui archive is truncated: incomplete header");
    const header = tar.subarray(offset, offset + 512);
    let zeroed = true;
    for (const byte of header) {
      if (byte !== 0) { zeroed = false; break; }
    }
    if (zeroed) break;
    let nameLength = 100;
    for (let i = 0; i < 100; i++) {
      if (header[i] === 0) { nameLength = i; break; }
    }
    const name = header.subarray(0, nameLength).toString("utf8");
    if (name.length === 0) throw new Error("misospace/ui archive is malformed: empty entry name");
    const sizeField = header.subarray(124, 136).toString("ascii").replace(/[\0 ].*$/, "");
    if (!/^[0-7]+$/.test(sizeField)) throw new Error(`misospace/ui archive is malformed: bad size field for ${name}`);
    const size = parseInt(sizeField, 8);
    const typeflag = header[156] === 0 ? "0" : String.fromCharCode(header[156] as number);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error(`misospace/ui archive is truncated: ${name}`);
    if (typeflag === "0") {
      if (files.has(name)) throw new Error(`misospace/ui archive is malformed: duplicate entry ${name}`);
      files.set(name, tar.subarray(dataStart, dataEnd));
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** #1977: validate the upstream per-file manifest (sha256, SRI, size)
 * against the extracted bytes; throws listing every mismatch. The pinned
 * archive digest establishes integrity before parsing, so the manifest must
 * also name every extracted file (other than manifest.json itself). */
export function verifyMisospaceUiUpstreamManifest(manifestJson: string, files: ReadonlyMap<string, Uint8Array>): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestJson);
  } catch {
    throw new Error("misospace/ui upstream manifest is malformed: invalid JSON");
  }
  const filesField = parsed !== null && typeof parsed === "object" ? (parsed as { files?: unknown }).files : undefined;
  if (filesField === null || typeof filesField !== "object") {
    throw new Error("misospace/ui upstream manifest is malformed: missing files map");
  }
  const mismatches: string[] = [];
  for (const [path, entry] of Object.entries(filesField as Record<string, unknown>)) {
    if (entry === null || typeof entry !== "object") {
      mismatches.push(`${path}: malformed manifest entry`);
      continue;
    }
    const { sha256: expectedSha256, sri: expectedSri, size: expectedSize } = entry as { sha256?: string; sri?: string; size?: number };
    const bytes = files.get(path);
    if (bytes === undefined) {
      mismatches.push(`${path}: named by the manifest but missing from the archive`);
      continue;
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const sri = `sha256-${createHash("sha256").update(bytes).digest("base64")}`;
    if (expectedSha256 !== sha256) mismatches.push(`${path}: manifest sha256 ${expectedSha256}, archive computes ${sha256}`);
    if (expectedSri !== sri) mismatches.push(`${path}: manifest sri ${expectedSri}, archive computes ${sri}`);
    if (expectedSize !== bytes.byteLength) mismatches.push(`${path}: manifest size ${expectedSize}, archive has ${bytes.byteLength}`);
  }
  const named = new Set(Object.keys(filesField));
  for (const path of files.keys()) {
    if (path !== "manifest.json" && !named.has(path)) mismatches.push(`${path}: present in the archive but not named by the manifest`);
  }
  if (mismatches.length > 0) throw new Error(`misospace/ui upstream manifest verification failed: ${mismatches.join("; ")}`);
}

/** #1977: the full release workflow — pinned archive digest before
 * extraction, upstream manifest validation, and vendored-byte equality. */
export function verifyMisospaceUiRelease(
  archive: Uint8Array,
  vendored: { readonly tokens: string; readonly primitives: string; readonly theme: string }
): typeof MISOSPACE_UI_MANIFEST {
  verifyMisospaceUiArchiveDigest(archive);
  const files = extractMisospaceUiArchive(archive);
  const manifestBytes = files.get("manifest.json");
  if (manifestBytes === undefined) throw new Error("misospace/ui archive is missing manifest.json");
  verifyMisospaceUiUpstreamManifest(Buffer.from(manifestBytes).toString("utf8"), files);
  const expected: ReadonlyArray<readonly [string, string]> = [
    ["design/tokens.css", vendored.tokens],
    ["design/primitives.css", vendored.primitives],
    ["design/theme.js", vendored.theme]
  ];
  for (const [path, text] of expected) {
    const bytes = files.get(path);
    if (bytes === undefined || Buffer.from(bytes).toString("utf8") !== text) {
      throw new Error(`misospace/ui archive drift: extracted ${path} does not match the vendored constant`);
    }
  }
  return MISOSPACE_UI_MANIFEST;
}