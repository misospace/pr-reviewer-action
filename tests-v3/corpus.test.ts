/** Unit tests for the corpus primitives that survive the v4 cutover:
 * UTF-8-safe truncation, fence-aware clipping, and tier-budget derivation
 * with output-token headroom. The corpus assembler these once guarded
 * (src/corpus/assemble.ts) is retired; the engine now composes its corpus
 * from budgets.ts / truncate.ts / diff-priority.ts directly. */

import test from "node:test";
import assert from "node:assert/strict";

import {
  BudgetError,
  resolveTierBudgets,
  TIER_USABLE_TOKENS_CAP,
} from "../src/corpus/budgets.js";
import { decodeUtf8Ignore, truncateClean } from "../src/corpus/truncate.js";

const enc = (text: string): Uint8Array => Buffer.from(text, "utf8");
const dec = (data: Uint8Array | null | undefined): string =>
  data === null || data === undefined ? "" : Buffer.from(data).toString("utf8");

// ---------------------------------------------------------------------------
// truncateClean / decodeUtf8Ignore
// ---------------------------------------------------------------------------

test("truncateClean copies input verbatim when it fits the budget", () => {
  const src = enc("héllo\nworld\n");
  assert.deepEqual(truncateClean(src, 100, "…[cut]"), src);
});

test("truncateClean never splits a multibyte character at the cut", () => {
  // "😀" is 4 bytes; a naive head -c 12 cuts mid-character.
  const src = enc("ab😀cd😀ef");
  const out = truncateClean(src, 12, "M");
  const text = dec(out);
  assert.ok(!text.includes("\uFFFD"), "no replacement characters");
  assert.ok(text.endsWith("\nM\n"), "marker appended");
  assert.ok(out.length <= 12 + Buffer.byteLength("\nM\n", "utf8"));
});

test("truncateClean snaps to the last newline before the cut", () => {
  const src = enc("line one\nline two\nline three\n");
  const out = dec(truncateClean(src, 20, "cut"));
  assert.equal(out, "line one\ncut\n");
});

test("truncateClean keeps a clip that begins with a newline (nl > 0 rule)", () => {
  const src = enc("\n\ntail");
  const out = dec(truncateClean(src, 3, "M"));
  // suffix is 3 bytes: clip is empty; rfind on empty is -1 → no snap
  assert.equal(out, "\nM\n");
});

test("truncateClean degrades to a dot sentinel when the marker exceeds the budget", () => {
  assert.equal(dec(truncateClean(enc("long content here"), 3, "much longer marker")), "...");
  assert.equal(dec(truncateClean(enc("long content here"), 2, "much longer marker")), "..");
  // A negative budget repeats zero dots (bash b"." * negative → empty).
  assert.equal(dec(truncateClean(enc("long content here"), -5, "m")), "");
});

test("truncateClean closes a fence open at the cut inside the budget, and adds none otherwise", () => {
  const fenced = enc("intro\n  ````\n  1: a\n  2: ``` b\n  3: c\n  4: d\n  ````\ntail\n");
  const cut = truncateClean(fenced, 40, "CUT");
  assert.equal(dec(cut), "intro\n  ````\n  1: a\n  2: ``` b\n````\nCUT\n");
  assert.ok(cut.length <= 40);
  assert.equal(dec(truncateClean(fenced, 20, "CUT")), "intro\nCUT\n");
  assert.equal(dec(truncateClean(enc("line one\nline two\nline three\n"), 20, "CUT")), "line one\nCUT\n");
});

test("decodeUtf8Ignore drops only the incomplete trailing sequence", () => {
  // "日" (3 bytes) followed by a truncated 3-byte lead
  const data = new Uint8Array([0xe6, 0x97, 0xa5, 0xe6]);
  assert.equal(decodeUtf8Ignore(data), "日");
  // invalid bytes anywhere are dropped, never replaced
  assert.equal(decodeUtf8Ignore(new Uint8Array([0x41, 0xff, 0x42])), "AB");
  // overlong and surrogate encodings are rejected
  assert.equal(decodeUtf8Ignore(new Uint8Array([0xc0, 0xaf])), "");
  assert.equal(decodeUtf8Ignore(new Uint8Array([0xed, 0xa0, 0x80])), "");
});

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

test("named context modes pin the documented budgets", () => {
  assert.deepEqual(resolveTierBudgets({ contextLimitMode: "normal" }).primary, {
    maxCorpus: 220000, maxDiff: 140000, maxFiles: 70000,
  });
  assert.deepEqual(resolveTierBudgets({ contextLimitMode: "low" }).primary, {
    maxCorpus: 120000, maxDiff: 80000, maxFiles: 40000,
  });
  assert.deepEqual(resolveTierBudgets({ contextLimitMode: "minimal" }).primary, {
    maxCorpus: 60000, maxDiff: 40000, maxFiles: 20000,
  });
  // unknown modes fall through to normal
  assert.deepEqual(resolveTierBudgets({ contextLimitMode: "bogus" }).primary, {
    maxCorpus: 220000, maxDiff: 140000, maxFiles: 70000,
  });
});

test("output-token headroom is reserved before deriving byte budgets", () => {
  // reserve = AI_MAX_TOKENS + 2000; usable = ctx - reserve; total = usable*3
  const budgets = resolveTierBudgets({ modelContextTokens: "50000", aiMaxTokens: "8192" });
  const usable = 50000 - (8192 + 2000);
  assert.equal(budgets.primary.maxCorpus, usable * 3);
  assert.equal(budgets.primary.maxDiff, Math.trunc((usable * 3 * 6) / 10));
  assert.equal(budgets.primary.maxFiles, Math.trunc((usable * 3 * 15) / 100));
});

