/**
 * Dependency-evidence settlement fixtures: the lexical identity rules
 * (#1763/#1782 — canonical catalog, Docker Hub, and registry-redirect
 * mappings) and the evidence-ledger evaluation seam (#1821/#1831/#1822/
 * #1943). Dependency-obligation rows settle only from validated
 * acquisitions — fail closed, never from prose.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  parseHeadBoundCiEvidenceValue,
} from "../src/enforcement/required-check-ci.js";
import { buildEvidenceLedger, checkEvidenceTagsFromArtifact, evaluateRowEvidence } from "../src/enforcement/evidence-receipts.js";
import { canonicalRegistryCatalogImageIdentity, isCanonicalSourceRepoIdentity, registryDocumentSourceRepo, registryRedirectSourceMapping, sourceRepoSurfaceIdentity } from "../src/tools/dependency-evidence.js";

const HEAD = "06c68c884ba5b64626f357cb37dd2ea728c7e9db";

test("#1726: the replay's CI evidence shape is the gate's own parse output", () => {
  const parsed = parseHeadBoundCiEvidenceValue({
    version: 1,
    head_sha: HEAD,
    final_state: "success",
    checks: [{ name: "validate", state: "success", conclusion: "success" }],
  });
  assert.equal(parsed?.headSha, HEAD);
});

test("#1763: canonicalRegistryCatalogImageIdentity recognizes only canonical catalog surfaces — everything else fails closed", () => {
  // The accepted catalog surfaces, canonicalized to the scope identity.
  assert.equal(
    canonicalRegistryCatalogImageIdentity("https://ghcr.io/prometheus-community/charts/prometheus-blackbox-exporter"),
    "ghcr.io/prometheus-community/charts/prometheus-blackbox-exporter",
  );
  assert.equal(canonicalRegistryCatalogImageIdentity("HTTPS://GHCR.IO/SirKirby/Unifi-Network-MCP"), "ghcr.io/sirkirby/unifi-network-mcp");
  assert.equal(canonicalRegistryCatalogImageIdentity("https://hub.docker.com/r/open-telemetry/opentelemetry-collector"), "docker.io/open-telemetry/opentelemetry-collector");
  assert.equal(canonicalRegistryCatalogImageIdentity("https://hub.docker.com/_/alpine"), "docker.io/alpine");
  assert.equal(canonicalRegistryCatalogImageIdentity("https://hub.docker.com/r/library/alpine/"), "docker.io/alpine");
  assert.equal(canonicalRegistryCatalogImageIdentity("https://www.hub.docker.com/r/library/nginx"), "docker.io/nginx");
  assert.equal(canonicalRegistryCatalogImageIdentity("https://docker.io/r/library/alpine"), "docker.io/alpine");
  // The Docker Hub repository-API document (#1782 round 2 — the publisher
  // METADATA JSON surface with the `source`/`repository` fields): the exact
  // repository path under the namespace-owning host, with deeper
  // sub-resources (`/tags`, `/images`) pages OF that same repository.
  assert.equal(canonicalRegistryCatalogImageIdentity("https://hub.docker.com/v2/repositories/library/alpine/"), "docker.io/alpine");
  assert.equal(canonicalRegistryCatalogImageIdentity("https://hub.docker.com/v2/repositories/prom/prometheus"), "docker.io/prom/prometheus");
  assert.equal(canonicalRegistryCatalogImageIdentity("https://hub.docker.com/v2/repositories/alpinelinux/docker-alpine/tags"), "docker.io/alpinelinux/docker-alpine");
  assert.equal(canonicalRegistryCatalogImageIdentity("https://quay.io/repository/prometheus/prometheus"), "quay.io/prometheus/prometheus");
  assert.equal(canonicalRegistryCatalogImageIdentity("https://quay.io/coreos/etcd"), "quay.io/coreos/etcd");
  assert.equal(canonicalRegistryCatalogImageIdentity("https://mcr.microsoft.com/dotnet/runtime"), "mcr.microsoft.com/dotnet/runtime");
  assert.equal(canonicalRegistryCatalogImageIdentity("https://public.ecr.aws/nginx/nginx"), "public.ecr.aws/nginx/nginx");
  assert.equal(canonicalRegistryCatalogImageIdentity("https://gallery.ecr.aws/nginx/nginx"), "gallery.ecr.aws/nginx/nginx");
  assert.equal(canonicalRegistryCatalogImageIdentity("https://registry.k8s.io/ingress-nginx/controller"), "registry.k8s.io/ingress-nginx/controller");
  // Off-vocabulary hosts, dirty hosts, escapes, shallower/deeper pages, and
  // non-URLs name nothing (fail closed).
  for (const negative of [
    "https://docker.limited/library/alpine",
    "https://ghcr.io:443/o/n",
    "https://token@ghcr.io/o/n",
    "https://ghcr.io/o/r%2Fx",
    "https://quay.io/repository/%41/b",
    "https://hub.docker.com/r/o/n/extra",
    "https://hub.docker.com/r/o",
    "https://hub.docker.com/search?q=alpine",
    "https://hub.docker.com/u/sirkirby",
    // Wrong repository-API shapes: the collection root, a namespace without
    // a repository, and the search endpoint all name no artifact
    // (#1782 round 2 — only `/v2/repositories/<owner>/<name>[/<sub>]`).
    "https://hub.docker.com/v2/repositories",
    "https://hub.docker.com/v2/repositories/onlyone",
    "https://hub.docker.com/v2/search",
    "https://hub.docker.com",
    "https://ghcr.io",
    "https://ghcr.io/",
    "https://ghcr.io/o",
    "https://gcr.io/single",
    "alpine",
    "",
  ]) {
    assert.equal(canonicalRegistryCatalogImageIdentity(negative), null, negative);
  }
});

test("#1782: registryDocumentSourceRepo / sourceRepoSurfaceIdentity — the lexical mapping rules fail closed", () => {
  // Publisher spellings that establish the mapping.
  const cases: Array<[string, string]> = [
    ['{"annotations":{"org.opencontainers.image.source":"https://github.com/o/r"}}', "github.com/o/r"],
    ['LABEL org.opencontainers.image.source=https://github.com/o/r', "github.com/o/r"],
    ['{"source":"https://www.GitHub.com/O/R.git"}', "github.com/o/r"],
    ['{"source":"https://github.com/o/r/tree/main"}', "github.com/o/r"],
    ['{"repository":"https://gitlab.example.org/team/component","x":1}', "gitlab.example.org/team/component"],
    ['"source": "https://github.com/o/r", "other": "https://github.com/o/r"', "github.com/o/r"],
    ['{"source":"https://github.com/o/r.git.git"}', "github.com/o/r"],
    ['{"source":"https://www.www.example.com/o/r"}', "example.com/o/r"],
  ];
  for (const [content, expected] of cases) {
    assert.equal(registryDocumentSourceRepo(content), expected, content);
    // Every accepted claim is exactly its own canonical form: the strict
    // ledger reader's re-check always survives the round-trip.
    assert.equal(isCanonicalSourceRepoIdentity(expected), true, expected);
  }
  // No claim, malformed claims, and CONFLICTING claims all yield nothing.
  for (const content of [
    "",
    "a prose page mentioning the word source",
    '{"source":"https://github.com/o"}',
    '{"source":"https://github.com"}',
    '{"source":"https://localhost/o/r"}',
    '{"source":"https://user@github.com/o/r"}',
    '{"source":"https://github.com:443/o/r"}',
    '{"source":"https://github.com/%6f/r"}',
    '{"source":"http://github.com/o/r","repository":"https://gitlab.com/x/y"}',
    '{"source":"git@github.com:o/r"}',
    '{"org.opencontainers.image.source":"https://github.com/a/b","source":"https://github.com/c/d"}',
  ]) {
    assert.equal(registryDocumentSourceRepo(content), null, content);
  }
  // The surface side: repository-addressing URLs canonicalize, everything
  // else names no repository.
  assert.equal(sourceRepoSurfaceIdentity("https://github.com/sirkirby/unifi-mcp/compare/1...2"), "github.com/sirkirby/unifi-mcp");
  assert.equal(sourceRepoSurfaceIdentity("https://www.github.com/o/r"), "github.com/o/r");
  assert.equal(sourceRepoSurfaceIdentity("https://github.com/o/r.git"), "github.com/o/r");
  for (const url of [
    "",
    "github.com/o/r",
    "https://github.com/o",
    "https://github.com",
    "https://user@github.com/o/r",
    "https://github.com:8443/o/r",
    "https://github.com/o/%72/releases",
    "ftp://github.com/o/r",
  ]) {
    assert.equal(sourceRepoSurfaceIdentity(url), null, url);
  }
});

test("#1782 round 2: registryRedirectSourceMapping — the lexical registry-host-asserted artifact→source rule fails closed", () => {
  // The organic GHCR image chain (real capture, 2026-11-22): the registry's
  // terminal page is the repository-addressing pkgs surface for exactly
  // THIS artifact, so the chain asserts `github.com/sirkirby/unifi-mcp`.
  assert.equal(
    registryRedirectSourceMapping("https://ghcr.io/sirkirby/unifi-network-mcp", "https://github.com/sirkirby/unifi-mcp/pkgs/container/unifi-network-mcp"),
    "github.com/sirkirby/unifi-mcp",
  );
  // The organic OCI-chart chain: the registry's OWN spelling of a nested
  // artifact path is `%2f`-joined and decodes to the slug's path BELOW the
  // ghcr.io namespace (the namespace itself is not part of the marker).
  assert.equal(
    registryRedirectSourceMapping("https://ghcr.io/prometheus-community/charts/prometheus-blackbox-exporter", "https://github.com/prometheus-community/helm-charts/pkgs/container/charts%2Fprometheus-blackbox-exporter"),
    "github.com/prometheus-community/helm-charts",
  );
  for (const finalUrl of [
    // Not github.com: a mirror spelling the whole marker asserts nothing —
    // only the registry operator's own host chain does.
    "https://mirror.example/sirkirby/unifi-mcp/pkgs/container/unifi-network-mcp",
    // The marker misspelled, or not immediately after <owner>/<repo>.
    "https://github.com/sirkirby/unifi-mcp/pkg/container/unifi-network-mcp",
    "https://github.com/sirkirby/unifi-mcp/docs/pkgs/container/x",
    // The marker spelled deeper than the repository's own five segments.
    "https://github.com/sirkirby/unifi-mcp/pkgs/container/unifi-network-mcp/too-deep",
    // The repository-INDEPENDENT GitHub package hop: it never resolved to
    // a repository, so it asserts none. The reserved `-` namespace is not
    // an owner — neither the 4-segment hop URL nor a five-segment
    // `pkgs/container` lookalike under it maps to anything.
    "https://github.com/-/sirkirby/packages/container/package/unifi-network-mcp",
    "https://github.com/-/sirkirby/pkgs/container/unifi-network-mcp",
    // Artifact mismatch: the redirect speaks about a different package.
    "https://github.com/sirkirby/unifi-mcp/pkgs/container/other-artifact",
    // The namespace-qualified spelling is not the registry's: the marker
    // names the artifact below ghcr.io/<namespace>, never the full path.
    "https://github.com/sirkirby/unifi-mcp/pkgs/container/sirkirby%2funifi-network-mcp",
    // Any percent-escape OTHER than the registry's own `%2f` is not a
    // clean identity character.
    "https://github.com/sirkirby/unifi-mcp/pkgs/container/unifi%2enetwork-mcp",
  ]) {
    assert.equal(registryRedirectSourceMapping("https://ghcr.io/sirkirby/unifi-network-mcp", finalUrl), null, finalUrl);
  }
  // And the REQUESTED side must itself be the canonical ghcr catalog: the
  // other accepted registry hosts answer no repository-addressing package
  // redirect, and a non-canonical ghcr target names no artifact to speak
  // about.
  assert.equal(registryRedirectSourceMapping("https://hub.docker.com/r/sirkirby/unifi-mcp", "https://github.com/sirkirby/unifi-mcp/pkgs/container/unifi-mcp"), null);
  assert.equal(registryRedirectSourceMapping("https://ghcr.io/o", "https://github.com/sirkirby/unifi-mcp/pkgs/container/unifi-network-mcp"), null);
  // A terminal URL carrying transport query/fragment noise canonicalizes
  // EXACTLY like the clean chain (the shared repository-surface grammar
  // strips `[?#]…` the same way it does for every other surface identity),
  // while garbage smuggled into the artifact segment WITHOUT a `?` is a
  // mismatch and asserts nothing.
  assert.equal(registryRedirectSourceMapping("https://ghcr.io/sirkirby/unifi-network-mcp", "https://github.com/sirkirby/unifi-mcp/pkgs/container/unifi-network-mcp?tab=overview"), "github.com/sirkirby/unifi-mcp");
  assert.equal(registryRedirectSourceMapping("https://ghcr.io/sirkirby/unifi-network-mcp", "https://github.com/sirkirby/unifi-mcp/pkgs/container/unifi-network-mcp&evil=1"), null);
});

// ---------------------------------------------------------------------------
// #1821 (independent review): the organic #1819 acceptance shape.
// An `@types/node` 26.6.7 → 26.6.10 lockfile bump whose upstream
// (DefinitelyTyped) publishes NO per-version Git tag: the model's tag/compare
// lookups 404, and ordinary registry version-doc fetches attribute provenance
// only — so the mandatory `release_delta` row could not settle. The code-owned
// exact published-package comparison (integrity- and manifest-verified trees,
// compared without any tag) now rides the ledger and settles exactly what it
// proved — and nothing it did not.
// ---------------------------------------------------------------------------

const TYPES_NODE = [{ slug: "types/node", versions: ["26.6.7", "26.6.10"], raw_versions: ["26.6.7", "26.6.10"] }];

const NPM1819_ROWS = [
  { text: "establish upstream provenance for the updated dependency: publisher and canonical source repository", row_class: "objective", gate: "dependency-evidence", obligations: ["provenance"], dependency_scope: TYPES_NODE },
  { text: "inspect the exact old→new upstream release delta for the updated dependency", row_class: "objective", gate: "dependency-evidence", obligations: ["release_delta"], dependency_scope: TYPES_NODE },
  { text: "check upstream security advisories for the updated dependency version range, or report the advisory check as not performed", row_class: "objective", gate: "dependency-evidence", obligations: ["security_advisory"], dependency_scope: TYPES_NODE },
];

function npm1819Tags(text: string) {
  const row = NPM1819_ROWS.find((candidate) => candidate.text === text)!;
  const tags = checkEvidenceTagsFromArtifact([row]);
  assert.equal(tags.length, 1);
  return tags[0]!;
}

/** The #1819 run's trace: the tag-era lookups all failed (DefinitelyTyped has
 * no per-version tags), and NO successful acquisition carries the exact
 * old→new pair through lexical attribution. */
