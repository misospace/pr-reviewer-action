import test from "node:test";
import assert from "node:assert/strict";
import { differsOnlyByCase, opaqueModelId } from "../src/model/identity.js";
import { resolveTierProfiles } from "../src/routing/tiers.js";

// #1465: a provider model identifier is an OPAQUE token. The action carries
// the configured string to the provider and to the published telemetry
// byte-identically: no case folding, no title-casing, no lower-casing.

test("opaqueModelId trims the value and never changes its letter case", () => {
  assert.equal(opaqueModelId("  MiniMax-M3.1-Flash  "), "MiniMax-M3.1-Flash");
  assert.equal(opaqueModelId("MiniMax-M3.1-Flash"), "MiniMax-M3.1-Flash");
  assert.equal(opaqueModelId("minimax-m3.1-flash"), "minimax-m3.1-flash");
  assert.equal(opaqueModelId(undefined), "");
  assert.equal(opaqueModelId(null), "");
  assert.equal(opaqueModelId("   "), "");
});

test("differsOnlyByCase is true only for a case variant of a non-empty name", () => {
  assert.equal(differsOnlyByCase("Minimax-M3.1-flash", "MiniMax-M3.1-Flash"), true);
  assert.equal(differsOnlyByCase("MiniMax-M3.1-Flash", "MiniMax-M3.1-Flash"), false);
  assert.equal(differsOnlyByCase("MiniMax-M3.1-Flash", "Claude-Sonnet-4"), false);
  assert.equal(differsOnlyByCase("", "MiniMax-M3.1-Flash"), false);
  assert.equal(differsOnlyByCase("MiniMax-M3.1-Flash", ""), false);
  assert.equal(differsOnlyByCase("", ""), false);
});

test("a model value that holds only whitespace is treated as unset, and the lane says so", () => {
  const tiers = resolveTierProfiles({
    AI_MODEL: "MiniMax-M3.1-Flash",
    AI_PRIMARY_MODEL: "   ",
  });
  // The whitespace-only override carries no name, so the lane inherits the
  // base model and says that it did.
  assert.equal(tiers.primary.model, "MiniMax-M3.1-Flash");
  assert.ok(
    tiers.warnings.some((warning) => warning.includes("ai-primary-model") && warning.includes("whitespace")),
    tiers.warnings.join("\n"),
  );
});

test("a model name with padding is trimmed before it reaches the provider", () => {
  const profiles = resolveTierProfiles({
    AI_MODEL: "  MiniMax-M3.1-Flash  ",
  });
  assert.equal(profiles.primary.model, "MiniMax-M3.1-Flash");
});

test("the fallback lane keeps the configured model name exactly", () => {
  const profiles = resolveTierProfiles({
    AI_MODEL: "MiniMax-M3.1-Flash",
    AI_FALLBACK_MODEL: "Qwen3-Coder-Next",
  });
  assert.equal(profiles.fallback.model, "Qwen3-Coder-Next");
});

test("the intentional lane mappings stay explicit and carry the name unchanged", () => {
  // The lane override wins; the base model fills in when the override is
  // empty. Both names reach the wire as written.
  const overridden = resolveTierProfiles({
    AI_MODEL: "MiniMax-M3.1-Flash",
    AI_PRIMARY_MODEL: "MiniMax-M3.1-Flash-Primary",
  });
  assert.equal(overridden.primary.model, "MiniMax-M3.1-Flash-Primary");

  const inherited = resolveTierProfiles({ AI_MODEL: "MiniMax-M3.1-Flash" });
  assert.equal(inherited.primary.model, "MiniMax-M3.1-Flash");

});
