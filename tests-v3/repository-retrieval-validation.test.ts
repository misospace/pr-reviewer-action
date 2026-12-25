import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { buildTrackedIndex, executeToolRequest, type ToolContext } from "../src/tools/executors.js";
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
type Scenario = { name: string; dir: string; base: string; changed: string; changedLines: string[]; gold: Item[] };

type Decl = { path: string; start: number; end: number; text: string; names: string[]; scoped: string[]; moduleScope: boolean };

// Exact/symbol candidate: a line-anchored declaration grammar plus an
// indentation-aware scope walk. `names` are the header bindings; `scoped` are
// bindings made inside the body, which shadow the same name at module scope.
function parseDecls(files: Map<string, string>): Decl[] {
  const out: Decl[] = [];
  const header = /^\s*(?:export\s+)?(?:function\s+(\w+)\s*\(|def\s+(\w+)\s*\(|(?:export\s+)?const\s+(\w+)\s*=|class\s+(\w+))/;
  const nested = /^\s+(?:const|let|var)\s+(\w+)|^\s+def\s+(\w+)/;
  for (const [file, text] of files) {
    const lines = text.split(/(?<=\n)/);
    for (let i = 0; i < lines.length; i++) {
      const match = header.exec(lines[i]!);
      if (!match) continue;
      const start = i;
      let depth = 0;
      let seen = false;
      for (; i < lines.length; i++) {
        for (const ch of lines[i]!) { if (ch === "{") { depth++; seen = true; } if (ch === "}") depth--; }
        if (seen && depth === 0) break;
        if (!seen) break;
      }
      const end = i;
      const body = lines.slice(start, end + 1);
      const scoped: string[] = [];
      for (const line of body.slice(1)) { const inner = nested.exec(line); if (inner) scoped.push(inner[1] ?? inner[2]!); }
      out.push({ path: file, start: start + 1, end: end + 1, text: body.join(""), names: [match[1] ?? match[2] ?? match[3] ?? match[4]!], scoped, moduleScope: !/^\s/.test(lines[start]!) });
    }
  }
  return out;
}

const MAX_CANDIDATE_BYTES = 8000;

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
  for (const name of names) {
    // Definitions: module-scope bindings of the referenced name.
    for (const d of decls) if (d.moduleScope && d.names.includes(name) && d.path !== s.changed) push({ path: d.path, text: d.text });
    // Callers: call-shaped usages, minus the definition itself and usages inside a scope that shadows the name.
    const binders = decls.filter((d) => d.names.includes(name) || d.scoped.includes(name));
    for (const [file, text] of files) {
      if (file === s.changed) continue;
      text.split(/(?<=\n)/).forEach((line, i) => {
        if (!new RegExp(`\\b${name}\\s*\\(`).test(line)) return;
        if (binders.some((d) => d.path === file && i + 1 >= d.start && i + 1 <= d.end)) return;
        push({ path: file, text: line });
      });
    }
  }
  // Touched declarations: module-scope declaration in the changed file containing a changed line.
  for (const d of decls) if (d.moduleScope && d.path === s.changed && s.changedLines.some((line) => d.text.includes(line.trim()))) push({ path: d.path, text: d.text });
  return [...results.values()];
}

async function toolCollect(s: Scenario, head: string): Promise<{ items: Item[]; requests: number }> {
  const listing = git(s.dir, ["ls-files", "-z"]);
  const ctx: ToolContext = { workspaceRoot: s.dir, sourceRevision: head, trackedIndex: buildTrackedIndex(listing), deps: { env: { PATH: process.env.PATH } } };
  const found: Array<{ path: string; line: number }> = [];
  let requests = 0;
  for (const identifier of identifiers(s.changedLines.join("\n"))) {
    requests++;
    const response = await executeToolRequest("git_grep", { pattern: identifier, literal: true, max_results: 3, mode: "matches" }, ctx);
    const matches = (response.result?.matches ?? []).map((value: string) => { const match = /^(.*):(\d+):(.*)$/.exec(value); return match ? { path: match[1], lineno: match[2], content: match[3] } : {}; });
    for (const match of matches) if (typeof match.path === "string" && Number(match.lineno) > 0) found.push({ path: match.path, line: Number(match.lineno) });
  }
  const items: Item[] = [];
  for (const file of [...new Set(found.map((x) => x.path))].slice(0, 4)) {
    const hit = found.find((x) => x.path === file)!;
    requests++;
    const response = await executeToolRequest("read_file", { path: file, offset: Math.max(1, hit.line - 2), limit: 6 }, ctx);
    if (typeof response.result?.content === "string") items.push({ path: file, text: response.result.content });
  }
  return { items, requests };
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
  }
  for (const row of table.negative_controls.filter((x: any) => x.source === "corpus-real-prs")) {
    const source: any = clean.get(row.id);
    assert.ok(source); assert.equal(source.head_sha, row.head_sha); assert.ok(row.review_ref.endsWith(`/pull/${row.pr}`));
  }
  for (const row of table.not_context_related) assert.ok(vulnerable.has(row.id));
  assert.deepEqual(new Set([...table.missed_context_defects.map((x: any) => x.id), ...table.not_context_related.map((x: any) => x.id)]), new Set(real.vulnerable.map((x: any) => x.id)));
  assert.deepEqual(new Set(table.negative_controls.filter((x: any) => x.source === "corpus-real-prs").map((x: any) => x.id)), new Set(real.clean.map((x: any) => x.id)));
  for (const row of table.negative_controls.filter((x: any) => x.source === "corpus-historical-dogfood")) {
    const record = dogfood.find((x: any) => x.number === row.scenario);
    assert.ok(record); if (row.kind === "negative_control") assert.equal(record.negative_control, true); if (row.kind === "incidental_positive") assert.equal(record.class, "incidental_positive_fixture");
  }
  for (const row of table.negative_controls.filter((x: any) => x.source === "organic-regressions")) {
    const record = organic.find((x: any) => x.pr === row.pr && x.head_sha === row.head_sha);
    assert.ok(record); assert.equal(record.review_url, row.review_ref);
  }
  assert.equal(table.missed_context_defects.length, 8);
});