const NPM1819_CALLS = [
  { tool: "read_file", args: { path: "package-lock.json" }, status: "ok" },
  { tool: "web_fetch", args: { url: "https://github.com/DefinitelyTyped/DefinitelyTyped/compare/types-node-26.6.7...types-node-26.6.10" }, status: "error" },
  { tool: "web_fetch", args: { url: "https://registry.npmjs.org/@types%2Fnode" }, status: "ok" },
];
const NPM1819_RESULTS = [
  { status: "ok", result: { content: "lockfile" } },
  { status: "error", result: { error: "HTTP 404" } },
  { status: "ok", result: { content: "{}", truncated: false, status: 200 } },
];

function npm1819Ledger(verified: unknown[]) {
  return buildEvidenceLedger({
    toolCalls: NPM1819_CALLS,
    toolResults: NPM1819_RESULTS,
    certifiedDiffPayloads: [],
    rawDiff: null,
    candidatePaths: [],
    npmPackageComparisons: { schema: "npm-package-comparisons/v1", verified },
    reviewedHeadSha: HEAD,
  });
}

test("#1821 replay: a valid tag-less published-package comparison settles the mandatory release-delta row", () => {
  const ledger = npm1819Ledger([{ slug: "types/node", oldVersion: "26.6.7", newVersion: "26.6.10" }]);
  assert.equal(ledger.state, "valid");
  const delta = evaluateRowEvidence(npm1819Tags(NPM1819_ROWS[1]!.text), NPM1819_ROWS[1]!.text, ledger);
  assert.equal(delta.state, "receipt-backed");
  assert.deepEqual(delta.receipts.sort(), ["npm-compare:types/node@26.6.10", "npm-compare:types/node@26.6.7"]);
  // The canonical registry documents the phase read also settle provenance…
  const provenance = evaluateRowEvidence(npm1819Tags(NPM1819_ROWS[0]!.text), NPM1819_ROWS[0]!.text, ledger);
  assert.equal(provenance.state, "receipt-backed");
  // …but nothing here checked advisories: that row stays fail-closed, never
  // carried by proximity to the comparison (no manufactured clean verdict).
  const advisory = evaluateRowEvidence(npm1819Tags(NPM1819_ROWS[2]!.text), NPM1819_ROWS[2]!.text, ledger);
  assert.ok(advisory.state === "receipt-absent" || advisory.state === "receipt-mismatch", `advisory must not settle, got ${advisory.state}`);
});

