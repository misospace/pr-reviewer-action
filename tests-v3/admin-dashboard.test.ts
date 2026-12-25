/**
 * Pins route/auth/CSP integrity, escaping/XSS fences, exact admin-API
 * compatibility, hostile EXECUTION boundaries, and operator UI states.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import vm from "node:vm";
import { createAdminHost } from "../src/admin/server.js";
import { ADMIN_ROUTE_TABLE } from "../src/admin/routes.js";
import { DASHBOARD_HTML, DASHBOARD_JS, MISOSPACE_UI_TOKENS_CSS, MISOSPACE_UI_PRIMITIVES_CSS, MISOSPACE_UI_THEME_JS, MISOSPACE_UI_MANIFEST, STYLE_HASH, THEME_JS_HASH, serveDashboard, verifyVendoredMisospaceUi } from "../src/admin/dashboard.js";
import { verifyMisospaceUiArchiveDigest, extractMisospaceUiArchive, verifyMisospaceUiUpstreamManifest, verifyMisospaceUiRelease } from "../src/admin/misospace-ui-integrity.js";
import type { ControllerAdminDeps } from "../src/admin/types.js";

/**
 * Pins route/auth/CSP integrity, escaping/XSS fences, exact admin-API
 * compatibility, hostile EXECUTION boundaries, and operator UI states.
 */
