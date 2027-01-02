import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { buildTrackedIndex, executeToolRequest, type ToolContext } from "../src/tools/executors.js";
import { pyDumpsSorted } from "../src/model/conversation.js";
import { authorizesLiteralClaim } from "../src/context/evidence-provenance.js";

const root = process.cwd();
const readJson = (name: string): any => JSON.parse(fs.readFileSync(path.join(root, "evals", name), "utf8"));
const table = readJson("retrieval-validation.json");
const real = readJson("corpus-real-prs.json").real_pr_corpus;
const dogfood = readJson("corpus-historical-dogfood.json").semantic_corpus;
const organic = readJson("organic-regressions.json").cases;

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "gc.auto=0", ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z" },
  });
}

function write(rootDir: string, name: string, text: string): void {
  const file = path.join(rootDir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function initRepo(files: Record<string, string>): { dir: string; base: string; head: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retrieval-validation-"));
  git(dir, ["init", "-q"]);
  for (const [name, text] of Object.entries(files)) write(dir, name, text);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "base"]);
  const base = git(dir, ["rev-parse", "HEAD"]).trim();
  return { dir, base, head: base };
}

const keywords = new Set("const let var function return if else true false null undefined export import from class new this throw await async def for while try catch".split(" "));
const identifiers = (text: string) => [...new Set((text.match(/[A-Za-z_$][\w$]*/g) ?? []).filter((x) => !keywords.has(x)))];
type Item = { path: string; text: string };
type Scenario = { name: string; dir: string; base: string; changed: string[]; changedLines: string[]; gold: Item[] };

type Decl = { path: string; start: number; end: number; text: string; names: string[]; scoped: string[]; moduleScope: boolean };