test("#1821 replay negatives: failed, mismatched, and partial comparisons never settle the release-delta row", () => {
  const deltaTag = npm1819Tags(NPM1819_ROWS[1]!.text);
  // (a) The comparison FAILED (registry miss / integrity refusal): the
  // artifact carries nothing, and the run's own tag-era trace settles no
  // delta — the pre-#1821 fail-closed reading stands.
  const failed = evaluateRowEvidence(deltaTag, deltaTag.text, npm1819Ledger([]));
  assert.ok(failed.state === "receipt-absent" || failed.state === "receipt-mismatch", `failed comparison must not settle, got ${failed.state}`);
  // (b) WRONG slug: evidence for another package never speaks about this row.
  const wrongSlug = evaluateRowEvidence(deltaTag, deltaTag.text, npm1819Ledger([{ slug: "types/notes", oldVersion: "26.6.7", newVersion: "26.6.10" }]));
  assert.ok(wrongSlug.state === "receipt-absent" || wrongSlug.state === "receipt-mismatch", `wrong slug must not settle, got ${wrongSlug.state}`);
  // (c) WRONG version pair: provenance still binds (the document is for THIS
  // slug), but the asserted old→new pair never appears — mismatch, not backed.
  const wrongPair = npm1819Ledger([{ slug: "types/node", oldVersion: "26.6.7", newVersion: "26.6.9" }]);
  assert.equal(evaluateRowEvidence(deltaTag, deltaTag.text, wrongPair).state, "receipt-mismatch");
  assert.equal(evaluateRowEvidence(npm1819Tags(NPM1819_ROWS[0]!.text), NPM1819_ROWS[0]!.text, wrongPair).state, "receipt-backed");
  // (d) PARTIAL: an aggregate row naming two packages settles only when EVERY
  // entry's delta is covered — one verified package credits nothing.
  const aggregateRow = {
    text: "inspect the exact old→new upstream release delta for the updated dependency",
    row_class: "objective", gate: "dependency-evidence", obligations: ["release_delta"],
    dependency_scope: [{ slug: "lodash", versions: ["4.17.21", "4.18.0"], raw_versions: ["4.17.21", "4.18.0"] }],
  };
  const aggregateTags = checkEvidenceTagsFromArtifact([
    { ...aggregateRow, dependency_scope: [{ slug: "types/node", versions: ["26.6.7", "26.6.10"], raw_versions: ["26.6.7", "26.6.10"] }, { slug: "lodash", versions: ["4.17.21", "4.18.0"], raw_versions: ["4.17.21", "4.18.0"] }] },
  ]);
  assert.equal(aggregateTags.length, 1);
  const partial = evaluateRowEvidence(aggregateTags[0]!, aggregateRow.text, npm1819Ledger([{ slug: "types/node", oldVersion: "26.6.7", newVersion: "26.6.10" }]));
  assert.ok(partial.state === "receipt-mismatch" || partial.state === "receipt-absent", `partial coverage must not settle, got ${partial.state}`);
});

