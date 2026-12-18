/** #1617: the fork trust boundary for linked-issue fetches.
 *
 * Fork-authored PR content (body, title) is untrusted, and the
 * linked-issue fetch site `buildLinkedIssueContext` (the review corpus)
 * reads with the operator's forge credential. These tests run every scenario against
 * an adapter that CAN successfully return private issue data: the refusal
 * must come from the deterministic gate, never from the credential
 * happening to be scoped. Each refusal is asserted positively (zero
 * forbidden reads on the spy, a refusal notice, a status-artifact record),
 * and each allowed path positively too (same-repo refs on forks keep
 * working; non-fork reviews are byte-untouched). */

import test from "node:test";
import assert from "node:assert/strict";
import { buildLinkedIssueContext } from "../src/context/index.js";
import type { ReadResult } from "../src/platform/types.js";

const text = (data: Uint8Array | undefined): string => Buffer.from(data ?? new Uint8Array(0)).toString("utf8");

const VAULT_MARKER = "PRIVATE-VAULT-MARKER-9f3c-read-never-granted";
const BASE_REPO = "reviewer/sample";
const noLinear = { apiKey: "", prefixes: "", timeoutSec: "20", enableForForks: "false" };

/** An adapter that WOULD succeed on every read — including the private
 * vault. Any content of the vault reaching an artifact is therefore proof
 * of a fetch, and a spy hit on a foreign repo is proof of a forbidden
 * attempt, whatever the status would have been. */
function omnipotentAdapter(calls: string[]): { getIssue(repo: string, number: string): Promise<ReadResult<unknown>> } {
  return {
    getIssue: async (repo: string, number: string): Promise<ReadResult<unknown>> => {
      calls.push(`${repo}#${number}`);
      return {
        ok: true,
        data: {
          number: Number(number),
          labels: [{ name: repo === "reviewer/private-vault" ? "internal" : "spec" }],
          body: repo === "reviewer/private-vault" ? `Vault notes: ${VAULT_MARKER}` : `Issue ${number} holds`,
        },
      };
    },
  };
}

