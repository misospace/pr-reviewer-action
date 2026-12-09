/** #1911: the AGPL §13 corresponding-source offer. Pins the config validator
 * (the fail-closed boundary every surface feeds from), the artifact surfaces
 * that carry the offer (Dockerfile build arg, Helm conditional env, image
 * publication workflow), and the cross-surface guarantee that every accepted
 * URL is directly usable as a dashboard link. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { validateSourceOfferUrl, SOURCE_OFFER_URL_MAX_LENGTH } from "../src/config/source-offer.js";

const read = (path: string): string => readFileSync(path, "utf8");

test("the offer validator accepts plain http(s) source URLs", () => {
  const accepted: Array<[string, string]> = [
    ["https://github.com/misospace/pr-reviewer-action-fork", "https://github.com/misospace/pr-reviewer-action-fork"],
    ["https://git.example.test/group/project/-/tree/v1.2.3", "https://git.example.test/group/project/-/tree/v1.2.3"],
    ["http://localhost:8080/src", "http://localhost:8080/src"],
    ["https://example.test/", "https://example.test/"],
    ["  https://example.test/fork  ", "https://example.test/fork"],
    ["HTTPS://Example.Test/Fork", "HTTPS://Example.Test/Fork"],
    // Latin-1 is exactly the boundary Node's header writer carries: é
    // (U+00E9) is in, anything above it is refused.
    ["https://example.test/café", "https://example.test/café"],
  ];
  for (const [input, expected] of accepted) {
    const check = validateSourceOfferUrl(input);
    assert.equal(check.ok, true, input);
    assert.equal(check.ok ? check.url : "", expected, input);
  }
});

test("an empty value is the legal unconfigured state, and nothing substitutes upstream", () => {
  for (const input of ["", "   "]) {
    const check = validateSourceOfferUrl(input);
    assert.equal(check.ok, true, input);
    assert.equal(check.ok ? check.url : "", "", input);
  }
});

test("the offer validator refuses malformed, implicit-form, credential-bearing, and oversized URLs", () => {
  const refusals: Array<[string, string]> = [
    // Implicit scheme forms: the WHATWG parser accepts `https:example.com`
    // (it resolves to https://example.com), but no link surface treats it as
    // a URL — the validator refuses the forms the dashboard cannot link.
    ["https:example.com", "explicit http:// or https:// form"],
    ["https:/example.test", "explicit http:// or https:// form"],
    ["HTTPS:example.com", "explicit http:// or https:// form"],
    // Other schemes and unparseable values.
    ["notaurl", "explicit http:// or https:// form"],
    ["ftp://example.test/src", "explicit http:// or https:// form"],
    ["javascript:alert(1)", "explicit http:// or https:// form"],
    ["file:///etc/passwd", "explicit http:// or https:// form"],
    ["https://", "could not be parsed"],
    // Secret-carrying vectors.
    ["https://user:pass@example.test/fork", "credentials"],
    ["https://user@example.test/fork", "credentials"],
    ["https://example.test/fork?token=abc", "query string or fragment"],
    ["https://example.test/fork#section", "query string or fragment"],
    // Characters that would break the Link header grammar or the dashboard
    // link-shape check.
    ["https://example.test/<script>", "must be plain"],
    ["https://example.test/a\"b", "must be plain"],
    ["https://example.test/a\\b", "must be plain"],
    ["https://example.test/a`b", "must be plain"],
    // Characters Node's header writer cannot carry — it would throw
    // ERR_INVALID_CHAR inside the intake settle path; refused at the config
    // boundary instead of hanging deliveries at runtime.
    ["https://example.test/日本語", "beyond Latin-1"],
    // Whitespace, control characters, and the bound.
    ["https://example.test/with space", "whitespace or control characters"],
    ["https://example.test/\ttab", "whitespace or control characters"],
    ["https://example.test/" + "a".repeat(SOURCE_OFFER_URL_MAX_LENGTH), "bound"],
  ];
  for (const [value, reason] of refusals) {
    const check = validateSourceOfferUrl(value);
    assert.equal(check.ok, false, value);
    const actual = check.ok ? "" : check.reason;
    assert.ok(actual.includes(reason), `${value}: expected a refusal naming "${reason}", got "${actual}"`);
  }
});

test("the refusal reasons name the rule and never echo the value", () => {
  // Every reason string is a fixed phrase about the rule; none is built from
  // the rejected input.
  for (const value of ["notaurl", "ftp://x.test", "https://u:p@x.test", "https://x.test/?q=1", "https://x.test/\u0000"]) {
    const check = validateSourceOfferUrl(value);
    assert.equal(check.ok, false, value);
    const reason = check.ok ? "" : check.reason;
    for (const fragment of ["notaurl", "u:p", "x.test", "\u0000"]) {
      assert.ok(!reason.includes(fragment), "the refusal echoed the rejected value");
    }
  }
});

test("every accepted offer URL is directly usable as a dashboard link", () => {
  // The dashboard builds the link only for an explicit http(s):// shape
  // (renderSourceOffer in src/admin/dashboard.ts). The validator must accept
  // exactly that shape class, or a configured offer could render as inert
  // text instead of a link.
  const accepted = [
    "https://github.com/misospace/pr-reviewer-action-fork",
    "http://localhost:8080/src",
    "https://example.test/",
    "HTTPS://Example.Test/Fork",
    "https://git.example.test/group/project/-/tree/v1.2.3",
  ];
  for (const url of accepted) {
    const check = validateSourceOfferUrl(url);
    assert.equal(check.ok, true, url);
    const acceptedUrl = check.ok ? check.url : "";
    const lower = acceptedUrl.toLowerCase();
    assert.ok(lower.startsWith("http://") || lower.startsWith("https://"), `${url} must be a dashboard-linkable shape`);
  }
});

test("the Dockerfile carries the §13 offer as a build-arg-backed OCI label", () => {
  const dockerfile = read("deploy/images/Dockerfile");
  // An anchored instruction line, not prose or a comment.
  assert.match(dockerfile, /^ARG SOURCE_OFFER_URL="/m);
  // The source label interpolates the build arg.
  assert.match(dockerfile, /org\.opencontainers\.image\.source="\$\{SOURCE_OFFER_URL\}"/);
  // The default names upstream — pinned as the whole ARG line, not a substring
  // of any URL — and the modified-deployment override is documented.
  assert.match(dockerfile, /^ARG SOURCE_OFFER_URL="https:\/\/github\.com\/misospace\/pr-reviewer-action"$/m);
  assert.match(dockerfile, /modified deployment/i);
});

test("the image publication workflow passes the actual source repository URL to both image targets", () => {
  const doc = parse(read(".github/workflows/publish-images.yaml")) as {
    jobs: Record<string, { steps: Array<{ name?: string; with?: Record<string, unknown> }> }>;
  };
  const buildSteps = (job: string): Array<{ name: string; args: string }> =>
    (doc.jobs[job]?.steps ?? [])
      .filter((step) => step.with !== undefined && "build-args" in step.with)
      .map((step) => ({ name: step.name ?? "", args: String(step.with?.["build-args"]) }));
  // The publish job builds BOTH targets with the repository the images were
  // actually built from (the revision label pins the exact commit).
  const publish = buildSteps("publish");
  assert.equal(publish.length, 2, "both publish targets carry build args");
  for (const step of publish) {
    assert.ok(step.args.includes("SOURCE_OFFER_URL=${{ github.server_url }}/${{ github.repository }}"), `${step.name}: the offer names the actual source repository`);
    assert.ok(step.args.includes("GIT_REVISION=${{ env.SOURCE_SHA }}"), `${step.name}: the exact-revision binding is preserved`);
  }
  // The fork-build job builds BOTH targets with the FORK's URL — a fork build
  // never silently advertises unmodified upstream.
  const fork = buildSteps("build-fork-pr");
  assert.equal(fork.length, 2, "both fork-build targets carry build args");
  for (const step of fork) {
    assert.ok(step.args.includes("SOURCE_OFFER_URL=${{ github.event.pull_request.head.repo.html_url }}"), `${step.name}: a fork build offers the fork, never upstream`);
    assert.ok(step.args.includes("GIT_REVISION=${{ github.event.pull_request.head.sha }}"), `${step.name}: the exact-revision binding is preserved`);
  }
});

test("the Helm chart carries the §13 offer as a conditional env", () => {
  const values = parse(read("deploy/charts/pr-reviewer/values.yaml")) as {
    controller?: { sourceOffer?: unknown };
  };
  assert.equal(values.controller?.sourceOffer, "", "the chart default is unconfigured — never upstream");
  const schema = JSON.parse(read("deploy/charts/pr-reviewer/values.schema.json")) as {
    properties: { controller: { properties: Record<string, { type?: string; maxLength?: number }> } };
  };
  const offer = schema.properties.controller.properties["sourceOffer"];
  assert.equal(offer?.type, "string");
  assert.equal(offer?.maxLength, SOURCE_OFFER_URL_MAX_LENGTH);
  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  // The env renders only when the value is set — unset stays genuinely absent.
  assert.match(helpers, /\{\{- if \$v\.sourceOffer \}\}/);
  assert.match(helpers, /- name: PR_REVIEWER_SOURCE_OFFER_URL\n {2}value: \{\{ \$v\.sourceOffer \| quote \}\}/);
});