function npmNoTraceLedger(verified: readonly unknown[]) {
  return buildEvidenceLedger({
    npmPackageComparisons: { schema: "npm-package-comparisons/v1", verified },
  });
}

test("#1831: trace evidence cannot settle folded raw versions, but exact-case trace and code-owned comparison can", () => {
  const foldedScope = [{ slug: "astro", versions: ["1.0.0-rc1", "1.0.1"], raw_versions: ["1.0.0-RC1", "1.0.1"] }];
  const row = { text: "inspect the exact old→new upstream release delta for the updated dependency", row_class: "objective", gate: "dependency-evidence", obligations: ["release_delta"], dependency_scope: foldedScope };
  const [tag] = checkEvidenceTagsFromArtifact([row]);
  assert.ok(tag);
  const artifactRoundTrip = checkEvidenceTagsFromArtifact(JSON.parse(JSON.stringify([row])));
  assert.deepEqual(artifactRoundTrip[0]?.dependencyScope[0]?.raw_versions, ["1.0.0-RC1", "1.0.1"]);
  const traceLedger = (version: string) => buildEvidenceLedger({
    toolCalls: [{ tool: "web_fetch", args: { url: `https://registry.npmjs.org/astro/${version}/compare/1.0.1` }, status: "ok" }],
    toolResults: [{ status: "ok", result: { content: "compared", status: 200 } }],
  });
  const folded = traceLedger("1.0.0-rc1");
  assert.notEqual(evaluateRowEvidence(tag!, row.text, folded).state, "receipt-backed");
  const exact = traceLedger("1.0.0-RC1");
  assert.equal(evaluateRowEvidence(tag!, row.text, exact).state, "receipt-backed");
  for (const version of ["1.0.0-RC1.foo", "1.0.0-RC1.2", "9.1.0.0-RC1"]) {
    assert.equal(evaluateRowEvidence(tag!, row.text, traceLedger(version)).state, "receipt-mismatch", version);
  }
  const compare = buildEvidenceLedger({
    toolCalls: [{ tool: "web_fetch", args: { url: "https://github.com/astro/astro/compare/1.0.0-RC1...1.0.1" }, status: "ok" }],
    toolResults: [{ status: "ok", result: { content: "compared" } }],
  });
  assert.equal(evaluateRowEvidence(tag!, row.text, compare).state, "receipt-backed");
  const unicodePrefix = traceLedger("İ/1.0.0-RC1");
  assert.equal(evaluateRowEvidence(tag!, row.text, unicodePrefix).state, "receipt-backed",
    "a non-ASCII prefix must not shift offsets used for ASCII version boundaries");
  const unicodeSuffix = traceLedger("1.0.0-RC1/İ");
  assert.equal(evaluateRowEvidence(tag!, row.text, unicodeSuffix).state, "receipt-backed");
  for (const identity of ["https://registry.npmjs.org/astro/1.0.0-RC1/compare/1.0.1", "https://evil.example/compare?dep=astro&v=1.0.0-RC1suffix/1.0.1", "https://registry.npmjs.org/astro/v1.0.0-RC1/compare/1.0.1"]) {
    const ledger = buildEvidenceLedger({
      toolCalls: [{ tool: "web_fetch", args: { url: identity }, status: "ok" }],
      toolResults: [{ status: "ok", result: { content: "compared", status: 200 } }],
    });
    if (identity.includes("evil.example")) assert.notEqual(evaluateRowEvidence(tag!, row.text, ledger).state, "receipt-backed");
    else assert.equal(evaluateRowEvidence(tag!, row.text, ledger).state, "receipt-backed");
  }
  const mismatchedCodeOwned = npmNoTraceLedger([{ slug: "astro", oldVersion: "1.0.0-rc1", newVersion: "1.0.1" }]);
  assert.notEqual(evaluateRowEvidence(tag!, row.text, mismatchedCodeOwned).state, "receipt-backed");
  const canonicalRow = { ...row, dependency_scope: [{ slug: "astro", versions: ["1.0.0-rc1", "1.0.1"], raw_versions: ["1.0.0-rc1", "1.0.1"] }] };
  const canonicalTag = checkEvidenceTagsFromArtifact([canonicalRow])[0]!;
  assert.equal(evaluateRowEvidence(canonicalTag, row.text, mismatchedCodeOwned).state, "receipt-backed");
  const legacy = checkEvidenceTagsFromArtifact([{ ...row, dependency_scope: [{ slug: "astro", versions: ["1.0.0-rc1", "1.0.1"] }] }])[0]!;
  assert.deepEqual(legacy.dependencyScope[0]?.raw_versions, undefined);
  assert.notEqual(evaluateRowEvidence(legacy, row.text, exact).state, "receipt-backed");
  const legacyProvenance = checkEvidenceTagsFromArtifact([{ ...row, obligations: ["provenance"], dependency_scope: [{ slug: "astro", versions: ["1.0.0-rc1", "1.0.1"] }] }])[0]!;
  assert.equal(evaluateRowEvidence(legacyProvenance, row.text, traceLedger("1.0.0-RC1")).state, "receipt-backed");
});

