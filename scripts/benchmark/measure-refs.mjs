#!/usr/bin/env node
/**
 * Version-to-version offline benchmark orchestrator.
 *
 * Takes a released ref and a candidate ref, builds each into its own
 * isolated tree (`git archive` — committed state only), bundles the
 * benchmark driver (scripts/benchmark/driver.mts) INTO each tree with
 * that tree's own esbuild, and runs both against the same loopback mock
 * model endpoint and the same recorded scenarios. Emits comparable
 * metrics: request count, context/first-request size, usage where the
 * runtime reports it, tool calls and repeated reads, engine wall-clock
 * timing, verdict/finding agreement, unnecessary-INCOMPLETE flags, and
 * provider cost (always null offline — see docs/benchmarking.md).
 *
 * No live model calls: the driver's only endpoint is its loopback mock.
 * No PR CI trigger: this is a manual command.
 *
 * Usage:
 *   node scripts/benchmark/measure-refs.mjs \
 *     [--released <ref>] [--candidate <ref>] [--out <dir>] \
 *     [--wire both|openai|anthropic] [--scenario name,name] [--keep]
 *
 * Defaults: --released = newest `source-v*` tag, --candidate = HEAD,
 * --wire = both, all recorded scenarios. Reports go to --out or a
 * timestamped directory under the system temp dir; ref trees are removed
 * afterwards unless --keep.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const DRIVER_SOURCE = path.join(HERE, "driver.mts");
const DRIVER_TIMEOUT_MS = 300_000;
const BUILD_TIMEOUT_MS = 600_000;

function fail(message) {
  process.stderr.write(`measure-refs: ${message}\n`);
  process.exit(1);
}

/** One report file, created exclusively: mode 0600, and an existing path is
 * refused rather than overwritten (wx is the race-safe guard; the startup
 * pre-check just refuses before spending a measurement run). */
function writeReportExclusive(reportPath, data) {
  try {
    fs.writeFileSync(reportPath, data, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err?.code === "EEXIST") fail(`refusing to overwrite existing report: ${reportPath}`);
    fail(`cannot write report ${reportPath}: ${err?.message ?? String(err)}`);
  }
}

function git(args, opts = {}) {
  return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts }).trim();
}

/** Hermetic child env: the operator's ambient forge/reviewer state must
 * never leak into a measurement run (the engine reads several
 * PR_REVIEWER_* and GITHUB_* keys). */
function hermeticEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("PR_REVIEWER_") || key.startsWith("GITHUB_") || key.startsWith("INPUT_")) continue;
    env[key] = value;
  }
  return env;
}

/** Does the tree's src reference a generated asset? (grep exit 1 = no match.) */
function srcImports(tree, needle) {
  try {
    return execFileSync("grep", ["-rl", needle, "src"], { cwd: tree, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() !== "";
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const args = {
    released: null,
    candidate: "HEAD",
    out: null,
    wire: "both",
    scenarios: null,
    keep: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--released") args.released = argv[++i];
    else if (arg === "--candidate") args.candidate = argv[++i];
    else if (arg === "--out") args.out = argv[++i];
    else if (arg === "--wire") args.wire = argv[++i];
    else if (arg === "--scenario") args.scenarios = argv[++i];
    else if (arg === "--keep") args.keep = true;
    else fail(`unknown argument: ${arg}`);
  }
  if (!["both", "openai", "anthropic"].includes(args.wire)) fail(`--wire must be both|openai|anthropic, got ${args.wire}`);
  if (args.released === null) {
    const tags = git(["tag", "--sort=-creatordate", "--list", "source-v*"]);
    if (tags === "") fail("no source-v* tags found; pass --released explicitly");
    args.released = tags.split("\n")[0];
  }
  if (args.candidate === "HEAD") args.candidate = "HEAD";
  return args;
}

function resolveSha(ref) {
  try {
    return git(["rev-parse", "--verify", `${ref}^{commit}`]);
  } catch {
    fail(`ref not found: ${ref}`);
  }
}

function runtimeDependencies(ref) {
  const raw = git(["show", `${ref}:package.json`]);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail(`cannot parse package.json at ${ref}`);
  }
  const deps = parsed.dependencies ?? {};
  return JSON.stringify(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)));
}

