// AGENTS.md stays a concise agent guide (#751), ported from
// tests/test_agents_md_budget.py.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const AGENTS_MD = "AGENTS.md";
const MAX_LINES = 220;
const MAX_BYTES = 30_000;
const FORBIDDEN_HEADINGS = [
  "Key files",
  "## Inputs",
  "## Outputs",
  "Eval harness runbook",
  "Merge-safety disposition scoring",
  "Semantic judge",
  "Offline semantic corpus",
  "Specialist corpus & deep A/B",
  "Interpreting the report",
  "Review corpus sections",
];
const REQUIRED_MARKERS = [
  "## Product invariants",
  "## Authority model",
  "## Security boundaries",
  "Never execute model-generated shell text",
  "Fork privilege separation must not be weakened",
  "fail closed",
  "Fallback is availability recovery, not quality escalation",
  "## Filing issues for the autonomous loop",
  "## Label taxonomy",
  "## Documentation index",
];

test("AGENTS.md exists", () => {
  assert.equal(existsSync(AGENTS_MD), true);
});

test("AGENTS.md stays within the size budget", () => {
  const text = readFileSync(AGENTS_MD, "utf8");
  const lines = text.split("\n").length - 1;
  const size = Buffer.byteLength(text, "utf8");
  assert.ok(size <= MAX_BYTES, `AGENTS.md is ${size} bytes (budget ${MAX_BYTES})`);
  assert.ok(lines <= MAX_LINES, `AGENTS.md is ${lines} lines (budget ${MAX_LINES})`);
});

test("moved AGENTS.md sections do not return", () => {
  const headings = readFileSync(AGENTS_MD, "utf8")
    .split("\n")
    .filter((line) => line.trimStart().startsWith("#"))
    .map((line) => line.trim());
  for (const pattern of FORBIDDEN_HEADINGS) {
    const prefix = pattern.replace(/^#+/, "").trim().toLowerCase();
    const matches = headings.filter((heading) => heading.toLowerCase().includes(prefix));
    assert.deepEqual(matches, [], `AGENTS.md contains moved heading(s): ${matches.join(", ")}`);
  }
});

test("durable AGENTS.md sections stay present", () => {
  const text = readFileSync(AGENTS_MD, "utf8");
  for (const marker of REQUIRED_MARKERS) {
    assert.ok(text.includes(marker), `durable rule marker missing: ${marker}`);
  }
});

test("AGENTS.md documentation links resolve", () => {
  const text = readFileSync(AGENTS_MD, "utf8");
  for (const match of text.matchAll(/\]\((docs\/[^)#]+)\)/g)) {
    assert.equal(existsSync(resolve(match[1]!)), true, `AGENTS.md links to missing document: ${match[1]}`);
  }
});