// Review of #1825: the artifact reader REJECTS a noncanonical identity field
// rather than case-folding it. The raw manifest spelled `26.6.7-RC1`; npm
// publishes case-sensitively, so folding it here would credit the SEPARATE
// lowercase `26.6.7-rc1` release the run never established — and the scope
// entry (also folded) would match, settling the row for the wrong version.
test("#1822: an uncovered dependency row discloses the exact cells its receipts do not cover", () => {
  // (a) WRONG version pair: provenance still binds (the document is for
  // THIS slug) but the asserted old→new pair never appears — the gap names
  // exactly the release-delta cell.
  const deltaTag = npm1819Tags(NPM1819_ROWS[1]!.text);
  const wrongPair = evaluateRowEvidence(deltaTag, deltaTag.text, npm1819Ledger([{ slug: "types/node", oldVersion: "26.6.7", newVersion: "26.6.9" }]));
  assert.equal(wrongPair.state, "receipt-mismatch");
  assert.deepEqual([...wrongPair.uncoveredCells], ["release_delta:types/node"]);
  // (b) A covered row discloses no gap.
  const provenance = evaluateRowEvidence(npm1819Tags(NPM1819_ROWS[0]!.text), NPM1819_ROWS[0]!.text, npm1819Ledger([{ slug: "types/node", oldVersion: "26.6.7", newVersion: "26.6.10" }]));
  assert.equal(provenance.state, "receipt-backed");
  assert.deepEqual([...provenance.uncoveredCells], []);
  // (c) An aggregate row naming two packages names the UNCOVERED package —
  // not one undifferentiated failure for the whole scope.
  const aggregateTags = checkEvidenceTagsFromArtifact([
    { text: NPM1819_ROWS[1]!.text, row_class: "objective", gate: "dependency-evidence", obligations: ["release_delta"], dependency_scope: [TYPES_NODE[0]!, { slug: "lodash", versions: ["4.17.21", "4.18.0"], raw_versions: ["4.17.21", "4.18.0"] }] },
  ]);
  assert.equal(aggregateTags.length, 1);
  const partial = evaluateRowEvidence(aggregateTags[0]!, NPM1819_ROWS[1]!.text, npm1819Ledger([{ slug: "types/node", oldVersion: "26.6.7", newVersion: "26.6.10" }]));
  assert.equal(partial.state, "receipt-mismatch");
  assert.deepEqual([...partial.uncoveredCells], ["release_delta:lodash"]);
  // (d) The #1819 advisory row's gap names the advisory cell. NO receipt in
  // the run attributes security_advisory (the registry documents the
  // comparison acquired attribute provenance/release_delta), so the state is
  // receipt-absent — and the gap still names the exact cell the run must
  // still acquire, never an undifferentiated failure.
  const advisory = evaluateRowEvidence(npm1819Tags(NPM1819_ROWS[2]!.text), NPM1819_ROWS[2]!.text, npm1819Ledger([{ slug: "types/node", oldVersion: "26.6.7", newVersion: "26.6.10" }]));
  assert.equal(advisory.state, "receipt-absent");
  assert.deepEqual([...advisory.uncoveredCells], ["security_advisory:types/node"]);
});

