/**
 * #1977 packaged-artifact coverage: the built controller distribution must
 * carry and serve the verified Misospace UI assets (dashboard CSS and theme
 * script), and the controller image must ship that same bundle.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import {
  DASHBOARD_HTML,
  MISOSPACE_UI_MANIFEST,
  MISOSPACE_UI_PRIMITIVES_CSS,
  MISOSPACE_UI_THEME_JS,
  MISOSPACE_UI_TOKENS_CSS,
} from "../src/admin/dashboard.js";

/**
 * esbuild's minify stores the vendored template literals with backslash,
 * backtick, and `${` escaped and every non-ASCII code point escaped (\xNN
 * up to U+00FF, \uNNNN, \u{...} above) in uppercase hex. Rebuild that form
 * from a source constant so exact inclusion proves the shipped bytes.
 */
function bundleForm(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\") { out += "\\\\"; continue; }
    if (ch === "`") { out += "\\`"; continue; }
    if (ch === "$" && text[i + 1] === "{") { out += "\\${"; i++; continue; }
    const cp = text.codePointAt(i)!;
    if (cp > 0xffff) { out += "\\u{" + cp.toString(16).toUpperCase() + "}"; i++; continue; }
    if (cp > 0xff) { out += "\\u" + cp.toString(16).toUpperCase().padStart(4, "0"); continue; }
    if (cp > 0x7f) { out += "\\x" + cp.toString(16).toUpperCase().padStart(2, "0"); continue; }
    out += ch;
  }
  return out;
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createNetServer();
    probe.on("error", rejectPort);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address() as AddressInfo;
      probe.close(() => resolvePort(address.port));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

test("#1977: the built distribution carries the verified Misospace UI assets", () => {
  const bundle = readFileSync(resolve("dist/index.js"), "utf8");
  // The independent integrity anchors ship: every published v0.1.0 digest.
  for (const [file, digest] of Object.entries(MISOSPACE_UI_MANIFEST.files)) {
    assert.ok(bundle.includes(digest), `${file} digest pin must ship in the distribution`);
  }
  assert.ok(bundle.includes(MISOSPACE_UI_MANIFEST.archiveDigest), "the pinned archive digest must ship in the distribution");
  // The verified asset bytes themselves ship — not a fragment: the exact
  // bundle-stored form of each vendored constant is included.
  const assets: ReadonlyArray<readonly [string, string]> = [
    ["design/tokens.css", MISOSPACE_UI_TOKENS_CSS],
    ["design/primitives.css", MISOSPACE_UI_PRIMITIVES_CSS],
    ["design/theme.js", MISOSPACE_UI_THEME_JS],
  ];
  for (const [file, asset] of assets) {
    assert.ok(bundle.includes(bundleForm(asset)), `${file} bytes must ship in the distribution`);
  }
  // The shell and its theme-script wiring ship with the bundle.
  assert.ok(bundle.includes("<!doctype html>"), "the dashboard shell must ship in the distribution");
  assert.ok(bundle.includes("/dashboard/theme.js"), "the theme-script route must ship in the distribution");
});

/** #1977: the issue requires the verified assets to ship in the controller
 * distribution AND image. The image builds `dist/index.js` from this source
 * tree and the runtime stage ships that exact bundle into both targets, so
 * the image leg of the chain is a structural pin; the exec-form ENTRYPOINT
 * and CMD contract is pinned in deploy-packaging.test.ts. */
test("#1977: the controller image ships the verified bundle", () => {
  const dockerfile = readFileSync("deploy/images/Dockerfile", "utf8");
  assert.match(dockerfile, /^RUN npm run build$/m, "the image build stage must produce dist/index.js from the source tree");
  assert.match(
    dockerfile,
    /^COPY --from=build \/build\/dist\/index\.js \/app\/dist\/index\.js$/m,
    "the runtime stage must ship the verified bundle into the image",
  );
  const inherited = dockerfile.split("\n").filter((line) => /^FROM runtime AS (controller|worker)$/.test(line));
  assert.equal(inherited.length, 2, "both image targets must inherit the runtime stage that ships the bundle");
});

/** The serving leg needs the real controller entrypoint (the only shipped
 * surface that serves the admin listener), which requires the PostgreSQL
 * control plane — the same disposable-server gate as the #736 conformance
 * battery. CI provisions one; without a DSN the test SKIPS (that skip is a
 * LOCAL state, not a pass). */
const DSN = process.env["PR_REVIEWER_TEST_PG_DSN"] ?? "";
const pgTest = DSN === "" ? test.skip : test;

const PACKAGED_INSTANCE_CONFIG = `version: 1
model-profiles:
  - name: fast
    endpoint: http://127.0.0.1:9/v1
    api-format: openai
    model: test-model
    credential: model-cred
default-model-profile: fast
executor-profiles:
  - name: local-dev
    kind: local
    local:
      command: /bin/true
      args: []
default-executor-profile: local-dev
evidence-profiles:
  - name: default
    providers-file: /tmp/providers.json
default-evidence-profile: default
forges:
  - name: primary
    kind: forgejo
    endpoint: http://127.0.0.1:9
    credential: forge-cred
adoption:
  mode: all_allowed
  discovered-default: adopt
queue:
  max-concurrent-reviews: 2
`;