test("synthetic retrieval measurement compares v4 tools with exact/symbol collection", async (t) => {
  const scenarios: Scenario[] = [];
  const a = initRepo({ "src/changed.ts": "export function routeValue() { return 'bad'; }\n", "src/consumer.ts": "export function consume() {\n  return routeValue() === 'bad' ? 'defect' : 'ok';\n}\n" });
  scenarios.push({ name: "caller_outside_diff", ...a, changed: "src/changed.ts", changedLines: ["export function routeValue() { return 'bad'; }"], gold: [{ path: "src/consumer.ts", text: "return routeValue() === 'bad' ? 'defect' : 'ok';" }] });
  const b = initRepo({ "src/changed.ts": "export function review() { return parseResult; }\n", "src/parser.ts": "export const parseResult = { status: 'invalid', value: null };\n" });
  scenarios.push({ name: "definition_outside_diff", ...b, changed: "src/changed.ts", changedLines: ["export function review() { return parseResult; }"], gold: [{ path: "src/parser.ts", text: "export const parseResult = { status: 'invalid', value: null };" }] });
  const cBody = ["function resolveScope(forceReview) {", ...Array.from({ length: 38 }, (_, i) => `  const stage${i} = forceReview ? ${i} : ${i + 1};`), "  return stage37;", "}"].join("\n") + "\n";
  const c = initRepo({ "src/scope.ts": cBody });
  const changedLine = "  const stage19 = forceReview ? 19 : 20;";
  scenarios.push({ name: "whole_declaration", ...c, changed: "src/scope.ts", changedLines: [changedLine], gold: [{ path: "src/scope.ts", text: cBody.trimEnd() }] });
  const d = initRepo({ "src/changed.ts": "export function importData() { return load('item'); }\n", "lib/loader.ts": "export function load(name) { return readModule(name); }\n", "lib/importer.ts": "export function run() {\n  const load = (name) => cache[name];\n  return load('local');\n}\n" });
  scenarios.push({ name: "ambiguous_same_name", ...d, changed: "src/changed.ts", changedLines: ["export function importData() { return load('item'); }"], gold: [{ path: "lib/loader.ts", text: "export function load(name) { return readModule(name); }" }] });
  t.after(() => { for (const s of scenarios) fs.rmSync(s.dir, { recursive: true, force: true }); });
  const rows: Array<{ case: string; path: string; recall: number; items: number; noise: number; bytes: number; tokens: number; requests?: number }> = [];
  for (const s of scenarios) {
    git(s.dir, ["commit", "--allow-empty", "-qm", "head"]);
    const head = git(s.dir, ["rev-parse", "HEAD"]).trim();
    const files = new Map<string, string>();
    for (const name of git(s.dir, ["ls-files"]).trim().split("\n")) files.set(name, git(s.dir, ["show", `${head}:${name}`]));
    const tool = await toolCollect(s, head);
    const candidate = candidateCollect(s, files);
    for (const [label, items, requests] of [["v4-tool-surface", tool.items, tool.requests], ["candidate-exact-symbol", candidate, undefined]] as const) {
      const result = score(items, s.gold);
      rows.push({ case: s.name, path: label, ...result, tokens: Math.ceil(result.bytes / 4), ...(requests === undefined ? {} : { requests }) });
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
