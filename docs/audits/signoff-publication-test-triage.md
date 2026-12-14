# Signoff publication failing-test triage (name-only)

**Verdicts in this table come from the test NAMES alone** — the captured 94-name
list at
`/private/var/folders/jh/4ss4bk3x1zgd8ff7nm_j4r0c0000gn/T/opencode/pub-failing-names.txt`
— cross-checked against `docs/audits/signoff-publication-test-migration.md`.
No test bodies were opened (task constraint). A KEEP-MIGRATE verdict means the
named behavior is expected to survive the recorded-disposition contract; the
"needs" column names the disposition kind the fixture must supply.

Kinds used: **approve** (certified clean approval, `reviewedHeadSha` = head),
**changes** (certified blocking/request_changes), **comment** (non-verdict-bearing
or mode-ceiling advisory), **incomplete** (material-evidence withhold),
**stale-head** (record with `reviewedHeadSha` ≠ requested head → refuse),
**no-record** (missing/unparseable → native verdict modes refuse),
**unavailable** (run without a review publishes an unavailable disposition).

Contracts assumed (from the task brief, matching the migration report): native
verdict modes require a recorded disposition and never reconstruct a verdict
from scalar outputs (review_result, partial coverage, derived-obligation,
required-evidence gates); `publishMain` requires `reviewedHeadSha` == requested
head; inline anchors read only the run-dir `pr.diff`; a run without a review
publishes an unavailable disposition.

## Triage table