const FAST_WRAP = [{ slug: "fast-wrap-ansi", versions: ["0.2.2", "0.2.4"], raw_versions: ["0.2.2", "0.2.4"] }];
const FAST_WRAP_ADVISORY_ROW = { text: "check upstream security advisories for the updated dependency version range, or report the advisory check as not performed", row_class: "objective", gate: "dependency-evidence", obligations: ["security_advisory"], dependency_scope: FAST_WRAP };

function fastWrapAdvisoryState(verified: unknown[], calls: unknown[] = [], results: unknown[] = []) {
  const ledger = buildEvidenceLedger({
    toolCalls: [{ tool: "read_file", args: { path: "package-lock.json" }, status: "ok" }, ...calls],
    toolResults: [{ status: "ok", result: { content: "lockfile" } }, ...results],
    certifiedDiffPayloads: [],
    rawDiff: null,
    candidatePaths: [],
    npmPackageComparisons: { schema: "npm-package-comparisons/v1", verified },
    reviewedHeadSha: HEAD,
  });
  const tags = checkEvidenceTagsFromArtifact([FAST_WRAP_ADVISORY_ROW]);
  return evaluateRowEvidence(tags[0]!, FAST_WRAP_ADVISORY_ROW.text, ledger).state;
}

test("#1943: the #1942 mechanism — a model advisory lookup naming the package but not both versions is receipt-mismatch", () => {
  const state = fastWrapAdvisoryState(
    [{ slug: "fast-wrap-ansi", oldVersion: "0.2.2", newVersion: "0.2.4" }],
    [{ tool: "web_fetch", args: { url: "https://github.com/advisories?query=fast-wrap-ansi" }, status: "ok" }],
    [{ status: "ok", result: { content: "No results", truncated: false, status: 200 } }],
  );
  assert.equal(state, "receipt-mismatch");
});

