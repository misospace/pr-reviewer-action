/** System-prompt assembly (#706 PR 4): byte-exact port of
 * `resolve_system_prompt` and `apply_system_prompt_fragments`
 * (`scripts/sections/config.sh`).
 *
 * Two phases, kept apart because each gate's input only exists at its phase:
 *
 * 1. `resolveSystemPrompt` at config time — replace vs append, the
 *    `SYSTEM_PROMPT_FILE` + inline composition, the bundled default;
 * 2. `applySystemPromptFragments` after classification — the context-dial,
 *    presence-file and `pr_kind` gated fragments, the verbosity dial, and
 *    the append-mode addendum.
 *
 * The assembled text is what v2 exports as `SYSTEM_PROMPT`: the value the
 * standard review call sends and the native-loop harness trusts verbatim. */

import { BUNDLED_PROMPT_ASSETS, rawFragment, type PromptAssets } from "./assets.js";
import { DEPENDENCY_EVIDENCE_KINDS } from "../classification/classify.js";
import { bashCapture, bashLowerCapture, bashReadCapture, bashReplaceFirst, jqLockfileOnlyLowRisk, jqRawPrKind, type PromptWorkspace } from "./bash.js";

/** Workspace artifacts the fragment gates read, written by earlier phases. */
export const PROMPT_PRESENCE_FILES = {
  reviewThreads: "review-threads-present.txt",
  humanReviews: "human-reviews-present.txt",
  classification: "classification.json",
} as const;

/** The sentence v2 appends to every assembled default prompt. */
export const CROSS_STEP_TRACE_GUIDANCE =
  " Trace producer -> persisted representation -> transport/environment -> consumer -> decision for cross-step features; verify the production wiring uses the same artifact and capability as the tests. A test or CI result absent from a truncated corpus is not evidence that the exact head failed or lacks coverage: distinguish omitted evidence from an observed counterexample, and do not request changes solely because a tail is missing.";

export class SystemPromptFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SystemPromptFileError";
  }
}

/** Raw operator settings (`system-prompt`, `system-prompt-file`,
 * `system-prompt-mode`). Empty means unset, as in v2's `${VAR:-}`. */
export interface SystemPromptSettings {
  readonly systemPrompt?: string;
  readonly systemPromptFile?: string;
  /** Defaults to `replace`; only the exact value `append` appends. */
  readonly systemPromptMode?: string;
}

/** v2's `SYSTEM_PROMPT` / `SYSTEM_PROMPT_IS_DEFAULT` /
 * `SYSTEM_PROMPT_ADDENDUM` globals. */
export interface SystemPromptState {
  readonly systemPrompt: string;
  /** The bundled default is in use, so the fragment placeholders exist. */
  readonly isDefault: boolean;
  /** Append-mode operator prompt, composed on after fragment assembly. */
  readonly addendum: string;
}

/** Port of `resolve_system_prompt`. Throws `SystemPromptFileError` for a
 * configured `SYSTEM_PROMPT_FILE` that is not a regular file (v2: `error` +
 * `exit 1`). */
export function resolveSystemPrompt(
  settings: SystemPromptSettings,
  workspace: PromptWorkspace,
  assets: PromptAssets = BUNDLED_PROMPT_ASSETS,
): SystemPromptState {
  const inline = settings.systemPrompt ?? "";
  const file = settings.systemPromptFile ?? "";
  const mode = settings.systemPromptMode || "replace";
  let user = "";
  if (file !== "") {
    if (!workspace.isFile(file)) throw new SystemPromptFileError(`SYSTEM_PROMPT_FILE does not exist: ${file}`);
    const bytes = workspace.readBytes(file);
    if (bytes === null) throw new SystemPromptFileError(`SYSTEM_PROMPT_FILE could not be read: ${file}`);
    user = bashReadCapture(bytes);
    if (inline !== "") user = `${user}\n\n${inline}`;
  } else if (inline !== "") {
    user = inline;
  }
  if (user !== "" && mode !== "append") return { systemPrompt: user, isDefault: false, addendum: "" };
  return { systemPrompt: bashCapture(assets.defaultSystemPrompt), isDefault: true, addendum: user };
}

/** Dials `apply_system_prompt_fragments` reads from the environment. Raw
 * values; case and trailing newlines are normalized as v2 does. */
export interface FragmentDials {
  /** `pr-thread-context`; v2 default `true`. */
  readonly prThreadContext?: string;
  /** `review-verbosity`; `concise` substitutes the brevity fragment. */
  readonly reviewVerbosity?: string;
  /** `upgrade-suggestions`; `true` adds the summary-suggestions fragment to
   * dependency-update kinds (#2049). Off by default. */
  readonly upgradeSuggestions?: string;
}

/** `"$(<fragment) "` — the guidance plus the separating space. */
function guidance(assets: PromptAssets, name: string): string {
  return `${bashCapture(rawFragment(assets, name))} `;
}

/** Port of `apply_system_prompt_fragments`. Dials left empty take the
 * config.sh defaults (`RELATED_CODE_CONTEXT`/`PR_THREAD_CONTEXT` = true). */
