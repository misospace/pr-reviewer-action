/** #1913 structural and behavioral gates for the artifact-level AGPL
 * compliance check. The gate is a dependency-free shell script; these tests
 * run it directly (the sandbox has no `make`) and assert the Makefile wrapper,
 * the documented-exception registry in docs/licensing.md, and that every
 * release workflow runs the gate before it publishes. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "yaml";

const ROOT = process.cwd();
const GATE = join(ROOT, "scripts", "verify-agpl.sh");

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function runGate(cwd: string): { status: number; stdout: string } {
  const res = spawnSync("bash", [GATE], { cwd, encoding: "utf8" });
  return { status: res.status ?? -1, stdout: res.stdout ?? "" };
}

// A minimal tree that satisfies every hard requirement and carries both
// pending-exception markers, so the gate passes against it.
function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "agpl-fixture-"));
  mkdirSync(join(dir, "docs"), { recursive: true });
  mkdirSync(join(dir, "LICENSES"), { recursive: true });
  mkdirSync(join(dir, "deploy", "images"), { recursive: true });
  mkdirSync(join(dir, "contracts"), { recursive: true });
  writeFileSync(join(dir, "docs", "licensing.md"), [
    "# Licensing",
    "",
    "## Release provenance",
    "",
    "Every published artifact is bound to an exact source revision.",
    "",
    "<!-- agpl-exception: source-offer #1911 -->",
    "<!-- agpl-exception: third-party-notices #1912 -->",
    "",
  ].join("\n"));
  writeFileSync(join(dir, "LICENSE"), "AGPL-3.0-only placeholder\n");
  writeFileSync(join(dir, "NOTICE"), "pr-reviewer-action NOTICE placeholder\n");
  writeFileSync(join(dir, "LICENSES", "MIT.txt"), "MIT placeholder\n");
  writeFileSync(
    join(dir, "deploy", "images", "Dockerfile"),
    'LABEL org.opencontainers.image.revision="${GIT_REVISION}"\n',
  );
  writeFileSync(join(dir, "contracts", "action-v3.yml"), "inputs: {}\n");
  return dir;
}

test("the verify-agpl gate passes on the current repository tree", () => {
  const { status, stdout } = runGate(ROOT);
  assert.equal(status, 0, `gate must pass on the tree:\n${stdout}`);
  assert.match(stdout, /AGPL compliance check passed/);
});

test("the gate fails closed when a hard-required notice file is removed", () => {
  for (const removed of ["NOTICE", "LICENSE"]) {
    const dir = makeFixture();
    try {
      rmSync(join(dir, removed));
      const { status } = runGate(dir);
      assert.notEqual(status, 0, `removing ${removed} must fail the gate`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("the gate fails closed when the provenance contract is missing", () => {
  const dir = makeFixture();
  try {
    writeFileSync(join(dir, "docs", "licensing.md"), "# Licensing\n\n## Provenance (renamed)\n");
    const { status } = runGate(dir);
    assert.notEqual(status, 0, "a missing 'Release provenance' section must fail the gate");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pending element passes only while an exception documents it", () => {
  const dir = makeFixture();
  try {
    // Third-party notices are absent here; the marker is what grants the pass.
    assert.equal(runGate(dir).status, 0, "baseline fixture must pass");
    // Delete the markers; the still-absent elements now have no exception.
    writeFileSync(join(dir, "docs", "licensing.md"), [
      "# Licensing",
      "",
      "## Release provenance",
      "",
      "Every published artifact is bound to an exact source revision.",
      "",
    ].join("\n"));
    assert.notEqual(runGate(dir).status, 0, "removing the markers must fail the still-absent elements");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("docs/licensing.md carries the exceptions registry with tracking issues", () => {
  const doc = read("docs/licensing.md");
  assert.match(doc, /^## Compliance verification$/m);
  assert.match(doc, /^### Exceptions$/m);
  for (const id of ["source-offer", "third-party-notices"]) {
    assert.match(
      doc,
      new RegExp(`agpl-exception:\\s*${id}\\s*#\\d+`),
      `${id} must be registered as an exception with a tracking issue`,
    );
  }
});

// Each release workflow must run the gate before any publish/tag/push step.
const WORKFLOWS: Array<{ file: string; job: string; publishStep: string }> = [
  { file: ".github/workflows/release-please.yaml", job: "publish-release-build", publishStep: "Commit dist and point vX.Y.Z and vX at it" },
  { file: ".github/workflows/manual-release.yml", job: "publish-release", publishStep: "Create version tag with dist" },
  { file: ".github/workflows/publish-images.yaml", job: "publish", publishStep: "Build and push controller (linux/amd64)" },
  { file: ".github/workflows/publish-chart.yaml", job: "publish", publishStep: "Push the chart to GHCR" },
];

for (const { file, job, publishStep } of WORKFLOWS) {
  test(`${file} runs verify-agpl before publishing`, () => {
    const source = read(file);
    assert.match(source, /bash scripts\/verify-agpl\.sh/, `${file} must invoke the gate script`);
    const doc = parse(source) as { jobs: Record<string, { steps: Array<{ name?: string }> }> };
    const names = (doc.jobs[job]?.steps ?? []).map((s) => s.name ?? "");
    const gate = names.findIndex((n) => /Verify AGPL compliance/.test(n));
    const publish = names.findIndex((n) => n === publishStep);
    assert.ok(gate >= 0, `${file} job ${job} must contain the gate step`);
    assert.ok(publish >= 0, `${file} job ${job} must contain the publish step "${publishStep}"`);
    assert.ok(gate < publish, `the gate must run before "${publishStep}" in ${file}`);
  });
}

test("the Makefile exposes a verify-agpl target that runs the gate", () => {
  const makefile = read("Makefile");
  assert.match(makefile, /^\.PHONY: verify-agpl$/m);
  assert.match(makefile, /^verify-agpl:$/m);
  assert.match(makefile, /scripts\/verify-agpl\.sh/);
});