/** One ref → one isolated tree → one driver run. Returns the parsed
 * driver JSON, or throws with the captured stderr for the report. */
function measureRef({ ref, sha, label, nodeModules, treesDir, wire, scenarios }) {
  const tree = path.join(treesDir, label);
  fs.mkdirSync(tree, { recursive: true });
  const tarball = path.join(treesDir, `${label}.tar`);
  execFileSync("git", ["archive", "--format=tar", "-o", tarball, sha], { cwd: REPO_ROOT });
  execFileSync("tar", ["-xf", tarball, "-C", tree]);
  fs.rmSync(tarball);

  fs.symlinkSync(nodeModules, path.join(tree, "node_modules"), "dir");
  const env = hermeticEnv();
  // Generated assets are build-time imports and absent from `git archive`.
  // Run the tree's own generators; the action-source witness only exists in
  // refs whose src imports it (#1240 enforcement boundary), so gate on that.
  const generators = ["scripts/generate-v3-contract.mjs"];
  if (fs.existsSync(path.join(tree, "scripts/generate-action-source.mjs")) && srcImports(tree, "action-source.generated")) {
    generators.push("scripts/generate-action-source.mjs");
  }
  for (const generator of generators) {
    if (!fs.existsSync(path.join(tree, generator))) continue;
    execFileSync(process.execPath, [generator], { cwd: tree, stdio: "pipe", timeout: BUILD_TIMEOUT_MS, env });
  }

  fs.copyFileSync(DRIVER_SOURCE, path.join(tree, "benchmark-driver.mts"));
  const esbuild = path.join(tree, "node_modules", ".bin", "esbuild");
  if (!fs.existsSync(esbuild)) fail(`esbuild not found under ${nodeModules}; run npm ci in the orchestrator worktree first`);
  execFileSync(esbuild, ["benchmark-driver.mts", "--bundle", "--platform=node", "--format=cjs", "--outfile=benchmark-driver.bundle.cjs"], {
    cwd: tree, stdio: "pipe", timeout: BUILD_TIMEOUT_MS, env,
  });

  const driverArgs = ["benchmark-driver.bundle.cjs", "--tree-label", label, "--wire", wire];
  if (scenarios !== null) driverArgs.push("--scenario", scenarios);
  let stdout;
  try {
    stdout = execFileSync(process.execPath, driverArgs, {
      cwd: tree, encoding: "utf8", timeout: DRIVER_TIMEOUT_MS, maxBuffer: 128 * 1024 * 1024,
      env,
    });
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr) : String(err);
    throw new Error(`driver run failed for ${ref} (${label}):\n${stderr.slice(-4000)}`);
  }
  return { ref, sha, label, tree, document: JSON.parse(stdout) };
}