// Exact/symbol candidate: a line-anchored declaration grammar plus a scope
// walk. Brace languages end at the matching `}`; Python declarations end at
// the first non-blank line dedented to or below the header, so `def`/`class`
// bodies are whole declarations, not header-only items. `names` are the
// header bindings; `scoped` are bindings made inside the body, which shadow
// the same name at module scope. Every header is scanned, including nested
// ones, so inner bindings are available as shadow binders.
function parseDecls(files: Map<string, string>): Decl[] {
  const out: Decl[] = [];
  const header = /^(?:\s*(?:export\s+)?(?:function\s+(\w+)\s*\(|def\s+(\w+)\s*\(|(?:export\s+)?const\s+(\w+)\s*=|class\s+(\w+))|(\w+)\s*\(\)\s*\{)/;
  const nested = /^\s+(?:const|let|var)\s+(\w+)|^\s+def\s+(\w+)|^\s+(\w+)\s*=(?!=)/;
  const indentOf = (line: string) => /^ */.exec(line)![0].length;
  for (const [file, text] of files) {
    const lines = text.split(/(?<=\n)/);
    for (let i = 0; i < lines.length; i++) {
      const match = header.exec(lines[i]!);
      if (!match) continue;
      const start = i;
      const python = /\.py$/i.test(file) || match[2] !== undefined;
      let end = start;
      if (python) {
        const base = indentOf(lines[start]!);
        let bracketDepth = 0;
        for (const ch of lines[start]!) if ("([{".includes(ch)) bracketDepth++; else if (")]}".includes(ch)) bracketDepth--;
        for (let j = start + 1; j < lines.length; j++) {
          if (bracketDepth > 0) {
            end = j;
            for (const ch of lines[j]!) if ("([{".includes(ch)) bracketDepth++; else if (")]}".includes(ch)) bracketDepth--;
            continue;
          }
          if (lines[j]!.trim() === "") continue;
          if (indentOf(lines[j]!) <= base) break;
          end = j;
        }
      } else {
        let depth = 0;
        let seen = false;
        for (let j = start; j < lines.length; j++) {
          for (const ch of lines[j]!) { if (ch === "{") { depth++; seen = true; } if (ch === "}") depth--; }
          end = j;
          if (seen && depth === 0) break;
          if (!seen) break;
        }
      }
      const body = lines.slice(start, end + 1);
      const scoped: string[] = [];
      for (const line of body.slice(1)) { const inner = nested.exec(line); if (inner) scoped.push(inner[1] ?? inner[2] ?? inner[3]!); }
      out.push({ path: file, start: start + 1, end: end + 1, text: body.join(""), names: [match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]!], scoped, moduleScope: !/^\s/.test(lines[start]!) });
    }
  }
  return out;
}

const MAX_CANDIDATE_BYTES = 8000;
// The 40-request primary tool budget reserves four requests for round-2 file reads.
const TOOL_GREP_BUDGET = 36;

function candidateCollect(s: Scenario, files: Map<string, string>): Item[] {
  const decls = parseDecls(files);
  const results = new Map<string, Item>();
  let bytes = 0;
  const push = (item: Item) => {
    const key = `${item.path}\0${item.text}`;
    if (results.has(key)) return;
    const size = Buffer.byteLength(item.text) + item.path.length;
    if (results.size >= 40 || bytes + size > MAX_CANDIDATE_BYTES) return;
    results.set(key, item);
    bytes += size;
  };
  const names = identifiers(s.changedLines.join("\n"));
  // Touched declarations first: they are the diff's own declarations, and
  // the byte budget must not be spent on definitions/callers before them.
  // Densest changed-line containment first, so the declaration the diff
  // actually rewrites is not crowded out by untouched neighbours.
  const touched = decls
    .filter((d) => d.moduleScope && s.changed.includes(d.path))
    .map((d) => ({ d, hits: s.changedLines.filter((line) => line.trim() !== "" && d.text.includes(line.trim())).length }))
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits);
  for (const { d } of touched) push({ path: d.path, text: d.text });
  for (const name of names) {
    // Definitions: module-scope bindings of the referenced name.
    for (const d of decls) if (d.moduleScope && d.names.includes(name) && !s.changed.includes(d.path)) push({ path: d.path, text: d.text });
    // Callers: call-shaped usages, minus the definition itself and usages inside a scope that shadows the name.
    const binders = decls.filter((d) => d.names.includes(name) || d.scoped.includes(name));
    for (const [file, text] of files) {
      if (s.changed.includes(file)) continue;
      text.split(/(?<=\n)/).forEach((line, i) => {
        if (!new RegExp(`\\b${name}\\s*\\(`).test(line)) return;
        if (binders.some((d) => d.path === file && i + 1 >= d.start && i + 1 <= d.end)) return;
        push({ path: file, text: line });
      });
    }
  }
  return [...results.values()];
}

async function toolCollect(s: Scenario, head: string, maxGreps: number = TOOL_GREP_BUDGET): Promise<{ items: Item[]; requests: number; bytes: number }> {
  const listing = git(s.dir, ["ls-files", "-z"]);
  const ctx: ToolContext = { workspaceRoot: s.dir, sourceRevision: head, trackedIndex: buildTrackedIndex(listing), deps: { env: { PATH: process.env.PATH } } };
  const found: Array<{ path: string; line: number }> = [];
  // Relevance items are a deduplicated set: the grep match lines plus the
  // read windows, deduped by path+text so one line hit by several
  // identifiers scores once. Dropping the grep content (keeping only
  // path:line to pick read targets) would understate recall, since a gold
  // line can be a grep hit without a window covering it.
  // Cost is separate from that set: every delivered response is counted
  // once, at its serialized size, duplicates included. A line returned by
  // several greps reaches the model several times, and the serialized
  // `executeToolRequest` envelope (tool/status/result/provenance, match
  // prefixes and metadata) is what `Conversation.addToolResult`
  // stringifies and `review-loop` accounts as tool-result bytes — counting
  // only extracted content would understate both the duplicates and that
  // metadata. The `<untrusted_tool_result>` fence wrapper is wire framing
  // added at render time, not part of the tool payload, so it is excluded
  // from both paths' accounting.
  const items: Item[] = [];
  const seen = new Set<string>();
  const push = (item: Item) => {
    const key = `${item.path}\0${item.text}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };
  let requests = 0;
  let bytes = 0;
  const delivered = (response: Awaited<ReturnType<typeof executeToolRequest>>): void => { bytes += Buffer.byteLength(pyDumpsSorted(response), "utf8"); };
  for (const identifier of identifiers(s.changedLines.join("\n")).slice(0, maxGreps)) {
    requests++;
    const response = await executeToolRequest("git_grep", { pattern: identifier, literal: true, max_results: 3, mode: "matches" }, ctx);
    delivered(response);
    const matches = (response.result?.matches ?? []).map((value: string) => { const match = /^(.*):(\d+):(.*)$/.exec(value); return match ? { path: match[1], lineno: match[2], content: match[3] } : {}; });
    for (const match of matches) if (typeof match.path === "string" && Number(match.lineno) > 0 && typeof match.content === "string") {
      found.push({ path: match.path, line: Number(match.lineno) });
      push({ path: match.path, text: match.content });
    }
  }
  for (const file of [...new Set(found.map((x) => x.path))].slice(0, 4)) {
    const hit = found.find((x) => x.path === file)!;
    requests++;
    const response = await executeToolRequest("read_file", { path: file, offset: Math.max(1, hit.line - 2), limit: 6 }, ctx);
    delivered(response);
    if (typeof response.result?.content === "string") push({ path: file, text: response.result.content });
  }
  return { items, requests, bytes };
}

function score(items: Item[], gold: Item[]) {
  const hits = gold.filter((g) => items.some((item) => item.path === g.path && item.text.includes(g.text.trim()))).length;
  return { recall: Number(hits === gold.length), items: items.length, noise: items.filter((item) => !gold.some((g) => item.path === g.path && item.text.includes(g.text.trim()))).length, bytes: Buffer.byteLength(items.map((x) => x.text).join("\n")) };
}

test("retrieval validation evidence table remains tied to its source corpora", () => {
  const vulnerable = new Map(real.vulnerable.map((x: any) => [x.id, x]));
  const clean = new Map(real.clean.map((x: any) => [x.id, x]));
  for (const row of table.missed_context_defects.filter((x: any) => x.source === "corpus-real-prs")) {
    const source: any = vulnerable.get(row.id);
    assert.ok(source); assert.equal(source.head_sha, row.head_sha); assert.ok(row.review_ref.endsWith(`/pull/${row.pr}`));
    if (row.fixture !== undefined) {
      assert.equal(source.fixture?.path, row.fixture, `${row.id}: evidence-table fixture must match the corpus pin`);
      const raw = fs.readFileSync(path.join(root, "evals", row.fixture));
      assert.equal(createHash("sha256").update(raw).digest("hex"), source.fixture.sha256, `${row.id}: replay fixture integrity`);
      assert.equal(JSON.parse(raw.toString("utf8")).pr_json.head.sha, row.head_sha, `${row.id}: replay fixture must bind to the reviewed head`);
    }
  }
  for (const row of table.negative_controls.filter((x: any) => x.source === "corpus-real-prs")) {
    const source: any = clean.get(row.id);
    assert.ok(source); assert.equal(source.head_sha, row.head_sha); assert.ok(row.review_ref.endsWith(`/pull/${row.pr}`));
  }
  for (const row of table.not_context_related) assert.ok(vulnerable.has(row.id));
  assert.deepEqual(new Set([...table.missed_context_defects.map((x: any) => x.id), ...table.not_context_related.map((x: any) => x.id)]), new Set(real.vulnerable.map((x: any) => x.id)));
  // PR #16 is adjudicated against its reviewed-head bytes, not the corpus
  // description: the jq path and the producer append agree, so it is not a
  // confirmed context-related miss and must not be scored as one.
  assert.ok(!table.missed_context_defects.some((x: any) => x.id === "pr-reviewer-action-16-61"));
  assert.ok(table.not_context_related.some((x: any) => x.id === "pr-reviewer-action-16-61"));
  assert.deepEqual(new Set(table.negative_controls.filter((x: any) => x.source === "corpus-real-prs").map((x: any) => x.id)), new Set(real.clean.map((x: any) => x.id)));
  for (const row of table.negative_controls.filter((x: any) => x.source === "corpus-historical-dogfood")) {
    const record = dogfood.find((x: any) => x.number === row.scenario);
    assert.ok(record, `${row.id}: scenario missing from the dogfood corpus`);
    assert.ok(record.fixture?.path && record.fixture?.sha256, `${row.id}: fixture reference missing`);
    // Dogfood fixtures are reconstructed scenarios, not snapshots of the PR:
    // their head values are fixture-recorded revision identifiers, so the row
    // must say so instead of claiming a live reviewed head.
    assert.equal(row.head_source, "fixture-recorded-revision", `${row.id}: head_source must disclose the fixture-recorded binding`);
    const raw = fs.readFileSync(path.join(root, "evals", record.fixture.path));
    assert.equal(createHash("sha256").update(raw).digest("hex"), record.fixture.sha256, `${row.id}: fixture integrity`);
    const fixture = JSON.parse(raw.toString("utf8"));
    assert.equal(row.head_sha, fixture.pr_json.head.sha, `${row.id}: head must bind to the revision the fixture records`);
    assert.ok(row.review_ref === record.url || row.review_ref === record.provenance.issue_url, `${row.id}: review_ref must be a reference recorded by the source corpus`);
    if (row.kind === "negative_control") {
      assert.equal(record.negative_control, true, `${row.id}: classification`);
    } else if (row.kind === "incidental_positive") {
      assert.equal(record.class, "incidental_positive_fixture", `${row.id}: classification`);
    } else {
      assert.fail(`${row.id}: kind "${row.kind}" has no classification check`);
    }
  }
  for (const row of table.negative_controls.filter((x: any) => x.source === "organic-regressions")) {
    const record = organic.find((x: any) => x.pr === row.pr && (x.head_sha === row.head_sha || x.corrected_head_sha === row.head_sha));
    assert.ok(record, `${row.id}: organic record missing`);
    assert.equal(record.review_url, row.review_ref);
    if (row.original_head_sha !== undefined) {
      // Version-split binding: the clean control is the corrected head; the original head stays recorded as the defective version.
      assert.equal(record.head_sha, row.original_head_sha, `${row.id}: original head retained as defective`);
      assert.equal(record.corrected_head_sha, row.head_sha, `${row.id}: clean control binds to the corrected head`);
      assert.equal(record.status, "verified_counterexample");
      assert.ok(record.counterexample?.missing_import && record.counterexample?.undefined_exception, `${row.id}: counterexample detail missing`);
    }
  }
  assert.equal(table.missed_context_defects.length, 6);
  // PR #131 is adjudicated against its replay fixture, not the corpus
  // premise: the diff adds the whole resolve_review_scope declaration
  // verbatim, so its gold is diff-contained and it is not a
  // context-related miss (the snapshot below proves the containment).
  assert.ok(!table.missed_context_defects.some((x: any) => x.id === "pr-reviewer-action-131-274"));
  assert.ok(table.not_context_related.some((x: any) => x.id === "pr-reviewer-action-131-274"));
});

test("synthetic retrieval measurement compares v4 tools with exact/symbol collection", async (t) => {
  const scenarios: Scenario[] = [];
  const a = initRepo({ "src/changed.ts": "export function routeValue() { return 'bad'; }\n", "src/consumer.ts": "export function consume() {\n  return routeValue() === 'bad' ? 'defect' : 'ok';\n}\n" });
  scenarios.push({ name: "caller_outside_diff", ...a, changed: ["src/changed.ts"], changedLines: ["export function routeValue() { return 'bad'; }"], gold: [{ path: "src/consumer.ts", text: "return routeValue() === 'bad' ? 'defect' : 'ok';" }] });
  const b = initRepo({ "src/changed.ts": "export function review() { return parseResult; }\n", "src/parser.ts": "export const parseResult = { status: 'invalid', value: null };\n" });
  scenarios.push({ name: "definition_outside_diff", ...b, changed: ["src/changed.ts"], changedLines: ["export function review() { return parseResult; }"], gold: [{ path: "src/parser.ts", text: "export const parseResult = { status: 'invalid', value: null };" }] });
  const cBody = ["function resolveScope(forceReview) {", ...Array.from({ length: 38 }, (_, i) => `  const stage${i} = forceReview ? ${i} : ${i + 1};`), "  return stage37;", "}"].join("\n") + "\n";
  const c = initRepo({ "src/scope.ts": cBody });
  const changedLine = "  const stage19 = forceReview ? 19 : 20;";
  scenarios.push({ name: "whole_declaration", ...c, changed: ["src/scope.ts"], changedLines: [changedLine], gold: [{ path: "src/scope.ts", text: cBody.trimEnd() }] });
  const d = initRepo({ "src/changed.ts": "export function importData() { return load('item'); }\n", "lib/loader.ts": "export function load(name) { return readModule(name); }\n", "lib/importer.ts": "export function run() {\n  const load = (name) => cache[name];\n  return load('local');\n}\n" });
  scenarios.push({ name: "ambiguous_same_name", ...d, changed: ["src/changed.ts"], changedLines: ["export function importData() { return load('item'); }"], gold: [{ path: "lib/loader.ts", text: "export function load(name) { return readModule(name); }" }] });
  const e = initRepo({ "src/changed.py": "from lib.loader import load\n\n\ndef main():\n    return load('item')\n", "lib/loader.py": "def read_module(name):\n    return open(name)\n\n\ndef load(name):\n    return read_module(name)\n", "src/shadowed.py": "def run():\n    load = lambda name: cache[name]\n    return load('local')\n" });
  scenarios.push({ name: "python_whole_def_shadowed", ...e, changed: ["src/changed.py"], changedLines: ["    return load('item')"], gold: [{ path: "lib/loader.py", text: "def load(name):\n    return read_module(name)" }] });
  t.after(() => { for (const s of scenarios) fs.rmSync(s.dir, { recursive: true, force: true }); });
  const rows: Array<{ case: string; path: string; recall: number; items: number; noise: number; bytes: number; tokens: number; requests?: number }> = [];
  for (const s of scenarios) {
    git(s.dir, ["commit", "--allow-empty", "-qm", "head"]);
    const head = git(s.dir, ["rev-parse", "HEAD"]).trim();
    const files = new Map<string, string>();
    for (const name of git(s.dir, ["ls-files"]).trim().split("\n")) files.set(name, git(s.dir, ["show", `${head}:${name}`]));
    const tool = await toolCollect(s, head);
    const candidate = candidateCollect(s, files);
    for (const [label, items, requests, deliveredBytes] of [["v4-tool-surface", tool.items, tool.requests, tool.bytes], ["candidate-exact-symbol", candidate, undefined, undefined]] as const) {
      const result = score(items, s.gold);
      // Tool bytes are the per-delivery serialized total (duplicates and
      // envelope metadata included); candidate bytes are its deduplicated
      // collected set, since the candidate returns one assembled context.
      const bytes = deliveredBytes ?? result.bytes;
      rows.push({ case: s.name, path: label, recall: result.recall, items: result.items, noise: result.noise, bytes, tokens: Math.ceil(bytes / 4), ...(requests === undefined ? {} : { requests }) });
    }
  }
  console.log("case | path | recall | items | noise | bytes | est tokens | tool requests (budget 40)");
  for (const row of rows) console.log(`${row.case} | ${row.path} | ${row.recall} | ${row.items} | ${row.noise} | ${row.bytes} | ${row.tokens} | ${row.requests ?? "-"}`);
  for (const s of scenarios) {
    const tool = rows.find((x) => x.case === s.name && x.path === "v4-tool-surface")!;
    const candidate = rows.find((x) => x.case === s.name && x.path === "candidate-exact-symbol")!;
    assert.equal(candidate.recall, 1, `${s.name} candidate recall`);
    assert.ok(candidate.noise <= tool.noise, `${s.name} candidate noise`);
    assert.ok(candidate.bytes <= 8000);
    assert.ok((tool.requests ?? 0) <= 40);
  }
  const caseB = scenarios[1]!;
  const bctx: ToolContext = { workspaceRoot: caseB.dir, sourceRevision: git(caseB.dir, ["rev-parse", "HEAD"]).trim(), trackedIndex: buildTrackedIndex(git(caseB.dir, ["ls-files", "-z"])), deps: { env: { PATH: process.env.PATH } } };
  const read = await executeToolRequest("read_file", { path: "src/parser.ts" }, bctx);
  assert.equal(read.status, "ok");
  assert.equal(read.provenance.representation, "committed_source");
  assert.equal(read.provenance.synthesized, false);
  assert.equal(read.provenance.revision, bctx.sourceRevision);
  const baseIndex = new Map<string, string>();
  for (const name of git(caseB.dir, ["ls-tree", "-r", "--name-only", caseB.base]).trim().split("\n")) baseIndex.set(name, git(caseB.dir, ["show", `${caseB.base}:${name}`]));
  write(caseB.dir, "src/parser.ts", "export const parseResult = { status: 'valid', value: 'changed-after-review' };\n");
  git(caseB.dir, ["add", "."]); git(caseB.dir, ["commit", "-qm", "follow-up"]);
  const latest = git(caseB.dir, ["rev-parse", "HEAD"]).trim();
  const stale = baseIndex.get("src/parser.ts")!;
  const current = git(caseB.dir, ["show", `${latest}:src/parser.ts`]);
  assert.notEqual(stale, current); // #1015 exact-revision authority forbids stale bytes claiming the head.
  assert.equal(authorizesLiteralClaim({ representation: "committed_source", synthesized: false, redactionCount: 0, file: "src/parser.ts", revision: caseB.base }, latest), false);
});

test("toolCollect counts every delivered response, not the deduplicated relevance set", async (t) => {
  const repo = initRepo({
    "src/changed.ts": "export function go() { return alpha(beta); }\n",
    "src/target.ts": "export function target() {\n  return alpha(beta);\n}\n",
  });
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const s: Scenario = {
    name: "duplicate-delivery",
    dir: repo.dir,
    base: repo.base,
    changed: ["src/changed.ts"],
    changedLines: ["export function go() { return alpha(beta); }", "missingName()"],
    gold: [{ path: "src/target.ts", text: "return alpha(beta);" }],
  };
  const tool = await toolCollect(s, repo.head);
  // Relevance stays deduplicated: the shared line hit by both `alpha` and
  // `beta` greps is one item, even though both responses delivered it.
  assert.equal(tool.items.filter((item) => item.text === "  return alpha(beta);").length, 1);
  // Cost does not: it exceeds the deduplicated set's joined content, which
  // would omit the duplicate deliveries and all envelope metadata.
  assert.ok(tool.bytes > Buffer.byteLength(tool.items.map((x) => x.text).join("\n")), "delivered bytes must exceed deduplicated content bytes");
  // The total is exactly the sum of the serialized responses, including
  // the empty `missingName` grep, in request order.
  const ctx: ToolContext = { workspaceRoot: repo.dir, sourceRevision: repo.head, trackedIndex: buildTrackedIndex(git(repo.dir, ["ls-files", "-z"])), deps: { env: { PATH: process.env.PATH } } };
  let expected = 0;
  const found: Array<{ path: string; line: number }> = [];
  for (const identifier of identifiers(s.changedLines.join("\n"))) {
    const response = await executeToolRequest("git_grep", { pattern: identifier, literal: true, max_results: 3, mode: "matches" }, ctx);
    expected += Buffer.byteLength(pyDumpsSorted(response), "utf8");
    for (const value of (response.result?.matches ?? []) as string[]) {
      const match = /^(.*):(\d+):(.*)$/.exec(value);
      if (match) found.push({ path: match[1]!, line: Number(match[2]) });
    }
  }
  for (const file of [...new Set(found.map((x) => x.path))].slice(0, 4)) {
    const hit = found.find((x) => x.path === file)!;
    const response = await executeToolRequest("read_file", { path: file, offset: Math.max(1, hit.line - 2), limit: 6 }, ctx);
    expected += Buffer.byteLength(pyDumpsSorted(response), "utf8");
  }
  assert.equal(tool.bytes, expected);
  assert.equal(tool.requests, 4 + [...new Set(found.map((x) => x.path))].slice(0, 4).length);
});

const snapshotContext = (dir: string, head: string): ToolContext => ({ workspaceRoot: dir, sourceRevision: head, trackedIndex: buildTrackedIndex(git(dir, ["ls-files", "-z"])), deps: { env: { PATH: process.env.PATH } } });

test("bounded comparison on committed reviewed snapshots and controls", { timeout: 120_000 }, async (t) => {
  // Of the six context-related misses, one is scored below against a
  // committed exact-head fixture (the CI checkout is shallow, so replay
  // material is committed rather than read from git history). The other
  // five have no fixture; each reason below was verified against the
  // checkout, and the set-equality assertion fails if a fixture appears
  // for one without the comparison being extended. PR #131 is not a
  // context-related miss: its fixture is replayed as a diff-contained
  // shape check, and PR #16 likewise as a not-context-related shape
  // check at its reviewed head (see the snapshots below).
  const vulnerable = new Map<string, any>(real.vulnerable.map((x: any) => [x.id, x]));
  const replayed = new Set(table.missed_context_defects.filter((x: any) => x.fixture).map((x: any) => x.id));
  assert.deepEqual(replayed, new Set(["pr-reviewer-action-45-130"]));
  const nonReplayed: Record<string, string> = {
    // Gold is a block retained by non-deletion in run_review.sh; the diff
    // adds new Python modules and shares no anchor with the retained
    // region, so a gold-recall fixture would measure an anchor-free
    // leftover by construction. Covered by the 6451 deleted-declarations
    // control (exact-head absence) instead.
    "pr-reviewer-action-68-83": "retained-by-non-deletion, no diff anchor",
    // Heads absent from this checkout's history (squashed/fork commits);
    // an offline hermetic suite cannot fetch them.
    "pr-reviewer-action-262-527": "head absent from checkout history",
    "pr-reviewer-action-457-547": "head absent from checkout history",
    "dispatch-358-487": "different repository (misospace/dispatch)",
    "dispatch-121-389": "different repository (misospace/dispatch)",
  };
  for (const [id, reason] of Object.entries(nonReplayed)) {
    assert.equal(vulnerable.get(id)?.fixture, undefined, `${id}: fixture committed despite non-replay reason: ${reason}`);
    assert.ok(table.missed_context_defects.some((r: any) => r.id === id), `${id}: must stay in the missed-defects table`);
  }
  // Every fixture-bearing vulnerable entry is covered by a snapshot below
  // and must replay its corpus head byte-for-byte.
  const fixtureEntries = [...vulnerable.values()].filter((x: any) => x.fixture);
  assert.equal(fixtureEntries.length, 5, "expected pr-99, pr-1891, scored miss pr-45, diff-contained pr-131, and reclassified pr-16");
  for (const entry of fixtureEntries as any[]) {
    const raw = fs.readFileSync(path.join(root, "evals", entry.fixture.path));
    assert.equal(createHash("sha256").update(raw).digest("hex"), entry.fixture.sha256, `${entry.id}: fixture integrity`);
    assert.equal(JSON.parse(raw.toString("utf8")).pr_json.head.sha, entry.head_sha, `${entry.id}: fixture must replay the corpus head`);
  }

  const snapshots = [
    { id: "dogfood-6451-deleted-declarations", file: "historical-dogfood/6451.json" },
    { id: "dogfood-7481-docs-only", file: "historical-dogfood/7481.json" },
    { id: "dogfood-7577-incidental-positive", file: "historical-dogfood/7577.json" },
    { id: "dogfood-8004-dependency-bump", file: "historical-dogfood/8004.json" },
    { id: "organic-1886-defective-head", file: "real-pr-fixtures/pr-1886-a732d17.json" },
    { id: "organic-1886-corrected-head", file: "real-pr-fixtures/pr-1886-corrected-5cfba22.json" },
    { id: "real-pr-99-checks-api", file: "real-pr-fixtures/pr-99.json" },
    { id: "real-pr-1891-return-origin", file: "real-pr-fixtures/pr-1891-908adf0.json" },
    { id: "miss-131-whole-declaration", file: "real-pr-fixtures/pr-131-374d8a48.json" },
    { id: "miss-45-definition-outside-diff", file: "real-pr-fixtures/pr-45-601b9dd2.json" },
    { id: "real-pr-16-producer-shape", file: "real-pr-fixtures/pr-16-82c4ebe8.json" },
  ] as const;
  for (const entry of fixtureEntries as any[]) {
    assert.ok(snapshots.some((snap) => snap.file === entry.fixture.path), `${entry.id}: fixture-bearing entry must be replayed by a snapshot`);
  }
  const dirs: string[] = [];
  t.after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });
  const rows: Array<{ case: string; path: string; recall?: number; items: number; bytes: number; tokens: number; requests?: number }> = [];
  for (const snap of snapshots) {
    const fixture = JSON.parse(fs.readFileSync(path.join(root, "evals", snap.file), "utf8"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retrieval-snapshot-"));
    dirs.push(dir);
    git(dir, ["init", "-q"]);
    for (const file of fixture.files) write(dir, file.path, file.content);
    git(dir, ["add", "."]);
    git(dir, ["commit", "-qm", "reviewed snapshot"]);
    const head = git(dir, ["rev-parse", "HEAD"]).trim();
    const changedLines: string[] = fixture.diff.split("\n").filter((line: string) => /^[+-]/.test(line) && !/^(?:\+\+\+|---)/.test(line)).map((line: string) => line.slice(1));
    const changed: string[] = (fixture.pr_files ?? []).map((x: any) => x.filename);
    const files = new Map<string, string>();
    for (const file of fixture.files) files.set(file.path, file.content);
    const s: Scenario = { name: snap.id, dir, base: head, changed, changedLines, gold: [] };
    const tool = await toolCollect(s, head);
    const candidate = candidateCollect(s, files);
    // Per-delivery serialized total for the tool path (see toolCollect);
    // the candidate's deduplicated collected set for the other path.
    const toolBytes = tool.bytes;
    const candidateBytes = Buffer.byteLength(candidate.map((x) => x.text).join("\n"));
    // Adjudicated gold for the one scored replayed miss, taken from the
    // fixture's own reviewed bytes so the score checks what both paths
    // surface at the head, not a paraphrase of it. PR #131 is excluded:
    // its whole-declaration gold is added wholesale by the diff itself, so
    // scoring retrieval against it would credit context the reviewer
    // already had (see the diff-contained case below). PR #16 is excluded
    // for the opposite reason: the jq path and the producer append agree
    // at its reviewed head, so there is no gold mismatch to retrieve.
    let gold: Item[] | null = null;
    if (snap.id === "miss-45-definition-outside-diff") {
      const lines = files.get("action.yml")!.split("\n");
      const start = lines.findIndex((line) => line === "  tool_request_timeout_sec:");
      assert.ok(start >= 0, "tool_request_timeout_sec input must be present at the reviewed head");
      gold = [{ path: "action.yml", text: lines.slice(start, start + 4).join("\n") }];
    }
    const toolScore = gold ? score(tool.items, gold) : undefined;
    const candidateScore = gold ? score(candidate, gold) : undefined;
    rows.push({ case: snap.id, path: "v4-tool-surface", ...(toolScore ? { recall: toolScore.recall } : {}), items: tool.items.length, bytes: toolBytes, tokens: Math.ceil(toolBytes / 4), requests: tool.requests });
    rows.push({ case: snap.id, path: "candidate-exact-symbol", ...(candidateScore ? { recall: candidateScore.recall } : {}), items: candidate.length, bytes: candidateBytes, tokens: Math.ceil(candidateBytes / 4) });
    assert.ok(tool.requests <= 40, `${snap.id}: tool budget`);
    assert.ok(candidateBytes <= MAX_CANDIDATE_BYTES, `${snap.id}: candidate byte budget`);
    switch (snap.id) {
      case "dogfood-6451-deleted-declarations":
        // The deleted declarations are absent from the reviewed head: retrieval must
        // not resurrect them (an index built at the base commit would still hold them).
        assert.equal(tool.items.length, 0, "deleted declarations are not retrievable from the exact head (tool)");
        assert.equal(candidate.length, 0, "deleted declarations are not retrievable from the exact head (candidate)");
        break;
      case "dogfood-7481-docs-only":
        // A docs-only change has no declaration grammar: exact/symbol retrieval stays silent.
        assert.equal(candidate.length, 0, "docs-only change has no declaration grammar");
        break;
      case "dogfood-7577-incidental-positive":
        // The incidental-token surface is retrievable on both paths — lexical ranking
        // reproduces the fixture's pass-for-the-wrong-reason confusion.
        assert.ok(candidate.some((item) => item.text.includes("is_upload_handler")), "incidental-positive handler is retrievable");
        assert.ok(tool.items.length > 0, "tool surface engages the incidental-token snapshot");
        break;
      case "dogfood-8004-dependency-bump":
        // The version-shaped bump is a lexical hit; no declaration grammar matches it.
        assert.equal(candidate.length, 0, "version-shaped bump has no declaration grammar");
        assert.ok(tool.items.some((item) => item.path === "requirements.txt"), "the version-shaped edit is retrieved lexically");
        break;
      case "organic-1886-defective-head": {
        // Version split: the definitions that make the controls execute are absent at
        // the defective head, so retrieval cannot ground the executable-controls claim.
        const ctx = snapshotContext(dir, head);
        for (const probe of ["def json_response", "class TransientError"]) {
          const response = await executeToolRequest("git_grep", { pattern: probe, literal: true, max_results: 5, mode: "matches" }, ctx);
          assert.equal((response.result?.matches ?? []).length, 0, `${probe} must not exist at the defective head`);
        }
        break;
      }
      case "organic-1886-corrected-head": {
        // The corrected head is where the controls execute: the definitions are present.
        const ctx = snapshotContext(dir, head);
        for (const probe of ["def json_response", "class TransientError"]) {
          const response = await executeToolRequest("git_grep", { pattern: probe, literal: true, max_results: 5, mode: "matches" }, ctx);
          assert.ok((response.result?.matches ?? []).length > 0, `${probe} must exist at the corrected head`);
        }
        break;
      }
      case "real-pr-99-checks-api":
        // Real head, not-context-related: the `status=pending` query is in the
        // reviewed bytes, but no repository context resolves Checks API
        // semantics. The candidate now collects touched shell declarations
        // (the declaration grammar covers `name() {` functions) — the
        // lexical surface, not the semantics.
        assert.ok(files.get("scripts/wait_for_ci.sh")!.includes("status=pending"), "the defective Checks query must be present at the reviewed head");
        assert.ok(candidate.length > 0, "candidate collects touched shell declarations");
        assert.ok(tool.items.length > 0, "tool surface engages the changed YAML/shell lines lexically");
        break;
      case "real-pr-1891-return-origin":
        // Real head, not-context-related: the defect is WHATWG URL resolution
        // of a network-path reference, so no retrieval path can ground it;
        // the candidate path does collect the touched declaration, which is
        // the lexical surface, not the semantics.
        assert.ok(files.get("src/admin/server.ts")!.includes("const path = new URL(redirectBase).pathname;"), "the URL-resolution site must be present at the reviewed head");
        assert.ok(candidate.some((item) => item.text.includes("function returnPathFor")), "candidate collects the touched returnPathFor declaration");
        break;
      case "miss-131-whole-declaration": {
        // Diff-contained: the diff adds the whole resolve_review_scope
        // declaration verbatim, so its gold is already in the review
        // context and retrieval recall is not scored for this case.
        const lines = files.get("scripts/check_review_needed.sh")!.split("\n");
        const start = lines.findIndex((line) => line === "resolve_review_scope() {");
        assert.ok(start >= 0, "resolve_review_scope must be present at the reviewed head");
        let depth = 0;
        let end = start;
        for (let j = start; j < lines.length; j++) { for (const ch of lines[j]!) if (ch === "{") depth++; else if (ch === "}") depth--; end = j; if (j > start && depth === 0) break; }
        const goldLines = lines.slice(start, end + 1);
        assert.ok(goldLines.some((line) => line.includes('EFFECTIVE_SCOPE="incremental"')), "gold must be the whole scope-resolution control flow");
        const added = new Set(fixture.diff.split("\n").filter((line: string) => line.startsWith("+") && !line.startsWith("+++")).map((line: string) => line.slice(1)));
        assert.ok(goldLines.every((line) => added.has(line)), "every gold line must be added verbatim by the diff (diff-contained)");
        break;
      }
      case "miss-45-definition-outside-diff":
        // Gold is a YAML input definition, not a declaration: neither path
        // scores it. The candidate collects touched Python declarations
        // (lexical surface); the tool surface greps the harness diff.
        assert.equal(candidateScore!.recall, 0, "YAML definition is outside the candidate declaration grammar");
        assert.equal(toolScore!.recall, 0, "tool surface does not surface the input definition at this head");
        break;
      case "real-pr-16-producer-shape":
        // Reclassified, not scored: at head 82c4ebe8 the jq expressions
        // read .tool_results[].result.status and the producer appends
        // {"request": request_obj, "result": result} with status on
        // result itself, so the two paths agree. The corpus description
        // of a top-level .tool_results[].status describes the later flat
        // producer shape PR #61 accommodated, not this head.
        assert.ok(files.get("scripts/run_review.sh")!.includes('.tool_results[]?.result.status == "ok"'), "jq must read status under .result at this head");
        assert.ok(!files.get("scripts/run_review.sh")!.includes('.tool_results[]?.status == "ok"'), "no top-level status path at this head");
        const harness = files.get("scripts/run_tool_harness.py")!;
        assert.ok(harness.includes('summary["tool_results"].append({"request": request_obj, "result": result})'), "producer append must nest status under .result at this head");
        assert.ok(harness.includes("result.get('status', 'error')"), "the nested result itself must carry status at this head");
        break;
    }
  }
  console.log("case | path | recall | items | bytes | est tokens | tool requests (budget 40)");
  for (const row of rows) console.log(`${row.case} | ${row.path} | ${row.recall ?? "-"} | ${row.items} | ${row.bytes} | ${row.tokens} | ${row.requests ?? "-"}`);
});
