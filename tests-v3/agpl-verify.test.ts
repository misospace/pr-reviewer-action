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

function runGate(cwd: string): { status: number; stdout: string; output: string } {
  const res = spawnSync("bash", [GATE], { cwd, encoding: "utf8" });
  const stdout = res.stdout ?? "";
  // fail() reports to stderr; combine so failure lines are observable.
  return { status: res.status ?? -1, stdout, output: stdout + (res.stderr ?? "") };
}

function failedLines(stdout: string): string[] {
  return stdout.split("\n").filter((line) => line.startsWith("FAIL"));
}

// A minimal tree that satisfies every hard requirement — provenance, the
// notices conveyed by all three artifact families — and carries the pending
// source-offer exception marker, so the gate passes against it.
function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "agpl-fixture-"));
  mkdirSync(join(dir, "docs"), { recursive: true });
  mkdirSync(join(dir, "LICENSES"), { recursive: true });
  mkdirSync(join(dir, "deploy", "images"), { recursive: true });
  writeFileSync(join(dir, "docs", "licensing.md"), [
    "# Licensing",
    "",
    "## Release provenance",
    "",
    "Every published artifact is bound to an exact source revision.",
    "",
    "<!-- agpl-exception: source-offer #1911 -->",
    "",
  ].join("\n"));
  writeFileSync(join(dir, "LICENSE"), "AGPL-3.0-only placeholder\n");
  writeFileSync(join(dir, "NOTICE"), "pr-reviewer-action NOTICE placeholder\n");
  writeFileSync(join(dir, "LICENSES", "MIT.txt"), "MIT placeholder\n");
  writeFileSync(join(dir, "THIRD-PARTY-NOTICES"), "notices placeholder\n");
  writeFileSync(
    join(dir, "deploy", "images", "Dockerfile"),
    'LABEL org.opencontainers.image.revision="${GIT_REVISION}"\n' +
      "COPY THIRD-PARTY-NOTICES /usr/share/doc/pr-reviewer-action/THIRD-PARTY-NOTICES\n",
  );
  mkdirSync(join(dir, "deploy", "charts", "pr-reviewer"), { recursive: true });
  writeFileSync(join(dir, "deploy", "charts", "pr-reviewer", "THIRD-PARTY-NOTICES"), "notices placeholder\n");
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
    // Keep the pending source-offer marker so the failure is isolated to provenance.
    writeFileSync(join(dir, "docs", "licensing.md"), [
      "# Licensing",
      "",
      "## Provenance (renamed)",
      "",
      "<!-- agpl-exception: source-offer #1911 -->",
      "",
    ].join("\n"));
    const { status, output } = runGate(dir);
    const failures = failedLines(output);
    assert.notEqual(status, 0, "a missing 'Release provenance' section must fail the gate");
    assert.equal(failures.length, 1, `only the provenance element must fail:\n${output}`);
    assert.match(failures[0] ?? "", /release provenance contract/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the provenance element cannot be granted by an exception marker", () => {
  const dir = makeFixture();
  try {
    // Provenance is a hard requirement: no marker may waive it.
    writeFileSync(join(dir, "docs", "licensing.md"), [
      "# Licensing",
      "",
      "## Provenance (renamed)",
      "",
      "<!-- agpl-exception: provenance-doc #1910 -->",
      "<!-- agpl-exception: source-offer #1911 -->",
      "",
    ].join("\n"));
    const { status, output } = runGate(dir);
    const failures = failedLines(output);
    assert.notEqual(status, 0, "an exception marker must not grant the provenance element");
    assert.equal(failures.length, 1, `only the provenance element must fail:\n${output}`);
    assert.match(failures[0] ?? "", /release provenance contract/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the dockerfile revision element cannot be granted by an exception marker", () => {
  const dir = makeFixture();
  try {
    // The OCI revision label is part of the hard provenance contract: no marker waives it.
    writeFileSync(join(dir, "docs", "licensing.md"), [
      "# Licensing",
      "",
      "## Release provenance",
      "",
      "Every published artifact is bound to an exact source revision.",
      "",
      "<!-- agpl-exception: dockerfile-revision #1910 -->",
      "<!-- agpl-exception: source-offer #1911 -->",
      "",
    ].join("\n"));
    writeFileSync(
      join(dir, "deploy", "images", "Dockerfile"),
      "ARG GIT_REVISION=\n" +
        "COPY THIRD-PARTY-NOTICES /usr/share/doc/pr-reviewer-action/THIRD-PARTY-NOTICES\n",
    );
    const { status, output } = runGate(dir);
    const failures = failedLines(output);
    assert.notEqual(status, 0, "an exception marker must not grant the revision-label element");
    assert.equal(failures.length, 1, `only the revision element must fail:\n${output}`);
    assert.match(failures[0] ?? "", /org\.opencontainers\.image\.revision/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a commented-out revision label does not satisfy the provenance contract", () => {
  const dir = makeFixture();
  try {
    writeFileSync(
      join(dir, "deploy", "images", "Dockerfile"),
      '# LABEL org.opencontainers.image.revision="${GIT_REVISION}"\n' +
        "COPY THIRD-PARTY-NOTICES /usr/share/doc/pr-reviewer-action/THIRD-PARTY-NOTICES\n",
    );
    const { status, output } = runGate(dir);
    const failures = failedLines(output);
    assert.notEqual(status, 0, "a commented-out revision label must fail the gate");
    assert.equal(failures.length, 1, `only the revision element must fail:\n${output}`);
    assert.match(failures[0] ?? "", /org\.opencontainers\.image\.revision/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only a LABEL instruction assignment satisfies the revision element", () => {
  const dir = makeFixture();
  try {
    for (const bad of [
      'RUN echo org.opencontainers.image.revision="${GIT_REVISION}" > /tmp/x\n',
      "ENV org.opencontainers.image.revision=x\n",
      // The key alone is not an instruction, so it defines no image label.
      'org.opencontainers.image.revision="${GIT_REVISION}"\n',
      // A continued non-LABEL chain names the key without a LABEL either.
      'RUN echo a \\\n  org.opencontainers.image.revision="${GIT_REVISION}"\n',
      "ENV A=1 \\\n    org.opencontainers.image.revision=x\n",
      // A commented-out label inside a real LABEL chain stays a comment.
      'LABEL A=1 \\\n# org.opencontainers.image.revision="${GIT_REVISION}"\n',
    ]) {
      writeFileSync(
        join(dir, "deploy", "images", "Dockerfile"),
        bad + "COPY THIRD-PARTY-NOTICES /usr/share/doc/pr-reviewer-action/THIRD-PARTY-NOTICES\n",
      );
      const { status, output } = runGate(dir);
      const failures = failedLines(output);
      assert.notEqual(status, 0, `a non-LABEL instruction must not grant the revision element: ${bad.trim()}`);
      assert.equal(failures.length, 1, `only the revision element must fail:\n${output}`);
      assert.match(failures[0] ?? "", /org\.opencontainers\.image\.revision/);
    }
    // A LABEL continuation (the shipped Dockerfile's shape) satisfies the element.
    writeFileSync(
      join(dir, "deploy", "images", "Dockerfile"),
      'LABEL org.opencontainers.image.licenses="AGPL-3.0-only" \\\n' +
        '      org.opencontainers.image.revision="${GIT_REVISION}"\n' +
        "COPY THIRD-PARTY-NOTICES /usr/share/doc/pr-reviewer-action/THIRD-PARTY-NOTICES\n",
    );
    assert.equal(runGate(dir).status, 0, "a LABEL continuation naming the revision must satisfy the element");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the provenance heading inside an HTML comment does not satisfy the element", () => {
  const dir = makeFixture();
  try {
    // The only occurrence of the heading is commented out; the source-offer
    // marker stays, so provenance is the single failing element.
    for (const doc of [
      "# Licensing\n\n<!--\n## Release provenance\n-->\n\n<!-- agpl-exception: source-offer #1911 -->\n",
      "# Licensing\n\n<!-- ## Release provenance -->\n\n<!-- agpl-exception: source-offer #1911 -->\n",
    ]) {
      writeFileSync(join(dir, "docs", "licensing.md"), doc);
      const { status, output } = runGate(dir);
      const failures = failedLines(output);
      assert.notEqual(status, 0, "a commented-out provenance heading must fail the gate");
      assert.equal(failures.length, 1, `only the provenance element must fail:\n${output}`);
      assert.match(failures[0] ?? "", /release provenance contract/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the provenance heading is checked in the verified tree, not the pinned registry", () => {
  const dir = makeFixture();
  try {
    // The pinned trusted registry still carries the heading and the
    // source-offer marker, so the only possible failure is the heading being
    // dropped from the checked-out tree — exactly what a PR must not publish.
    mkdirSync(join(dir, "trusted"), { recursive: true });
    writeFileSync(
      join(dir, "trusted", "licensing.md"),
      "# Licensing\n\n## Release provenance\n\n<!-- agpl-exception: source-offer #1911 -->\n",
    );
    writeFileSync(join(dir, "docs", "licensing.md"), "# Licensing\n\n## Provenance (renamed)\n\n<!-- agpl-exception: source-offer #1911 -->\n");
    const pinned = spawnSync("bash", [GATE], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, AGPL_DOC: "trusted/licensing.md" },
    });
    const output = (pinned.stdout ?? "") + (pinned.stderr ?? "");
    const failures = failedLines(output);
    assert.notEqual(pinned.status, 0, "a tree without the provenance heading must fail even when the pinned registry has it");
    assert.equal(failures.length, 1, `only the provenance element must fail:\n${output}`);
    assert.match(failures[0] ?? "", /release provenance contract/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an untrusted licensing.md cannot grant exceptions when AGPL_DOC pins the trusted copy", () => {
  const dir = makeFixture();
  try {
    // The untrusted tree doc carries markers; the pinned trusted doc carries none.
    mkdirSync(join(dir, "trusted"), { recursive: true });
    writeFileSync(join(dir, "trusted", "licensing.md"), "# Licensing\n\n## Release provenance\n");
    const pinned = spawnSync("bash", [GATE], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, AGPL_DOC: "trusted/licensing.md" },
    });
    const output = (pinned.stdout ?? "") + (pinned.stderr ?? "");
    assert.notEqual(pinned.status, 0, "markers in the untrusted doc must not count once AGPL_DOC pins another");
    assert.match(output, /section 13 source offer/);
    assert.match(output, /THIRD-PARTY-NOTICES/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an exception marker must name the exact element id", () => {
  const dir = makeFixture();
  try {
    // A near-miss marker (source-offer-x) must not grant the source-offer element.
    writeFileSync(join(dir, "docs", "licensing.md"), [
      "# Licensing",
      "",
      "## Release provenance",
      "",
      "Every published artifact is bound to an exact source revision.",
      "",
      "<!-- agpl-exception: source-offer-x #1911 -->",
      "",
    ].join("\n"));
    const { status, output } = runGate(dir);
    const failures = failedLines(output);
    assert.notEqual(status, 0, "a near-miss marker must not grant source-offer");
    assert.equal(failures.length, 1, `only source-offer must fail:\n${output}`);
    assert.match(failures[0] ?? "", /section 13 source offer/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only #1911's offer surfaces satisfy the section 13 source offer element", () => {
  const dir = makeFixture();
  try {
    // Drop the source-offer marker; the element becomes hard-required. The
    // notices are hard-required too, and the fixture conveys them in all
    // three families, so no marker is needed for them.
    writeFileSync(join(dir, "docs", "licensing.md"), [
      "# Licensing",
      "",
      "## Release provenance",
      "",
      "Every published artifact is bound to an exact source revision.",
      "",
    ].join("\n"));
    const assertOnlyOfferFails = (result: { status: number; output: string }) => {
      assert.notEqual(result.status, 0, "the offer element must fail without a surface or exception");
      const failures = failedLines(result.output);
      assert.equal(failures.length, 1, `only source-offer must fail:\n${result.output}`);
      assert.match(failures[0] ?? "", /section 13 source offer/);
    };
    // Prose and comments never count, on any surface.
    writeFileSync(join(dir, "README.md"), "The SOURCE_OFFER_URL env var will configure the offer.\n");
    writeFileSync(
      join(dir, "deploy", "images", "Dockerfile"),
      'LABEL org.opencontainers.image.revision="${GIT_REVISION}"\n' +
        "COPY THIRD-PARTY-NOTICES /usr/share/doc/pr-reviewer-action/THIRD-PARTY-NOTICES\n" +
        "# ARG SOURCE_OFFER_URL\n",
    );
    assertOnlyOfferFails(runGate(dir));
    // The Dockerfile build arg (an instruction line) satisfies the element.
    writeFileSync(
      join(dir, "deploy", "images", "Dockerfile"),
      'LABEL org.opencontainers.image.revision="${GIT_REVISION}"\n' +
        "COPY THIRD-PARTY-NOTICES /usr/share/doc/pr-reviewer-action/THIRD-PARTY-NOTICES\n" +
        "ARG SOURCE_OFFER_URL=\n",
    );
    assert.equal(runGate(dir).status, 0, "the Dockerfile build arg must satisfy the element");
    // The Helm value alone satisfies it.
    writeFileSync(
      join(dir, "deploy", "images", "Dockerfile"),
      'LABEL org.opencontainers.image.revision="${GIT_REVISION}"\n' +
        "COPY THIRD-PARTY-NOTICES /usr/share/doc/pr-reviewer-action/THIRD-PARTY-NOTICES\n",
    );
    mkdirSync(join(dir, "deploy", "charts", "pr-reviewer"), { recursive: true });
    writeFileSync(join(dir, "deploy", "charts", "pr-reviewer", "values.yaml"), 'sourceOffer: ""\n');
    assert.equal(runGate(dir).status, 0, "the Helm values key must satisfy the element");
    // A controller config env read satisfies it wherever it lives under src/.
    rmSync(join(dir, "deploy", "charts", "pr-reviewer", "values.yaml"));
    mkdirSync(join(dir, "src", "config"), { recursive: true });
    writeFileSync(
      join(dir, "src", "config", "load-offer.ts"),
      "const raw = (env.SOURCE_OFFER_URL ?? '').trim();\n",
    );
    assert.equal(runGate(dir).status, 0, "a src/config env read must satisfy the element");
    // The read is not pinned to src/config: #1911 may load it in the controller entrypoint.
    rmSync(join(dir, "src", "config", "load-offer.ts"));
    mkdirSync(join(dir, "src", "controller"), { recursive: true });
    writeFileSync(
      join(dir, "src", "controller", "main.ts"),
      "const offer = process.env.SOURCE_OFFER_URL ?? '';\n",
    );
    assert.equal(runGate(dir).status, 0, "a src/controller env read must satisfy the element");
    rmSync(join(dir, "src", "controller", "main.ts"));
    // Prose naming the token without an env access never satisfies it.
    writeFileSync(join(dir, "src", "controller", "notes.ts"), "// SOURCE_OFFER_URL will configure the offer\n");
    assert.notEqual(runGate(dir).status, 0, "prose must not satisfy the element");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a commented-out env read does not satisfy the section 13 source offer element", () => {
  const dir = makeFixture();
  try {
    // Drop the source-offer marker; the element becomes hard-required. The
    // notices are hard-required too, and the fixture conveys them in all
    // three families, so no marker is needed for them.
    writeFileSync(join(dir, "docs", "licensing.md"), [
      "# Licensing",
      "",
      "## Release provenance",
      "",
      "Every published artifact is bound to an exact source revision.",
      "",
    ].join("\n"));
    mkdirSync(join(dir, "src", "controller"), { recursive: true });
    // Every commented-out env-read form must be rejected, not grant the element.
    for (const comment of [
      "// process.env.SOURCE_OFFER_URL ?? '';\n",
      "/* env.SOURCE_OFFER_URL */\n",
      " * process.env.SOURCE_OFFER_URL\n",
      "const ready = true; // process.env.SOURCE_OFFER_URL\n",
    ]) {
      writeFileSync(join(dir, "src", "controller", "offer.ts"), comment);
      const { status, output } = runGate(dir);
      const failures = failedLines(output);
      assert.notEqual(status, 0, `a commented-out read must not grant the element: ${comment.trim()}`);
      assert.equal(failures.length, 1, `only source-offer must fail:\n${output}`);
      assert.match(failures[0] ?? "", /section 13 source offer/);
    }
    // A real (non-comment) env read satisfies it.
    writeFileSync(join(dir, "src", "controller", "offer.ts"), "const offer = process.env.SOURCE_OFFER_URL ?? '';\n");
    assert.equal(runGate(dir).status, 0, "a real env read must satisfy the element");
    // A path or division earlier on the same line is not a comment marker, so
    // it must not block a real read.
    writeFileSync(
      join(dir, "src", "controller", "offer.ts"),
      'const offer = joinWith("/", base, process.env.SOURCE_OFFER_URL ?? "");\n',
    );
    assert.equal(runGate(dir).status, 0, "a plain slash before the read must not block the match");
    // Pinned fail-closed limit: a `//`-scheme URL string earlier on the line
    // looks like a comment start, so it blocks the match and the gate FAILs
    // visibly rather than guessing — the reader moves the read to its own line.
    writeFileSync(
      join(dir, "src", "controller", "offer.ts"),
      'log("https://example.test", process.env.SOURCE_OFFER_URL ?? "");\n',
    );
    assert.notEqual(runGate(dir).status, 0, "an earlier // must block the match (fail-closed)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each artifact family must convey the third-party notices", () => {
  const dir = makeFixture();
  try {
    // Strip the notices from every family; all three checks are hard-required.
    rmSync(join(dir, "THIRD-PARTY-NOTICES"));
    rmSync(join(dir, "deploy", "charts", "pr-reviewer", "THIRD-PARTY-NOTICES"));
    writeFileSync(
      join(dir, "deploy", "images", "Dockerfile"),
      'LABEL org.opencontainers.image.revision="${GIT_REVISION}"\n',
    );
    const none = runGate(dir);
    assert.equal(failedLines(none.output).length, 3, "all three families must fail without the notices");
    // Give the action and image families their copies; the chart still lacks one.
    writeFileSync(join(dir, "THIRD-PARTY-NOTICES"), "notices\n");
    writeFileSync(
      join(dir, "deploy", "images", "Dockerfile"),
      'LABEL org.opencontainers.image.revision="${GIT_REVISION}"\n' +
        "COPY THIRD-PARTY-NOTICES /usr/share/doc/pr-reviewer-action/THIRD-PARTY-NOTICES\n",
    );
    const partial = runGate(dir);
    const failures = failedLines(partial.output);
    assert.notEqual(partial.status, 0, "a family that omits the notices must still fail");
    assert.equal(failures.length, 1, `only the chart must fail:\n${partial.output}`);
    assert.match(failures[0] ?? "", /Helm chart/);
    // Complete the third family and the gate passes.
    writeFileSync(join(dir, "deploy", "charts", "pr-reviewer", "THIRD-PARTY-NOTICES"), "notices\n");
    assert.equal(runGate(dir).status, 0, "all three families conveying the notices must pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a commented-out COPY does not satisfy the image notices element", () => {
  const dir = makeFixture();
  try {
    // Source and chart convey the notices; the image only mentions the COPY in a comment.
    writeFileSync(
      join(dir, "deploy", "images", "Dockerfile"),
      'LABEL org.opencontainers.image.revision="${GIT_REVISION}"\n' +
        "# COPY THIRD-PARTY-NOTICES /usr/share/doc/pr-reviewer-action/THIRD-PARTY-NOTICES\n",
    );
    const commented = runGate(dir);
    const failures = failedLines(commented.output);
    assert.notEqual(commented.status, 0, "a commented-out COPY must not convey the notices");
    assert.equal(failures.length, 1, `only the image element must fail:\n${commented.output}`);
    assert.match(failures[0] ?? "", /container images COPY/);
    // A real instruction line satisfies the element.
    writeFileSync(
      join(dir, "deploy", "images", "Dockerfile"),
      'LABEL org.opencontainers.image.revision="${GIT_REVISION}"\n' +
        "COPY THIRD-PARTY-NOTICES /usr/share/doc/pr-reviewer-action/THIRD-PARTY-NOTICES\n",
    );
    assert.equal(runGate(dir).status, 0, "a real COPY instruction must satisfy the element");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a trailing comment satisfies neither the revision label nor the image notices", () => {
  const dir = makeFixture();
  try {
    // Both needles appear only after a `#` on otherwise-real instruction lines.
    writeFileSync(
      join(dir, "deploy", "images", "Dockerfile"),
      'LABEL pr-reviewer.action="true" # org.opencontainers.image.revision="${GIT_REVISION}"\n' +
        "COPY dist /app # THIRD-PARTY-NOTICES\n",
    );
    const commented = runGate(dir);
    const failures = failedLines(commented.output);
    assert.notEqual(commented.status, 0, "a trailing comment must not grant either Dockerfile element");
    assert.equal(failures.length, 2, `only the two Dockerfile elements must fail:\n${commented.output}`);
    assert.match(failures.join("\n"), /org\.opencontainers\.image\.revision/);
    assert.match(failures.join("\n"), /container images COPY/);
    // Real instruction lines satisfy both elements.
    writeFileSync(
      join(dir, "deploy", "images", "Dockerfile"),
      'LABEL org.opencontainers.image.revision="${GIT_REVISION}"\n' +
        "COPY THIRD-PARTY-NOTICES /usr/share/doc/pr-reviewer-action/THIRD-PARTY-NOTICES\n",
    );
    assert.equal(runGate(dir).status, 0, "real instruction lines must satisfy both elements");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pending element passes only while an exception documents it", () => {
  const dir = makeFixture();
  try {
    // The source offer is absent here; the marker is what grants the pass.
    assert.equal(runGate(dir).status, 0, "baseline fixture must pass");
    // Delete the marker; the still-absent element now has no exception.
    writeFileSync(join(dir, "docs", "licensing.md"), [
      "# Licensing",
      "",
      "## Release provenance",
      "",
      "Every published artifact is bound to an exact source revision.",
      "",
    ].join("\n"));
    const { status, output } = runGate(dir);
    assert.notEqual(status, 0, "removing the marker must fail the still-absent element");
    const failures = failedLines(output);
    assert.equal(failures.length, 1, `only source-offer must fail:\n${output}`);
    assert.match(failures[0] ?? "", /section 13 source offer/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("docs/licensing.md carries the exceptions registry with tracking issues", () => {
  const doc = read("docs/licensing.md");
  assert.match(doc, /^## Compliance verification$/m);
  assert.match(doc, /^### Exceptions$/m);
  assert.match(
    doc,
    /agpl-exception:\s*source-offer\s*#\d+/,
    "source-offer must be registered as an exception with a tracking issue",
  );
  // #1912 landed (#1940): the notices element is hard-required, no longer an
  // exception, and the merged licensing policy section stays in place.
  assert.doesNotMatch(doc, /agpl-exception:\s*third-party-notices/);
  assert.match(doc, /^## Third-party notices$/m);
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

test("publish-images runs the gate from the trusted base ref on pull_request events", () => {
  const source = read(".github/workflows/publish-images.yaml");
  assert.match(
    source,
    /if: github\.event_name == 'pull_request'[\s\S]*?ref: \$\{\{ github\.base_ref \}\}/,
    "the gate checkout must pin the base ref for pull_request events",
  );
  assert.match(
    source,
    /AGPL_DOC=agpl-gate-base\/docs\/licensing\.md bash agpl-gate-base\/scripts\/verify-agpl\.sh/,
    "PR runs must execute the gate and registry from the trusted checkout",
  );
});

test("the pull_request gate fails closed instead of running the PR head's own script", () => {
  const doc = parse(read(".github/workflows/publish-images.yaml")) as {
    jobs: { publish: { steps: Array<{ name?: string; run?: string }> } };
  };
  const step = doc.jobs.publish.steps.find((s) => /Verify AGPL compliance/.test(s.name ?? ""));
  assert.ok(step?.run, "the gate step must have a run block");
  const run = step.run;
  assert.match(run, /if \[ "\$EVENT_NAME" = "pull_request" \]; then/, "the gate must branch on the pull_request event");
  // A pull_request run whose trusted base has no gate must fail closed, not fall back.
  assert.match(
    run,
    /if \[ ! -f agpl-gate-base\/scripts\/verify-agpl\.sh \]; then[\s\S]*?exit 1/,
    "a missing base gate must fail the pull_request run closed",
  );
  // The untrusted head's own gate is reachable only on the trusted (else) branch.
  const elseIndex = run.search(/^\s*else\b/m);
  assert.ok(elseIndex >= 0, "the gate must have an else branch for trusted events");
  assert.ok(
    !/bash scripts\/verify-agpl\.sh/.test(run.slice(0, elseIndex)),
    "the pull_request branch must never run the PR head's own gate",
  );
  assert.match(run.slice(elseIndex), /bash scripts\/verify-agpl\.sh/, "trusted events run the checked-out gate");
});

test("the Makefile exposes a verify-agpl target that runs the gate", () => {
  const makefile = read("Makefile");
  assert.match(makefile, /^\.PHONY: verify-agpl$/m);
  assert.match(makefile, /^verify-agpl:$/m);
  assert.match(makefile, /scripts\/verify-agpl\.sh/);
});