| # | Test name | Verdict | Needs / reason |
|---|---|---|---|
| 1 | #1257: a head change after the review stage publishes nothing and reports publish-status=superseded (exit stays 0) | KEEP-MIGRATE | stale-head: pins the `publishMain` `reviewedHeadSha` guard; a real base/head git fixture replaces the fake SHAs |
| 2 | #1257: a published review reports publish-status=published | KEEP-MIGRATE | approve, head matching: same fixture family, happy path |
| 3 | #873/#1447: the CLI publish path (publishInputFromEnv + publishReview) withholds the approve when partial coverage is persisted | OBSOLETE | the publisher never reconstructs a withhold from persisted partial coverage; withholding rides the disposition's material evidence, not the scalar |
| 4 | #1161: the CLI publish path publishes the verdict natively, whatever the deprecated allow-approve input says | KEEP-MIGRATE | approve: event follows the record; deprecated input is inert |
| 5 | #1520: without a run-dir pr.diff the historical per-platform sources still apply | OBSOLETE | behavior retired — inline anchors read only the run-dir `pr.diff`; a fresh forge read could anchor unreviewed content |
| 6 | #1520: a NUL byte in the run-dir path fails closed to the historical fallback | OBSOLETE | same retirement: there is no historical fallback to fail closed *to*; only "no diff, no anchors" survives |
| 7 | #873/#838 regression: a partial primary harness is never hidden by an omitted or stale-'off' ambient TOOL_MODE | KEEP-MIGRATE | approve + persisted partial-coverage artifact: run-dir-is-authoritative over ambient env still holds for disclosure; event must follow the record |
| 8 | #873/#838 regression: a complete primary harness never hides a partial smart harness behind an omitted or stale ambient REVIEW_ROUTE | KEEP-MIGRATE | approve + persisted artifacts: ambient-vs-run-dir read authority, disclosure-only |
| 9 | #873/#838 regression: an incomplete required_checks is never hidden by an omitted or stale ambient REQUIRED_CHECKS | KEEP-MIGRATE | approve + persisted required_checks artifact: read authority survives; no event effect |
| 10 | #873/#838 regression: tool_loop_ran:true with an unrecognized enforcement_harness (including null) always resolves coverage-unknown | KEEP-MIGRATE | approve + coverage-unknown disclosure: fail-closed resolution still needed for the marker; event follows record |
| 11 | #873/#838 regression: tool_loop_ran:true naming a missing enforcement_harness file (partial_coverage null) resolves coverage-unknown | KEEP-MIGRATE | approve + coverage-unknown disclosure: same resolution rule |
| 12 | #873/#838 regression: an absent or invalid persisted required_checks is coverage-unknown (fail-closed state) and the verdict publishes with the gap noted | KEEP-MIGRATE | approve + coverage-unknown note: "verdict publishes with the gap noted" is exactly the new disclosure-only contract |
| 13 | #873/#838 regression: a traversal-looking enforcement_harness value is never read — resolves unknown even if a forged file sits at that path | KEEP-MIGRATE | approve + no-read: path-traversal security boundary is independent of the disposition contract |
| 14 | #873/#838 regression: a tools-off run (artifact says tool_loop_ran:false) still APPROVEs | KEEP-MIGRATE | approve, tools-off: the APPROVE now comes from the record; the assertion that a tools-off run is not penalized survives |
| 15 | #873/#838 regression: a missing review-coverage.json resolves fail-closed unknown; the verdict still publishes with the note (#1145) | KEEP-MIGRATE | approve + coverage-unknown note: publish-anyway-with-disclosure is the new shape |
| 16 | #873/#838 cross-process regression: publish reads the real state from an explicit run dir, and fails closed without one — the checkout is never consulted | KEEP-MIGRATE | approve in explicit run dir / no-record without one: run-dir authority + fail-closed; without the dir there is no record, so native modes refuse |
| 17 | #1554: fallback body is byte-identical to the old primary + findings-summary formula | KEEP-MIGRATE | changes: body-construction formula unaffected by the contract; needs a fallback-triggered request-changes fixture |
| 18 | #1554: the rebuilt fallback body stays under the ceiling when the review prose is huge | KEEP-MIGRATE | changes: body ceiling is construction-side, contract-neutral |
| 19 | review_comment publishes sticky summary, cleans previous reviews, then attaches inline COMMENT | KEEP-MIGRATE | comment (clean record): publication mechanics + sticky summary; header line now comes from the record's recommendation |
| 20 | #1161: review_verdict publishes the verdict natively — a clean same-repository approve is an APPROVE | KEEP-MIGRATE | approve, scope-allowed: the core "event follows the record" case |
| 21 | #1161: review_verdict publishes a request_changes verdict as a native REQUEST_CHANGES | KEEP-MIGRATE | changes: same, blocking direction |
| 22 | #1449: a native approval cannot bypass the derived-obligation state | OBSOLETE | publisher never reconstructs or withholds from the derived-obligation scalar gate; (report also notes the obligation fold does not run in this slice) |
| 23 | #1505: a native approval cannot bypass the required-evidence state | OBSOLETE | same retirement as #22 for the required-evidence scalar gate |
| 24 | #1505: a real blocking finding still publishes REQUEST_CHANGES with unresolved required evidence | KEEP-MIGRATE | changes + required-evidence as the record's material evidence: the invariant survives driven by the record |
| 25 | #1161: a fork PR without approve-forks never approves and states the scope policy | KEEP-MIGRATE | approve record with scope-disallowed → COMMENT: fork scope check is certified inside the record, still fails closed |
| 26 | #1161: an undeterminable fork status fails closed like a fork PR | KEEP-MIGRATE | scope-disallowed (unknown fork): fail-closed fork status is documented as intentional |
| 27 | #1161: a fork PR with approve-forks publishes the approve natively | KEEP-MIGRATE | approve, fork-scope-allowed: the other side of fork policy |
| 28 | #1161: review_blockers publishes blockers as a native REQUEST_CHANGES | KEEP-MIGRATE | changes: native mode, event from the record |
| 29 | #1161: a blocking request is never downgraded by the scope or the coverage state | KEEP-MIGRATE | changes + adverse scalars: with scalars event-neutral, "never downgraded" becomes an event-follows-record assertion |
| 30 | #1161/#1145: a hostile verdict is never published as an approval, even under a permissive scope | KEEP-MIGRATE | no-record/uncertifiable → non-approval: hostile-verdict sanitation at the record boundary |
| 31 | #1161: review_blockers never publishes an approval — a clean review is an advisory COMMENT | KEEP-MIGRATE | approve record, review_blockers mode ceiling → COMMENT: mode ceiling survives |
| 32 | #1161: review_blockers never approves, even with every approval opt-in set | KEEP-MIGRATE | same as #31 with all opt-ins: ceiling is mode-absolute |
| 33 | #1161: the deprecated allow-approve input is inert — it never changes the published event | KEEP-MIGRATE | approve, input varied: direct test of "event = record" |
| 34 | #1161: an observed allow-approve warns about its deprecation; an absent input stays silent | KEEP-MIGRATE | approve: warning-only assertion; failing incidentally because native mode now needs a record |
| 35 | #1158: an observed publish-review-comment warns about its deprecation and publication is unaffected | KEEP-MIGRATE | clean record: warning-only, contract-neutral |
| 36 | #1161/#1145: a missing or invalid verdict is never published as an approval or a blocking request | KEEP-MIGRATE | no-record: native modes refuse without a parseable record; never approve/block |
| 37 | #1161: comment mode renders a verdict-neutral header for a missing or invalid verdict | KEEP-MIGRATE | missing/unavailable record: header neutrality driven by the record (report says reworked) |
| 38 | approval submission failure includes remediation guidance | KEEP-MIGRATE | approve + throwing submission: failure-path guidance, contract-neutral; fails incidentally for want of a record |
| 39 | #1581: a blocked native review whose attempts throw fails through the record, not the outer catch | KEEP-MIGRATE | changes + throwing attempts: failure routing |
| 40 | #1581: a native approval whose attempts throw still fails closed with guidance | KEEP-MIGRATE | approve + throwing attempts |
| 41 | #1941: an ambiguous first submission whose write already landed is adopted without a second write | KEEP-MIGRATE | record per scenario + ambiguous write: write-recovery is orthogonal to the contract |
| 42 | #1941: a proven-absent first failure still takes the body-only fallback exactly once | KEEP-MIGRATE | changes + proven-absent failure → body-only fallback |
| 43 | #1941: an unknown probe defers the second attempt — no blind resubmit on the first pass | KEEP-MIGRATE | record per scenario + unknown probe |
| 44 | exact-head: publishReview retries commit-bound and never marks a bound landing fellBack | KEEP-MIGRATE | approve/changes, `reviewedHeadSha` = head, commit-bound: exact-head binding at publish is a core contract clause |
| 45 | exact-head: publishReview records an authoritative unbound landing as failed with disclosure | KEEP-MIGRATE | same family, unbound-landing disclosure |
| 46 | cleanup listing failure skips cleanup; Forgejo degrades GraphQL operations with notes | KEEP-MIGRATE | clean record + failing listing: cleanup-completeness is an explicitly surviving scalar consumer |
| 47 | review_verdict: required_checks incomplete + approve (policy=default) withholds APPROVE as COMMENT when coverage is incomplete (#1447) | OBSOLETE | publish-boundary coverage withholding retired; event never re-derived from the required_checks scalar |
| 48 | comment: required_checks incomplete + approve (policy=default) never headers as APPROVE | OBSOLETE | header is the record's recommendation line, not a scalar-derived withhold (replacement exists at the seam) |
| 49 | review_verdict: required_checks incomplete + approve (policy=model) withholds APPROVE as COMMENT when coverage is incomplete (#1447) | OBSOLETE | as #47 |
| 50 | comment: required_checks incomplete + approve (policy=model) never headers as APPROVE | OBSOLETE | as #48 |
| 51 | review_verdict: required_checks incomplete + approve (policy=findings_severity_gated) withholds APPROVE as COMMENT when coverage is incomplete (#1447) | OBSOLETE | as #47 |
| 52 | comment: required_checks incomplete + approve (policy=findings_severity_gated) never headers as APPROVE | OBSOLETE | as #48 |
| 53 | review_verdict: required_checks incomplete + approve (policy=strict) withholds APPROVE as COMMENT when coverage is incomplete (#1447) | OBSOLETE | as #47 |
| 54 | comment: required_checks incomplete + approve (policy=strict) never headers as APPROVE | OBSOLETE | as #48 |
| 55 | review_verdict: #810 tool-loop partial coverage + approve (policy=default) withholds APPROVE as COMMENT when coverage is incomplete (#1447) | OBSOLETE | as #47, tool-coverage variant |
| 56 | comment: #810 tool-loop partial coverage + approve (policy=default) never headers as APPROVE | OBSOLETE | as #48, tool-coverage variant |
| 57 | review_verdict: #810 tool-loop partial coverage + approve (policy=model) withholds APPROVE as COMMENT when coverage is incomplete (#1447) | OBSOLETE | as #55 |
| 58 | comment: #810 tool-loop partial coverage + approve (policy=model) never headers as APPROVE | OBSOLETE | as #56 |
| 59 | review_verdict: #810 tool-loop partial coverage + approve (policy=findings_severity_gated) withholds APPROVE as COMMENT when coverage is incomplete (#1447) | OBSOLETE | as #55 |
| 60 | comment: #810 tool-loop partial coverage + approve (policy=findings_severity_gated) never headers as APPROVE | OBSOLETE | as #56 |
| 61 | review_verdict: #810 tool-loop partial coverage + approve (policy=strict) withholds APPROVE as COMMENT when coverage is incomplete (#1447) | OBSOLETE | as #55 |
| 62 | comment: #810 tool-loop partial coverage + approve (policy=strict) never headers as APPROVE | OBSOLETE | as #56 |
| 63 | review_verdict: complete coverage + approve still publishes APPROVE (no regression) | KEEP-MIGRATE | approve, complete coverage: the clean no-regression case |
| 64 | review_verdict: degraded approve candidate withholds trusted APPROVE | UNCLEAR | the report itself lists `degradedGateBypass` as an event-neutral scalar, yet keeps a withhold test; survives only if the engine's certification independently rejects degraded candidates inside the record — not decidable from the name |
| 65 | review_verdict: request_changes stays REQUEST_CHANGES even with incomplete coverage | KEEP-MIGRATE | changes + incomplete coverage disclosure: event follows the record; scalars cannot soften it |
| 66 | review_verdict: an unknown coverage state withholds approval and names BOTH possible causes | OBSOLETE | "withholds approval" from the coverage scalar is retired; replaced by a disclosure test at the seam |
| 67 | #1161: the deprecated allow-approve input no longer withholds an approval (the pre-#1161 policy-block message is gone) | KEEP-MIGRATE | approve + allow-approve set: negative assertion that the old withhold is gone; survives cleanly |
| 68 | github review_comment: complete clean replacement retires owned old inline comments after publication | KEEP-MIGRATE | comment, complete record: cleanup semantics, needs record present |
| 69 | github review_verdict: complete clean replacement retires owned old inline comments after publication | KEEP-MIGRATE | approve (or changes), complete record: same |
| 70 | forgejo review_comment: complete clean replacement retires owned old inline comments after publication | KEEP-MIGRATE | comment, complete record: Forgejo mirror of #68 |
| 71 | forgejo review_verdict: complete clean replacement retires owned old inline comments after publication | KEEP-MIGRATE | verdict-mode record, complete: Forgejo mirror of #69 |
| 72 | #1518: the body-only fallback review carries no published prescription | KEEP-MIGRATE | changes + body-only fallback: body-content rule, contract-neutral |
| 73 | #1249: non-strict body-only fallback appends the bounded findings summary | KEEP-MIGRATE | changes + fallback body |
| 74 | #1249: strict body-only fallback does not duplicate the findings table | KEEP-MIGRATE | changes + fallback body, strict |
| 75 | #1249: a non-strict fallback with no findings keeps the body unchanged | KEEP-MIGRATE | changes + fallback body, empty findings |
| 76 | #1249: the body-only fallback appends a BOUNDED summary for a hostile finding | KEEP-MIGRATE | changes + fallback body, hostile finding (redaction/bound) |
| 77 | #1093: a clean review_comment re-review publishes no empty native review and retires via the sticky checkpoint | KEEP-MIGRATE | comment, clean record: sticky-checkpoint retirement |
| 78 | #1093: Forgejo authorized integration — a clean re-review retires the owned inline comment by user id without creating a native review | KEEP-MIGRATE | comment, clean record + Forgejo integration mock |
| 79 | #1093: Forgejo authorized integration — an inline comment whose author id does not match the audience is never deleted | KEEP-MIGRATE | comment record + Forgejo identity guard: ownership safety |
| 80 | #1093: Forgejo authorized integration — an inline comment with no attributed author fails the enumeration closed | KEEP-MIGRATE | comment record + Forgejo enumeration fail-closed |
| 81 | #1093: Forgejo repo-scoped PAT — cleanup retires only self-authored managed inline comments via the reaction-proven identity | KEEP-MIGRATE | record (via token-cleanup helper) + reaction-proven identity |
| 82 | #1116: Forgejo repo-scoped PAT — a run that ALSO carries prior managed comments still probes exactly once | KEEP-MIGRATE | record present + probe-count assertion: orthogonal to the contract |
| 83 | #762: suppression never touches the verdict, the review body, or the finding count | KEEP-MIGRATE | record fixed (approve or changes): invariance assertion; verdict now trivially fixed by the record |
| 84 | #1101 lifecycle: a trusted rejection survives its own comment being retired (A→B→C) | KEEP-MIGRATE | changes record across an A→B→C lifecycle: rejection carried in the record |
| 85 | #762: the author's own different fix settles the finding with no reaction read (A→B→thread) | KEEP-MIGRATE | changes→settled lifecycle record |
| 86 | #1144: successive requirement-trace-partial re-runs leave only the newest managed review visible, without destructive cleanup | KEEP-MIGRATE | incomplete (requirement-trace-partial) records across re-runs |
| 87 | #1144: a complete replacement keeps the existing dismiss/retire semantics | KEEP-MIGRATE | complete record replacement |
| 88 | #1144: fail-closed guards block superseded-review hiding on an incomplete re-run | KEEP-MIGRATE | incomplete record → no hiding: fail-closed cleanup |
| 89 | #1144: a foreign managed review newer than this run's own replacement blocks every cleanup effect | KEEP-MIGRATE | record + foreign-newer guard: cleanup safety |
| 90 | #1144: a commit-bound retry is a complete replacement — old reviews still hide and dismiss | KEEP-MIGRATE | head-matching record on commit-bound retry: replacement classification |
| 91 | #1144: an old COMMENTED review is hidden by a newer partial CHANGES_REQUESTED review, which stays visible | KEEP-MIGRATE | changes record (partial) + prior published review state |
| 92 | #1144: an old DISMISSED bot review is body-hidden by a newer partial publication | KEEP-MIGRATE | incomplete/changes record + dismissed prior |
| 93 | #1144: an incomplete review listing fails closed — nothing is dismissed and no body is hidden | KEEP-MIGRATE | record + incomplete listing: fail-closed cleanup |
| 94 | #1176: a Forgejo publish run deletes superseded managed reviews that carry no inline findings | KEEP-MIGRATE | record + Forgejo superseded-review deletion |

## Counts

| Verdict | Count |
|---|---|
| KEEP-MIGRATE | 71 |
| OBSOLETE | 22 |
| UNCLEAR | 1 |
| **Total** | **94** |

OBSOLETE breakdown: scalar withhold at the publish boundary — 1 (#3); retired
#1520 fresh-read fallback — 2 (#5, #6); scalar gates #1449/#1505 — 2 (#22, #23);
#1447 withhold loops, review_verdict and comment arms — 16 (#47–#62);
unknown-coverage withhold — 1 (#66).

## Disagreements with the migration report

The report recorded 74 migrated / 19 deleted (93 total). This name-only triage
says 71 keep / 22 obsolete / 1 unclear. The differences:

1. **#3 — "#873/#1447: the CLI publish path ... withholds the approve when
   partial coverage is persisted".** I say OBSOLETE. The report's per-file
   counts leave no deletions outside `publish.test.ts` (75 = 56 + 19), and this
   reads as an `entrypoints.test.ts` case, which the report migrated wholesale —
   with publish assertions "moved to the current INCOMPLETE clause wording." If
   it survived under this name, it now asserts something the contract forbids at
   the scalar level; it should have been retired (or deleted and covered by the
   material-unknown replacement). No per-test mapping in the report, so this is
   inferred from file arithmetic.
2. **#5 / #6 — the two #1520 fallback tests.** I say OBSOLETE; the report
   "re-scoped" them to pin the *opposite* behavior (no anchors without a
   run-dir `pr.diff`). That is a rewrite-to-inverse under the same names —
   honest, but it is retirement-plus-replacement, not migration of the named
   behavior.
3. **#64 — "review_verdict: degraded approve candidate withholds trusted
   APPROVE."** I say UNCLEAR; the report migrated and kept it. Tension: the
   same report lists `degradedGateBypass` among legacy scalars that "affect ...
   never the event." The withhold can only survive if the engine's certification
   rejects degraded candidates inside the record; the name alone cannot settle
   which side owns it.
4. **Arithmetic: 94 vs 93.** The failure capture has 94 unique names; the
   report triages 93 (file table 75 + 14 + 2 + 2). One failing name is not
   accounted for in the report's per-file distribution. The unnumbered
   candidates (#19 sticky-summary, #38 remediation guidance, #46
   cleanup-listing) all appear as *family names* in the report's migrated list,
   so the gap is most likely a counting slip, not a missing test — but it cannot
   be pinned down without opening the test files.

No other disagreements: every OBSOLETE verdict in the #1447/#1449/#1505/unknown-
coverage families matches the report's 19 deletions exactly (#47–#62 = 16, plus
#66, #22, #23 = 19; #3, #5, #6 are the three beyond it).
