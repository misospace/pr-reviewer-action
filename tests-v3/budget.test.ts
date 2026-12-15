import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveToolMaxRequests,
  sizeScaledToolBudget,
  TOOL_REQUEST_HARD_MAX,
  TOOL_REQUEST_TIER_DEFAULTS,
} from "../src/tools/budget.js";

test("the primary override wins and reports its source", () => {
  const primary = resolveToolMaxRequests("primary", { PRIMARY_TOOL_MAX_REQUESTS: "12", TOOL_MAX_REQUESTS: "3" });
  assert.deepEqual(primary, { route: "primary", budget: 12, source: "primary-override", configured: 12 });
  const invalid = resolveToolMaxRequests("primary", { PRIMARY_TOOL_MAX_REQUESTS: "abc", TOOL_MAX_REQUESTS: "7" });
  assert.equal(invalid.source, "explicit");
  assert.equal(invalid.budget, 7);
});

test("without a size signal the resolver keeps the pre-#810 tier defaults", () => {
  // No third argument: exercise the no-size-signal call shape.
  assert.deepEqual(resolveToolMaxRequests("primary", {}), { route: "primary", budget: 40, source: "tier-default", configured: null });
  assert.deepEqual(resolveToolMaxRequests("smart", {}), { route: "smart", budget: 45, source: "tier-default", configured: null });
  assert.deepEqual(resolveToolMaxRequests("smart", { TOOL_ESCALATION: "true" }), { route: "escalated", budget: 50, source: "tier-default", configured: null });
  // #1253: the tier is the only route signal — a stray REVIEW_CONTEXT_PROFILE
  // env value (the removed ambient override) never widens the primary budget.
  assert.deepEqual(
    resolveToolMaxRequests("primary", { REVIEW_CONTEXT_PROFILE: "smart" }),
    { route: "primary", budget: 40, source: "tier-default", configured: null },
  );
  // An explicit null size (no artifacts seen) behaves identically.
  assert.equal(resolveToolMaxRequests("smart", {}, null).source, "tier-default");
});

test("#810: a large PR scales the budget above the smart tier default but under the ceiling", () => {
  // A PR whose scaled derivation (ceil(files/4) + ceil(lines/400)) clears the smart floor.
  const size = { changedFiles: 180, changedLines: 400 };
  const smart = resolveToolMaxRequests("smart", {}, size);
  assert.equal(smart.budget, 45 + 1); // ceil(180/4) + ceil(400/400)
  assert.equal(smart.source, "size-scaled");
  assert.equal(smart.configured, null);
  assert.ok(smart.budget > 45, "scaled budget must exceed the smart tier default");
  assert.ok(smart.budget < TOOL_REQUEST_HARD_MAX, "scaled budget must stay under the hard ceiling");
  // The floor is per-route: the same PR on the primary route also scales above 40.
  const primary = resolveToolMaxRequests("primary", {}, size);
  assert.equal(primary.budget, 46);
  assert.equal(primary.source, "size-scaled");
  // Escalated route floors at 50; the derivation does not shrink it.
  assert.equal(resolveToolMaxRequests("smart", { TOOL_ESCALATION: "true" }, size).budget, 50);
});

test("#810: a huge PR clamps at the hard ceiling", () => {
  const size = { changedFiles: 400, changedLines: 40000 };
  assert.equal(sizeScaledToolBudget(size, "escalated"), TOOL_REQUEST_HARD_MAX);
  assert.equal(resolveToolMaxRequests("primary", {}, size).budget, TOOL_REQUEST_HARD_MAX);
  assert.equal(resolveToolMaxRequests("primary", {}, size).source, "size-scaled");
});

test("#810: a small PR's budget matches today's tier default via the floor", () => {
  const small = { changedFiles: 3, changedLines: 120 };
  assert.equal(resolveToolMaxRequests("primary", {}, small).budget, TOOL_REQUEST_TIER_DEFAULTS.primary);
  assert.equal(resolveToolMaxRequests("primary", {}, small).source, "tier-default");
  assert.equal(resolveToolMaxRequests("smart", {}, small).budget, TOOL_REQUEST_TIER_DEFAULTS.smart);
  // Exactly at a tier default: the floor binds, the source stays tier-default.
  const exact = { changedFiles: 0, changedLines: 0 };
  assert.equal(resolveToolMaxRequests("primary", {}, exact).budget, 40);
  assert.equal(resolveToolMaxRequests("primary", {}, exact).source, "tier-default");
});

test("#810: explicit overrides and tier overrides still beat the scaled default", () => {
  const size = { changedFiles: 54, changedLines: 4527 };
  assert.deepEqual(resolveToolMaxRequests("smart", { TOOL_MAX_REQUESTS: "5" }, size), { route: "smart", budget: 5, source: "explicit", configured: 5 });
  assert.deepEqual(resolveToolMaxRequests("primary", { PRIMARY_TOOL_MAX_REQUESTS: "12" }, size), { route: "primary", budget: 12, source: "primary-override", configured: 12 });
});

test("#810: junk size components degrade to zero, never widen the budget", () => {
  const junk = { changedFiles: Number.NaN, changedLines: -5 };
  assert.equal(resolveToolMaxRequests("primary", {}, junk).budget, TOOL_REQUEST_TIER_DEFAULTS.primary);
  assert.equal(resolveToolMaxRequests("primary", {}, junk).source, "tier-default");
});