function comparisonRow(released, candidate) {
  const row = {
    scenario: candidate.scenario,
    apiFormat: candidate.apiFormat,
    released: summarize(released),
    candidate: summarize(candidate),
  };
  const num = (v) => (typeof v === "number" ? v : null);
  const delta = (a, b) => (num(a) !== null && num(b) !== null ? b - a : null);
  row.deltas = {
    requests: delta(row.released.requests, row.candidate.requests),
    totalBytes: delta(row.released.totalBytes, row.candidate.totalBytes),
    firstRequestBytes: delta(row.released.firstRequestBytes, row.candidate.firstRequestBytes),
    msToVerdict: delta(row.released.timing?.msToVerdict, row.candidate.timing?.msToVerdict),
  };
  const rVerdict = released.engine?.thrown !== null && released.engine?.thrown !== undefined
    ? `threw: ${released.engine.thrown}`
    : released.engine?.outcome?.verdict ?? null;
  const cVerdict = candidate.engine?.thrown !== null && candidate.engine?.thrown !== undefined
    ? `threw: ${candidate.engine.thrown}`
    : candidate.engine?.outcome?.verdict ?? null;
  row.verdictAgreement = rVerdict === null || cVerdict === null
    ? "unavailable"
    : rVerdict === cVerdict ? "agree" : "differ";
  const rFindings = released.findings?.count ?? null;
  const cFindings = candidate.findings?.count ?? null;
  row.findingsAgreement = rFindings === null || cFindings === null
    ? "unavailable"
    : rFindings === cFindings
      && JSON.stringify(released.findings?.severities ?? []) === JSON.stringify(candidate.findings?.severities ?? [])
      ? "agree" : "differ";
  row.unnecessaryIncomplete = { released: released.unnecessaryIncomplete ?? null, candidate: candidate.unnecessaryIncomplete ?? null };
  row.providerCost = {
    released: released.providerCost ?? null,
    candidate: candidate.providerCost ?? null,
    note: "offline runs never report provider cost; a live cost/latency/token comparison needs explicit operator authorization first (docs/benchmarking.md)",
  };
  return row;
}

function summarize(run) {
  const first = run.payloads?.[0] ?? {};
  return {
    requests: run.requests ?? null,
    totalBytes: run.totalBytes ?? null,
    firstRequestBytes: run.firstRequestBytes ?? null,
    firstUserBytes: first.firstUserBytes ?? null,
    systemBytes: first.systemBytes ?? null,
    toolCount: first.toolCount ?? null,
    toolsBytes: first.toolsBytes ?? null,
    timing: run.timing ?? null,
    usage: run.usage ?? null,
    tools: run.tools ?? null,
    findings: run.findings ?? null,
    verdict: run.engine?.outcome?.verdict ?? null,
    reviewResult: run.engine?.outcome?.reviewResult ?? null,
    thrown: run.engine?.thrown ?? null,
  };
}

function printTable(report) {
  const lines = [];
  lines.push(`released : ${report.released.ref} (${report.released.sha.slice(0, 8)})`);
  lines.push(`candidate: ${report.candidate.ref} (${report.candidate.sha.slice(0, 8)})`);
  lines.push("");
  const header = ["scenario", "wire", "req r→c", "first r→c", "total r→c", "verdict", "findings", "unnecc.INCMP r/c"];
  lines.push(header.join("\t"));
  for (const row of report.comparison) {
    lines.push([
      row.scenario,
      row.apiFormat,
      `${row.released.requests}→${row.candidate.requests}`,
      `${row.released.firstRequestBytes}→${row.candidate.firstRequestBytes}`,
      `${row.released.totalBytes}→${row.candidate.totalBytes}`,
      row.verdictAgreement,
      row.findingsAgreement,
      `${row.unnecessaryIncomplete.released}/${row.unnecessaryIncomplete.candidate}`,
    ].join("\t"));
  }
  lines.push("");
  lines.push(`report: ${report.reportPath}`);
  process.stdout.write(lines.join("\n") + "\n");
}

const LIMITS = [
  "Offline only: the model endpoint is a loopback mock with scripted replies (read_file, list_tree, clean terminal verdict). Nothing here measures live review quality.",
  "Usage figures are the runtime's own aggregation of the mock's scripted token numbers — structural evidence about lanes/turns, never real token counts.",
  "Timing is engine wall-clock against an instant local mock; it excludes provider queueing, network, and real inference latency.",
  "Provider cost is always null offline; a live cost comparison requires explicit operator authorization first.",
  "The two trees share one node_modules (runtime dependencies are verified identical before the run); devDependency drift is not modeled.",
  "`git archive` builds each ref from committed state; uncommitted worktree changes are excluded from both sides.",
  "Only the happy path is measured: verdict accepted on the scripted third turn. Closing-recovery turns, fallback lane, checkpoint resume, fork posture, and CI withholding are out of scope.",
];