test("#1943: the code-owned advisory lookup settles the row through the unchanged exact-version matcher", () => {
  assert.equal(fastWrapAdvisoryState([{ slug: "fast-wrap-ansi", oldVersion: "0.2.2", newVersion: "0.2.4", advisoriesChecked: true }]), "receipt-backed");
});

test("#1943 negatives: wrong package, wrong version, unchecked and forged flags never settle the advisory row", () => {
  const unsettled = (verified: unknown[]): void => {
    const state = fastWrapAdvisoryState(verified);
    assert.ok(state === "receipt-absent" || state === "receipt-mismatch", `must not settle, got ${state}`);
  };
  unsettled([]);
  unsettled([{ slug: "fast-wrap-ansi", oldVersion: "0.2.2", newVersion: "0.2.4" }]);
  unsettled([{ slug: "fast-wrap", oldVersion: "0.2.2", newVersion: "0.2.4", advisoriesChecked: true }]);
  unsettled([{ slug: "fast-wrap-ansi", oldVersion: "0.2.2", newVersion: "0.2.3", advisoriesChecked: true }]);
  for (const forged of [false, "true", 1, null]) {
    unsettled([{ slug: "fast-wrap-ansi", oldVersion: "0.2.2", newVersion: "0.2.4", advisoriesChecked: forged }]);
  }
});
