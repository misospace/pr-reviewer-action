import test from "node:test";
import { MATERIAL_UNKNOWN_BAR, VERDICT_CHOICES_RULE } from "../src/model/materiality.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { OPENAI_VERDICT_JSON_SCHEMA } from "../src/model/request.js";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BUNDLED_PROMPT_ASSETS,
  CROSS_STEP_TRACE_GUIDANCE,
  MODEL_UNAVAILABLE_ENGINE,
  SystemPromptFileError,
  annotateAnalysisEngine,
  applySystemPromptFragments,
  analysisEngineBase,
  handleModelFailure,
  jqRawPrKind,
  publicAnalysisEngine,
  resolveSystemPrompt,
  workspaceAt,
  type FragmentDials,
} from "../src/prompt/index.js";
import { seedPromptWorkspace } from "../src/prompt/fixture.js";
import { REVIEW_HANDOFF_MAX_EVIDENCE_CHARS, REVIEW_HANDOFF_MAX_MESSAGE_CHARS } from "../src/publish/handoff.js";

const FRAGMENT_DIR = "scripts/prompt_fragments";
const PLACEHOLDERS = [
  "PR_THREAD_GUIDANCE", "REVIEW_THREADS_GUIDANCE", "HUMAN_REVIEWS_GUIDANCE",
  "VERSION_BUMP_GUIDANCE", "IMAGE_DIGEST_GUIDANCE", "RELEASE_NOTES_GUIDANCE",
  "VERBOSITY_GUIDANCE",
  // #1379: upstream-evidence obligations for dependency-update kinds.
  "DEPENDENCY_EVIDENCE_GUIDANCE",
  // #2049: opt-in summary suggestions for dependency-update kinds.
  "UPGRADE_SUGGESTIONS_GUIDANCE",
];