function main() {
  const args = parseArgs(process.argv.slice(2));
  const releasedSha = resolveSha(args.released);
  const candidateSha = resolveSha(args.candidate);
  if (releasedSha === candidateSha) fail(`--released and --candidate resolve to the same commit (${releasedSha.slice(0, 8)})`);

  const releasedDeps = runtimeDependencies(args.released);
  const candidateDeps = runtimeDependencies(args.candidate);
  if (releasedDeps !== candidateDeps) {
    fail("runtime dependencies differ between the two refs; the shared-node_modules run is not safe. Prepare matching trees manually (npm ci needs network and is deliberately not part of this benchmark).");
  }

  const nodeModules = path.join(REPO_ROOT, "node_modules");
  if (!fs.existsSync(path.join(nodeModules, ".bin", "esbuild"))) {
    fail(`${nodeModules} is missing or lacks esbuild; run npm ci in the orchestrator worktree first`);
  }
  if (!fs.existsSync(DRIVER_SOURCE)) fail(`driver missing: ${DRIVER_SOURCE}`);

  const stamp = new Date().toISOString().replace(/[:]/g, "-").slice(0, 19);
  const slug = (ref) => ref.replace(/[^\w.-]+/g, "_");
  let outDir;
  if (args.out !== null) {
    outDir = path.resolve(args.out);
    fs.mkdirSync(outDir, { recursive: true });
  } else {
    // Exclusive creation: a private, unpredictable directory, never a
    // guessable stamp/slug path under the temp dir.
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), `pr-benchmark-${stamp}-${slug(args.released)}-${slug(args.candidate)}-`));
  }
  for (const name of ["report.json", "released.json", "candidate.json"]) {
    const existing = path.join(outDir, name);
    if (fs.existsSync(existing)) fail(`refusing to overwrite existing report: ${existing}`);
  }
  const treesDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-benchmark-trees-"));

  const report = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    released: { ref: args.released, sha: releasedSha },
    candidate: { ref: args.candidate, sha: candidateSha },
    wire: args.wire,
    scenarios: args.scenarios,
    limits: LIMITS,
    comparison: [],
    reportPath: null,
  };

  const runs = {};
  let failed = false;
  for (const [key, ref, sha] of [["released", args.released, releasedSha], ["candidate", args.candidate, candidateSha]]) {
    try {
      runs[key] = measureRef({ ref, sha, label: key, nodeModules, treesDir, wire: args.wire, scenarios: args.scenarios });
      report[key].document = runs[key].document;
    } catch (err) {
      failed = true;
      report[key].error = err instanceof Error ? err.message : String(err);
      process.stderr.write(`${report[key].error}\n`);
    }
  }

  if (!failed) {
    const releasedByKey = new Map(runs.released.document.results.map((r) => [`${r.scenario}|${r.apiFormat}`, r]));
    for (const cRun of runs.candidate.document.results) {
      const rRun = releasedByKey.get(`${cRun.scenario}|${cRun.apiFormat}`);
      if (rRun === undefined) continue;
      report.comparison.push(comparisonRow(rRun, cRun));
    }
  }

  const reportPath = path.join(outDir, "report.json");
  report.reportPath = reportPath;
  writeReportExclusive(reportPath, JSON.stringify(report, null, 2) + "\n");
  for (const key of ["released", "candidate"]) {
    if (runs[key]?.document !== undefined) {
      writeReportExclusive(path.join(outDir, `${key}.json`), JSON.stringify(runs[key].document, null, 2) + "\n");
    }
  }

  if (args.keep) {
    process.stdout.write(`trees kept at: ${treesDir}\n`);
  } else {
    fs.rmSync(treesDir, { recursive: true, force: true });
  }

  printTable(report);
  if (failed) process.exit(1);
}

main();