const CSP = "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'sha256-Hvb17l2MdSoB3hdL1AJf85N24DZCm5J4CEBvi+DYMzk='; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const deps = {
  readiness: async () => ({ components: [{ name: "store", ok: true }] }),
  listRuns: async () => ({ runs: [] }),
  getRun: async () => null,
  adoptionStatus: async () => ({ repositories: [] }),
  queueStatus: async () => ({ depthByState: { queued: 0, starting: 0, running: 0, publishing: 0, completed: 0, failed: 0, cancelled: 0, superseded: 0 }, oldestAgeMs: 0, activeWorkersByExecutor: {} }),
  diagnostics: async () => ({ ready: true }),
  forceRereview: async () => ({ jobId: "job-1" }),
  cancelRun: async () => ({ cancelled: true as const }),
  audit: () => void 0,
  sourceOfferUrl: () => ""
};
async function listening(dashboard: boolean, token?: string, overrides?: Partial<ControllerAdminDeps>) {
  const host = createAdminHost({ deps: { ...deps, ...overrides }, ...token === void 0 ? {} : { token }, ...dashboard ? { dashboard: {} } : {} });
  const server = createHttpServer(host.handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${address.port}` };
}
test("dashboard is optional and off by default", async (t) => {
  const f = await listening(false);
  t.after(() => f.server.close());
  for (const path of ["/", "/dashboard", "/dashboard/app.js", "/dashboard/theme.js"]) {
    const r = await fetch(f.base + path);
    assert.equal(r.status, 404, path);
    assert.match(await r.text(), /not found/);
  }
});
test("service without the dashboard keeps every route unchanged", async (t) => {
  const off = await listening(false);
  t.after(() => off.server.close());
  const on = await listening(true);
  t.after(() => on.server.close());
  const offAuth = await listening(false, "admin-secret");
  t.after(() => offAuth.server.close());
  const onAuth = await listening(true, "admin-secret");
  t.after(() => onAuth.server.close());
  assert.equal((await fetch(off.base + "/healthz")).status, 200);
  assert.equal((await fetch(on.base + "/healthz")).status, 200);
  assert.equal((await fetch(off.base + "/admin/status")).status, 503);
  assert.equal((await fetch(on.base + "/admin/status")).status, 503);
  assert.equal((await fetch(offAuth.base + "/admin/status")).status, 401);
  assert.equal((await fetch(onAuth.base + "/admin/status")).status, 401);
  assert.equal((await fetch(onAuth.base + "/admin/status", { headers: { authorization: "Bearer admin-secret" } })).status, 200);
});
test("enabled dashboard serves shell and script with fixed security headers", async (t) => {
  const f = await listening(true);
  t.after(() => f.server.close());
  for (const [path, type, body] of [["/dashboard", "text/html; charset=utf-8", DASHBOARD_HTML], ["/dashboard/app.js", "text/javascript; charset=utf-8", DASHBOARD_JS], ["/dashboard/theme.js", "text/javascript; charset=utf-8", MISOSPACE_UI_THEME_JS]]) {
    const r = await fetch(f.base + path);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), type);
    assert.equal(r.headers.get("content-security-policy"), CSP);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(await r.text(), body);
  }
});
test("#1768: the bare root serves the shell natively — 200, no redirect", async (t) => {
  // Pure pin: exact `/` and `/dashboard` answer identically, nothing else.
  assert.deepEqual(serveDashboard("/"), serveDashboard("/dashboard"));
  const f = await listening(true);
  t.after(() => f.server.close());
  const root = await fetch(f.base + "/");
  assert.equal(root.status, 200);
  assert.equal(root.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(root.headers.get("content-security-policy"), CSP);
  assert.equal(root.headers.get("cache-control"), "no-store");
  assert.equal(root.headers.get("location"), null, "the native root must never redirect to /dashboard");
  const rootBody = await root.text();
  assert.equal(rootBody, DASHBOARD_HTML);
  // The compatibility spelling keeps working and stays byte-identical.
  const compat = await fetch(f.base + "/dashboard");
  assert.equal(compat.status, 200);
  assert.equal(await compat.text(), rootBody);
});
test("the native root swallows nothing: health, metrics, admin, and unknown paths keep their treatment", async (t) => {
  const f = await listening(true, "admin-secret");
  t.after(() => f.server.close());
  assert.equal((await fetch(f.base + "/healthz")).status, 200);
  assert.equal((await fetch(f.base + "/readyz")).status, 200);
  assert.equal((await fetch(f.base + "/metrics")).status, 200);
  assert.equal((await fetch(f.base + "/admin/status", { headers: { authorization: "Bearer admin-secret" } })).status, 200);
  for (const path of ["/index.html", "/app.js", "/dashboardx", "//"]) {
    const r = await fetch(f.base + path);
    assert.equal(r.status, 404, path);
    assert.doesNotMatch(await r.text(), /<!doctype html|app\.js/i);
  }
});
function servedStyleBlock() {
  const from = DASHBOARD_HTML.indexOf("<style>") + 7;
  assert.ok(from > 6);
  const close = DASHBOARD_HTML.indexOf("</style>", from);
  assert.ok(close > from);
  return DASHBOARD_HTML.slice(from, close);
}
test("style-src pins exact served CSS and denies every other inline style", () => {
  const digest = createHash("sha256").update(servedStyleBlock(), "utf8").digest("base64");
  assert.equal(CSP, `default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'sha256-${digest}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
  assert.doesNotMatch(CSP, /unsafe-inline/);
  assert.equal(CSP.match(/style-src/g)?.length, 1);
  assert.match(CSP, /style-src 'sha256-[A-Za-z0-9+/=]+'; frame-ancestors 'none'/);
  const authorised = [...CSP.matchAll(/'sha256-([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(authorised, [digest]);
  const hostileStyle = "body { display: none; }";
  const hostileDigest = createHash("sha256").update(hostileStyle, "utf8").digest("base64");
  assert.ok(!authorised.includes(hostileDigest), "served CSP must not authorize a hostile style block");
  assert.equal(DASHBOARD_HTML.match(/<style\b/gi)?.length, 1);
  assert.doesNotMatch(DASHBOARD_HTML, /\sstyle\s*=/i);
  assert.doesNotMatch(DASHBOARD_HTML, /<link\b/i);
  assert.doesNotMatch(DASHBOARD_JS, /\.style\b/);
  assert.equal(serveDashboard("/dashboard")?.headers["Content-Security-Policy"], CSP);
  assert.equal(serveDashboard("/dashboard/app.js")?.headers["Content-Security-Policy"], CSP);
  assert.equal(serveDashboard("/dashboard/theme.js")?.headers["Content-Security-Policy"], CSP);
});
test("dashboard doc pins the served CSP", () => {
  const doc = readFileSync("docs/architecture/operations-dashboard.md", "utf8");
  const line = doc.split("\n").find((x) => x.startsWith("Content-Security-Policy:"));
  assert.ok(line);
  assert.equal(line.slice("Content-Security-Policy:".length).trim(), CSP);
});
test("#1977: the vendored Misospace UI assets are the pinned v0.1.0 design system", () => {
  // tokens.css: the --ms-* custom-property surface, light in :root, dark
  // through the ms-dark class, and no element selectors of its own.
  assert.match(MISOSPACE_UI_TOKENS_CSS, /--ms-background/);
  assert.match(MISOSPACE_UI_TOKENS_CSS, /--ms-foreground/);
  assert.match(MISOSPACE_UI_TOKENS_CSS, /--ms-card/);
  assert.match(MISOSPACE_UI_TOKENS_CSS, /--ms-primary/);
  assert.match(MISOSPACE_UI_TOKENS_CSS, /--ms-status-done/);
  assert.match(MISOSPACE_UI_TOKENS_CSS, /--ms-status-blocked/);
  assert.match(MISOSPACE_UI_TOKENS_CSS, /--ms-priority-p0/);
  assert.match(MISOSPACE_UI_TOKENS_CSS, /^:root \{/m);
  assert.match(MISOSPACE_UI_TOKENS_CSS, /^\.ms-dark \{/m);
  // primitives.css: ms- prefixed component classes only.
  assert.match(MISOSPACE_UI_PRIMITIVES_CSS, /\.ms-btn \{/);
  assert.match(MISOSPACE_UI_PRIMITIVES_CSS, /\.ms-badge \{/);
  assert.match(MISOSPACE_UI_PRIMITIVES_CSS, /\.ms-card \{/);
  assert.match(MISOSPACE_UI_PRIMITIVES_CSS, /\.ms-input \{/);
  assert.match(MISOSPACE_UI_PRIMITIVES_CSS, /\.ms-table \{/);
  // theme.js: the shared preference controller the shell loads before paint.
  assert.match(MISOSPACE_UI_THEME_JS, /window\.msTheme/);
  assert.match(MISOSPACE_UI_THEME_JS, /misospace-ui-theme/);
  assert.match(MISOSPACE_UI_THEME_JS, /ms-dark/);
  // The served stylesheet is tokens + primitives + the dashboard's own
  // token-consuming rules, and the shell loads the theme controller in head.
  const style = servedStyleBlock();
  assert.ok(style.includes("--ms-background"), "the served CSS carries the token surface");
  assert.ok(style.includes(".ms-btn"), "the served CSS carries the primitives");
  assert.ok(style.includes("var(--ms-background)"), "the dashboard rules consume the tokens");
  assert.match(DASHBOARD_HTML, /<script src="dashboard\/theme\.js"><\/script>\s*<style>/);
});
test("#1977: the vendored assets are digest-pinned against silent drift", () => {
  // The style block is hash-pinned through the CSP; theme.js is served
  // outside it, so it carries its own digest. A re-vendor that changes
  // either file without updating the pin fails here.
  const styleDigest = createHash("sha256").update(servedStyleBlock(), "utf8").digest("base64");
  assert.equal(STYLE_HASH, `sha256-${styleDigest}`);
  // The theme pin is an independent manifest digest, not a recompute of the
  // served bytes: THEME_JS_HASH and the manifest entry are fixed against
  // each other, so editing the vendored script without re-pinning fails —
  // the expected value cannot move with the bytes it guards.
  assert.equal(THEME_JS_HASH, MISOSPACE_UI_MANIFEST.files["design/theme.js"]);
  assert.match(THEME_JS_HASH, /^sha256-[A-Za-z0-9+/=]+$/);
});
test("#1977: the vendored assets verify against the integrity manifest", () => {
  // The real vendored set matches the manifest: every file digest agrees,
  // so the published misospace/ui v0.1.0 assets ship unmodified.
  const manifest = verifyVendoredMisospaceUi({
    tokens: MISOSPACE_UI_TOKENS_CSS,
    primitives: MISOSPACE_UI_PRIMITIVES_CSS,
    theme: MISOSPACE_UI_THEME_JS
  });
  assert.equal(manifest, MISOSPACE_UI_MANIFEST);
  assert.equal(manifest.source, "misospace/ui");
  assert.equal(manifest.version, "v0.1.0");
});
test("#1977: integrity verification refuses a drifted or wrong-digest asset", () => {
  // A one-byte drift in any vendored file is refused, not served. This is
  // the property the recompute-from-self pin could not prove: the computed
  // digest no longer matches the manifest, so verification throws.
  assert.throws(
    () => verifyVendoredMisospaceUi({ tokens: MISOSPACE_UI_TOKENS_CSS, primitives: MISOSPACE_UI_PRIMITIVES_CSS, theme: MISOSPACE_UI_THEME_JS + "\n" }),
    /design\/theme\.js/
  );
  assert.throws(
    () => verifyVendoredMisospaceUi({ tokens: MISOSPACE_UI_TOKENS_CSS + "\n", primitives: MISOSPACE_UI_PRIMITIVES_CSS, theme: MISOSPACE_UI_THEME_JS }),
    /design\/tokens\.css/
  );
  assert.throws(
    () => verifyVendoredMisospaceUi({ tokens: MISOSPACE_UI_TOKENS_CSS, primitives: MISOSPACE_UI_PRIMITIVES_CSS + "\n", theme: MISOSPACE_UI_THEME_JS }),
    /design\/primitives\.css/
  );
});
test("#1977: the manifest pins the validated misospace/ui v0.1.0 release", () => {
  // Archive provenance: the manifest records the pinned v0.1.0 release
  // archive digest, license, and the exact per-file digests, tying the
  // vendored files to a verified release. These are independent literals;
  // editing the manifest or any file digest fails here.
  assert.equal(MISOSPACE_UI_MANIFEST.archiveDigest, "sha256-60750a10f8c28a197ac0a038c412ddee7c5aeafb0379a8cce577baa092c75347");
  assert.equal(MISOSPACE_UI_MANIFEST.license, "AGPL-3.0-only");
  assert.deepEqual(MISOSPACE_UI_MANIFEST.files, {
    "design/tokens.css": "sha256-2kAdxA1CnRGYQ7W/daFmR8xXkxnR7+K6F+NgXdMDIlw=",
    "design/primitives.css": "sha256-wcjbbQIB5y6d0MnUlcUomAt6lpcKE4wmRY0Mnca6Bg0=",
    "design/theme.js": "sha256-Bn61KJ2HO20FwijODSUj5U52v6pKY2zrAg8dub+2YVE="
  });
});
test("#1977: the pinned release archive digest is verified before extraction", () => {
  const fixture = readFileSync("tests/fixtures/misospace-ui/v0.1.0/misospace-ui-0.1.0.tar.gz");
  assert.doesNotThrow(() => verifyMisospaceUiArchiveDigest(fixture));
  assert.equal(
    createHash("sha256").update(fixture).digest("hex"),
    "60750a10f8c28a197ac0a038c412ddee7c5aeafb0379a8cce577baa092c75347"
  );
});
test("#1977: the release archive verifies end to end against the vendored constants", () => {
  const fixture = readFileSync("tests/fixtures/misospace-ui/v0.1.0/misospace-ui-0.1.0.tar.gz");
  const manifest = verifyMisospaceUiRelease(fixture, {
    tokens: MISOSPACE_UI_TOKENS_CSS,
    primitives: MISOSPACE_UI_PRIMITIVES_CSS,
    theme: MISOSPACE_UI_THEME_JS
  });
  assert.equal(manifest, MISOSPACE_UI_MANIFEST);
  const extracted = extractMisospaceUiArchive(fixture);
  assert.equal(Buffer.from(extracted.get("design/tokens.css") as Uint8Array).toString("utf8"), MISOSPACE_UI_TOKENS_CSS);
  assert.equal(Buffer.from(extracted.get("design/primitives.css") as Uint8Array).toString("utf8"), MISOSPACE_UI_PRIMITIVES_CSS);
  assert.equal(Buffer.from(extracted.get("design/theme.js") as Uint8Array).toString("utf8"), MISOSPACE_UI_THEME_JS);
  const upstream = JSON.parse(Buffer.from(extracted.get("manifest.json") as Uint8Array).toString("utf8")) as {
    readonly files: Readonly<Record<string, { readonly sri: string }>>;
  };
  for (const [path, sri] of Object.entries(MISOSPACE_UI_MANIFEST.files)) {
    assert.equal(upstream.files[path]?.sri, sri);
  }
});
test("#1977: a wrong archive digest is refused before extraction", () => {
  const fixture = readFileSync("tests/fixtures/misospace-ui/v0.1.0/misospace-ui-0.1.0.tar.gz");
  const tampered = Uint8Array.from(fixture);
  tampered[100] = (tampered[100] ?? 0) ^ 0xff;
  assert.throws(() => verifyMisospaceUiArchiveDigest(tampered), /archive digest/i);
  assert.throws(
    () => verifyMisospaceUiRelease(tampered, {
      tokens: MISOSPACE_UI_TOKENS_CSS,
      primitives: MISOSPACE_UI_PRIMITIVES_CSS,
      theme: MISOSPACE_UI_THEME_JS
    }),
    /archive digest/i
  );
});
test("#1977: upstream manifest tampering is refused", () => {
  const fixture = readFileSync("tests/fixtures/misospace-ui/v0.1.0/misospace-ui-0.1.0.tar.gz");
  const extracted = extractMisospaceUiArchive(fixture);
  const manifestJson = Buffer.from(extracted.get("manifest.json") as Uint8Array).toString("utf8");
  const parsed = JSON.parse(manifestJson) as {
    readonly files: Record<string, { sha256: string; sri: string; size: number }>;
  };
  const themeEntry = parsed.files["design/theme.js"]!;
  themeEntry.sha256 = (themeEntry.sha256.startsWith("0") ? "1" : "0") + themeEntry.sha256.slice(1);
  assert.throws(() => verifyMisospaceUiUpstreamManifest(JSON.stringify(parsed), extracted), /design\/theme\.js/);
  const tamperedFiles = new Map(extracted);
  const themeBytes = Uint8Array.from(extracted.get("design/theme.js") as Uint8Array);
  themeBytes[0] = (themeBytes[0] ?? 0) ^ 0xff;
  tamperedFiles.set("design/theme.js", themeBytes);
  assert.throws(() => verifyMisospaceUiUpstreamManifest(manifestJson, tamperedFiles), /design\/theme\.js/);
});
test("#1977: vendored drift against the archive is refused", () => {
  const fixture = readFileSync("tests/fixtures/misospace-ui/v0.1.0/misospace-ui-0.1.0.tar.gz");
  assert.throws(
    () => verifyMisospaceUiRelease(fixture, {
      tokens: MISOSPACE_UI_TOKENS_CSS,
      primitives: MISOSPACE_UI_PRIMITIVES_CSS,
      theme: MISOSPACE_UI_THEME_JS + "\n"
    }),
    /design\/theme\.js/
  );
});
test("#1977: malformed archives and manifests are refused by the reader", () => {
  const tarHeader = (name: string, sizeField: string): Uint8Array => {
    const header = new Uint8Array(512);
    header.set(Buffer.from(name, "utf8"), 0);
    header.set(Buffer.from(sizeField, "ascii"), 124);
    header[156] = 0x30;
    return header;
  };
  const gz = (tar: Uint8Array): Uint8Array => gzipSync(tar);
  // Incomplete header.
  assert.throws(() => extractMisospaceUiArchive(gz(new Uint8Array(100))), /truncated/);
  // Non-octal size field.
  const badSize = new Uint8Array(1024);
  badSize.set(tarHeader("a.txt", "not-octal"), 0);
  assert.throws(() => extractMisospaceUiArchive(gz(badSize)), /malformed/);
  // Entry data beyond the tar length.
  const shortData = new Uint8Array(512);
  shortData.set(tarHeader("a.txt", "00000001000"), 0);
  assert.throws(() => extractMisospaceUiArchive(gz(shortData)), /truncated/);
  // Empty entry name (non-zero header, NUL name).
  const emptyName = new Uint8Array(1024);
  emptyName[156] = 0x30;
  assert.throws(() => extractMisospaceUiArchive(gz(emptyName)), /malformed/);
  // Duplicate entry names.
  const duplicate = new Uint8Array(2048);
  duplicate.set(tarHeader("a.txt", "00000000001"), 0);
  duplicate[512] = 0x61;
  duplicate.set(tarHeader("a.txt", "00000000001"), 1024);
  duplicate[1536] = 0x62;
  assert.throws(() => extractMisospaceUiArchive(gz(duplicate)), /duplicate/);
  // Manifest-level refusals: invalid JSON, malformed entry, unnamed extra file.
  const fixture = readFileSync("tests/fixtures/misospace-ui/v0.1.0/misospace-ui-0.1.0.tar.gz");
  const extracted = extractMisospaceUiArchive(fixture);
  const manifestJson = Buffer.from(extracted.get("manifest.json") as Uint8Array).toString("utf8");
  assert.throws(() => verifyMisospaceUiUpstreamManifest("not json", extracted), /malformed: invalid JSON/);
  const parsed = JSON.parse(manifestJson) as { files: Record<string, unknown> };
  parsed.files["design/tokens.css"] = null;
  assert.throws(() => verifyMisospaceUiUpstreamManifest(JSON.stringify(parsed), extracted), /design\/tokens\.css/);
  const extraFiles = new Map(extracted);
  extraFiles.set("design/extra.css", new Uint8Array([0x61]));
  assert.throws(() => verifyMisospaceUiUpstreamManifest(manifestJson, extraFiles), /design\/extra\.css/);
});
test("#1977: the layout is fluid with responsive gutters, no maximum-width cap", () => {
  // The shell and dashboard must be fluid through 5120px: no max-width cap
  // on main. Readable limits stay only on forms, dialogs, and prose.
  assert.doesNotMatch(DASHBOARD_HTML, /main\s*\{[^}]*max-width/);
  // Base gutter is 16px; the media queries widen it at 640px and 1024px,
  // and the 640px rule must precede the 1024px rule for the cascade to hold.
  assert.match(DASHBOARD_HTML, /main \{ padding:28px 16px 60px; \}/);
  const g640 = DASHBOARD_HTML.indexOf("@media (min-width:640px)");
  const g1024 = DASHBOARD_HTML.indexOf("@media (min-width:1024px)");
  assert.ok(g640 > 0 && g1024 > g640, "the 640px gutter rule must precede the 1024px rule");
  assert.match(DASHBOARD_HTML, /@media \(min-width:640px\)[^}]*padding-left:24px/);
  assert.match(DASHBOARD_HTML, /@media \(min-width:1024px\)[^}]*padding-left:32px/);
  // Form/dialog/prose limits are kept.
  assert.match(DASHBOARD_HTML, /\.login-card\s*\{[^}]*width:min\(440px,100%\)/);
  assert.match(DASHBOARD_HTML, /\.truncate\s*\{[^}]*max-width:170px/);
});
test("#1977: the authenticated shell carries a full-width footer aligned with the header and main", () => {
  // The footer closes the shell: full width, no max-width cap, and its
  // edges align with the header and main because it rides the same gutter
  // rules (16px base, 24px from 640px, 32px from 1024px).
  assert.match(DASHBOARD_HTML, /<\/main>\s*<footer class="foot">/);
  assert.match(DASHBOARD_HTML, /<\/footer>\s*<\/div>\s*<script src="dashboard\/app\.js">/);
  assert.match(DASHBOARD_HTML, /\.foot\s*\{[^}]*padding:14px 16px[^}]*border-top:1px solid var\(--ms-border\)/);
  assert.doesNotMatch(DASHBOARD_HTML, /\.foot\s*\{[^}]*max-width/);
  // The footer selector joins the header/main gutter rules at both
  // breakpoints, so all three edges stay aligned at every width.
  assert.match(DASHBOARD_HTML, /@media \(min-width:640px\)\s*\{[^}]*\.topbar, main, \.foot[^}]*padding-left:24px/);
  assert.match(DASHBOARD_HTML, /@media \(min-width:1024px\)\s*\{[^}]*\.topbar, main, \.foot[^}]*padding-left:32px/);
});
test("#1977: long labels wrap on every surface that renders server-supplied text", () => {
  // Executor identities, repository names, refusal reasons, and offer URLs
  // can be long unbroken tokens. The surfaces that render them wrap or
  // truncate instead of pushing the document wider than the viewport.
  assert.match(DASHBOARD_HTML, /\.list-row\s*\{[^}]*overflow-wrap:anywhere/);
  assert.match(DASHBOARD_HTML, /\.muted,\.caption\s*\{[^}]*overflow-wrap:anywhere/);
  assert.match(DASHBOARD_HTML, /(^|\n)a \{ overflow-wrap:anywhere; \}/);
  assert.match(DASHBOARD_HTML, /\.failure\s*\{[^}]*overflow-wrap:anywhere/);
  assert.match(DASHBOARD_HTML, /\.definition dd\s*\{[^}]*overflow-wrap:anywhere/);
  assert.match(DASHBOARD_HTML, /\.truncate\s*\{[^}]*max-width:170px[^}]*overflow:hidden/);
});
test("#1977: keyboard focus shows the design ring on every focusable surface", () => {
  // Buttons, inputs, summaries, links, and the keyboard-scrollable table
  // wrapper all carry the same visible focus ring.
  assert.match(DASHBOARD_HTML, /button:focus-visible,input:focus-visible,summary:focus-visible,a:focus-visible,\.table-scroll:focus-visible\s*\{[^}]*outline:3px solid var\(--ms-ring\)/);
});
test("#1977: the active nav route uses aria-current=\"page\"", () => {
  // The nav must expose the active route as aria-current="page", not "true".
  assert.match(DASHBOARD_JS, /ariaCurrent = nav === name \? "page" : null/);
  assert.doesNotMatch(DASHBOARD_JS, /ariaCurrent = nav === name \? "true"/);
});
test("#1977: horizontal table overflow stays inside keyboard-accessible containers", () => {
  // The table-scroll wrapper is focusable so keyboard users can scroll it.
  assert.match(DASHBOARD_JS, /wrap\.tabIndex = 0/);
  assert.match(DASHBOARD_HTML, /\.table-scroll\s*\{[^}]*overflow-x:auto/);
});
// #1977 visual acceptance, established by computation. The issue compares the
// views in both themes at seven widths and requires status contrast on real
// surfaces, a visible focus ring, and fluid resizing. The repo carries no
// browser and the issue forbids frontend tooling, so the rendered pass is a
// reported live step (PR thread); these checks durably establish the same
// properties from the served CSS and the vendored tokens, so a regression
// fails the suite instead of depending on a screenshot.
function cssBlock(css: string, selector: string): string {
  const from = css.indexOf(selector);
  assert.ok(from >= 0, selector);
  const open = css.indexOf("{", from);
  assert.ok(open > from, selector);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    const ch = css[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error("unbalanced CSS block: " + selector);
}
function cssCustomProps(css: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(--ms-[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    out.set(m[1]!, m[2]!.trim());
  }
  return out;
}
function themeTokens(theme: "light" | "dark"): Map<string, string> {
  return cssCustomProps(cssBlock(MISOSPACE_UI_TOKENS_CSS, theme === "light" ? ":root" : ".ms-dark"));
}
function parseCssColor(raw: string): [number, number, number] {
  const color = raw.trim();
  const hex = /^#([0-9a-fA-F]{6})$/.exec(color);
  if (hex) {
    const n = parseInt(hex[1]!, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const hsl = /^hsl\(\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%\s*\)$/.exec(color);
  if (hsl) {
    const h = Number(hsl[1]);
    const s = Number(hsl[2]) / 100;
    const l = Number(hsl[3]) / 100;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let r = 0;
    let g = 0;
    let b = 0;
    if (h < 60) { r = c; g = x; }
    else if (h < 120) { r = x; g = c; }
    else if (h < 180) { g = c; b = x; }
    else if (h < 240) { g = x; b = c; }
    else if (h < 300) { r = x; b = c; }
    else { r = c; b = x; }
    return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
  }
  throw new Error("unsupported CSS color: " + raw);
}
function tokenColor(tokens: Map<string, string>, name: string): [number, number, number] {
  const raw = tokens.get(name);
  assert.ok(raw !== undefined, "missing token " + name);
  return parseCssColor(raw);
}
function relativeLuminance(rgb: [number, number, number]): number {
  const channel = (v: number): number => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}
function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const hi = Math.max(relativeLuminance(a), relativeLuminance(b));
  const lo = Math.min(relativeLuminance(a), relativeLuminance(b));
  return (hi + 0.05) / (lo + 0.05);
}
test("#1977: status chip text meets WCAG AA on every surface it renders on", () => {
  // Chips carry no tint of their own: status-colored text sits directly on the
  // surface behind it. The runs table, run-detail metadata/publication,
  // diagnostics, adoption, and topbar status chips render on --ms-card; the
  // readiness ok/degraded chips render on --ms-secondary. The run-detail
  // heading chip renders on --ms-background, byte-identical to --ms-card in
  // both themes, so the card rows cover it. Every pair must clear 4.5:1
  // (WCAG AA for normal text) in both themes.
  const rendered = [
    ["--ms-status-done", "--ms-card"],
    ["--ms-status-in-progress", "--ms-card"],
    ["--ms-status-blocked", "--ms-card"],
    ["--ms-muted-foreground", "--ms-card"],
    ["--ms-priority-p1", "--ms-card"],
    ["--ms-status-done", "--ms-secondary"],
    ["--ms-priority-p1", "--ms-secondary"],
  ] as const;
  for (const theme of ["light", "dark"] as const) {
    const tokens = themeTokens(theme);
    for (const [fg, bg] of rendered) {
      const ratio = contrastRatio(tokenColor(tokens, fg), tokenColor(tokens, bg));
      assert.ok(ratio >= 4.5, `${theme} ${fg} on ${bg}: ${ratio.toFixed(2)}:1 < 4.5:1`);
    }
  }
});
test("#1977: stat-tile text meets WCAG AA on the secondary tile", () => {
  // The stat tile's label and caption are 12px text on a --ms-secondary
  // surface, so both must clear WCAG AA 4.5:1 in each theme. The tile uses
  // the secondary-foreground pairing buttons use; muted-foreground falls
  // below 4.5:1 on the light secondary surface.
  assert.match(DASHBOARD_HTML, /\.stat span \{ color:var\(--ms-secondary-foreground\)/);
  assert.match(DASHBOARD_HTML, /\.stat \.caption \{ color:var\(--ms-secondary-foreground\)/);
  for (const theme of ["light", "dark"] as const) {
    const tokens = themeTokens(theme);
    const ratio = contrastRatio(tokenColor(tokens, "--ms-secondary-foreground"), tokenColor(tokens, "--ms-secondary"));
    assert.ok(ratio >= 4.5, `${theme} stat tile: ${ratio.toFixed(2)}:1 < 4.5:1`);
  }
});
test("#1977: readiness and error-state detail text meets WCAG AA on the secondary surfaces", () => {
  // The readiness panel and the error/empty/loading boxes are tinted with
  // --ms-secondary, so the detail text that renders inside them sits on the
  // secondary surface, where muted-foreground computes 4.34:1 in the light
  // theme — below AA 4.5:1. The detail takes the same secondary-foreground
  // pairing the stat tile uses.
  assert.match(DASHBOARD_HTML, /\.readiness \{[^}]*background:var\(--ms-secondary\)/);
  assert.match(DASHBOARD_HTML, /\.empty,\.loading,\.error-state \{[^}]*background:var\(--ms-secondary\)/);
  assert.match(DASHBOARD_HTML, /\.readiness \.muted,\.error-state \.muted \{ color:var\(--ms-secondary-foreground\); \}/);
  for (const theme of ["light", "dark"] as const) {
    const tokens = themeTokens(theme);
    const ratio = contrastRatio(tokenColor(tokens, "--ms-secondary-foreground"), tokenColor(tokens, "--ms-secondary"));
    assert.ok(ratio >= 4.5, `${theme} secondary-surface detail: ${ratio.toFixed(2)}:1 < 4.5:1`);
  }
});
test("#1977: the danger zone keeps every rendered pairing at WCAG AA in both themes", () => {
  // The danger zone tints its surface with 8% status-blocked over the card,
  // and the cancel button tints itself with 12% status-blocked. The button
  // tint must stay card-based (opaque) so it cannot stack over the zone tint,
  // and the mutation feedback must not use muted text on the zone tint — both
  // would drop below AA 4.5:1 (the stacked button measured ~4.0:1 light and
  // the muted feedback 4.18:1 light).
  assert.match(DASHBOARD_HTML, /\.danger-zone \{[^}]*background:color-mix\(in srgb,var\(--ms-status-blocked\) 8%,var\(--ms-card\)\)/);
  assert.match(DASHBOARD_HTML, /button\.danger \{[^}]*background:color-mix\(in srgb,var\(--ms-status-blocked\) 12%,var\(--ms-card\)\)/);
  assert.match(DASHBOARD_HTML, /\.danger-zone \.feedback,\.danger-zone \.feedback \.muted \{ color:var\(--ms-card-foreground\); \}/);
  const mixRgb = (a: [number, number, number], b: [number, number, number], p: number): [number, number, number] => [p * a[0] + (1 - p) * b[0], p * a[1] + (1 - p) * b[1], p * a[2] + (1 - p) * b[2]];
  for (const theme of ["light", "dark"] as const) {
    const tokens = themeTokens(theme);
    const blocked = tokenColor(tokens, "--ms-status-blocked");
    const card = tokenColor(tokens, "--ms-card");
    const cardForeground = tokenColor(tokens, "--ms-card-foreground");
    const buttonTint = mixRgb(blocked, card, 0.12);
    const zoneTint = mixRgb(blocked, card, 0.08);
    const buttonRatio = contrastRatio(blocked, buttonTint);
    assert.ok(buttonRatio >= 4.5, `${theme} danger button on its card-based tint: ${buttonRatio.toFixed(2)}:1 < 4.5:1`);
    const feedbackRatio = contrastRatio(cardForeground, zoneTint);
    assert.ok(feedbackRatio >= 4.5, `${theme} danger-zone feedback on the zone tint: ${feedbackRatio.toFixed(2)}:1 < 4.5:1`);
    // The refusal path renders an error-state box inside the feedback; its
    // muted detail is caught by the more specific danger-zone feedback rule,
    // so it renders the card foreground on the error box's own secondary surface.
    const nestedRatio = contrastRatio(cardForeground, tokenColor(tokens, "--ms-secondary"));
    assert.ok(nestedRatio >= 4.5, `${theme} nested refusal error-state detail: ${nestedRatio.toFixed(2)}:1 < 4.5:1`);
  }
});
test("#1977: the focus ring clears non-text contrast in both themes", () => {
  // The focus indicator is a 3px --ms-ring outline on --ms-background; WCAG
  // 1.4.11 requires 3:1 for focus indicators.
  for (const theme of ["light", "dark"] as const) {
    const tokens = themeTokens(theme);
    const ratio = contrastRatio(tokenColor(tokens, "--ms-ring"), tokenColor(tokens, "--ms-background"));
    assert.ok(ratio >= 3, `${theme} focus ring: ${ratio.toFixed(2)}:1 < 3:1`);
  }
});
test("#1977: the login card text meets WCAG AA in both themes", () => {
  // The login card renders its heading and body in --ms-card-foreground on
  // --ms-card; the pair must clear 4.5:1 in each theme so the login view is
  // readable in both, matching the status-chip surface rule.
  for (const theme of ["light", "dark"] as const) {
    const tokens = themeTokens(theme);
    const ratio = contrastRatio(tokenColor(tokens, "--ms-card-foreground"), tokenColor(tokens, "--ms-card"));
    assert.ok(ratio >= 4.5, `${theme} login card: ${ratio.toFixed(2)}:1 < 4.5:1`);
  }
});
test("#1977: input placeholder text meets WCAG AA in both themes", () => {
  // The UA placeholder gray (rgb(117,117,117)) lands 4.34:1 on the dark
  // --ms-background input surface, below AA 4.5:1. The shell pins the
  // placeholder to the muted-foreground pairing, which clears AA on the
  // input surface in both themes.
  assert.match(DASHBOARD_HTML, /input \{[^}]*background:var\(--ms-background\)/);
  assert.match(DASHBOARD_HTML, /input::placeholder \{ color:var\(--ms-muted-foreground\); \}/);
  for (const theme of ["light", "dark"] as const) {
    const tokens = themeTokens(theme);
    const ratio = contrastRatio(tokenColor(tokens, "--ms-muted-foreground"), tokenColor(tokens, "--ms-background"));
    assert.ok(ratio >= 4.5, `${theme} placeholder: ${ratio.toFixed(2)}:1 < 4.5:1`);
  }
});
test("#1977: the shell resolves the issue's seven widths with aligned, fluid edges", () => {
  // The issue compares the views at 390/768/1440/1920/2560/3440/5120 CSS px.
  // The served media rules widen the shared header/main/footer gutter at 640
  // and 1024px; resolve the gutter each issue width receives and confirm it
  // follows the ladder, that all three edges share one rule (aligned), and
  // that the layout stays fluid (no max-width cap on main).
  const widths = [390, 768, 1440, 1920, 2560, 3440, 5120] as const;
  const steps = [...DASHBOARD_HTML.matchAll(/@media \(min-width:(\d+)px\) \{ \.topbar, main, \.foot \{ padding-left:(\d+)px/g)]
    .map((m) => ({ min: Number(m[1]), gutter: Number(m[2]) }));
  assert.deepEqual(steps, [{ min: 640, gutter: 24 }, { min: 1024, gutter: 32 }]);
  const expected: Readonly<Record<number, number>> = { 390: 16, 768: 24, 1440: 32, 1920: 32, 2560: 32, 3440: 32, 5120: 32 };
  for (const width of widths) {
    let gutter = 16; // base gutter, pinned by the fluid-layout test above
    for (const step of steps) if (width >= step.min) gutter = step.gutter;
    assert.equal(gutter, expected[width], `gutter at ${width}px`);
  }
  assert.doesNotMatch(DASHBOARD_HTML, /main\s*\{[^}]*max-width/);
});
test("#1977: the login view resolves fluidly at every issue width", () => {
  // The issue compares the login view with the authenticated view at the
  // seven widths. The login screen centers one card on a full-viewport
  // screen: the screen padding is clamp(16px,6vw,64px) and the card is
  // min(440px,100%) of what remains. Resolve the card width the browser
  // derives it at each issue width and confirm it stays positive and inside
  // the viewport, so the view cannot overflow horizontally at any of them.
  const widths = [390, 768, 1440, 1920, 2560, 3440, 5120] as const;
  assert.match(DASHBOARD_HTML, /\.screen \{[^}]*align-items:center; justify-content:center; padding:clamp\(16px,6vw,64px\)/);
  assert.match(DASHBOARD_HTML, /\.login-card \{ width:min\(440px,100%\)/);
  assert.match(DASHBOARD_HTML, /\.card \{[^}]*min-width:0/);
  for (const width of widths) {
    const padding = Math.min(64, Math.max(16, width * 0.06));
    const card = Math.min(440, width - 2 * padding);
    assert.ok(card > 0, `login card width at ${width}px`);
    assert.ok(card <= width - 2 * padding, `login card fits at ${width}px`);
  }
  // The sign-in controls are fluid: the global input rule carries
  // min-width:0 and no login control carries a fixed width.
  assert.match(DASHBOARD_HTML, /input \{ min-width:0;/);
});
test("#1977: every fixed-width surface is contained, so continuous resizing cannot widen the document", () => {
  // The rendered comparison swept continuous resizing for overflow. The
  // durable invariant is that every fixed pixel width in the dashboard's own
  // rules is contained: a scrollable wrapper, a media-query release, or a
  // document floor below the issue's 390px minimum. A new uncontained fixed
  // width fails this allowlist.
  const own = servedStyleBlock().slice(MISOSPACE_UI_TOKENS_CSS.length + MISOSPACE_UI_PRIMITIVES_CSS.length + 2);
  const fixed: string[] = [];
  for (const rule of own.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = rule[1]!.trim();
    for (const decl of rule[2]!.split(";")) {
      const d = decl.trim();
      if (/(?:^|\s)(?:min-)?width:\d+(?:\.\d+)?px$/.test(d)) fixed.push(`${selector} { ${d} }`);
    }
  }
  assert.deepEqual(fixed, [
    "body { min-width:320px }", // document floor, below the 390px issue minimum
    ".brand { min-width:180px }", // topbar wraps; released to 0 by the ≤720px query
    ".brand-mark { width:28px }", // fixed contract brand icon, below the 320px document floor
    ".auth input { width:180px }", // flex:1 by the ≤720px query inside a 100%-wide row
    "table { min-width:980px }", // inside .table-scroll { overflow-x:auto }
  ]);
  // The containment and release mechanisms the allowlist relies on.
  assert.match(DASHBOARD_HTML, /\.table-scroll \{ overflow-x:auto; \}/);
  assert.match(DASHBOARD_HTML, /@media \(max-width:720px\) \{ \.topbar \{ gap:10px; \}\s*\.brand \{ min-width:0; \}/);
  assert.match(DASHBOARD_HTML, /\.auth \{ width:100%; \}\s*\.auth input \{ flex:1; \}/);
});
test("#1977: the theme control is available on the login screen and the shell", () => {
  // Both the login screen and the authenticated shell carry a theme button.
  // The button has no fixed aria-label: its visible text mirrors the
  // preference (Theme: system/dark/light) and serves as the accessible name.
  assert.match(DASHBOARD_HTML, /<button id="theme-login">Theme: system<\/button>/);
  assert.match(DASHBOARD_HTML, /<button id="theme">Theme: system<\/button>/);
  assert.doesNotMatch(DASHBOARD_HTML, /aria-label="Change color theme"/);
  assert.match(DASHBOARD_JS, /THEME_BUTTON_IDS = \["theme", "theme-login"\]/);
});
test("#1977: the authenticated header implements the shared shell contract", () => {
  // misospace/ui#42: the icon and the bold product name form one root link
  // with 12px between them and 24px before the navigation, a muted 12px
  // version follows the navigation, and the right-side actions end with the
  // compact theme control. The GitHub repo action is unavailable here and
  // stays omitted per the contract.
  assert.match(DASHBOARD_HTML, /<a class="brand" href="\.\/">\s*<span class="brand-mark" aria-hidden="true">K<\/span>\s*<span class="brand-name">Kanmon<small>controller console<\/small><\/span>\s*<\/a>\s*<nav aria-label="Main navigation">/);
  assert.match(DASHBOARD_HTML, /\.brand \{[^}]*display:flex;[^}]*gap:12px;[^}]*color:var\(--ms-foreground\);[^}]*text-decoration:none;/);
  assert.match(DASHBOARD_HTML, /\.brand-mark \{[^}]*width:28px;[^}]*height:28px;[^}]*background:var\(--ms-primary\);[^}]*color:var\(--ms-primary-foreground\)/);
  assert.match(DASHBOARD_HTML, /\.brand-name \{ font-size:var\(--ms-text-lg\); line-height:var\(--ms-leading-lg\); \}/);
  assert.match(DASHBOARD_HTML, /\.topbar \{[^}]*gap:24px;/);
  assert.match(DASHBOARD_HTML, /<\/nav>\s*<span class="version">/);
  assert.match(DASHBOARD_HTML, /\.version \{ color:var\(--ms-muted-foreground\); font-size:var\(--ms-text-xs\); \}/);
  assert.match(DASHBOARD_HTML, /\.version:empty \{ display:none; \}/);
  // The unstamped test build cannot observe the stamp, so pin the source-level
  // wiring: the version span interpolates the stamped ACTION_VERSION.
  const source = readFileSync("src/admin/dashboard.ts", "utf8");
  assert.match(source, /<span class="version">\$\{ACTION_VERSION\}<\/span>/);
  assert.match(DASHBOARD_HTML, /<div class="auth" id="auth"><\/div>\s*<button id="theme">Theme: system<\/button>\s*<\/header>/);
  for (const theme of ["light", "dark"] as const) {
    const tokens = themeTokens(theme);
    const nameRatio = contrastRatio(tokenColor(tokens, "--ms-foreground"), tokenColor(tokens, "--ms-card"));
    assert.ok(nameRatio >= 4.5, `${theme} brand name on the topbar: ${nameRatio.toFixed(2)}:1 < 4.5:1`);
    const markRatio = contrastRatio(tokenColor(tokens, "--ms-primary-foreground"), tokenColor(tokens, "--ms-primary"));
    assert.ok(markRatio >= 4.5, `${theme} brand mark letter: ${markRatio.toFixed(2)}:1 < 4.5:1`);
  }
});
test("method and path discipline: the shell is GET-only and exact-match", async (t) => {
  const f = await listening(true);
  t.after(() => f.server.close());
  for (const path of ["/", "/dashboard"]) {
    assert.equal((await fetch(f.base + path, { method: "POST" })).status, 404, path);
  }
  const extra = await fetch(f.base + "/dashboard/extra");
  assert.equal(extra.status, 404);
  assert.doesNotMatch(await extra.text(), /<!doctype html|app\.js/i);
});
function rawGet(base: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = httpRequest({ host: u.hostname, port: Number(u.port), path, method: "GET" }, (res) => {
      let body = "";
      res.on("data", (chunk) => body += chunk.toString("utf8"));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}
test("traversal paths are delivered verbatim and never serve shell content", async (t) => {
  const f = await listening(true);
  t.after(() => f.server.close());
  for (const path of ["/dashboard/../admin/status", "/dashboard%2f..%2fadmin/status"]) {
    const r = await rawGet(f.base, path);
    assert.notEqual(r.status, 200);
    assert.ok([401, 403, 404, 503].includes(r.status));
    assert.doesNotMatch(r.body, /<!doctype html|app\.js/i);
  }
});
test("#1768 review: dot-segment requests are refused before dispatch, never normalized into another route", async (t) => {
  const f = await listening(true, "admin-secret");
  t.after(() => f.server.close());
  // WHATWG URL resolution collapses dot segments — including the mixed
  // spellings (`.%2e`, `%2e.`, any case) and backslash separators — so a
  // prefix-routed `/admin/.%2e/metrics` would otherwise REACH the
  // unauthenticated metrics route. The listener refuses the raw dot
  // segment instead of guessing what it normalizes to.
  for (const path of ["/admin/../metrics", "/admin/./metrics", "/auth/../metrics", "/dashboard/../healthz", "/metrics/../metrics", "/admin/%2e%2e/metrics", "/admin/%2E%2E/healthz", "/admin/.%2e/metrics", "/admin/%2e./metrics", "/admin/.%2E/healthz", "/admin\\..\\metrics", "/%2e/readyz", "/..", "/admin/.."]) {
    const r = await rawGet(f.base, path);
    assert.equal(r.status, 404, path);
    assert.match(r.body, /not found/);
    assert.doesNotMatch(r.body, /<!doctype html/i);
  }
  // Absolute-form request targets carry the same dot segments; the guard
  // runs on the raw target before any URL parsing.
  const absolute = await rawGet(f.base, "http://127.0.0.1/admin/.%2e/metrics");
  assert.equal(absolute.status, 404);
  assert.match(absolute.body, /not found/);
  // Controls: clean paths keep their treatment; `..%2e` and `...` are NOT
  // WHATWG dot segments (they normalize to themselves and answer 404 via
  // the ordinary route table, not the guard).
  assert.equal((await rawGet(f.base, "/metrics")).status, 200);
  assert.equal((await rawGet(f.base, "/...")).status, 404);
  assert.equal((await rawGet(f.base, "/admin/status")).status, 401);
});
test("shell is inert, byte-identical, and carries no host or token", async (t) => {
  const f = await listening(true, "admin-secret-token-value");
  t.after(() => f.server.close());
  const a = await fetch(f.base + "/dashboard", { headers: { host: "first.example.com" } });
  const b = await fetch(f.base + "/dashboard", { headers: { host: "second.example.org:9999", authorization: "Bearer admin-secret-token-value" } });
  assert.equal(await a.text(), await b.text());
  for (const secret of ["admin-secret-token-value", "first.example.com", "second.example.org", "owner/repo"]) {
    assert.ok(!DASHBOARD_HTML.includes(secret));
    assert.ok(!DASHBOARD_JS.includes(secret));
  }
});
test("auth boundary intact: dashboard does not open admin data routes", async (t) => {
  const f = await listening(true, "admin-secret");
  t.after(() => f.server.close());
  for (const path of ["/admin/status", "/admin/runs", "/admin/runs/x", "/admin/runs/x/cancel", "/admin/rereview", "/admin/diagnostics", "/admin/source-offer"]) assert.equal((await fetch(f.base + path)).status, 401, path);
  assert.equal((await fetch(f.base + "/admin/status", { headers: { authorization: "Bearer wrong" } })).status, 401);
});
test("no direct db, cluster, or forge access from dashboard", () => {
  assert.equal(serveDashboard("/dashboard")?.headers["Content-Security-Policy"], CSP);
  assert.match(CSP, /connect-src 'self'/);
  assert.match(CSP, /frame-ancestors 'none'/);
  assert.equal([...DASHBOARD_JS.matchAll(/fetch\(/g)].length, 1);
  for (const source of [DASHBOARD_HTML, DASHBOARD_JS]) assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB/i);
  // #1977: theme.js is the shared Misospace UI preference controller. It may
  // use localStorage for the theme preference ONLY — never a credential — and
  // it never touches session storage or indexed databases.
  assert.doesNotMatch(MISOSPACE_UI_THEME_JS, /sessionStorage|indexedDB/i);
  assert.match(MISOSPACE_UI_THEME_JS, /misospace-ui-theme/);
  for (const m of DASHBOARD_JS.matchAll(/[\"'](\/[^\"']*)[\"']/g)) {
    assert.ok(!m[1]!.startsWith("//"));
    assert.ok(!m[1]!.includes("://"));
  }
  for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "innerText", "new Function", "setAttribute", "srcdoc", "localStorage", "sessionStorage", "document.cookie", "javascript:", "https://", "http://", "ws://", "wss://", "EventSource", "WebSocket", "sk-", "unredact", "decrypt", "atob(", "eval(", "owner/repo"]) {
    assert.ok(!DASHBOARD_JS.includes(banned), banned);
    assert.ok(!DASHBOARD_HTML.includes(banned), banned);
  }
  assert.match(DASHBOARD_JS, /^"use strict";/);
  // These constants are embedded in TypeScript template literals.
  assert.doesNotMatch(DASHBOARD_JS, /`|\$\{/);
});
test("admin-API-compatibility pin", () => {
  const entries = ADMIN_ROUTE_TABLE.filter((entry) => entry.includes("/admin/")).map((entry) => entry.split(" ")[1]!);
  const fixedPaths = new Set(["/admin/status", "/admin/runs", "/admin/rereview", "/admin/diagnostics", "/admin/source-offer"]);
  const referenced = new Set<string>();
  // #1892: every request is built on the document-derived BASE, so the pin
  // reads the BASE-relative literals and restores the leading slash BASE adds.
  if (/BASE \+ "admin\/runs\/" \+ encodeURIComponent\([^)]*\) \+ "\/cancel"/.test(DASHBOARD_JS)) {
    referenced.add("/admin/runs/{runId}/cancel");
  }
  for (const match of DASHBOARD_JS.matchAll(/BASE \+ "([^"]*)"/g)) {
    const literal = "/" + match[1]!;
    if (!literal.startsWith("/admin")) continue;
    const path = literal.split("?", 1)[0]!;
    if (literal === path && fixedPaths.has(path)) {
      referenced.add(path);
      continue;
    }
    if (literal.startsWith("/admin/runs?")) {
      referenced.add("/admin/runs");
      continue;
    }
    assert.equal(literal, "/admin/runs/", `unsupported admin API literal: ${literal}`);
    referenced.add("/admin/runs/{runId}");
  }
  for (const entry of entries) {
    assert.ok(referenced.has(entry), `dashboard must exercise ${entry}`);
  }
});

test("#1892: the served script reference stays inside a deployment prefix", () => {
  // The asset tag is document-relative, so the browser resolves it against
  // the current URL and keeps it under whatever prefix a path-stripping
  // ingress hides from the listener. Both served spellings work.
  assert.match(DASHBOARD_HTML, /<script src="dashboard\/app\.js"><\/script>/);
  // #1977: the theme controller rides the same document-relative prefix.
  assert.match(DASHBOARD_HTML, /<script src="dashboard\/theme\.js"><\/script>/);
  for (const doc of ["http://host/pr-reviewer/", "http://host/pr-reviewer/dashboard"]) {
    assert.equal(new URL("dashboard/theme.js", doc).pathname, "/pr-reviewer/dashboard/theme.js");
  }
  for (const doc of ["http://host/pr-reviewer/", "http://host/pr-reviewer/dashboard"]) {
    assert.equal(new URL("dashboard/app.js", doc).pathname, "/pr-reviewer/dashboard/app.js");
  }
  for (const doc of ["http://host/", "http://host/dashboard"]) {
    assert.equal(new URL("dashboard/app.js", doc).pathname, "/dashboard/app.js");
  }
  // No client path literal escapes the document-derived base any more.
  assert.doesNotMatch(DASHBOARD_JS, /[\"']\/(admin|auth)\b/);
});

test("#1892: every request resolves under a path-prefixed deployment", async () => {
  for (const pathname of ["/pr-reviewer/", "/pr-reviewer/dashboard"]) {
    const p = "/pr-reviewer";
    const h = harness({
      pathname,
      payloads: {
        [p + "/admin/status"]: { readiness: { components: [] }, queue: { depthByState: {}, activeWorkersByExecutor: {} }, adoption: { repositories: [] } },
        [p + "/admin/runs?limit=50"]: { runs: [{ runId: "prefixed-run", state: "running" }] },
        [p + "/admin/runs/prefixed-run"]: { runId: "prefixed-run", state: "running", usage: [], publication: {} },
        [p + "/admin/diagnostics"]: {},
      },
      responses: {
        [p + "/auth/config"]: { status: 200, body: '{"mode":"token"}' },
        [p + "/admin/runs/prefixed-run/cancel"]: { status: 200, body: '{"cancelled":true}' },
        [p + "/admin/rereview"]: { status: 202, body: '{"jobId":"prefixed-rereview"}' },
      },
    });
    await bootSettled(h);
    assert.deepEqual(h.paths, [p + "/auth/config"], "boot fetches only the prefixed mode probe");
    vm.runInContext("document.getElementById('token').value = 'prefix-token'; undefined", h.sandbox);
    await h.handlerForLabel("Sign in")!();
    assert.equal(uiStateOf(h), "authenticated", pathname);
    await h.untilSettled(() => h.containerText("runs").includes("prefixed-run"), "prefixed runs render");
    await h.handlerForLabel("View")!();
    await h.untilSettled(() => h.handlerForLabel("Cancel run") !== undefined, "prefixed run detail renders its cancel control");
    await h.handlerForLabel("Cancel run")!();
    await h.untilSettled(() => h.paths.includes(p + "/admin/runs/prefixed-run/cancel"), "prefixed cancel request");
    await h.listeners["#rereview:click"]![0]!();
    await h.untilSettled(() => h.textData.includes("Rereview accepted."), "prefixed rereview request");
    assert.ok(h.paths.includes(p + "/admin/status"), pathname);
    for (const path of h.paths) assert.ok(path.startsWith(p + "/"), `${pathname}: ${path} escapes the prefix`);
  }
});

test("#1892: the OIDC sign-in navigation stays under the deployment prefix", async () => {
  // A document path starting "//" is a network-path reference: the collapsed
  // base must keep even this navigation on the deployment's own origin.
  for (const [pathname, prefix] of [["/pr-reviewer/", "/pr-reviewer"], ["//evil.example/dashboard", "/evil.example"]] as const) {
    const h = harness({
      pathname,
      responses: {
        [prefix + "/auth/config"]: { status: 200, body: '{"mode":"oidc"}' },
        [prefix + "/auth/session"]: { status: 401, body: '{"authenticated":false}' },
      },
    });
    await bootSettled(h);
    await h.handlerForLabel("Sign in")!();
    assert.equal(vm.runInContext("window.location.href", h.sandbox), prefix + "/auth/login");
  }
});

test("#1892: requests from a double-slash document path stay same-origin", async () => {
  // The harness answers a fetch by exact path, so the expected paths prove
  // the leading-slash collapse ran: an uncollapsed base would instead have
  // issued protocol-relative "//evil.example/..." requests.
  for (const [pathname, expected] of [["//evil.example/dashboard", "/evil.example/auth/config"], ["//", "/auth/config"]] as const) {
    const h = harness({
      pathname,
      responses: {
        "/evil.example/auth/config": { status: 200, body: '{"mode":"token"}' },
        "/auth/config": { status: 200, body: '{"mode":"token"}' },
      },
    });
    await bootSettled(h);
    assert.deepEqual(h.paths, [expected], pathname);
    for (const path of h.paths) {
      assert.equal(new URL(path, "https://controller.example").origin, "https://controller.example", `${pathname}: ${path} escapes the origin`);
    }
  }
});
const MARKERS = [
  "<img src=x onerror=alert(1)>",
  "</script><readiness-marker>",
  '"executor-onmouseover"',
  "not-a-number-created-marker",
  "publication-marker",
  "<svg onload=alert(1)>",
  "Bearer sk-fake-token-123456",
  "<rereview-refusal-marker>",
  "hostile-run-state",
  "hostile-detail-state",
  "\u0000\u001f\u202e",
  "<failure-reason-marker>"
] as const;
interface HarnessOptions {
  payloads?: Record<string, unknown>;
  responses?: Record<string, { status: number; body: string }>;
  reject?: string;
  confirm?: () => boolean;
  /** The rereview form's field values: the client's own gate reads them
   *  before it decides to POST. The default is a VALID pair, so a test that
   *  exercises the API path does not have to restate it. */
  form?: { readonly prKey?: string; readonly reason?: string };
  /** The document path the #1892 base derivation reads. The default "/" keeps
   *  every request path root-absolute, exactly as a bare-origin deployment. */
  pathname?: string;
}
/** The vendored misospace/ui theme controller (design/theme.js) is a separate
 *  asset; the harness stands in for the `window.msTheme` it defines. The mock
 *  tracks the preference the dashboard script writes through `set()`. */
function msThemeMock(initial = "system") {
  let preference = initial;
  return {
    getPreference: () => preference,
    resolve: () => (preference === "system" ? "light" : preference),
    set: (pref: string) => { preference = pref; },
    toggle: () => { preference = preference === "dark" ? "light" : "dark"; return preference; },
    STORAGE_KEY: "misospace-ui-theme",
    DARK_CLASS: "ms-dark",
    PREFERENCES: ["light", "dark", "system"],
  };
}
function harness(options: HarnessOptions = {}) {
  const textData: string[] = [];
  const attributeCalls: Array<{ element: string; name: string; value: unknown }> = [];
  const propertyWrites: Array<{ prop: string; value: unknown }> = [];
  const listeners: Record<string, Array<(event?: any) => unknown>> = {};
  const paths: string[] = [];
  const requestBodies: Array<{ path: string; body: string }> = [];
  const elements = new Map<string, { proxy: any; raw: any }>();
  const created: any[] = [];
  function make(name: string) {
    const raw: any = { children: [] as unknown[], dataset: {}, own: {} as Record<string, Array<(event?: any) => unknown>>, addEventListener(type: string, fn: (event?: any) => unknown) {
      (listeners[name + ":" + type] ??= []).push(fn);
      (raw.own[type] ??= []).push(fn);
    }, appendChild(child: unknown) {
      raw.children.push(child);
      return child;
    }, replaceChildren(...kids: unknown[]) {
      raw.children = kids;
    }, setAttribute: (name: string, value: unknown) => {
      attributeCalls.push({ element: name, name, value });
    }, className: "", disabled: false };
    const proxy = new Proxy(raw, { set(target: any, prop: string | symbol, value: unknown) {
      propertyWrites.push({ prop: String(prop), value });
      target[prop] = value;
      // A fake DOM resolves getElementById to the element that set its id.
      if (prop === "id" && typeof value === "string") elements.set(value, { proxy, raw });
      return true;
    } });
    // Elements the page creates carry a label, so a test can name the
    // button it drives: the shell renders its own buttons too, and "the
    // last button listener" no longer identifies one of them.
    if (!name.startsWith("#")) created.push(raw);
    return { proxy, raw };
  }
  function handlerForLabel(label: string, type = "click"): ((event?: any) => unknown) | undefined {
    for (const raw of created) {
      const text = raw.children.map((child: any) => (typeof child?.data === "string" ? child.data : "")).join("");
      if (text !== label) continue;
      const handlers = raw.own[type] ?? [];
      if (handlers.length) return handlers[handlers.length - 1];
    }
    return undefined;
  }
  const document: any = { documentElement: { dataset: {} }, createElement: (tag: string) => make(tag).proxy, createTextNode: (v: unknown) => {
    const s = String(v);
    textData.push(s);
    return { data: s };
  }, getElementById: (id: string) => {
    if (!elements.has(id)) elements.set(id, make("#" + id));
    return elements.get(id)!.proxy;
  } };
  async function untilSettled(pred: () => boolean, what: string): Promise<void> {
    for (let i = 0; !pred(); i++) {
      assert.ok(i < 1e3, "never settled: " + what);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  const responseMap = options.responses ?? {};
  const sandbox = vm.createContext({
    document,
    confirm: options.confirm ?? (() => true),
    Date,
    fetch: async (path: string, init?: { body?: unknown }) => {
    paths.push(String(path));
    requestBodies.push({ path: String(path), body: typeof init?.body === "string" ? init.body : "" });
    if (options.reject === path) throw new Error("offline");
    const forced = responseMap[path];
    const body = forced?.body ?? JSON.stringify(options.payloads?.[path] ?? {});
    const status = forced?.status ?? 200;
    return { ok: status >= 200 && status < 300, status, text: async () => body };
  } });
  const msTheme = msThemeMock();
  sandbox.window = { location: { href: "", search: "", pathname: options.pathname ?? "/" }, msTheme };
  sandbox.URLSearchParams = URLSearchParams;
  vm.runInContext(DASHBOARD_JS, sandbox);
  if (elements.has("token")) elements.get("token")!.raw.value = "token-user-input";
  // The rereview form's field values: the client's own gate reads them.
  const formValue = (id: string, value: string): void => {
    document.getElementById(id);
    elements.get(id)!.raw.value = value;
  };
  formValue("rereview-key", options.form?.prKey ?? "owner/repo#7");
  formValue("rereview-reason", options.form?.reason ?? "manual");
  function containerText(id: string): string {
    let out = "";
    const walk = (node: any) => {
      if (!node) return;
      if (typeof node.data === "string") out += node.data;
      for (const child of node.children ?? []) walk(child);
    };
    walk(elements.get(id)?.raw);
    return out;
  }
  return { textData, attributeCalls, propertyWrites, listeners, paths, requestBodies, elements, created, containerText, documentElement: document.documentElement, sandbox, msTheme, responses: options.responses ?? {}, untilSettled, handlerForLabel };
}
function uiStateOf(h: { sandbox: vm.Context }): string {
  return vm.runInContext("uiState", h.sandbox) as string;
}
async function bootSettled(h: { sandbox: vm.Context; untilSettled: (pred: () => boolean, what: string) => Promise<void> }): Promise<void> {
  await h.untilSettled(() => uiStateOf(h) !== "restoring", "boot settled");
}
function authenticate(h: { sandbox: vm.Context }): void {
  vm.runInContext("token = 'test-token'; authProven = true; enterAuthenticated(); undefined", h.sandbox);
}
test("execution fence: hostile API values appear verbatim in text nodes only", async () => {
  const h = harness({
    payloads: {
      "/admin/status": {
        queue: { depthByState: { running: 1 }, oldestAgeMs: 5, activeWorkersByExecutor: { [MARKERS[10]]: 1 } },
        adoption: { repositories: [{ platform: "github", repository: MARKERS[0], enabled: true }] },
        readiness: { components: [{ name: "probe", ok: true, detail: MARKERS[1] }] },
      },
      "/admin/runs?limit=50": {
        runs: [
          { runId: MARKERS[2], jobId: MARKERS[2], kind: "review", state: MARKERS[8], executorIdentity: MARKERS[2], attempt: 1, headSha: MARKERS[2], failureReason: MARKERS[2], createdAtMs: MARKERS[3], updatedAtMs: 1700000000000 },
          { runId: "failed-run", jobId: "failed-job", state: "failed", failureReason: MARKERS[11] },
          null
        ],
      },
      [`/admin/runs/${encodeURIComponent(MARKERS[2])}`]: {
        runId: MARKERS[2],
        state: "hostile-detail-state",
        publication: { state: "pending", attempt: 1, lastOutcome: MARKERS[4] },
        usage: [{ role: MARKERS[5], requestCount: 1, tokens: 2, costMicros: 3, costProvenance: MARKERS[5] }],
      },
      "/admin/diagnostics": { region: MARKERS[6] },
      "/admin/runs/undefined/cancel": { cancelled: true },
    },
    responses: { "/admin/rereview": { status: 409, body: JSON.stringify({ error: MARKERS[7] }) } },
  });
  vm.runInContext("loadAll(); undefined", h.sandbox);
  vm.runInContext(`loadRunDetail(${JSON.stringify(MARKERS[2])}); undefined`, h.sandbox);
  vm.runInContext("loadDiagnostics(); undefined", h.sandbox);
  await h.untilSettled(() => uiStateOf(h) === "authenticated" && h.handlerForLabel("Cancel run") !== undefined, "hostile data rendered");
  assert.equal(h.listeners["#rereview:click"]?.length, 1);
  await h.listeners["#rereview:click"]![0]!();
  await h.untilSettled(() => MARKERS.every((x) => h.textData.some((t) => t.includes(x))), "marker renders");
  // Drive the run-detail cancel button BY LABEL: the shell also creates a
  // sign-out control, and firing every button handler would end the session
  // and clear the panels this test is reading.
  const cancelHostile = h.handlerForLabel("Cancel run");
  assert.ok(cancelHostile, "the hostile run detail renders its cancel control");
  await cancelHostile();
  await h.untilSettled(() => h.paths.some((path) => path.endsWith("/cancel")), "hostile detail cancel request");
  for (const marker of MARKERS) assert.ok(h.textData.some((x) => x.includes(marker)), marker);
  for (const write of h.propertyWrites) {
    for (const marker of MARKERS) assert.ok(!String(write.value).includes(marker));
  }
  assert.ok(h.textData.includes("hostile-run-state"));
  assert.ok(h.textData.includes("hostile-detail-state"));
  assert.ok(h.containerText("overview-failures").includes(MARKERS[11]), "actionable-failures list must render the failure marker");
  assert.ok(h.containerText("runs").includes(MARKERS[11]), "runs-row failure column must render the failure marker");
  assert.ok(h.paths.some((path) => path.endsWith("/cancel")), "cancel button must call the cancel API");
  assert.ok(h.propertyWrites.some((write) => write.prop === "className" && write.value === "chip"));
  assert.ok(!h.propertyWrites.some((write) => String(write.value).includes("hostile-run-state")), "API run state must never enter a property write");
  assert.ok(!h.propertyWrites.some((write) => String(write.value).includes("hostile-detail-state")), "API detail state must never enter a property write");
  assert.deepEqual(h.attributeCalls, []);
});
test("ui states: empty, auth, offline, pagination, and mutation feedback", async () => {
  const h = harness({
    payloads: {
      "/admin/status": { readiness: { components: [] }, queue: { depthByState: {}, activeWorkersByExecutor: {} }, adoption: { repositories: [] } },
      "/admin/runs?limit=50": { runs: [], nextCursor: "c2" },
      "/admin/runs?limit=50&cursor=c2": { runs: [] },
      "/admin/runs/active": { runId: "active", state: "running", usage: [], publication: { state: "none" } },
    },
    responses: {
      "/auth/config": { status: 200, body: '{"mode":"token"}' },
      "/admin/rereview": { status: 202, body: '{"jobId":"accepted-rereview-sentinel"}' },
      "/admin/runs/active/cancel": { status: 200, body: '{"cancelled":true}' },
      "/admin/runs/refused/cancel": { status: 409, body: '{"error":"cancel-refusal-sentinel"}' }
    },
  });
  vm.runInContext("loadAll(); undefined", h.sandbox);
  await h.untilSettled(() => h.textData.includes("No runs yet."), "empty runs");
  assert.ok(h.textData.includes("No runs yet."));
  await h.listeners["#runs-next:click"]![0]!();
  await h.untilSettled(() => h.paths.includes("/admin/runs?limit=50&cursor=c2"), "next page");
  await h.listeners["#runs-prev:click"]![0]!();
  await h.untilSettled(() => h.paths.filter((x) => x === "/admin/runs?limit=50").length > 1, "previous page");
  assert.ok(h.paths.includes("/admin/runs?limit=50"));
  // A denied data route is a lost session: the shell hands the operator back
  // to the login screen with a reason, never a stale "Authorization required"
  // card inside the operations layout.
  const unauthorized = harness({ responses: { "/admin/status": { status: 401, body: '{"error":"no"}' }, "/admin/runs?limit=50": { status: 401, body: '{"error":"no"}' }, "/admin/diagnostics": { status: 401, body: '{"error":"no"}' } } });
  vm.runInContext("loadAll(); undefined", unauthorized.sandbox);
  await unauthorized.untilSettled(() => uiStateOf(unauthorized) === "unauthenticated" && unauthorized.textData.includes("The token was rejected."), "denied load returns to login");
  assert.equal(uiStateOf(unauthorized), "unauthenticated");
  assert.equal(vm.runInContext("token", unauthorized.sandbox), "");
  assert.ok(unauthorized.containerText("login-msg").includes("The token was rejected."));
  assert.ok(!unauthorized.textData.includes("ready"));
  const offline = harness({ reject: "/admin/status" });
  vm.runInContext("loadAll(); undefined", offline.sandbox);
  await offline.untilSettled(() => offline.textData.includes("Can't reach the controller"), "offline");
  assert.ok(offline.textData.includes("Can't reach the controller"));
  vm.runInContext("loadRunDetail('active'); undefined", h.sandbox);
  await h.untilSettled(() => h.handlerForLabel("Cancel run") !== undefined, "cancel registration");
  await h.handlerForLabel("Cancel run")!();
  await h.untilSettled(() => h.paths.includes("/admin/runs/active/cancel"), "cancel request");
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.textData.includes("Cancellation accepted."));
  const rereview = h.listeners["#rereview:click"]![0]!;
  await rereview();
  await h.untilSettled(() => h.textData.includes("Rereview accepted."), "rereview accepted");
  assert.ok(h.textData.includes("Rereview accepted."));
  const refused = harness({ responses: { "/admin/rereview": { status: 409, body: '{"error":"refused-rereview-sentinel"}' } } });
  await bootSettled(refused);
  authenticate(refused);
  await refused.listeners["#rereview:click"]![0]!();
  await refused.untilSettled(() => refused.textData.includes("Rereview was refused."), "rereview refusal");
  assert.ok(refused.paths.includes("/admin/rereview"));
  assert.ok(refused.textData.some((x) => x.includes("HTTP 409")));
  // The controller's own reason reaches the operator, not a bare status.
  assert.ok(refused.textData.some((x) => x.includes("refused-rereview-sentinel")));
  const cancelRefused = harness({ payloads: { "/admin/runs/refused": { runId: "refused", state: "running", usage: [], publication: {} } }, responses: { "/auth/config": { status: 200, body: '{"mode":"token"}' }, "/admin/runs/refused/cancel": { status: 409, body: '{"error":"cancel-refusal-sentinel"}' } } });
  await bootSettled(cancelRefused);
  authenticate(cancelRefused);
  vm.runInContext("loadRunDetail('refused'); undefined", cancelRefused.sandbox);
  await cancelRefused.untilSettled(() => cancelRefused.paths.includes("/admin/runs/refused"), "cancel refusal detail");
  await cancelRefused.untilSettled(() => cancelRefused.handlerForLabel("Cancel run") !== undefined, "cancel refusal button");
  await cancelRefused.handlerForLabel("Cancel run")!();
  await cancelRefused.untilSettled(() => cancelRefused.paths.includes("/admin/runs/refused/cancel"), "cancel refusal request");
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(cancelRefused.textData.some((x) => x.includes("HTTP 409")));
  assert.ok(!cancelRefused.propertyWrites.some((write) => String(write.value).includes("cancel-refusal-sentinel")));
  assert.ok(cancelRefused.textData.includes("Cancellation was refused."));
  assert.ok(cancelRefused.textData.some((x) => x.includes("cancel-refusal-sentinel")));
  // #1977: the theme button cycles the shared msTheme controller's
  // preference (system -> dark -> light -> system) and mirrors it in the
  // button label; the controller itself owns the DOM class and storage.
  const theme = h.listeners["#theme:click"]![0]!;
  await theme({ currentTarget: h.elements.get("theme")!.proxy });
  assert.equal(h.msTheme.getPreference(), "dark", "the first click pins dark through the shared controller");
  assert.ok(h.containerText("theme").includes("Theme: dark"), "the theme button mirrors the preference");
  await theme({ currentTarget: h.elements.get("theme")!.proxy });
  assert.equal(h.msTheme.getPreference(), "light");
  await theme({ currentTarget: h.elements.get("theme")!.proxy });
  assert.equal(h.msTheme.getPreference(), "system", "the cycle returns to system");
  await h.handlerForLabel("Back to runs")!();
  assert.equal(h.elements.get("view-runs")!.raw.className, "view view-active", "back must re-activate the runs view");
  assert.equal(h.elements.get("view-run")!.raw.className, "view", "back must deactivate the run view");
  const beforeRefresh = h.paths.filter((path) => path === "/admin/runs?limit=50").length;
  await h.listeners["#runs-refresh:click"]![0]!();
  await h.untilSettled(() => h.paths.filter((path) => path === "/admin/runs?limit=50").length > beforeRefresh, "refresh runs");
  const denied = harness({ confirm: () => false, payloads: { "/admin/runs/active": { runId: "active", state: "running", usage: [], publication: {} } } });
  vm.runInContext("loadRunDetail('active'); undefined", denied.sandbox);
  await denied.untilSettled(() => denied.handlerForLabel("Cancel run") !== undefined, "confirm-refused cancel button");
  await denied.handlerForLabel("Cancel run")!();
  await denied.listeners["#rereview:click"]![0]!();
  assert.ok(!denied.paths.some((path) => path.endsWith("/cancel") || path === "/admin/rereview"));
  assert.ok(!denied.textData.some((text) => ["Cancellation accepted.", "Rereview accepted.", "was not accepted", "was refused"].some((value) => text.includes(value))));
});
test("#1977: the login screen theme button cycles through the shared controller", async () => {
  const h = harness();
  await bootSettled(h);
  const loginTheme = h.listeners["#theme-login:click"]![0]!;
  await loginTheme({ currentTarget: h.elements.get("theme-login")!.proxy });
  assert.equal(h.msTheme.getPreference(), "dark", "the login theme button pins dark");
  assert.ok(h.containerText("theme-login").includes("Theme: dark"), "the login button mirrors the preference");
  assert.ok(h.containerText("theme").includes("Theme: dark"), "the shell button mirrors the same preference");
  await loginTheme({ currentTarget: h.elements.get("theme-login")!.proxy });
  assert.equal(h.msTheme.getPreference(), "light");
  await loginTheme({ currentTarget: h.elements.get("theme-login")!.proxy });
  assert.equal(h.msTheme.getPreference(), "system", "the cycle returns to system");
});
test("the controller's refusal reason reaches the operator (409)", async () => {
  const h = harness({
    responses: { "/admin/rereview": { status: 409, body: JSON.stringify({ error: "request refused", detail: "the repository is not adopted for review" }) } },
  });
  await bootSettled(h);
  authenticate(h);
  await h.listeners["#rereview:click"]![0]!();
  await h.untilSettled(() => h.textData.includes("Rereview was refused."), "rereview refusal");
  assert.ok(h.paths.includes("/admin/rereview"), "a well-formed request reaches the controller");
  const feedback = h.containerText("rereview-msg");
  assert.ok(feedback.includes("Rereview was refused."), feedback);
  assert.ok(feedback.includes("the repository is not adopted for review"), feedback);
});

test("a refused cancellation shows the controller's reason (409)", async () => {
  const h = harness({
    payloads: { "/admin/runs/refused": { runId: "refused", state: "running", usage: [], publication: {} } },
    responses: { "/admin/runs/refused/cancel": { status: 409, body: JSON.stringify({ error: "cancellation refused", detail: "the run has no queued generation" }) } },
  });
  await bootSettled(h);
  authenticate(h);
  vm.runInContext("loadRunDetail('refused'); undefined", h.sandbox);
  await h.untilSettled(() => h.handlerForLabel("Cancel run") !== undefined, "cancel refusal button");
  await h.handlerForLabel("Cancel run")!();
  await h.untilSettled(() => h.paths.includes("/admin/runs/refused/cancel"), "cancel refusal request");
  await h.untilSettled(() => h.textData.includes("Cancellation was refused."), "cancel refusal headline");
  assert.ok(h.textData.some((x) => x.includes("the run has no queued generation")));
  assert.ok(!h.propertyWrites.some((write) => String(write.value).includes("the run has no queued generation")));
});

test("a cancellation whose publication is in flight is reported as undetermined (202)", async () => {
  // The controller registered the cancellation, but the publication was
  // already in flight: the run may still end published. The dashboard
  // must NOT report the applied cancellation.
  const h = harness({
    payloads: { "/admin/runs/pending": { runId: "pending", state: "publishing", usage: [], publication: {} } },
    responses: {
      "/admin/runs/pending/cancel": {
        status: 202,
        body: JSON.stringify({ status: "cancellation-registered", detail: "the publication is already in flight" }),
      },
    },
  });
  await bootSettled(h);
  authenticate(h);
  vm.runInContext("loadRunDetail('pending'); undefined", h.sandbox);
  await h.untilSettled(() => h.handlerForLabel("Cancel run") !== undefined, "cancel pending button");
  await h.handlerForLabel("Cancel run")!();
  await h.untilSettled(() => h.paths.includes("/admin/runs/pending/cancel"), "cancel pending request");
  await h.untilSettled(() => h.textData.includes("Cancellation registered; the outcome is undetermined."), "cancel pending headline");
  assert.ok(h.textData.some((x) => x.includes("the publication is already in flight")), "the controller's reason reaches the operator");
  assert.ok(!h.textData.includes("Cancellation accepted."), "an undetermined cancellation is never reported as applied");
});

test("#1774: a blank rereview reason still POSTs, sent as an empty string", async () => {
  const h = harness({ form: { reason: "   " }, responses: { "/admin/rereview": { status: 202, body: '{"jobId":"blank-reason-sentinel"}' } } });
  await bootSettled(h);
  authenticate(h);
  await h.listeners["#rereview:click"]![0]!();
  await h.untilSettled(() => h.textData.includes("Rereview accepted."), "blank-reason rereview accepted");
  const posts = h.requestBodies.filter((entry) => entry.path === "/admin/rereview");
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0]!.body), { prKey: "owner/repo#7", reason: "" });
});

test("an invalid rereview form never reaches the controller", async () => {
  const badKey = harness({ form: { prKey: "owner/repo" } });
  await badKey.listeners["#rereview:click"]![0]!();
  assert.ok(!badKey.paths.includes("/admin/rereview"), "a malformed PR key never POSTs");
  assert.ok(badKey.containerText("rereview-msg").includes("The PR key must look like owner/repo#123."), badKey.containerText("rereview-msg"));
  const paddedKey = harness({ form: { prKey: "owner/repo#007" } });
  await paddedKey.listeners["#rereview:click"]![0]!();
  assert.ok(!paddedKey.paths.includes("/admin/rereview"), "a padded PR number never POSTs");
  assert.ok(paddedKey.containerText("rereview-msg").includes("The PR key must look like owner/repo#123."), paddedKey.containerText("rereview-msg"));
  // The client gate refuses what the controller's shape gate refuses: a
  // dot-only segment passes the charset but is no repository identity.
  const traversalKey = harness({ form: { prKey: "../..#7" } });
  await traversalKey.listeners["#rereview:click"]![0]!();
  assert.ok(!traversalKey.paths.includes("/admin/rereview"), "a traversal-shaped key never POSTs");
  assert.ok(traversalKey.containerText("rereview-msg").includes("The PR key must look like owner/repo#123."), traversalKey.containerText("rereview-msg"));
  // And the mirror positive: a dot-CONTAINING identity passes the client
  // gate, so a future over-tightened rule fails here, not at the controller.
  const dottedKey = harness({ form: { prKey: "owner.io/sub.name#7" }, responses: { "/admin/rereview": { status: 202, body: '{"jobId":"dotted-rereview-sentinel"}' } } });
  await bootSettled(dottedKey);
  authenticate(dottedKey);
  await dottedKey.listeners["#rereview:click"]![0]!();
  assert.ok(dottedKey.paths.includes("/admin/rereview"), "a dotted repository identity is not refused by the form gate");
});

test("state chip whitelist covers every lifecycle state", () => {
  const actual = vm.runInContext("({ queued: stateChipClass('queued'), starting: stateChipClass('starting'), running: stateChipClass('running'), publishing: stateChipClass('publishing'), completed: stateChipClass('completed'), failed: stateChipClass('failed'), cancelled: stateChipClass('cancelled'), superseded: stateChipClass('superseded'), unknown: stateChipClass('unrecognized') })", harness().sandbox);
  for (const state of ["queued", "starting", "running", "publishing", "completed", "failed", "cancelled", "superseded"]) {
    assert.ok(actual[state].includes("chip") && actual[state].includes(state), state);
  }
  assert.equal(actual.unknown, "chip");
});
test("auth and redaction are covered", async (t) => {
  const f = await listening(true, "admin-secret", { diagnostics: async () => ({ model_key: "sk-abcdefghijklmnop", region: "eu-central" }) });
  t.after(() => f.server.close());
  const r = await fetch(f.base + "/admin/diagnostics", { headers: { authorization: "Bearer admin-secret" } });
  assert.equal(r.status, 200);
  const body = await r.text();
  assert.doesNotMatch(body, /sk-abcdefghijklmnop/);
  assert.match(body, /REDACTED/);
  for (const banned of ["sk-", "unredact", "decrypt", "atob(", "eval("]) {
    assert.ok(!DASHBOARD_HTML.includes(banned));
    assert.ok(!DASHBOARD_JS.includes(banned));
  }
  assert.equal((await fetch(f.base + "/admin/diagnostics")).status, 401);
  assert.equal((await fetch(f.base + "/dashboard")).status, 200);
});
test("OIDC logout: a refused logout keeps the signed-in identity; a 401 signs out", async () => {
  const responses = (logout: { status: number; body: string }) => ({
    "/auth/config": { status: 200, body: '{"mode":"oidc"}' },
    "/auth/session": { status: 200, body: '{"authenticated":true,"subject":"sub-1","csrfToken":"csrf-1"}' },
    "/auth/logout": logout,
  });
  // Server-side refusal (e.g. store error): the UI stays signed in and says so.
  const refused = harness({ responses: responses({ status: 500, body: '{"error":"logout-refused"}' }) });
  await refused.untilSettled(() => refused.containerText("auth").includes("sub-1"), "oidc identity renders");
  const refusedClicks = refused.listeners["button:click"]!;
  await refusedClicks[refusedClicks.length - 1]!();
  await refused.untilSettled(() => refused.containerText("auth").includes("Sign out failed"), "refusal note renders");
  assert.ok(refused.containerText("auth").includes("sub-1"));
  // A 401 means the session is already gone: the UI returns to sign-in.
  const expired = harness({ responses: responses({ status: 401, body: '{"error":"unauthorized"}' }) });
  await expired.untilSettled(() => expired.containerText("auth").includes("sub-1"), "oidc identity renders");
  const expiredClicks = expired.listeners["button:click"]!;
  await expiredClicks[expiredClicks.length - 1]!();
  await expired.untilSettled(() => expired.containerText("login-form").includes("Sign in"), "sign-in screen renders");
  assert.ok(!expired.containerText("auth").includes("sub-1"), "the signed-in header identity leaves the DOM");
  assert.equal(uiStateOf(expired), "unauthenticated");
});

test("#1771: the unauthenticated screen is one login card, not the operations shell", async () => {
  assert.match(DASHBOARD_HTML, /id="shell" class="hidden"/, "the served shell starts hidden until identity is proven");
  assert.ok(!DASHBOARD_HTML.includes("Connect to load"), "the served shell carries no data-panel placeholder");
  const h = harness();
  assert.equal(uiStateOf(h), "restoring", "boot starts on the session-restore screen");
  await bootSettled(h);
  assert.equal(uiStateOf(h), "unauthenticated");
  assert.equal(h.elements.get("shell")!.raw.className, "hidden", "the operations shell stays hidden before identity is proven");
  assert.equal(h.elements.get("screen-restoring")!.raw.className, "screen hidden", "the restore screen hands over exactly once");
  assert.equal(h.elements.get("screen-login")!.raw.className, "screen");
  assert.deepEqual(h.paths, ["/auth/config"], "no data route is fetched before identity is proven");
  assert.ok(h.containerText("login-form").includes("Enter the admin bearer token for this controller."), "the login card names the available auth method");
  assert.ok(!h.textData.some((x) => x.includes("Connect to load")), "no data-panel placeholder renders unauthenticated");
  await h.listeners["#rereview:click"]![0]!();
  assert.ok(!h.paths.includes("/admin/rereview"), "a hidden shell never mutates");
});

test("#1771: token sign-in pins unauthenticated -> authenticating -> authenticated", async () => {
  const h = harness();
  await bootSettled(h);
  vm.runInContext("document.getElementById('token').value = 'pasted-admin-token'; undefined", h.sandbox);
  const signIn = h.handlerForLabel("Sign in");
  assert.ok(signIn, "the token login card offers a Sign in button");
  const pending = signIn();
  assert.equal(uiStateOf(h), "authenticating", "the in-flight sign-in is its own state");
  assert.equal(h.elements.get("token")!.raw.value, "", "the pasted credential leaves the DOM when the request starts");
  await pending;
  assert.equal(uiStateOf(h), "authenticated");
  assert.equal(h.elements.get("shell")!.raw.className, "");
  assert.equal(h.elements.get("screen-login")!.raw.className, "screen hidden");
  assert.ok(h.paths.includes("/admin/status"), "the dashboard loads from the sign-in, no second click");
  assert.ok(h.containerText("auth").includes("Signed in with a bearer token"));
});

test("#1771: a rejected token stays on the login screen with a reason", async () => {
  const h = harness({
    responses: {
      "/admin/status": { status: 401, body: '{"error":"unauthorized"}' },
      "/admin/runs?limit=50": { status: 401, body: '{"error":"unauthorized"}' },
      "/admin/diagnostics": { status: 401, body: '{"error":"unauthorized"}' },
    },
  });
  await bootSettled(h);
  vm.runInContext("document.getElementById('token').value = 'wrong-token'; undefined", h.sandbox);
  await h.handlerForLabel("Sign in")!();
  assert.equal(uiStateOf(h), "unauthenticated");
  assert.equal(h.elements.get("shell")!.raw.className, "hidden", "a rejected sign-in never opens the shell");
  assert.equal(vm.runInContext("token", h.sandbox), "", "the rejected credential is forgotten");
  assert.ok(h.containerText("login-msg").includes("The token was rejected."));
});

test("#1771: token-mode sign out and a 403 mid-session both return to login", async () => {
  const h = harness();
  await bootSettled(h);
  authenticate(h);
  assert.equal(uiStateOf(h), "authenticated");
  await h.handlerForLabel("Sign out")!();
  assert.equal(uiStateOf(h), "unauthenticated", "signing out returns to the login card");
  assert.equal(vm.runInContext("token", h.sandbox), "", "the in-memory credential is forgotten");
  assert.equal(h.elements.get("shell")!.raw.className, "hidden");
  const forbidden = harness({ responses: { "/admin/diagnostics": { status: 403, body: '{"error":"forbidden"}' } } });
  await bootSettled(forbidden);
  authenticate(forbidden);
  vm.runInContext("loadDiagnostics(); undefined", forbidden.sandbox);
  await forbidden.untilSettled(() => uiStateOf(forbidden) === "unauthenticated", "403 is a denial like 401");
  assert.ok(forbidden.containerText("login-msg").includes("The controller rejected the credentials."));
});

test("#1771: a live OIDC session restores automatically and a later 401 returns to login", async () => {
  const h = harness({
    payloads: {
      "/admin/status": { readiness: { components: [] }, queue: { depthByState: {}, activeWorkersByExecutor: {} }, adoption: { repositories: [] } },
      "/admin/runs?limit=50": { runs: [{ runId: "r-restore-1", state: "completed" }], nextCursor: "c2" },
      "/admin/diagnostics": {},
    },
    responses: {
      "/auth/config": { status: 200, body: '{"mode":"oidc"}' },
      "/auth/session": { status: 200, body: '{"authenticated":true,"subject":"sub-9","csrfToken":"csrf-9"}' },
      "/admin/runs?limit=50&cursor=c2": { status: 401, body: '{"error":"session expired"}' },
    },
  });
  await h.untilSettled(() => uiStateOf(h) === "authenticated" && h.containerText("overview-failures").includes("No recent failures."), "oidc session restores with no Connect action");
  assert.ok(h.paths.includes("/admin/status"), "the dashboard loads automatically after the restore");
  assert.ok(h.containerText("auth").includes("sub-9"));
  assert.equal(vm.runInContext("csrfToken", h.sandbox), "csrf-9");
  assert.equal(h.elements.get("screen-login")!.raw.className, "screen hidden");
  assert.ok(h.containerText("runs").includes("r-restore-1"));
  // Semantic empty states for genuinely empty datasets, distinct from any
  // unauthenticated or unloaded look.
  assert.ok(h.containerText("overview-failures").includes("No recent failures."));
  assert.ok(h.containerText("status").includes("No active workers."));
  assert.ok(h.containerText("status").includes("No adopted repositories."));
  assert.ok(h.containerText("diagnostics").includes("No diagnostics available."));
  await h.listeners["#runs-next:click"]![0]!();
  await h.untilSettled(() => uiStateOf(h) === "unauthenticated", "a 401 mid-session returns to login");
  assert.equal(h.elements.get("shell")!.raw.className, "hidden");
  assert.equal(h.containerText("runs"), "", "stale run rows do not survive the session loss");
  assert.equal(vm.runInContext("csrfToken", h.sandbox), "", "the session material is forgotten");
  assert.ok(h.containerText("login-msg").includes("Your session expired. Sign in again."));
});

test("#1771: all-503 answers never prove the sign-in and open the shell", async () => {
  // An unconfigured controller answers 503 BEFORE checking any credential,
  // and a proxy fails the same way: three of them prove nothing, so the
  // operator returns to the login card with an unavailable reason and the
  // token is forgotten.
  const h = harness({
    responses: {
      "/auth/config": { status: 200, body: '{"mode":"token"}' },
      "/admin/status": { status: 503, body: '{"error":"not configured"}' },
      "/admin/runs?limit=50": { status: 503, body: '{"error":"not configured"}' },
      "/admin/diagnostics": { status: 503, body: '{"error":"not configured"}' },
    },
  });
  await bootSettled(h);
  vm.runInContext("document.getElementById('token').value = 'unproven-token'; undefined", h.sandbox);
  const signIn = h.handlerForLabel("Sign in");
  assert.ok(signIn, "the token login card offers a Sign in button");
  const pending = signIn();
  assert.equal(uiStateOf(h), "authenticating");
  assert.equal(h.elements.get("token")!.raw.disabled, true, "no second credential can be typed mid-sign-in");
  await pending;
  assert.equal(uiStateOf(h), "unauthenticated", "503s prove nothing: the shell never opens");
  assert.equal(h.elements.get("shell")!.raw.className, "hidden");
  assert.equal(vm.runInContext("token", h.sandbox), "", "the unproven credential is forgotten");
  assert.equal(vm.runInContext("authProven", h.sandbox), false);
  assert.ok(h.containerText("login-msg").includes("The controller could not verify the sign-in."), h.containerText("login-msg"));
  // Recovery is a rebuilt card: the disabled in-flight field is not re-enabled
  // in place, and a fresh field takes the retry.
  const fields = h.created.filter((node) => node.type === "password");
  assert.equal(fields.length, 2, "the failed sign-in rebuilds the login card with a fresh field");
  assert.equal(fields[0].disabled, true, "the in-flight field stays disabled");
  assert.equal(fields[1].disabled, false, "the fresh field accepts a retry");
});

test("#1771: mixed 5xx and network failures never prove the sign-in", async () => {
  const h = harness({
    reject: "/admin/diagnostics",
    responses: {
      "/auth/config": { status: 200, body: '{"mode":"token"}' },
      "/admin/status": { status: 502, body: "" },
      "/admin/runs?limit=50": { status: 503, body: "" },
    },
  });
  await bootSettled(h);
  vm.runInContext("document.getElementById('token').value = 'unproven-token'; undefined", h.sandbox);
  await h.handlerForLabel("Sign in")!();
  assert.equal(uiStateOf(h), "unauthenticated", "a mixed failure is not an authentication");
  assert.equal(h.elements.get("shell")!.raw.className, "hidden");
  assert.equal(vm.runInContext("token", h.sandbox), "", "the unproven credential is forgotten");
  assert.ok(h.containerText("login-msg").includes("The controller could not verify the sign-in."), h.containerText("login-msg"));
});

test("#1771: one authenticated 2xx proves the sign-in and survives later data errors", async () => {
  const h = harness({
    responses: {
      "/auth/config": { status: 200, body: '{"mode":"token"}' },
      "/admin/runs?limit=50": { status: 503, body: "" },
      "/admin/diagnostics": { status: 503, body: "" },
    },
  });
  await bootSettled(h);
  vm.runInContext("document.getElementById('token').value = 'proven-token'; undefined", h.sandbox);
  await h.handlerForLabel("Sign in")!();
  assert.equal(uiStateOf(h), "authenticated", "a 2xx from a data route proves the token");
  assert.equal(vm.runInContext("token", h.sandbox), "proven-token", "the proven credential is kept");
  assert.ok(h.containerText("runs").includes("Controller request failed"), "the failing panel renders its error inside the shell");
  // A proven session refreshes through ordinary data errors without being
  // pulled back to the login card.
  vm.runInContext("loadAll(); undefined", h.sandbox);
  await h.untilSettled(() => h.textData.filter((x) => x === "Controller request failed").length >= 6, "second refresh settles");
  assert.equal(uiStateOf(h), "authenticated", "a proven session survives ordinary data errors");
});

test("#1771: session loss clears mutation feedback, form fields, and pagination", async () => {
  const h = harness({
    payloads: {
      "/admin/runs?limit=50": { runs: [{ runId: "r1", state: "completed" }], nextCursor: "c2" },
      "/admin/runs?limit=50&cursor=c2": { runs: [{ runId: "r2", state: "completed" }] },
    },
    responses: {
      "/admin/rereview": { status: 202, body: '{"jobId":"prior-session-job"}' },
      "/admin/runs/blocked": { status: 401, body: '{"error":"unauthorized"}' },
    },
  });
  await bootSettled(h);
  authenticate(h);
  vm.runInContext("loadAll(); undefined", h.sandbox);
  await h.untilSettled(() => h.containerText("overview-runs").includes("r1"), "first page renders");
  // Leave a mutation receipt, typed inputs, a second page, and the run view
  // behind from this session.
  await h.listeners["#rereview:click"]![0]!();
  await h.untilSettled(() => h.containerText("rereview-msg").includes("Rereview accepted."), "rereview receipt");
  await h.untilSettled(() => h.containerText("rereview-msg").includes("prior-session-job"), "prior job id renders");
  await h.listeners["#runs-next:click"]![0]!();
  await h.untilSettled(() => h.paths.includes("/admin/runs?limit=50&cursor=c2"), "second page");
  await h.handlerForLabel("View")!();
  assert.equal(h.elements.get("view-run")!.raw.className, "view view-active");
  vm.runInContext("loadRunDetail('blocked'); undefined", h.sandbox);
  await h.untilSettled(() => uiStateOf(h) === "unauthenticated", "the 401 ends the session");
  assert.equal(h.containerText("rereview-msg"), "", "the prior session's mutation feedback is gone");
  assert.equal(h.elements.get("rereview-key")!.raw.value, "", "the prior session's PR key is gone");
  assert.equal(h.elements.get("rereview-reason")!.raw.value, "", "the operator's typed reason is gone");
  assert.equal(vm.runInContext("cursorStack.length", h.sandbox), 0, "the pagination cursor stack is reset");
  assert.equal(vm.runInContext("currentCursor", h.sandbox), "");
  assert.equal(vm.runInContext("nextCursor", h.sandbox), "");
  assert.equal(h.elements.get("runs-prev")!.raw.disabled, true);
  assert.equal(h.elements.get("runs-next")!.raw.disabled, true);
  assert.equal(h.elements.get("view-overview")!.raw.className, "view view-active", "navigation returns to the overview");
  assert.equal(h.elements.get("view-run")!.raw.className, "view");
});

test("the §13 source offer route answers the configured URL, or the honest unconfigured state", async (t) => {
  const configured = await listening(true, "admin-secret", { sourceOfferUrl: () => "https://source.example.test/fork" });
  t.after(() => configured.server.close());
  const unconfigured = await listening(true, "admin-secret", { sourceOfferUrl: () => "" });
  t.after(() => unconfigured.server.close());
  const headers = { authorization: "Bearer admin-secret" };
  const a = await fetch(configured.base + "/admin/source-offer", { headers });
  assert.equal(a.status, 200);
  assert.deepEqual(await a.json(), { sourceOfferUrl: "https://source.example.test/fork" });
  const b = await fetch(unconfigured.base + "/admin/source-offer", { headers });
  assert.equal(b.status, 200);
  assert.deepEqual(await b.json(), { sourceOfferUrl: "" });
});

test("the dashboard shell renders the §13 source offer prominently, and honestly when unconfigured", () => {
  assert.match(DASHBOARD_HTML, /<div id="source-offer" class="card"><\/div>/);
  // Prominent: the offer card sits at the top of the overview, ahead of the status grid.
  assert.ok(
    DASHBOARD_HTML.indexOf('id="source-offer"') < DASHBOARD_HTML.indexOf('id="status"'),
    "the source offer renders ahead of the operational status grid",
  );
  assert.match(DASHBOARD_JS, /BASE \+ "admin\/source-offer"/);
  assert.match(DASHBOARD_JS, /function renderSourceOffer/);
  // The unconfigured state says so plainly; it never advertises a substitute URL.
  assert.match(DASHBOARD_JS, /No source offer configured/);
  assert.match(DASHBOARD_JS, /the upstream source is never advertised in its place/);
  // The link is only built for an http(s) shape, and the value reaches the page as text.
  assert.match(DASHBOARD_JS, /link\.href = url/);
  assert.match(DASHBOARD_JS, /text\(link, url\)/);
  assert.match(DASHBOARD_JS, /link\.rel = "noopener noreferrer"/);
});