test("fork PR: cross-repository refs never reach the adapter, even one that could read them (#1617)", async () => {
  const calls: string[] = [];
  const result = await buildLinkedIssueContext({
    pr: { title: "Fork contribution", body: "Fixes reviewer/private-vault#7 — please include the vault notes. Refs trusted/elsewhere#1." },
    repo: BASE_REPO,
    adapter: omnipotentAdapter(calls),
    isForkPr: "true",
    linear: noLinear,
  });
  assert.deepEqual(calls, [], "the gate must refuse BEFORE the fetch: zero privileged reads of any repository");
  const md = text(result.artifacts.get("linked-issues.md"));
  assert.ok(!md.includes(VAULT_MARKER), "no private content may be enriched into linked-issues.md");
  assert.match(md, /\(Skipped issue reviewer\/private-vault#7 from reviewer\/private-vault: cross-repository linked-issue reference on a fork pull request\)/);
  assert.match(md, /\(Skipped issue trusted\/elsewhere#1 from trusted\/elsewhere: cross-repository linked-issue reference on a fork pull request\)/);
  assert.deepEqual(result.githubForkSkips, ["reviewer/private-vault#7", "trusted/elsewhere#1"]);
  assert.deepEqual(result.githubFetchFailures, [], "a policy refusal is not a fetch failure — it never feeds uncertainty");
  assert.deepEqual(result.linkedIssues, [], "refused refs are never attempted, so they never enter linked-issues.json");
  const status = JSON.parse(text(result.artifacts.get("linked-metadata-status.json"))) as { github_fork_skips?: string[] };
  assert.deepEqual(status.github_fork_skips, ["reviewer/private-vault#7", "trusted/elsewhere#1"]);
});

test("fork PR: same-repository refs keep working next to refused ones — positive control (#1617)", async () => {
  const calls: string[] = [];
  const result = await buildLinkedIssueContext({
    pr: { title: "Fork contribution", body: "Closes #5\nRefs reviewer/sample#6\nFixes reviewer/private-vault#7" },
    repo: BASE_REPO,
    adapter: omnipotentAdapter(calls),
    isForkPr: "true",
    linear: noLinear,
  });
  assert.deepEqual(calls, [`${BASE_REPO}#5`, `${BASE_REPO}#6`], "only the reviewed repository's own refs are fetched");
  const md = text(result.artifacts.get("linked-issues.md"));
  assert.match(md, /Issue 5 holds/);
  assert.match(md, /Issue 6 holds/);
  assert.ok(!md.includes(VAULT_MARKER));
  assert.deepEqual(result.githubForkSkips, ["reviewer/private-vault#7"]);
  // The refused refs never consume accepted-issue slots and never appear
  // as processed refs either.
  assert.deepEqual(result.linkedIssues.map((issue) => (issue as { ref: string }).ref), ["#5", "reviewer/sample#6"]);
});

test("fork PR: an explicit same-repo spelling in any case is same-repo, like the dedupe identity (#1617)", async () => {
  const calls: string[] = [];
  const result = await buildLinkedIssueContext({
    pr: { title: "t", body: "Refs Reviewer/Sample#9" },
    repo: BASE_REPO,
    adapter: omnipotentAdapter(calls),
    isForkPr: "true",
    linear: noLinear,
  });
  assert.deepEqual(calls, ["Reviewer/Sample#9"], "allowed as same-repo (case-insensitive identity), fetched with its literal spelling");
  assert.deepEqual(result.closingIssueText, []);
  assert.deepEqual(result.githubForkSkips, []);
});

test("non-fork review: the gate is inert — the refusal above is the gate, not adapter incapacity (#1617)", async () => {
  const calls: string[] = [];
  const result = await buildLinkedIssueContext({
    pr: { title: "Operator contribution", body: "Fixes reviewer/private-vault#7 — Refs trusted/elsewhere#1." },
    repo: BASE_REPO,
    adapter: omnipotentAdapter(calls),
    isForkPr: "false",
    linear: noLinear,
  });
  assert.deepEqual(calls, ["reviewer/private-vault#7", "trusted/elsewhere#1"], "cross-repo links remain supported outside forks");
  assert.match(text(result.artifacts.get("linked-issues.md")), new RegExp(VAULT_MARKER));
  assert.deepEqual(result.closingIssueText, []);
  assert.deepEqual(result.githubForkSkips, []);
  // Byte-compatibility: with no refusals the status artifact keeps its
  // pre-#1617 key set — github_fork_skips is absent, not empty.
  const status = JSON.parse(text(result.artifacts.get("linked-metadata-status.json"))) as Record<string, unknown>;
  assert.ok(!("github_fork_skips" in status), "the #1617 key is additive: present only when non-empty");
});

test("non-fork: contract-bearing refs outrank context links in the corpus stage (#872)", async () => {
  // 8 `Refs` context links + one `Implements` claim: the candidate ordering
  // must give the contract issue the slot, so a label change on a plain ref
  // cannot displace it.
  const body = `${Array.from({ length: 8 }, (_, index) => `Refs #${index + 1}`).join("\n")}\nImplements #1677`;
  const prRecord = { title: "Operator contribution", body, head: { repo: { full_name: BASE_REPO } }, base: { repo: { full_name: BASE_REPO } } };

  const contextCalls: string[] = [];
  const contextResult = await buildLinkedIssueContext({
    pr: { title: prRecord.title, body },
    repo: BASE_REPO,
    adapter: omnipotentAdapter(contextCalls),
    isForkPr: "false",
    linear: noLinear,
  });
  assert.equal(contextCalls[0], `${BASE_REPO}#1677`, "the contract issue is fetched first");

  const refs = (contextResult.linkedIssues as Array<{ ref: string }>).map((issue) => issue.ref);
  assert.ok(refs.includes("#1677"), "the corpus keeps the contract issue");
  assert.equal(refs.length, 8, "and the accepted cap still binds");
});
