/** #1911: the AGPL §13 corresponding-source offer. Pins the config validator
 * (the fail-closed boundary every surface feeds from) and the artifact
 * surfaces that carry the offer: the Dockerfile build-arg-backed OCI source
 * label and the Helm chart's conditional env. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { validateSourceOfferUrl, SOURCE_OFFER_URL_MAX_BYTES } from "../src/config/source-offer.js";

const read = (path: string): string => readFileSync(path, "utf8");

test("the offer validator accepts plain http(s) source URLs", () => {
  const accepted: Array<[string, string]> = [
    ["https://github.com/misospace/pr-reviewer-action-fork", "https://github.com/misospace/pr-reviewer-action-fork"],
    ["https://git.example.test/group/project/-/tree/v1.2.3", "https://git.example.test/group/project/-/tree/v1.2.3"],
    ["http://localhost:8080/src", "http://localhost:8080/src"],
    ["https://example.test/", "https://example.test/"],
    ["  https://example.test/fork  ", "https://example.test/fork"],
    ["HTTPS://Example.Test/Fork", "HTTPS://Example.Test/Fork"],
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

test("the offer validator refuses malformed, non-http(s), credential-bearing, and oversized URLs", () => {
  const refusals: Array<[string, RegExp]> = [
    ["notaurl", /parsed/],
    ["https://", /parsed/],
    ["ftp://example.test/src", /http or https/],
    ["javascript:alert(1)", /http or https/],
    ["file:///etc/passwd", /http or https/],
    ["https://user:pass@example.test/fork", /credentials/],
    ["https://user@example.test/fork", /credentials/],
    ["https://example.test/fork?token=abc", /query string or fragment/],
    ["https://example.test/fork#section", /query string or fragment/],
    ["https://example.test/with space", /whitespace or control/],
    ["https://example.test/\ttab", /whitespace or control/],
    ["https://example.test/" + "a".repeat(SOURCE_OFFER_URL_MAX_BYTES), /bound/],
  ];
  for (const [value, reason] of refusals) {
    const check = validateSourceOfferUrl(value);
    assert.equal(check.ok, false, value);
    assert.match(check.ok ? "" : check.reason, reason, value);
  }
});

test("the refusal reasons name the rule and never echo the value", () => {
  // Every reason string is a fixed phrase about the rule; none is built from
  // the rejected input.
  for (const value of ["notaurl", "ftp://x.test", "https://u:p@x.test", "https://x.test/?q=1", "https://x.test/\u0000"]) {
    const check = validateSourceOfferUrl(value);
    assert.equal(check.ok, false, value);
    const reason = check.ok ? "" : check.reason;
    assert.doesNotMatch(reason, /notaurl|u:p|x\.test|\u0000/);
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
  assert.equal(offer?.maxLength, SOURCE_OFFER_URL_MAX_BYTES);
  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  // The env renders only when the value is set — unset stays genuinely absent.
  assert.match(helpers, /\{\{- if \$v\.sourceOffer \}\}/);
  assert.match(helpers, /- name: PR_REVIEWER_SOURCE_OFFER_URL\n {2}value: \{\{ \$v\.sourceOffer \| quote \}\}/);
});