test("#1251: an unset ai-max-tokens reserves headroom from the 16384 contract default", () => {
  const budgets = resolveTierBudgets({ modelContextTokens: "50000" });
  const usable = 50000 - (16384 + 2000);
  assert.equal(budgets.primary.maxCorpus, usable * 3);
});

test("global override floors at 2000 usable tokens; tier overrides refuse", () => {
  const global = resolveTierBudgets({ modelContextTokens: "9000", aiMaxTokens: "8192" });
  assert.equal(global.primary.maxCorpus, 2000 * 3);
  assert.throws(
    () => resolveTierBudgets({ primaryModelContextTokens: "9000", aiMaxTokens: "8192" }),
    (error: unknown) =>
      error instanceof BudgetError &&
      error.message ===
        "Model context 9000 cannot fit AI_MAX_TOKENS=8192 plus 2000 tokens of headroom and a 2000-token input budget",
  );
});

test("tier overrides are capped at TIER_USABLE_TOKENS_CAP usable tokens", () => {
  const budgets = resolveTierBudgets({
    modelContextTokens: "400000",
    primaryModelContextTokens: "900000",
    aiMaxTokens: "1000",
  });
  assert.equal(budgets.primary.maxCorpus, TIER_USABLE_TOKENS_CAP * 3);
  assert.equal(TIER_USABLE_TOKENS_CAP, 400000);
});

test("zero tier overrides are rejected as not-positive, like v2", () => {
  assert.throws(
    () => resolveTierBudgets({ primaryModelContextTokens: "0", aiMaxTokens: "8192" }),
    (error: unknown) =>
      error instanceof BudgetError &&
      error.message === "Invalid PRIMARY_MODEL_CONTEXT_TOKENS: expected a positive integer",
  );
  // The legacy GLOBAL override stays lenient: zero falls back to the named
  // modes exactly like any other non-usable value.
  assert.deepEqual(resolveTierBudgets({ modelContextTokens: "0" }).primary, {
    maxCorpus: 220000, maxDiff: 140000, maxFiles: 70000,
  });
});

test("invalid tier tokens carry the v2 per-variable message", () => {
  assert.throws(
    () => resolveTierBudgets({ primaryModelContextTokens: "abc" }),
    (error: unknown) =>
      error instanceof BudgetError &&
      error.message === "Invalid PRIMARY_MODEL_CONTEXT_TOKENS: expected a positive integer",
  );
});

// ---------------------------------------------------------------------------
// jq projections
// ---------------------------------------------------------------------------

test("#2037: a declared dependency window caps the shared primary corpus", () => {
  const budgets = resolveTierBudgets({
    primaryModelContextTokens: "1000000",
    dependencyPrimaryModelContextTokens: "262144",
    aiMaxTokens: "16384",
  });
  assert.deepEqual(budgets.primary, resolveTierBudgets({ primaryModelContextTokens: "262144", aiMaxTokens: "16384" }).primary);
  assert.equal(budgets.dependencyPrimary?.maxCorpus, budgets.primary.maxCorpus);
  assert.throws(() => resolveTierBudgets({ dependencyPrimaryModelContextTokens: "abc" }), /DEPENDENCY_PRIMARY_MODEL_CONTEXT_TOKENS/);
});

test("#922: a declared fallback window caps the shared primary corpus", () => {
  const budgets = resolveTierBudgets({
    primaryModelContextTokens: "1000000",
    fallbackModelContextTokens: "262144",
    aiMaxTokens: "16384",
  });
  const fallbackOnly = resolveTierBudgets({ primaryModelContextTokens: "262144", aiMaxTokens: "16384" }).primary;
  assert.deepEqual(budgets.primary, fallbackOnly);
});

test("#922: no declared windows keeps the named-mode budgets exactly", () => {
  assert.deepEqual(resolveTierBudgets({}).primary, { maxCorpus: 220000, maxDiff: 140000, maxFiles: 70000 });
  assert.deepEqual(resolveTierBudgets({ fallbackModelContextTokens: "" }).primary, { maxCorpus: 220000, maxDiff: 140000, maxFiles: 70000 });
});

test("#922: an invalid fallback window is refused like the other tier windows", () => {
  assert.throws(() => resolveTierBudgets({ fallbackModelContextTokens: "abc" }), /FALLBACK_MODEL_CONTEXT_TOKENS/);
});

test("#940: the fallback tier's own budgets ride along for the recovery path", () => {
  const budgets = resolveTierBudgets({ fallbackModelContextTokens: "24000", aiMaxTokens: "16384" });
  // usable = 24000 - (16384 + 2000) = 5616 tokens → 16848 bytes, with the
  // 60% / 15% diff and files splits and their floors.
  assert.deepEqual(budgets.fallback, { maxCorpus: 16848, maxDiff: 10108, maxFiles: 2527 });
  // #922 still folds the same derivation into the primary cap.
  assert.equal(budgets.primary.maxCorpus, budgets.fallback!.maxCorpus);
  // Undeclared (absent or empty) stays null: the recovery path keeps the
  // historical constant.
  assert.deepEqual(resolveTierBudgets({}).fallback, null);
  assert.deepEqual(resolveTierBudgets({ fallbackModelContextTokens: "" }).fallback, null);
});
