# Integrate the new reviewer

Start after the reviewer loop and deterministic boundary settle their interfaces. Work in `signoff-runtime` on `signoff/runtime`. Own `src/engine/review.ts` and the engine integration tests. Coordinate changes to shared payload, artifact, and publication contracts before editing their callers.

Keep admission, immutable source acquisition, authorization, cancellation, and run completion. Replace the production primary, smart, and fallback review orchestration with a call to the new loop. Recover from classified availability failures only. Use the exact-head CI observation from `signoff-ci-task.md`. Validate the resulting review through the new boundary. Connect the accepted result to the action and controller through their shared disposition output. Do not add a compatibility switch or run the old pipeline beside the new one.

Trace how each entry point obtains its diff and manifest. The baseline engine can reuse a pinned file-list seed, but it can also fetch the live PR diff and list files separately. Do not treat matching publication-time head as proof that those earlier reads came from it. Prefer revision-addressed source. If a forge cannot prove the snapshot's identity, fail closed for authoritative review. Keep fork code outside the privileged workspace.

The controller workspace already resolves `headSha` and `mergeBaseSha` in `src/acquisition/workspace.ts`. Check how the controller worker hands off these values before adding another acquisition path. A merge base determines the review diff, while the current base ref also governs trusted policy. Do not substitute one for the other. Test a head or base move during acquisition separately from a move before publication.

The known producer of `pr-files.seed.json` is `scripts/eval_harness.py`. Preserve its explicit snapshot path for offline replay. Its existence does not establish that the normal action review uses a pinned manifest.

Keep the bounded dependency snapshot comparison from #1915 where it supplies objective evidence. Reuse `src/context/npm-snapshots.ts` rather than inferring dependency identity from diff hunk pairing. Feed the results to the reviewer as facts. If a snapshot is absent, disclose that gap without inventing an empty inventory or a failing requirement.

The npm reader rejects an ambiguous merge base. Keep that guarantee for dependency evidence. The controller's workspace helper records one merge base, so first confirm that its result meets the same guarantee before reusing it for dependency comparison.

The controller passes `workspace.rootPath`, `headSha`, and `baseSha` into the engine. Its execution envelope also carries `workspace.mergeBaseSha`, but `worker-main.ts` does not pass it to the engine. Pass that value to `readReviewSnapshot` in `src/acquisition/review-snapshot.ts` as an optional candidate. The helper uses `merge-base --all` to prove uniqueness and rejects a candidate that differs. For privileged fork reviews, preserve the trusted-base checkout and use the forge adapter for revision-bound reads.

`src/platform/github.ts` currently requests the live pull diff. It returns an empty string on most read failures. Do not interpret that empty result as a clean PR. Preserve the precheck distinction between a confirmed empty change and failed acquisition before computing or reusing a review fingerprint.

The local snapshot helper reports the diff and manifest separately. If either exceeds its size limit, keep that result unavailable. Do not substitute a live pull request read. All 13 focused snapshot tests passed on macOS. These tests do not cover production callers or privileged forks.

The action's current GitHub and Forgejo `listPrFiles` methods read one page. Their `getPrDiff` methods target a mutable pull request. Pagination can address missing files, but it cannot bind either read to a commit. The `repo_contents` tool also accepts a model-selected ref. Do not use these paths to certify source identity or ground a citation for a privileged fork. Keep the trusted-base checkout. If no adapter can prove the reviewed range and read its citations at the pinned head, withhold an authoritative verdict on that path.

Resolve citations against the source that the reviewer could inspect, at the exact reviewed revision. Do not resolve them against whichever checkout is present. Check the full cited span, including the end line if supplied. Preserve the distinction between a missing span and an unavailable source read. A finding does not need to point to an added line if the change causes a failure in unchanged code.

Reuse source provenance from `src/context/evidence-provenance.ts` and the existing exact-revision read tools. A valid line range does not prove a literal claim about text that the redactor replaced. Preserve that distinction when removing the blocker verification pipeline.

Use one terminal response shape across the loop and decision boundary. It carries the decision, summary, findings, material unknowns, and prior-finding answers. Give each finding a repository-relative citation, severity, and explanation. Pass advisories through for rendering, but require current source for material findings. Give each prior-finding answer the supplied identity and current evidence. Parse shape in the loop and decide evidentiary sufficiency once at the boundary. When shape is valid, a contradictory decision string must not erase a separately grounded material defect.

Classify any response with a nonempty call list as an investigation turn before filtering call entries. Never accept verdict text from a turn whose calls all fail parsing. Reuse the transport timeout and the run deadline. Bound concurrent dispatch and cumulative request size. Sanitize tool failures before attaching them to the conversation, and keep provider errors out of model-visible tool output. Availability fallback must not reset the turn or tool allowances.

Before integrating, align the parser and boundary in one bounded patch. Give the parser responsibility for field types and the boundary responsibility for decision consistency and source authority. Use the existing untrusted-tool-result envelope. Add provider-free cases for a malformed call alongside valid verdict text, an exact-head blocker under a contradictory decision, and prior finding settlement with an unavailable citation. Exercise a clean natural verdict through the same path. Keep provider replay data out of the returned review record.

Preserve publication failure settlement across the queue and run record, as required by #1792. This belongs to the controller, not the reviewer. Preserve accepted blocking findings when review prose is too large. Trim prose before findings, and disclose any limit instead of implying that omitted findings were resolved.

Preserve relevant resolved threads as investigation leads. A resolved thread is not proof of a fix, but its old severity is not current evidence either. Apply the same current-head grounding rule when the reviewer confirms a defect from a lead.

Red state: the primary investigation waits for CI and can resend its context in a new verdict request. Additional inference stages feed policy layers that can override a semantic result. Green state: a clean provider-free fixture completes in one conversation, with CI pending during the first request, and publishes only the accepted current-head decision. Unavailable and malformed fixtures never yield approval. A current grounded blocker survives unrelated clean changes. Record production call sites removed, artifacts still in use, and any public contract that requires migration.

Trace the action caller in `src/run/review.ts`, the worker caller in `src/executor/worker-main.ts`, and the CLI caller in `src/engine/cli.ts`. They share `runReviewEngine`. The replacement belongs at that shared entry point. Keep the existing result fields that still serve callers during the cutover. Remove obsolete re-exports from `src/run/review.ts` when their callers move. Do not mirror the new result into redundant verdict artifacts to preserve code paths scheduled for deletion.

The production imports of `src/tools/harness.ts` are in `src/engine/review.ts` and `src/run/stages.ts`. Move their remaining transport and tool setup to the replacement path. Remove `runToolHarnessPhase` and the old harness and loop when their callers move. Reuse existing read-only executors and transport. Do not carry the old planning and closing prompts into the replacement.

Keep advisory finding severity out of the material decision. The tested boundary accepts material claims only. Pass blocker and major findings to that boundary, and retain minor and informational findings for rendering. Do not let an unrecognized severity default to advisory. Use the same parsed result for both projections.

Do not build a new tool executor or provider stack. Do not implement executable verification. The coordinator assigns the only local npm and test slot. Use Linux CI for the full suite. No live cloud inference, native review writes, or merges.
