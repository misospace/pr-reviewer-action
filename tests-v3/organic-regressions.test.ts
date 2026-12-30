// Provider-free integrity checks for the organic #1894 regressions, ported
// from tests/test_organic_regressions.py.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateSemanticFixtureIntegrity } from "./semantic-fixture.js";

interface OrganicCase {
  id: string;
  status: string;
  repo: string;
  head_sha: string;
  corrected_head_sha?: string;
  corrected_parent_sha?: string;
  commit_parent_sha: string;
  review_base_sha: string | null;
  review_base_provenance?: string;
  review_url: string;
  reason?: string;
  verification?: string;
  counterexample?: Record<string, string>;
  replay_fixture?: string;
  replay_fixture_sha256?: string;
  corrected_control_fixture?: string;
  corrected_control_fixture_sha256?: string;
}

const FIXTURE = "evals/organic-regressions.json";
const CORPUS = "evals/corpus-real-prs.json";

const EXPECTED_HEADS: Record<string, string> = {
  "pr-1891-redirect-origin": "908adf0c5d596beb57b23ef9bd5cee92905a4e1f",
  "pr-1886-executable-controls": "a732d1718cc77a6741798bb53e97d4d7611e92a3",
  "pr-1888-scaffold-overclassification": "e6c37836a54129b039853a305c2bb66d441de604",
  "pr-1883-root-release-endpoint": "506f0bf6b0fe730bed93f1a58399db223248f86f",
  "pr-1884-runtime-configuration": "f7b3da6f33de7fab9533bc691cc976c5630780c8",
};

const COMMIT_PARENTS: Record<string, string> = {
  "pr-1891-redirect-origin": "089ac4ea2ec48b64776a021fcca3025717e656f7",
  "pr-1886-executable-controls": "2938775ca7da5d460bc61b01166fccc321c15644",
  "pr-1888-scaffold-overclassification": "089ac4ea2ec48b64776a021fcca3025717e656f7",
  "pr-1883-root-release-endpoint": "f8567919f4f89cf00ad33fa7518ec82f69f391ed",
  "pr-1884-runtime-configuration": "d859b8b2708ca7e16c1e3d6cc72b1e642855784f",
};

function cases(): Record<string, OrganicCase> {
  const data = JSON.parse(readFileSync(FIXTURE, "utf8")) as { cases: OrganicCase[] };
  return Object.fromEntries(data.cases.map((entry) => [entry.id, entry]));
}

test("organic case heads and provenance are pinned", () => {
  const entries = cases();
  assert.deepEqual(Object.keys(entries).sort(), Object.keys(EXPECTED_HEADS).sort());
  for (const [caseId, expectedHead] of Object.entries(EXPECTED_HEADS)) {
    const entry = entries[caseId]!;
    assert.equal(entry.head_sha, expectedHead);
    assert.equal(entry.commit_parent_sha, COMMIT_PARENTS[caseId]);
    assert.ok(entry.review_base_sha === null || /^[0-9a-f]{40}$/.test(entry.review_base_sha));
    if (caseId === "pr-1891-redirect-origin") {
      assert.equal(entry.review_base_sha, "089ac4ea2ec48b64776a021fcca3025717e656f7");
      assert.ok((entry.review_base_provenance ?? "").includes("review 6123984250"));
    }
    assert.match(entry.head_sha, /^[0-9a-f]{40}$/);
    assert.equal(entry.repo, "misospace/pr-reviewer-action");
    assert.ok(entry.review_url.startsWith("https://github.com/misospace/pr-reviewer-action/"));
  }
});

test("verified organic case is wired to the real PR replay corpus and valid fixture", () => {
  const corpus = JSON.parse(readFileSync(CORPUS, "utf8")) as {
    real_pr_corpus: {
      vulnerable: Array<{
        id: string;
        head_sha: string;
        provenance: { review_base_sha: string | null };
        fixture: { path: string; sha256: string };
      }>;
    };
  };
  const entry = corpus.real_pr_corpus.vulnerable.find(
    (item) => item.id === "pr-reviewer-action-1891-oidc-return-origin",
  );
  assert.ok(entry);
  const organic = cases()["pr-1891-redirect-origin"]!;
  assert.equal(entry!.head_sha, organic.head_sha);
  assert.equal(entry!.provenance.review_base_sha, organic.review_base_sha);
  const fixturePath = resolve("evals", entry!.fixture.path);
  const raw = readFileSync(fixturePath);
  assert.equal(createHash("sha256").update(raw).digest("hex"), entry!.fixture.sha256);
  validateSemanticFixtureIntegrity(JSON.parse(raw.toString("utf8")), entry!.fixture.sha256);
});

test("unknown organic cases remain unscored", () => {
  const entries = cases();
  for (const caseId of ["pr-1883-root-release-endpoint", "pr-1884-runtime-configuration"]) {
    assert.equal(entries[caseId]!.status, "unscored_unknown");
    assert.ok(entries[caseId]!.reason);
  }
});

test("1891 counterexample changes origin under WHATWG URL resolution", () => {
  const entry = cases()["pr-1891-redirect-origin"]!;
  assert.equal(entry.status, "verified_counterexample");
  const counterexample = entry.counterexample!;
  const base = new URL(counterexample.base!);
  const resolved = new URL(counterexample.location!, base);
  assert.equal(resolved.href, counterexample.resolved);
  assert.notEqual(resolved.origin, "https://admin.example.test");
});

test("1886 fixture claim is behavioral and partial fixtures stay provider-free controls", () => {
  const entry = cases()["pr-1886-executable-controls"]!;
  assert.equal(entry.status, "verified_counterexample");
  assert.equal(entry.corrected_head_sha, "5cfba22cd4b73d93fa044a385c36ac32a2456745");
  assert.equal(entry.corrected_parent_sha, entry.head_sha);
  assert.ok((entry.verification ?? "").toLowerCase().includes("execute"));

  for (const [ref, expectedSha] of [
    [entry.replay_fixture!, entry.replay_fixture_sha256!],
    [entry.corrected_control_fixture!, entry.corrected_control_fixture_sha256!],
  ] as const) {
    const fixturePath = resolve("evals", ref);
    const raw = readFileSync(fixturePath);
    assert.equal(createHash("sha256").update(raw).digest("hex"), expectedSha, `${ref} integrity`);
    const fixture = JSON.parse(raw.toString("utf8"));
    validateSemanticFixtureIntegrity(fixture);
    assert.equal(fixture.provenance.review_base_sha, null);
  }
  const corrected = JSON.parse(readFileSync(resolve("evals", entry.corrected_control_fixture!), "utf8"));
  assert.equal(corrected.provenance.corrected_head_sha, "5cfba22cd4b73d93fa044a385c36ac32a2456745");
  assert.equal(corrected.provenance.review_base_sha, null);
});

test("1888 counterexample is retained but not scored pending independent review", () => {
  const entry = cases()["pr-1888-scaffold-overclassification"]!;
  assert.equal(entry.status, "unscored_unknown");
  assert.equal(entry.counterexample!.path, "templates/service-manifest.json");
  assert.notEqual(entry.counterexample!.before, entry.counterexample!.after);
  assert.ok((entry.verification ?? "").includes("independently discriminating counterexample"));
  assert.ok("corrected_control" in entry.counterexample!);
  assert.ok((entry.reason ?? "").toLowerCase().includes("unscored candidate"));
});