const SERVED_STYLE_PIN = "sha256-JqmjWftQ2YrMShkI8Z9qXZ42KkeMcEA3nDuFO2dvF8g=";
const SERVED_CSP = `default-src 'none'; script-src 'self'; connect-src 'self'; style-src '${SERVED_STYLE_PIN}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

pgTest("#1977: the built controller serves the verified dashboard assets", async (t) => {
  // The scratch database isolates this run from the #736 battery, which
  // TRUNCATEs the shared database in a parallel file.
  const scratch = `cp_packaged_ui_${process.pid}_${Date.now()}`;
  const admin = new Pool({ connectionString: DSN });
  const url = new URL(DSN);
  url.pathname = `/${scratch}`;
  const scratchDsn = url.toString();
  await admin.query(`DROP DATABASE IF EXISTS ${scratch}`);
  await admin.query(`CREATE DATABASE ${scratch}`);

  let dir: string | undefined;
  let child: ChildProcess | undefined;
  let exited: Promise<number | null> | undefined;
  let code: number | null | undefined;
  // Register cleanup before the remaining setup so a failure partway through
  // still drops the scratch database and removes the temp directory.
  t.after(async () => {
    if (child !== undefined && exited !== undefined && code === undefined) {
      child.kill("SIGTERM");
      const stopped = await Promise.race([exited, sleep(10_000).then(() => "timeout" as const)]);
      if (stopped === "timeout") {
        child.kill("SIGKILL");
        await exited;
      }
    }
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${scratch}`);
    } catch {
      // A lingering connection from a failed run must not mask the result;
      // the scratch database is disposable either way.
    }
    await admin.end();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  });

  dir = mkdtempSync(join(tmpdir(), "ctl-packaged-ui-"));
  const configPath = join(dir, "instance.yaml");
  writeFileSync(configPath, PACKAGED_INSTANCE_CONFIG, "utf8");
  const adminPort = await freePort();
  const spawned = spawn(process.execPath, [resolve("dist/index.js"), "controller"], {
    cwd: dir,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: dir,
      PR_REVIEWER_INSTANCE_CONFIG: configPath,
      PR_REVIEWER_CONTROL_PLANE_URL: scratchDsn,
      PR_REVIEWER_DURABLE_STATE_DIR: join(dir, "state"),
      PR_REVIEWER_RUNS_ROOT: join(dir, "runs"),
      PR_REVIEWER_WORKSPACE_CACHE_ROOT: join(dir, "cache"),
      PR_REVIEWER_CREDENTIAL_MODEL_CRED: "sk-test-model-material",
      FORGEJO_TOKEN: "forgejo-token",
      PR_REVIEWER_ADMIN_PORT: String(adminPort),
      PR_REVIEWER_ADMIN_TOKEN: "packaged-admin-token",
      PR_REVIEWER_ADMIN_DASHBOARD: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = spawned;
  let stderr = "";
  spawned.stderr.setEncoding("utf8");
  spawned.stderr.on("data", (chunk: string) => { stderr += chunk; });
  spawned.stdout.resume();
  exited = new Promise<number | null>((resolveExit) => spawned.on("exit", resolveExit));
  void exited.then((exitCode) => { code = exitCode; });

  // Readiness: the admin listener binds only after the control-plane
  // migrations prove the schema, so poll the shell itself.
  const deadline = Date.now() + 30_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (code !== undefined && code !== null) {
      assert.fail(`the built controller exited (code ${String(code)}) before serving the dashboard: ${stderr}`);
    }
    try {
      const probe = await fetch(`http://127.0.0.1:${adminPort}/dashboard`, { signal: AbortSignal.timeout(2_000) });
      if (probe.status === 200) { ready = true; break; }
    } catch {
      // not listening yet
    }
    await sleep(250);
  }
  assert.ok(ready, `the built controller did not serve the dashboard within budget: ${stderr}`);

  const shell = await fetch(`http://127.0.0.1:${adminPort}/dashboard`);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(shell.headers.get("content-security-policy"), SERVED_CSP);
  const shellBody = await shell.text();
  assert.equal(shellBody, DASHBOARD_HTML);
  // The served style block is exactly the CSS the CSP pin authorizes.
  const styleFrom = shellBody.indexOf("<style>") + "<style>".length;
  const styleTo = shellBody.indexOf("</style>", styleFrom);
  assert.ok(styleFrom > "<style>".length && styleTo > styleFrom, "the served shell must carry a style block");
  const styleHash = `sha256-${createHash("sha256").update(shellBody.slice(styleFrom, styleTo), "utf8").digest("base64")}`;
  assert.equal(styleHash, SERVED_STYLE_PIN);
  // The vendored theme script serves byte-identical and hashes to the
  // published misospace/ui v0.1.0 digest.
  const theme = await fetch(`http://127.0.0.1:${adminPort}/dashboard/theme.js`);
  assert.equal(theme.status, 200);
  assert.equal(theme.headers.get("content-type"), "text/javascript; charset=utf-8");
  const themeBody = await theme.text();
  assert.equal(themeBody, MISOSPACE_UI_THEME_JS);
  const themeHash = `sha256-${createHash("sha256").update(themeBody, "utf8").digest("base64")}`;
  assert.equal(themeHash, MISOSPACE_UI_MANIFEST.files["design/theme.js"]);
  // The built controller honored the dashboard flag.
  assert.match(stderr, /dashboard=on/);

  // Graceful stop: SIGTERM drains and exits 0 (the production lifecycle).
  spawned.kill("SIGTERM");
  const stopResult = await Promise.race([exited, sleep(10_000).then(() => "timeout" as const)]);
  assert.equal(stopResult, 0, "the built controller did not stop gracefully within the budget");
});