export function applySystemPromptFragments(
  state: SystemPromptState,
  dials: FragmentDials,
  workspace: PromptWorkspace,
  assets: PromptAssets = BUNDLED_PROMPT_ASSETS,
): SystemPromptState {
  let prompt = state.systemPrompt;
  const sub = (placeholder: string, text: string) => {
    prompt = bashReplaceFirst(prompt, `{{${placeholder}}}`, text);
  };
  if (state.isDefault) {
    sub("PR_THREAD_GUIDANCE", bashLowerCapture(dials.prThreadContext || "true") === "true" ? guidance(assets, "pr_thread") : "");
    sub("REVIEW_THREADS_GUIDANCE", workspace.isNonEmpty(PROMPT_PRESENCE_FILES.reviewThreads) ? guidance(assets, "review_threads") : "");
    sub("HUMAN_REVIEWS_GUIDANCE", workspace.isNonEmpty(PROMPT_PRESENCE_FILES.humanReviews) ? guidance(assets, "human_reviews") : "");
    sub("VERBOSITY_GUIDANCE", bashLowerCapture(dials.reviewVerbosity || "normal") === "concise" ? guidance(assets, "concise") : "");
    prompt += CROSS_STEP_TRACE_GUIDANCE;
  }
  if (state.isDefault && workspace.isFile(PROMPT_PRESENCE_FILES.classification)) {
    const bytes = workspace.readBytes(PROMPT_PRESENCE_FILES.classification);
    const kind = bytes === null ? "" : jqRawPrKind(bytes.toString("utf8"));
    // #1379: the infra set gains the vendor-agnostic dependency-update
    // kinds — the same manifest-shaped update families as their Renovate
    // twins without the forge-authorship gate.
    const infra =
      kind === "dependency_upgrade" ||
      kind === "k8s_manifest" ||
      kind === "renovate_chart_update" ||
      kind === "renovate_image_update" ||
      kind === "image_update" ||
      kind === "chart_update" ||
      kind === "platform_version_update" ||
      kind === "action_update";
    const digest =
      kind === "renovate_digest_only" ||
      kind === "image_digest_only" ||
      kind === "renovate_image_update";
    // #1379: upstream-evidence obligations for every dependency-update kind
    // (the Renovate twins included — the gate only zero-selects specialists,
    // the primary review's must_check still carries the obligations).
    // Single source of truth with the tool-harness reserve gate: the same
    // exported classification family (src/classification/classify.ts).
    const depEvidence = DEPENDENCY_EVIDENCE_KINDS.has(kind);
    // #1595: the lockfile-only scoped triage — a dependency_upgrade whose
    // classification artifact carries `lockfile_only_refresh` with
    // `parseable = true` and `material = 0` (the deterministic parser
    // verdict; `low_risk` is a numeric count, the zero-material invariant
    // is the gate) swaps the dependency-evidence fragment for the scoped
    // advisory-only variant, so the prompt steers exactly the obligations
    // the artifact's must_check still names. Same artifact-driven,
    // deterministic gate as every other fragment; an absent/malformed
    // triage keeps the full-set fragment (fail closed).
    const lockfileScoped = depEvidence && jqLockfileOnlyLowRisk(bytes === null ? "" : bytes.toString("utf8"));
    sub("VERSION_BUMP_GUIDANCE", infra && !lockfileScoped ? guidance(assets, "version_bump") : "");
    sub("IMAGE_DIGEST_GUIDANCE", digest ? guidance(assets, "image_digest") : "");
    sub("RELEASE_NOTES_GUIDANCE", (infra || digest) && !lockfileScoped ? guidance(assets, "release_notes") : "");
    sub("DEPENDENCY_EVIDENCE_GUIDANCE", depEvidence ? guidance(assets, lockfileScoped ? "dependency_evidence_lockfile_scoped" : "dependency_evidence") : "");
    // #2049: the opt-in summary-suggestions fragment rides the SAME
    // dependency classification (no second classifier): only when the
    // operator enabled it, the kind carries the dependency-evidence family,
    // and the lockfile-only scoped triage did not mark the refresh pure
    // churn — a rebuild-only PR gets no suggestions.
    const upgradeSuggestions = bashLowerCapture(dials.upgradeSuggestions ?? "") === "true";
    sub("UPGRADE_SUGGESTIONS_GUIDANCE", upgradeSuggestions && depEvidence && !lockfileScoped ? guidance(assets, "upgrade_suggestions") : "");
  } else {
    // Also runs on a replace-mode operator prompt: v2 strips these five
    // placeholders (first occurrence) from any prompt text (#1379 added
    // DEPENDENCY_EVIDENCE_GUIDANCE; #2049 added UPGRADE_SUGGESTIONS_GUIDANCE).
    sub("VERSION_BUMP_GUIDANCE", "");
    sub("IMAGE_DIGEST_GUIDANCE", "");
    sub("RELEASE_NOTES_GUIDANCE", "");
    sub("DEPENDENCY_EVIDENCE_GUIDANCE", "");
    sub("UPGRADE_SUGGESTIONS_GUIDANCE", "");
  }
  if (state.addendum !== "") prompt = `${prompt}\n\n${state.addendum}`;
  return { ...state, systemPrompt: prompt };
}