function withWorkspace(files: Record<string, string>, body: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "v3-prompt-test-"));
  try {
    seedPromptWorkspace(dir, files);
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("embedded prompt assets are byte-identical to the shipped files", () => {
  assert.equal(BUNDLED_PROMPT_ASSETS.defaultSystemPrompt, readFileSync("scripts/default_system_prompt.txt", "utf8"));
  const names = readdirSync(FRAGMENT_DIR).filter((n) => n.endsWith(".txt")).map((n) => n.slice(0, -4)).sort();
  assert.deepEqual(Object.keys(BUNDLED_PROMPT_ASSETS.fragments).sort(), names);
  for (const name of names) {
    assert.equal(BUNDLED_PROMPT_ASSETS.fragments[name], readFileSync(`${FRAGMENT_DIR}/${name}.txt`, "utf8"), name);
  }
});

test("fragments stay literal under bash patsub_replacement and carry no placeholders", () => {
  // v2 substitutes fragments with an unquoted ${var/pattern/$frag}; on bash
  // >= 5.2 an `&` (or a backslash escape) in $frag is expanded, so the v3
  // literal replacement would diverge by bash version.
  for (const [name, text] of Object.entries(BUNDLED_PROMPT_ASSETS.fragments)) {
    assert.equal(/[&\\]/.test(text), false, `${name}.txt must not contain '&' or '\\'`);
    assert.equal(text.includes("{{"), false, `${name}.txt must not contain a placeholder`);
  }
});

test("the default prompt carries each placeholder exactly once (first-occurrence substitution suffices)", () => {
  const text = BUNDLED_PROMPT_ASSETS.defaultSystemPrompt;
  for (const name of PLACEHOLDERS) {
    assert.equal(text.split(`{{${name}}}`).length - 1, 1, name);
  }
  assert.deepEqual([...text.matchAll(/\{\{([A-Z0-9_]+)\}\}/g)].map((m) => m[1]).sort(), [...PLACEHOLDERS].sort());
});

test("assembly leaves no placeholder on any gate combination and appends the trace sentence", () => {
  const combos: Record<string, string>[] = [
    {},
    { "classification.json": '{"pr_kind":"k8s_manifest"}', "review-threads-present.txt": "1", "human-reviews-present.txt": "1", "requirement-ledger-present.txt": "1" },
    { "classification.json": '{"pr_kind":"renovate_digest_only"}' },
  ];
  const dialSets: Parameters<typeof applySystemPromptFragments>[1][] = [
    { reviewVerbosity: "concise" },
    { upgradeSuggestions: "true" },
  ];
  for (const files of combos) {
    for (const dials of dialSets) {
      withWorkspace(files, (dir) => {
        const ws = workspaceAt(dir);
        const state = applySystemPromptFragments(resolveSystemPrompt({}, ws), dials, ws);
        assert.equal(state.systemPrompt.includes("{{"), false);
        assert.equal(state.systemPrompt.endsWith(CROSS_STEP_TRACE_GUIDANCE), true);
      });
    }
  }
});

test("the assembled default prompt keeps actionable leads in scope after a blocker", () => {
  withWorkspace({}, (dir) => {
    const ws = workspaceAt(dir);
    const { systemPrompt } = applySystemPromptFragments(resolveSystemPrompt({}, ws), {}, ws);
    assert.match(systemPrompt, /If `request_changes` is justified, pursue promising leads .*even when the verdict will not change/);
    assert.doesNotMatch(systemPrompt, /whose answer could not change the verdict|without further investigation that cannot change it/);
  });
});

test("the default prompt asks for actionable fixes within both handoff limits", () => {
  const limit = Math.min(REVIEW_HANDOFF_MAX_MESSAGE_CHARS, REVIEW_HANDOFF_MAX_EVIDENCE_CHARS);
  for (const recheck of [false, true]) {
    withWorkspace(recheck ? { "review-threads-present.txt": "1" } : {}, (dir) => {
      const ws = workspaceAt(dir);
      const dials = { reviewVerbosity: recheck ? "concise" : "normal" };
      const { systemPrompt } = applySystemPromptFragments(resolveSystemPrompt({}, ws), dials, ws);
      assert.match(systemPrompt, /new and persisting `major` or `blocker` findings.*smallest safe fix within the existing budget/);
      assert.match(systemPrompt, /existing code and available upstream sources/);
      assert.match(systemPrompt, /finding or recheck `explanation`.*regression case.*expected result/);
      assert.ok(systemPrompt.includes(`first ${limit} characters`));
      assert.match(systemPrompt, /cannot verify a fix.*investigation lead/);
      assert.match(systemPrompt, /fix alone must never change severity or verdict/);
    });
  }
});

test("replace mode keeps the operator prompt verbatim; append mode composes it after assembly", () => {
  withWorkspace({ "p.md": "File rules.\n\n" }, (dir) => {
    const ws = workspaceAt(dir);
    const replaced = resolveSystemPrompt({ systemPromptFile: "p.md", systemPrompt: "Inline." }, ws);
    assert.deepEqual(replaced, { systemPrompt: "File rules.\n\nInline.", isDefault: false, addendum: "" });
    const final = applySystemPromptFragments(replaced, {}, ws);
    assert.equal(final.systemPrompt, "File rules.\n\nInline.");

    const appended = resolveSystemPrompt({ systemPrompt: "Addendum.", systemPromptMode: "append" }, ws);
    assert.equal(appended.isDefault, true);
    const assembled = applySystemPromptFragments(appended, {}, ws);
    assert.equal(assembled.systemPrompt.endsWith(`${CROSS_STEP_TRACE_GUIDANCE}\n\nAddendum.`), true);
  });
});

test("a missing SYSTEM_PROMPT_FILE is a hard error", () => {
  withWorkspace({}, (dir) => {
    assert.throws(() => resolveSystemPrompt({ systemPromptFile: "nope.txt" }, workspaceAt(dir)), SystemPromptFileError);
  });
});

test("jqRawPrKind mirrors the jq capture", () => {
  assert.equal(jqRawPrKind('{"pr_kind":"k8s_manifest"}'), "k8s_manifest");
  assert.equal(jqRawPrKind('{"pr_kind":"k8s_manifest"}\n{}'), "k8s_manifest");
  assert.equal(jqRawPrKind('{"pr_kind":"a"} tru'), "a");
  assert.equal(jqRawPrKind('﻿{"pr_kind":"a"}'), "a");
  assert.equal(jqRawPrKind('["k8s_manifest"]'), "");
  assert.equal(jqRawPrKind('{"pr_kind":false}'), "");
  assert.equal(jqRawPrKind('{"pr_kind":"x\\n"}'), "x");
  assert.equal(jqRawPrKind(""), "");
});

test("handleModelFailure: fail by default, notice keeps diagnostics out of review text", () => {
  assert.deepEqual(handleModelFailure("boom"), { action: "fail", reason: "boom" });
  assert.deepEqual(handleModelFailure("boom", "Fail"), { action: "fail", reason: "boom" });
  const notice = handleModelFailure("café \"x\"", "NOTICE");
  assert.equal(notice.action, "notice");
  if (notice.action !== "notice") return;
  assert.equal(notice.analysisEngine, MODEL_UNAVAILABLE_ENGINE);
  assert.equal(notice.aiOutputJson.endsWith("}\n"), true);
  assert.equal(notice.reason, 'café "x"');
  const parsed = JSON.parse(notice.aiOutputJson) as {
    verdict: string; verdict_source: string; findings: unknown[]; review_markdown: string;
  };
  // #1994: the notice artifact is the canonical unavailable outcome.
  assert.equal(parsed.verdict, "unavailable");
  assert.equal(parsed.verdict_source, "none");
  assert.deepEqual(parsed.findings, []);
  assert.match(parsed.review_markdown, /^## Review unavailable\n\n/);
  assert.doesNotMatch(parsed.review_markdown, /café/);
});

test("annotateAnalysisEngine explains the route", () => {
  const e = "m@u (openai)";
  assert.equal(annotateAnalysisEngine(e, "primary"), e);
  assert.equal(annotateAnalysisEngine(e, "primary", { reviewRoute: "primary" }), `${e} — primary route`);
  // #965: no direct smart route exists; a smart second pass reports as
  // "escalated", and an unknown primary-origin route renders bare.
  assert.equal(annotateAnalysisEngine(e, "primary", { reviewRoute: "smart" }), e);
  assert.equal(annotateAnalysisEngine(e, "fallback"), `${e} — fallback (primary failed)`);
  assert.equal(annotateAnalysisEngine(e, "fallback", { reviewRoute: "legacy" }), `${e} — fallback (primary failed)`);
  assert.equal(annotateAnalysisEngine(e, "fallback", { reviewRoute: "primary" }), `${e} — fallback (primary failed)`);
  assert.equal(annotateAnalysisEngine(e, "fallback", { reviewRoute: "smart" }), `${e} — fallback (smart failed)`);
  // An unmapped route names itself instead of reading as a primary failure.
  assert.equal(annotateAnalysisEngine(e, "fallback", { reviewRoute: "local" }), `${e} — fallback (local failed)`);
  assert.equal(annotateAnalysisEngine(e, "fallback", { reviewRoute: "toString" }), `${e} — fallback (toString failed)`);
  assert.equal(annotateAnalysisEngine(e, "escalated", { escalationReasons: "r" }), `${e} — escalated (r)`);
  assert.equal(annotateAnalysisEngine(e, "escalated"), `${e} — escalated (unknown)`);
});

test("publicAnalysisEngine strips the base URL but keeps model, format, and route (#832)", () => {
  const cases: Array<[string, string]> = [
    ["m@https://llm.example.net/v1 (openai)", "m (openai)"],
    ["m@https://user:secret@llm.example.net/v1 (anthropic)", "m (anthropic)"],
    [
      annotateAnalysisEngine("m@https://x.example.org/v1 (openai)", "fallback"),
      "m (openai) — fallback (primary failed)",
    ],
    ["test-engine", "test-engine"],
  ];
  for (const [engine, expected] of cases) {
    assert.equal(publicAnalysisEngine(engine), expected);
  }
  assert.equal(publicAnalysisEngine(MODEL_UNAVAILABLE_ENGINE), MODEL_UNAVAILABLE_ENGINE);
});

test("publicAnalysisEngine keeps a model identifier that carries an `@` (#1469)", () => {
  const cases: Array<[string, string]> = [
    ["claude-sonnet-4@20250514@https://api.example.com (anthropic)", "claude-sonnet-4@20250514 (anthropic)"],
    // A `@<scheme-word>:` inside the model name is not the URL separator
    // either — only a `scheme://` token opens the endpoint.
    ["model@v1:tag@https://api.example.com (openai)", "model@v1:tag (openai)"],
    [
      annotateAnalysisEngine(analysisEngineBase("m@20250514", "https://api.example.com", "openai"), "fallback"),
      "m@20250514 (openai) — fallback (primary failed)",
    ],
  ];
  for (const [engine, expected] of cases) {
    assert.equal(publicAnalysisEngine(engine), expected);
  }
  // The redacted URL never carries an `@` (#1428), so the last `@` in the
  // leading token is the separator even when the model holds one too.
  assert.equal(publicAnalysisEngine(analysisEngineBase("m@20250514", "https://user:secret@llm.example.net/v1", "openai")), "m@20250514 (openai)");
});

test("publicAnalysisEngine keeps a model identifier that carries a `scheme://`-shaped token (#1469 review)", () => {
  const cases: Array<[string, string]> = [
    // The model's own `@https://suffix` opens a scheme token, but that
    // token always carries the real endpoint's `@` inside it; the strip
    // skips it and anchors on the clean endpoint token instead.
    ["vendor@https://suffix@https://api.example.com (openai)", "vendor@https://suffix (openai)"],
    ["m@https://a.com@https://b.com (openai)", "m@https://a.com (openai)"],
    [
      annotateAnalysisEngine(analysisEngineBase("m@https://suffix", "https://api.example.com", "openai"), "primary", { reviewRoute: "primary" }),
      "m@https://suffix (openai) — primary route",
    ],
    // The real endpoint still leaves whole when it itself carries an `@`
    // in its path: the model has no scheme token, so the first candidate
    // is the separator.
    ["m@https://llm.example/pa@ss/v1 (openai)", "m (openai)"],
    // Endpoint URL with a scheme-shaped `@` in its query: the token parses
    // without userinfo, so the first candidate is the separator and the
    // endpoint still leaves whole, never torn open.
    ["m@https://api.example.com/?q=@https://x (openai)", "m (openai)"],
    // Placeholder arm: the fail-closed placeholder token still leaves
    // whole, and a model token carrying it resolves to the real one.
    ["m@<redacted-endpoint-URL> (openai)", "m (openai)"],
    ["m@<redacted-endpoint-URL>@<redacted-endpoint-URL> (openai)", "m (openai)"],
    // Accepted failure mode: a model token carrying `/` before its own
    // `@` parses userinfo-free, so the strip accepts it and over-strips
    // the model — truncation, never endpoint text left behind.
    ["m@https://suffix/path@https://api.example.com (openai)", "m (openai)"],
    // Fallback: no candidate is acceptable (the model token parses with
    // userinfo and no endpoint candidate follows), so the first candidate
    // still strips — the endpoint never stays behind.
    ["m@https://u@h (openai)", "m (openai)"],
    // A model id with internal whitespace splits the whitespace-free
    // token run; the boundary check rejects the mid-model candidate so
    // the endpoint token still leaves whole and the model stays intact.
    ["m@https://a@b/c d@https://api.example.com/v1 (openai)", "m@https://a@b/c d (openai)"],
    // A space after a forged placeholder keeps the placeholder out of the
    // accepted token, so the real endpoint behind it still strips (the
    // stray space before the format paren stays; the placeholder itself
    // names no endpoint).
    ["m@<redacted-endpoint-URL> @https://api.example.com/v1 (openai)", "m@<redacted-endpoint-URL>  (openai)"],
  ];
  for (const [engine, expected] of cases) {
    assert.equal(publicAnalysisEngine(engine), expected);
  }
});

test("publicAnalysisEngine removes the endpoint token whole when the composed engine carries internal whitespace (#1474)", () => {
  const cases: Array<[string, string]> = [
    // A base URL with internal whitespace splits the whitespace-free token
    // run: the endpoint token now reaches the API-format group, so the
    // whole URL leaves and no fragment of it survives (#1474).
    [analysisEngineBase("m", "https://api.example.com/v1 x", "openai"), "m (openai)"],
    // A trailing space in the base URL leaves the same way.
    [analysisEngineBase("m", "https://api.example.com/v1 ", "openai"), "m (openai)"],
    // A base URL whose whitespace makes the URL unparseable still leaves
    // whole: no candidate is acceptable, so the fallback strips the first
    // candidate's whole extent.
    [analysisEngineBase("m", "https://api example.com/v1", "openai"), "m (openai)"],
    // A tab or a non-breaking space splits the token run the same way.
    [analysisEngineBase("m", "https://api.example.com/v1\tx", "openai"), "m (openai)"],
    [analysisEngineBase("m", "https://api.example.com/v1\u00a0x", "openai"), "m (openai)"],
    // A base URL with edge whitespace composes the URL the transport will
    // actually use (it trims too), so the separator still opens the
    // endpoint token and the whole URL leaves the published engine.
    [analysisEngineBase("m", " https://api.example.com/v1", "openai"), "m (openai)"],
    // A model identifier with internal whitespace stays intact and the
    // endpoint still leaves whole.
    [analysisEngineBase("my model", "https://api.example.com/v1", "openai"), "my model (openai)"],
    // A model identifier that carries internal whitespace AND a URL-shaped
    // token of its own: that token parses with userinfo, so the strip skips
    // it and anchors on the clean endpoint token — the model stays intact.
    [analysisEngineBase("m@https://a@b/c d", "https://api.example.com/v1", "openai"), "m@https://a@b/c d (openai)"],
    // A base URL that carries a parenthesis group of its own: the API-format
    // group is the group that ends the engine base, so the endpoint token
    // reaches it and leaves whole (#1474).
    [analysisEngineBase("m", "https://api.example.com/v1 (x)", "openai"), "m (openai)"],
    // A model identifier that carries a parenthesis group AND a URL-shaped
    // token of its own: the model token no longer ends at the format
    // boundary, so the strip skips it and anchors on the clean endpoint
    // token — the model stays intact and the endpoint leaves whole.
    [analysisEngineBase("m@https://a.com (x)", "https://api.example.com/v1", "openai"), "m@https://a.com (x) (openai)"],
    // Both sides whitespace-bearing: the endpoint still leaves whole and the
    // model identifier stays intact.
    [analysisEngineBase("my model", "https://api.example.com/v1 x", "openai"), "my model (openai)"],
    // The published engine still names the exact model the provider saw,
    // including any `@` in the name (#1469).
    [analysisEngineBase("m@20250514", "https://api.example.com/v1 x", "openai"), "m@20250514 (openai)"],
    // The route suffix stays and the endpoint leaves whole.
    [
      annotateAnalysisEngine(analysisEngineBase("m", "https://api.example.com/v1 x", "openai"), "fallback"),
      "m (openai) — fallback (primary failed)",
    ],
    // An endpoint path carrying a parenthesis group followed by the route
    // annotation separator: the separator alone does not mark the format
    // group, so the whole endpoint leaves and no `(x) — y` fragment survives
    // (#1474 review).
    [analysisEngineBase("m", "https://api.example.com/v1 (x) — y", "openai"), "m (openai)"],
    // The annotated forms of the same endpoint leave whole too.
    [
      annotateAnalysisEngine(analysisEngineBase("m", "https://api.example.com/v1 (x) — y", "openai"), "fallback"),
      "m (openai) — fallback (primary failed)",
    ],
    [
      annotateAnalysisEngine(analysisEngineBase("m", "https://api.example.com/v1 (x) — y", "openai"), "primary", { reviewRoute: "primary" }),
      "m (openai) — primary route",
    ],
    [
      annotateAnalysisEngine(analysisEngineBase("m", "https://api.example.com/v1 (x) — y", "openai"), "escalated", { escalationReasons: "primary_requested" }),
      "m (openai) — escalated (primary_requested)",
    ],
    // An endpoint path carrying annotation-SHAPED text after its parenthesis
    // group: the whole suffix must match the closed annotation grammar, so
    // the real format group still ends the endpoint token.
    [analysisEngineBase("m", "https://api.example.com/v1 (a) — fallback (b)", "openai"), "m (openai)"],
    [
      annotateAnalysisEngine(analysisEngineBase("m", "https://api.example.com/v1 (a) — fallback (b)", "openai"), "fallback"),
      "m (openai) — fallback (primary failed)",
    ],
    // A model identifier carrying the same shape stays intact and the
    // endpoint leaves whole.
    [analysisEngineBase("m (x) — y", "https://api.example.com/v1", "openai"), "m (x) — y (openai)"],
    // An endpoint ending in an annotation-shaped tail: a grammar arm ending
    // in a bare `\)$` would let such a tail borrow the real format group's
    // own parentheses, so every arm ends in a literal ` (openai)` cannot
    // supply (#1474 review round 2).
    [analysisEngineBase("m", "https://api.example.com/v1 (a) — fallback", "openai"), "m (openai)"],
    [analysisEngineBase("m", "https://api.example.com/v1 (a) — escalated", "openai"), "m (openai)"],
    [analysisEngineBase("m", "https://api.example.com/v1 (a) — primary route", "openai"), "m (openai)"],
    // The same annotation-shaped tails with a real annotation appended: the
    // real route suffix survives and the endpoint leaves whole.
    [
      annotateAnalysisEngine(analysisEngineBase("m", "https://api.example.com/v1 (a) — fallback", "openai"), "fallback"),
      "m (openai) — fallback (primary failed)",
    ],
    [
      annotateAnalysisEngine(analysisEngineBase("m", "https://api.example.com/v1 (a) — escalated", "openai"), "escalated", { escalationReasons: "primary_requested" }),
      "m (openai) — escalated (primary_requested)",
    ],
    // An unvalidated lane `apiFormat` cannot complete an annotation arm by
    // borrowing the format group's parentheses either: the composed group
    // is always the wire family the transport dials (#1474 review round 2).
    [analysisEngineBase("m", "https://api.example.com/v1 (a) — escalated", "unknown"), "m (openai)"],
    [analysisEngineBase("m", "https://api.example.com/v1 (a) — escalated", "primary_requested"), "m (openai)"],
    [analysisEngineBase("m", "https://api.example.com/v1 (a) — fallback", "openai failed"), "m (openai)"],
    [analysisEngineBase("m", "https://api.example.com/v1 (a) — fallback", "anthropic failed"), "m (openai)"],
  ];
  for (const [engine, expected] of cases) {
    assert.equal(publicAnalysisEngine(engine), expected);
  }
});

test("publicAnalysisEngine strips the whole endpoint token when no candidate is acceptable (#1474)", () => {
  // The endpoint token carries userinfo, so no candidate is acceptable and
  // the fallback strips the first candidate's whole extent: the endpoint
  // leaves whole instead of a fragment of it.
  assert.equal(publicAnalysisEngine("m@https://u@h (openai)"), "m (openai)");
  // A fail-closed placeholder the endpoint left behind does not shorten the
  // fallback either: the endpoint behind it leaves whole too.
  assert.equal(publicAnalysisEngine("m@<redacted-endpoint-URL>@ https://api.example.com/v1 (openai)"), "m (openai)");
});

test("analysisEngineBase names the wire family the transport dials (#1474 review round 2)", () => {
  assert.equal(analysisEngineBase("m", "https://h", "openai"), "m@https://h (openai)");
  assert.equal(analysisEngineBase("m", "https://h", "anthropic"), "m@https://h (anthropic)");
  // Anything the transport does not dial as Anthropic composes the openai
  // family: the lane inputs beyond `ai-api-format` are not enum-validated,
  // and the published engine must not name a family no request used.
  assert.equal(analysisEngineBase("m", "https://h", "bogus"), "m@https://h (openai)");
  assert.equal(analysisEngineBase("m", "https://h", "Anthropic"), "m@https://h (openai)");
});

test("analysisEngineBase redacts a credential the base URL carries in its userinfo (#1428)", () => {
  assert.equal(analysisEngineBase("m", "https://user:secret@llm.example.net/v1", "openai"), "m@https://llm.example.net/v1 (openai)");
  assert.equal(analysisEngineBase("m", "https://llm.example.net/v1", "openai"), "m@https://llm.example.net/v1 (openai)");
  // The published strip (#832) still removes the URL token after redaction.
  assert.equal(publicAnalysisEngine(analysisEngineBase("m", "https://user:secret@llm.example.net/v1", "openai")), "m (openai)");
  // The fail-closed placeholder is whitespace-free, so the strip removes it
  // whole too — a hostile URL never leaves a torn token in a published body.
  assert.equal(publicAnalysisEngine(analysisEngineBase("m", "https://llm.example/pa@ss/v1", "openai")), "m (openai)");
});

test("the bundle assembles prompts without the repository's scripts/ directory", () => {
  const cwd = mkdtempSync(join(tmpdir(), "v3-prompt-bundle-"));
  try {
    const fixture = join(cwd, "fixture.json");
    writeFileSync(fixture, JSON.stringify({
      env: { REVIEW_VERBOSITY: "concise", UPGRADE_SUGGESTIONS: "true" },
      files: { "classification.json": '{"pr_kind":"chart_update"}' },
    }));
    const result = spawnSync(process.execPath, [resolve("dist/index.js"), "prompt-assembly-fixture", fixture], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout) as { ok: boolean; values: Record<string, string> };
    assert.equal(payload.ok, true);
    assert.equal(payload.values.system_prompt!.includes(BUNDLED_PROMPT_ASSETS.fragments.version_bump!.trimEnd()), true);
    assert.equal(payload.values.system_prompt!.includes(BUNDLED_PROMPT_ASSETS.fragments.concise!.trimEnd()), true);
    // #2049: the fixture CLI carries the upgrade-suggestions dial, so the
    // enabled dependency kind picks up the summary-suggestions fragment.
    assert.equal(payload.values.system_prompt!.includes(BUNDLED_PROMPT_ASSETS.fragments.upgrade_suggestions!.trimEnd()), true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("rawFragment: a missing fragment fails loud with a typed error (v2's set -e abort)", async () => {
  const { rawFragment, MissingPromptFragmentError } = await import("../src/prompt/assets.js");
  const assets = { defaultSystemPrompt: "base", fragments: { present: "text\n" } };
  assert.equal(rawFragment(assets, "present"), "text\n");
  for (const name of ["specialist_leads", "", "constructor", "__proto__", "toString"]) {
    assert.throws(
      () => rawFragment(assets, name),
      (error: unknown) => error instanceof MissingPromptFragmentError
        && error.name === "MissingPromptFragmentError"
        && error.message === `prompt fragment not bundled: ${name}.txt`,
      name,
    );
  }
});

test("#1336: the new Renovate kinds pick up version-bump/image-digest/release-notes guidance", () => {
  const cases: { prKind: string; included: string[]; excluded: string[] }[] = [
    { prKind: "renovate_image_update", included: ["image_digest", "version_bump", "release_notes"], excluded: [] },
    { prKind: "renovate_chart_update", included: ["version_bump", "release_notes"], excluded: ["image_digest"] },
  ];
  for (const { prKind, included, excluded } of cases) {
    withWorkspace({ "classification.json": `{"pr_kind":"${prKind}"}` }, (dir) => {
      const ws = workspaceAt(dir);
      const state = applySystemPromptFragments(resolveSystemPrompt({}, ws), { reviewVerbosity: "normal" }, ws);
      for (const name of included) {
        assert.equal(state.systemPrompt.includes(BUNDLED_PROMPT_ASSETS.fragments[name]!.trimEnd()), true, `${prKind} should include ${name}`);
      }
      for (const name of excluded) {
        assert.equal(state.systemPrompt.includes(BUNDLED_PROMPT_ASSETS.fragments[name]!.trimEnd()), false, `${prKind} should exclude ${name}`);
      }
    });
  }
});

test("#1379: the vendor-agnostic dependency kinds pick up the dependency-evidence guidance", () => {
  const cases: { prKind: string; included: string[]; excluded: string[] }[] = [
    // All dependency-update kinds — the Renovate twins and the vendor-
    // agnostic ones — carry the upstream-evidence obligations.
    { prKind: "dependency_upgrade", included: ["dependency_evidence", "version_bump", "release_notes"], excluded: ["image_digest"] },
    { prKind: "renovate_image_update", included: ["dependency_evidence"], excluded: [] },
    { prKind: "renovate_chart_update", included: ["dependency_evidence"], excluded: [] },
    { prKind: "image_update", included: ["dependency_evidence", "version_bump", "release_notes"], excluded: ["image_digest"] },
    { prKind: "chart_update", included: ["dependency_evidence", "version_bump", "release_notes"], excluded: ["image_digest"] },
    { prKind: "platform_version_update", included: ["dependency_evidence", "version_bump", "release_notes"], excluded: ["image_digest"] },
    { prKind: "action_update", included: ["dependency_evidence", "version_bump", "release_notes"], excluded: ["image_digest"] },
    // Non-dependency kinds stay out.
    { prKind: "app_code", included: [], excluded: ["dependency_evidence", "version_bump", "release_notes"] },
    { prKind: "k8s_manifest", included: [], excluded: ["dependency_evidence"] },
    { prKind: "renovate_digest_only", included: [], excluded: ["dependency_evidence"] },
    { prKind: "image_digest_only", included: [], excluded: ["dependency_evidence"] },
  ];
  for (const { prKind, included, excluded } of cases) {
    withWorkspace({ "classification.json": `{"pr_kind":"${prKind}"}` }, (dir) => {
      const ws = workspaceAt(dir);
      const state = applySystemPromptFragments(resolveSystemPrompt({}, ws), { reviewVerbosity: "normal" }, ws);
      for (const name of included) {
        assert.equal(state.systemPrompt.includes(BUNDLED_PROMPT_ASSETS.fragments[name]!.trimEnd()), true, `${prKind} should include ${name}`);
      }
      for (const name of excluded) {
        assert.equal(state.systemPrompt.includes(BUNDLED_PROMPT_ASSETS.fragments[name]!.trimEnd()), false, `${prKind} should exclude ${name}`);
      }
    });
  }
});

test("#1379: the dependency-evidence fragment carries the tool-budget ordering rule", () => {
  // The assembled dependency prompt must state the budget priority: the
  // relevant upstream evidence comes BEFORE optional tool spending. Missing
  // evidence is disclosed, with unknowns reserved for material concerns.
  withWorkspace({ "classification.json": `{"pr_kind":"image_update"}` }, (dir) => {
    const ws = workspaceAt(dir);
    const state = applySystemPromptFragments(resolveSystemPrompt({}, ws), { reviewVerbosity: "normal" }, ws);
    assert.equal(state.systemPrompt.includes("before spending remaining tool calls"), true);
    assert.match(state.systemPrompt, /Do not claim an upstream change or advisory check was verified when it was not/);
    assert.match(state.systemPrompt, /use unknowns only when a concrete merge-critical concern or applicable requirement remains unresolved/);
  });
});

test("#1595: the lockfile-only scoped triage swaps in the advisory-only fragment", () => {
  const scoped = "dependency_evidence_lockfile_scoped";
  // A dependency_upgrade artifact carrying the real persisted triage shape
  // (`classificationToArtifact`'s `{ material, low_risk, parseable }` with
  // numeric counts) picks the SCOPED fragment when the parseable diff shows
  // zero material bumps: the required evidence is the advisory check alone,
  // and the scope sentence names what the triage scoped away.
  withWorkspace({
    "classification.json": JSON.stringify({
      pr_kind: "dependency_upgrade",
      lockfile_only_refresh: { material: 0, low_risk: 3, parseable: true },
    }),
  }, (dir) => {
    const ws = workspaceAt(dir);
    const state = applySystemPromptFragments(resolveSystemPrompt({}, ws), { reviewVerbosity: "normal" }, ws);
    assert.equal(state.systemPrompt.includes(BUNDLED_PROMPT_ASSETS.fragments[scoped]!.trimEnd()), true);
    assert.equal(state.systemPrompt.includes(BUNDLED_PROMPT_ASSETS.fragments.dependency_evidence!.trimEnd()), false);
    assert.equal(state.systemPrompt.includes("not require per-package provenance or release-delta research"), true);
    assert.ok(!state.systemPrompt.includes(BUNDLED_PROMPT_ASSETS.fragments.version_bump!.trimEnd()));
    assert.ok(!state.systemPrompt.includes(BUNDLED_PROMPT_ASSETS.fragments.release_notes!.trimEnd()));
  });
  // Every other artifact shape keeps the full-set fragment — fail closed:
  // no triage, a material bump, an unparseable parse, a malformed key, or a
  // boolean `low_risk` that never exists in the persisted shape.
  const fullSetCases = [
    { pr_kind: "dependency_upgrade" },
    { pr_kind: "dependency_upgrade", lockfile_only_refresh: { material: 1, low_risk: 1, parseable: true } },
    { pr_kind: "dependency_upgrade", lockfile_only_refresh: { material: 0, low_risk: 0, parseable: false } },
    { pr_kind: "dependency_upgrade", lockfile_only_refresh: null },
    { pr_kind: "dependency_upgrade", lockfile_only_refresh: { low_risk: true } },
    { pr_kind: "dependency_upgrade", lockfile_only_refresh: { material: 0, low_risk: 3, parseable: "yes" } },
    { pr_kind: "image_update" },
  ];
  for (const artifact of fullSetCases) {
    withWorkspace({ "classification.json": JSON.stringify(artifact) }, (dir) => {
      const ws = workspaceAt(dir);
      const state = applySystemPromptFragments(resolveSystemPrompt({}, ws), { reviewVerbosity: "normal" }, ws);
      const expectEvidence = artifact.pr_kind === "dependency_upgrade" || artifact.pr_kind === "image_update";
      assert.equal(
        state.systemPrompt.includes(BUNDLED_PROMPT_ASSETS.fragments.dependency_evidence!.trimEnd()),
        expectEvidence,
        JSON.stringify(artifact),
      );
      assert.equal(state.systemPrompt.includes(BUNDLED_PROMPT_ASSETS.fragments[scoped]!.trimEnd()), false, JSON.stringify(artifact));
    });
  }
  // A replace-mode operator prompt strips the placeholder entirely — the
  // scoped fragment never rides a custom prompt.
  withWorkspace({
    "classification.json": JSON.stringify({
      pr_kind: "dependency_upgrade",
      lockfile_only_refresh: { material: 0, low_risk: 3, parseable: true },
    }),
  }, (dir) => {
    const ws = workspaceAt(dir);
    const replaced = resolveSystemPrompt({ systemPrompt: "Operator prompt." }, ws);
    const state = applySystemPromptFragments(replaced, { reviewVerbosity: "normal" }, ws);
    assert.equal(state.systemPrompt.includes(BUNDLED_PROMPT_ASSETS.fragments[scoped]!.trimEnd()), false);
  });
});

test("#2049: the upgrade-suggestions opt-in gates the summary-suggestions fragment", () => {
  const fragment = BUNDLED_PROMPT_ASSETS.fragments.upgrade_suggestions!;
  // The fragment states the advisory contract: at most two suggestions in the
  // summary, each tied to the repository's current configuration and an
  // upstream citation; never findings, unknowns, threads, or handoff items;
  // missing evidence never forces incomplete/request-changes; a genuine
  // regression still follows the normal review policy.
  const required = [
    "at most two short suggestions",
    "under an \"Optional improvements\" heading",
    "citing the upstream release or documentation that supports it",
    "checking the exact old→new version range",
    "separating chart or image packaging changes from application features",
    "a pure rebuild or lockfile churn carries no suggestion",
    "Omit the section entirely when nothing useful is verified",
    "never pad it with generic best practices or a changelog recap",
    "Keep them out of findings, unknowns, inline review threads, and the remediation handoff",
    "never let missing evidence for one produce an incomplete review or request changes",
    "A genuine regression or required migration in the updated version still follows the review policy above",
  ];
  for (const phrase of required) assert.equal(fragment.includes(phrase), true, phrase);

  const assemble = (classification: Record<string, unknown> | undefined, dials: FragmentDials): string => {
    let prompt = "";
    withWorkspace(
      classification === undefined ? {} : { "classification.json": JSON.stringify(classification) },
      (dir) => {
        const ws = workspaceAt(dir);
        prompt = applySystemPromptFragments(resolveSystemPrompt({}, ws), dials, ws).systemPrompt;
      },
    );
    return prompt;
  };
  const carries = (prompt: string) => prompt.includes(fragment.trimEnd());

  // Default off: no dependency kind picks up the fragment without the dial,
  // and an explicit "false" behaves exactly like unset.
  const dependencyKinds = [
    "dependency_upgrade", "chart_update", "image_update", "renovate_chart_update",
    "renovate_image_update", "action_update", "platform_version_update",
  ];
  for (const prKind of dependencyKinds) {
    assert.equal(carries(assemble({ pr_kind: prKind }, {})), false, prKind);
    assert.equal(carries(assemble({ pr_kind: prKind }, { upgradeSuggestions: "false" })), false, prKind);
  }

  // Enabled: the fragment rides the SAME dependency classification — every
  // dependency-evidence kind picks it up, no authorship gate, no second
  // classifier.
  for (const prKind of dependencyKinds) {
    assert.equal(carries(assemble({ pr_kind: prKind }, { upgradeSuggestions: "true" })), true, prKind);
  }
  // The dial is case-normalized like the other dials.
  assert.equal(carries(assemble({ pr_kind: "chart_update" }, { upgradeSuggestions: "TRUE" })), true);

  // Unrelated PRs stay out even when enabled.
  for (const prKind of ["app_code", "k8s_manifest", "db_or_migration_changes"]) {
    assert.equal(carries(assemble({ pr_kind: prKind }, { upgradeSuggestions: "true" })), false, prKind);
  }

  // Rebuild-only and lockfile churn stay out: the zero-material lockfile-only
  // triage and the digest-only kinds never pick up the fragment.
  assert.equal(carries(assemble({ pr_kind: "dependency_upgrade", lockfile_only_refresh: { material: 0, low_risk: 3, parseable: true } }, { upgradeSuggestions: "true" })), false);
  assert.equal(carries(assemble({ pr_kind: "dependency_upgrade", lockfile_only_refresh: { material: 1, low_risk: 1, parseable: true } }, { upgradeSuggestions: "true" })), true);
  for (const prKind of ["renovate_digest_only", "image_digest_only"]) {
    assert.equal(carries(assemble({ pr_kind: prKind }, { upgradeSuggestions: "true" })), false, prKind);
  }

  // A replace-mode operator prompt strips the placeholder — the fragment
  // never rides a custom prompt, even when enabled. The operator text
  // carries the literal placeholder so the strip is pinned, not vacuous.
  withWorkspace({ "classification.json": '{"pr_kind":"chart_update"}' }, (dir) => {
    const ws = workspaceAt(dir);
    const replaced = resolveSystemPrompt({ systemPrompt: "Rules. {{UPGRADE_SUGGESTIONS_GUIDANCE}}Keep." }, ws);
    const state = applySystemPromptFragments(replaced, { upgradeSuggestions: "true" }, ws);
    assert.equal(state.systemPrompt, "Rules. Keep.");
    assert.equal(state.systemPrompt.includes(fragment.trimEnd()), false);
  });
});

test("#1800: human change requests are settled by evidence for their own concern, completely", () => {
  // Organic re-reviews judged a request "addressed" by citing an unrelated
  // already-fixed finding and treated a partially addressed request as fully
  // addressed. The re-review route ships this fragment whenever an
  // outstanding change request is present, so the discipline must live there.
  const fragment = BUNDLED_PROMPT_ASSETS.fragments.human_reviews!;
  const required = [
    "The evidence must address this request's own concern",
    "an unrelated already-fixed finding does not discharge it",
    "For requests with multiple concerns, verify each before describing the request as resolved",
    "identify any outstanding part",
    "The author's assertion that a concern is fixed, an accepted residual, or out of scope is a lead to verify at the current head, not evidence by itself",
  ];
  for (const phrase of required) assert.equal(fragment.includes(phrase), true, phrase);
  assert.ok(fragment.indexOf("A later commit merely existing does not show the concern is addressed") < fragment.indexOf("The evidence must address this request's own concern"));
  withWorkspace({ "human-reviews-present.txt": "1" }, (dir) => {
    const ws = workspaceAt(dir);
    const assembled = applySystemPromptFragments(resolveSystemPrompt({}, ws), {}, ws).systemPrompt;
    for (const phrase of required) assert.equal(assembled.includes(phrase), true, phrase);
  });
});

test("#1800: a thread fix claim is a lead, not proof", () => {
  // The "fixed" direction of re-review reconciliation: the head moving, CI
  // passing, or a nearby fix landing must not settle a thread — the cited
  // location has to show this thread's own defect gone.
  const fragment = BUNDLED_PROMPT_ASSETS.fragments.review_threads!;
  const required = [
    "A fix claim in a reply, a commit message, or a newly passing CI run is a lead, not proof",
    "the cited location must show this thread's own defect gone at the current head",
    "not a nearby or unrelated fix",
  ];
  for (const phrase of required) assert.equal(fragment.includes(phrase), true, phrase);
  assert.ok(fragment.indexOf("a location that does not exist there cannot settle the finding") < fragment.indexOf("A fix claim in a reply"));
  withWorkspace({ "review-threads-present.txt": "1" }, (dir) => {
    const ws = workspaceAt(dir);
    const assembled = applySystemPromptFragments(resolveSystemPrompt({}, ws), {}, ws).systemPrompt;
    for (const phrase of required) assert.equal(assembled.includes(phrase), true, phrase);
  });
});

test("#1994: every assembled bundled prompt uses the v4 terminal review contract, not retired output fields", () => {
  // Cover all active fragments, including lockfile scope and prior-review
  // guidance. A retired output contract must not reach the actual model.
  const classifications = [
    undefined,
    { pr_kind: "db_or_migration_changes" },
    { pr_kind: "k8s_manifest" },
    { pr_kind: "renovate_digest_only" },
    { pr_kind: "renovate_image_update" },
    { pr_kind: "dependency_upgrade" },
    { pr_kind: "chart_update" },
    { pr_kind: "dependency_upgrade", lockfile_only_refresh: { material: 0, low_risk: 3, parseable: true } },
  ];
  for (const classification of classifications) {
    for (const reviewVerbosity of ["normal", "concise"]) {
      // #2049: sweep both dial states — with the opt-in enabled on a
      // dependency kind the upgrade-suggestions fragment rides the prompt,
      // and it must satisfy the retired-fields sweep too.
      for (const upgradeSuggestions of ["", "true"]) {
        withWorkspace({
          "review-threads-present.txt": "1",
          "human-reviews-present.txt": "1",
          ...(classification === undefined ? {} : { "classification.json": JSON.stringify(classification) }),
        }, (dir) => {
          const ws = workspaceAt(dir);
          const assembled = applySystemPromptFragments(resolveSystemPrompt({}, ws), { reviewVerbosity, upgradeSuggestions }, ws).systemPrompt;
          assert.doesNotMatch(assembled, /\b(?:review_markdown|required_check_dispositions|material_unknowns|dependency_coverage|smart_review_requested|smart_review_reason|thread_dispositions|human_review_dispositions|requirement_coverage)\b/);
          assert.match(assembled, /Use the terminal review format supplied for this run/);
          assert.match(assembled, /priorFindingChecks/);
          assert.match(assembled, /only when it is merge-critical/);
          assert.match(assembled, /Missing optional dependency evidence is merge-critical only when it leaves a concrete concern open/);
          assert.ok(assembled.includes(VERDICT_CHOICES_RULE));
        });
      }
    }
  }
});

test("#1636: the retained legacy schema still preserves its materiality bar", () => {
  const description = ((OPENAI_VERDICT_JSON_SCHEMA as {
    json_schema?: { schema: { properties: { material_unknowns?: { description: string } } } };
  }).json_schema?.schema.properties.material_unknowns ?? {}).description ?? "";
  assert.ok(description.includes(MATERIAL_UNKNOWN_BAR));
  assert.match(MATERIAL_UNKNOWN_BAR, /dependency evidence no applicable required check demands/);
  assert.match(MATERIAL_UNKNOWN_BAR, /is a dependency_coverage gap, merge-critical only when it leaves a concrete concern open/);
  assert.match(MATERIAL_UNKNOWN_BAR, /a changed publisher, repository or tag, a specific applicable advisory or security policy, or a compatibility requirement the update must meet/);
});

test("#1973: no surface points an unresolved required-check risk at request_changes", () => {
  // The three-choice contract routes an unresolved material question to
  // `incomplete` and reserves `request_changes` for a supported defect or a
  // confirmed unmet requirement; the older required-check sentence that sent
  // an unresolved applicable risk to request_changes must not return on the
  // verdict schema or the assembled system prompt.
  const contradictory = /request changes only when the underlying applicable risk is unresolved/;
  const schemaText = JSON.stringify(OPENAI_VERDICT_JSON_SCHEMA);
  withWorkspace({}, (dir) => {
    const ws = workspaceAt(dir);
    const assembled = applySystemPromptFragments(resolveSystemPrompt({}, ws), {}, ws).systemPrompt;
    for (const surface of [assembled, schemaText]) {
      assert.doesNotMatch(surface, contradictory);
    }
  });
});
