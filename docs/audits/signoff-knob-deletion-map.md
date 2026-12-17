# Signoff knob deletion map (specialist / smart-routing / confidence)

Traced 2026-12-14 at the `signoff/runtime` working tree (engine mid-cutover:
`src/engine/review.ts` −2025/+572, imports of the old producers present but
uncalled). **This slice removed no contract knobs**: every one of the 37 input
ids (plus 5 confidence outputs) still has a reference in a live module line,
even where the feature can no longer run. Per the slice rule ("remove only
where all runtime consumers are already gone"), the groups stay unchanged and
this map is the deliverable. All references verified by grep in the working
tree; nothing was built or tested here.

Scope guard: availability fallback (`ai-fallback-*`) and the independent merge
gates are untouched and excluded from every step below. `review-triage-routing`
and `review-triage-routing-mode` are a DIFFERENT, live feature (#1003 human
routing) — never part of this deletion. `ai-smart-retries` is not a contract
id (v2 ambient name read in `src/run/env.ts:98` + `src/routing/tiers.ts:619`);
remove it with prereq B, not as a contract knob.

## Surviving consumers today (why nothing could be removed)

### Smart routing (14 ids)
- LIVE: `src/precheck/fingerprint.ts:44,47,54,73,75,77,171,181,187,279,284,341`
  (selection-signature key lists); `src/run/summary.ts:220,262` (final-context
  line reads `SMART_REQUEST_SHAPE`/`SMART_MODEL_CONTEXT_TOKENS`);
  `src/engine/review.ts:1248,1258` (live budget validation), `:1293`
  `resolveTierProfiles(env)` resolves the smart lane every run,
  `:3344,3373` redaction lists read `profiles.smart.apiKey/baseUrl`;
  `src/routing/tiers.ts` smart lane (~124,166,240,317,546–577,619,656);
  `src/tools/harness.ts:332,464–466` + `src/tools/budget.ts:224`
  (`SMART_TOOL_*`; harness itself is cutover-scheduled);
  `src/model/verdict.ts:939,977–978` (live `parseVerdictResponse` still emits
  `smartReviewRequested`, engine call sites `review.ts:3131,3216`) and
  `src/enforcement/artifact.ts:258–259` writes it into the persisted artifact;
  engine `:759–763` certifies `CORPUS_DIFF_SECTION_SMART_ARTIFACT`.
- DEAD (engine lane): `runSmartReview` (`review.ts:3850`, sole `tierProfileFrom
  (profiles,"smart")` caller at `:3925`), `resolveReviewRoute` import `:76`
  (never reads REVIEW_ROUTING_MODE — the only src reader of that env name is
  fingerprint `:54`).

### Specialist (9 ids)
- LIVE-reachable: `src/gates/specialists-gate.ts:407`
  (`resolveSpecialistProfiles`) is still dispatched by
  `specialistsGateMain` at `src/index.ts:137` (submode orphaned — no live
  spawner remains: engine import `runSpecialistsGate` `review.ts:81` has zero
  call sites — but it is a shipped production entry);
  `src/gates/env.ts:118–124,139,145` gated-env allowlist;
  `src/precheck/fingerprint.ts:176,183,281,343`;
  `src/routing/tiers.ts:401–473` (+ dynamic
  `` `AI_SPECIALIST_${role}_MODEL` `` `:443`, so literal-id greps miss the role
  knobs); `SPECIALIST_ROLES_ORDER` users `src/tools/coverage.ts:46`,
  `src/tools/budget.ts:33`; corpus slots `src/corpus/assemble.ts`.
- DEAD (engine lane): imports `buildSpecialistCorpus:78`,
  `runSpecialistsGate:81`, `specialistRequestFn:82`, `specialistWorkspace:206`
  (stages definition `stages.ts:772`); live engine code still writes empty
  `specialists.md`/`specialist-leads-present.txt` resets (`:1415–1416`).

### Confidence (14 ids + outputs `confidence-status|score|risk|reason|model`)
- LIVE: `src/publish/outputs.ts:361,413,468–481` still formats the five output
  fields (engine emits empty strings at `review.ts:2261–2265`, "no producer on
  path"); `src/precheck/fingerprint.ts` `AI_CONFIDENCE_*` key list (~`:205–215`
  region) + `CONFIDENCE_RUBRIC_VERSION` import `:6`;
  `src/controller/publication-envelope.ts` carries confidence state.
- DEAD: `src/routing/tiers.ts` `resolveConfidenceProfile` (~`:856–1130`) has
  zero non-test callers (engine import `:76` uncalled); engine imports
  `:110–113` (`buildConfidencePrompt`, `runConfidenceScorer`, telemetry,
  result helpers) uncalled; helpers `writeConfidenceScoreArtifact`,
  `clearConfidenceArtifacts`, `removeConfidenceWireArtifacts`
  (`review.ts:~2680–2774`) have no callers. Whole `src/confidence/` tree is
  orphaned behind those.

## Mechanical deletion map (execute in prereq order; my lane only at E/F)

**Prereq A — engine lane (coordinator, owns `src/engine/review.ts`)**
1. Remove dead imports: `review.ts:76` (`resolveReviewRoute`,
   `resolveConfidenceProfile` — keep `resolveTierProfiles`,
   `tierRequestShape` until step 4), `:78,81,82,110,111,112,113`, `:206`
   (`specialistWorkspace`).
2. Delete `runSmartReview` (`:3850`–end, incl. `:3925` smart `tierProfileFrom`).
3. Delete confidence helpers `writeConfidenceScoreArtifact`,
   `clearConfidenceArtifacts`, `removeConfidenceWireArtifacts` and the
   `confidence*` fields of the result shape except the five empty output
   strings (those die in D).
4. Drop smart from `tierProfileFrom`/`tierRequestShape`/redaction lists
   (`:2868–2899`, `:3344`, `:3373`) and from `:1248` + `:1258`
   (`loopContextLimits(env,"smart")`); keep fallback branches verbatim.
5. Remove `CORPUS_DIFF_SECTION_SMART_ARTIFACT` from the certification list
   `:759–763` and the `:1415–1416` specialist resets together with the corpus
   slot (same commit as B-corpus step to keep readers consistent).
6. (Together with stages) delete `specialistWorkspace` (`run/stages.ts:772`)
   and the old `runToolHarnessPhase`/harness import once the loop is settled.

**Prereq B — precheck / gates / run lanes**
1. `src/precheck/fingerprint.ts`: delete key-list lines `44,47,54,73,75,77,
   171,176,181,183,187,192–215-confidence-block,279,281,284,341,343` and the
   `confidence/result.js` import `:6`. Effect: selection signatures rotate
   once (fresh review on next push) — acceptable, record in release notes.
2. `src/run/env.ts:98`: remove `AI_SMART_RETRIES` ambient key.
3. `src/run/summary.ts:220,262`: drop the smart branch (primary-only line).
4. `src/gates/env.ts:118–124,139,145`: remove the specialist/smart entries.
5. `src/tools/budget.ts:224`: drop the `smart-override` branch;
   `src/tools/coverage.ts:46` / `budget.ts:33`: drop `SPECIALIST_ROLES_ORDER`
   once specialists module is deleted in C.
6. `src/corpus/assemble.ts` + `budgets.ts`: remove the smart slot
   (`tool-harness.smart.*`, `CORPUS_DIFF_SECTION_SMART_ARTIFACT`,
   `smartModelContextTokens`) in the same commit as A5.

**Prereq C — feature modules**
1. Delete `src/specialists/` (corpus, normalize, payload, prepass, prompts,
   render, runner, types, wire), `src/gates/specialists-gate.ts`,
   `src/gates/specialist-transport.ts`, `specialistsGateMain` in
   `src/gates/workloads.ts` + `SPECIALIST_GATE_SUBMODE` dispatch
   `src/index.ts:137` and `src/gates/index.ts` re-exports.
2. Delete `src/confidence/` (scorer, prompt, result, telemetry).
3. `src/routing/tiers.ts`: delete `resolveSpecialistProfiles` (401–473),
   `resolveConfidenceProfile` (~856–1130), confidence constants imports
   `:4–5`, and the smart lane (546–619 smart sections, `:124/166/240/317`
   smart branches) leaving primary+fallback byte-identical.
4. `src/model/verdict.ts:939,977–978` + `src/model/types.ts:261,346` +
   `src/enforcement/artifact.ts:258–259`: remove `smart_review_requested`/
   `smart_review_reason` from the verdict record and artifact **together with
   the verdict-schema prompt text** — disposition/artifact contract change,
   coordinate before editing callers.
5. Check the classification lane's role-selection consumer
   (`src/classification/role-selection.ts`) and its contract sentence in
   `review-routing-mode` is removed at E.

**Prereq D — publication lane**
1. `src/publish/outputs.ts:361,413,468–481`: drop the five confidence fields;
   `src/controller/publication-envelope.ts` confidence carry; engine result
   fields `review.ts:2261–2265`. Contract output ids `confidence-*` die at E
   in the same window (output removal is a contract-visible change).

**Prereq E — my lane, one commit after A–D are merged**
1. `contracts/action-v3.yml`: delete 37 ids —
   specialist `:253–291` (9), smart `:57,73,77,97,208,233–252,531,546,736,760,770`
   (14), confidence inputs `:293–352` (14) + outputs
   `confidence-status|score|risk|reason|model` `:983–995`; scrub surviving
   cross-references in kept descriptions (`:42,52,56,64,68,84,92,96,118,165,172,205,237`).
2. `src/config/schema.ts`: lines `17,19,27,31–32,40,46,52–59,64,80–96,103,118,
   135–139,151–165` (operator-only, numeric, enum, secret, context-token lists).
3. `src/config/load-config.ts`: lines `21,53–57,211–239` (inherit chains for
   `aiSmartResponseFormat`, `aiSmartReasoningEffort`,
   `aiSmartBaseUrl/ApiFormat/ApiKey`, `smartModelContextTokens`); numeric bound
   map `:21`.
4. `scripts/docs/input-groups.json`: delete the routing group (28 members),
   the `smart-model-context-tokens`/`smart-request-shape` pair, the
   `smart-tool-*` trio, and `ai-smart-response-format` from `inputs`; keep
   `review-triage-routing-mode`.
5. Workflows: `.github/workflows/ai-pr-review.yaml:283,301–305,313,316`;
   `.github/workflows/ai-pr-review-fork.yaml:237–238`.
6. Coordinator regenerates in the single slot: `.v3-generated/*`, `action.yml`,
   `docs/inputs.md` (never hand-edited). Manual prose: `README.md`,
   `docs/models-and-routing.md`, `docs/v3-migration.md`,
   `docs/troubleshooting.md`, `docs/fork-review.md` (smart/specialist rows).
7. Versioning: input + output removal — follow README "Versioning policy"
   (expect major/minor judgment by the release operator).

**Prereq F — my lane tests (delete/adjust with E, keep CI green in the slot)**
`tests-v3/routing.test.ts`, `confidence.test.ts`, `run-confidence.test.ts`,
`confidence-evidence.test.ts`, `action-confidence-gate.test.ts`,
`specialists.test.ts`, `specialists-gate.test.ts`; smart-field assertions in
`strict-verdict.test.ts`/verdict fixtures follow the C4 contract change.
`reviewer-routing-config.test.ts` + `review-triage-routing.test.ts` stay
(triage is live). Fingerprint/engine/entrypoints test updates belong to those
lanes' owners in the same window.

## Blockers / open items for the coordinator
- Nothing deletable in E until A–D land; E+F are mechanical once done.
- C4 (verdict field removal) is a cross-cutting record/schema change —
  needs the shared-payload coordination the signoff task demands.
- The orphaned `specialistsGateMain` submode is still a shipped entry
  (`index.ts:137`): until C1 it can be launched manually, so the specialist
  knobs are "runtime reachable" and stay in the contract meanwhile.
- Fingerprint key-list edits (B1) rotate every cached selection signature —
  sequence once, deliberately, with a release note.
