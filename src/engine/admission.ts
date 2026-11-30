import type { ActionContract } from "../config/contract.js";
import { loadConfig } from "../config/load-config.js";
import { runPrecheck, type PrecheckOutput } from "../precheck/decide.js";
import { bindForgejoToken } from "../platform/forgejo-auth.js";
import type { PlatformAdapter } from "../platform/types.js";
import { stageEnvFromConfig } from "../run/env.js";
import type { ReviewRequest } from "./types.js";

/**
 * #726: the engine-owned admission stage. The precheck/fingerprint DECISION
 * belongs to the reusable engine — the host only RECEIVED the event (webhook
 * reception, outputs writes, acks, replies, label cleanup and publication
 * stay host-side). The decision logic itself is unchanged (`src/precheck/*`);
 * this module only adapts engine state to `runPrecheck`, so in the runtime
 * the decision is reachable exclusively through the engine's first stage.
 */

/** The validated contract shape the engine's stages share. */
type EngineContract = ActionContract;

/**
 * The PRE-ADMISSION stage env: config projected from `request.inputs` ONLY —
 * repository config is not resolved yet because the trusted base ref is
 * unknown until admission resolves it — merged over `request.ambient` with
 * the request identity fields projected as the stage ABI keys precheck reads.
 *
 * This mirrors `actionStageEnv` (src/run/action.ts) exactly so the
 * fingerprint config hash (`collectConfigLines`) stays byte-identical on the
 * Action path: same `AI_*`/exact-key sweep, same `ACTION_REF` and
 * `LINEAR_API_KEY_CONFIGURED` derivations, same token bindings. Runner
 * context keys (GITHUB_SERVER_URL, TANGLED_REPO_DID, PR_REVIEWER_GATE_HEAD_SHA, …)
 * arrive through `ambient`, never process.env.
 */
export function admissionStageEnv(
  contract: EngineContract,
  request: ReviewRequest,
  workspace: string,
): Record<string, string> {
  const config = loadConfig(contract, request.inputs);
  const ambient = request.ambient;
  const env: Record<string, string | undefined> = { ...ambient, ...stageEnvFromConfig(config) };
  // #1677: a GitLab run is its own wire family. The REQUEST's declared
  // platform names it: a containerized worker has no ambient `PLATFORM`,
  // and the config's default ("auto") never selects GitLab — so the
  // request is the only thing that can name the family. Every other
  // platform keeps the resolution below byte-identical.
  const declaredPlatform = (request.platform || env.PLATFORM || "").trim().toLowerCase();
  if (declaredPlatform === "gitlab") {
    // The GitLab endpoint is the adapter's `baseUrl` — the instance WEB
    // BASE, which the platform seam extends with `/api/v4` itself. The
    // Forgejo family's endpoint never carries it, and no GitHub token is
    // bound from the GitLab material: the two families' credentials are
    // disjoint.
    env.PLATFORM = "gitlab";
    env.GITLAB_API_URL = env.GITLAB_API_URL || request.forgejoApiUrl;
    env.FORGEJO_API_URL = "";
    env.FORGEJO_TOKEN = undefined;
    env.GITHUB_TOKEN = undefined;
    env.GH_TOKEN = undefined;
    // The Forgejo family's AUTH settings are NOT dropped: the plain `token`
    // default is inert for a GitLab run (the seam refuses only the
    // Forgejo-only `authorized_integration` mode), and an operator who
    // configured that mode for a GitLab instance must fail closed with the
    // seam's own reason instead of having it silently ignored here.
  } else {
    // The derived runner-context bindings actionStageEnv computes. The token
    // bindings exist so `buildPlatformReadAdapter` can construct the SAME
    // adapter the review stages use from this env.
    const token = env.GITHUB_TOKEN || ambient.GH_TOKEN || "";
    env.GH_TOKEN = token;
    // #1683 review: the request's declared platform is projected BEFORE the
    // token binding below, so the binding's identity-scoped `GITEA_TOKEN`
    // alias sees the same declaration every later resolver sees.
    env.PLATFORM = env.PLATFORM || request.platform;
    // #1678/#1683: the same seam binding the Action stage env calls
    // (`bindForgejoToken`) — one definition of the family chain, so the two
    // lanes hand the resolver the same credential and the fingerprint inputs
    // stay byte-identical.
    bindForgejoToken(env, ambient, token);
    const server = ambient.GITHUB_SERVER_URL ?? "";
    env.FORGEJO_API_URL = env.FORGEJO_API_URL || request.forgejoApiUrl
      || (server !== "" && server !== "https://github.com" ? server : "");
  }
  env.REPO = env.REPO || request.repository || ambient.GITHUB_REPOSITORY || "";
  env.PR_NUMBER = env.PR_NUMBER || request.prNumber;
  env.ACTION_REF = ambient.GITHUB_ACTION_REF ?? "";
  env.LINEAR_API_KEY_CONFIGURED = env.LINEAR_API_KEY ? "true" : "false";
  env.EVENT_HEAD_SHA = request.eventHeadSha ?? "";
  // #726 review: the request's explicit re-review intent projects to precheck's
  // FORCE_REVIEW gate. FORCE_REVIEW is outside the fingerprint config sweep
  // (`collectConfigLines` reads only `AI_*` and the exact config keys), so this
  // cannot shift the diff-unchanged fingerprint.
  if (request.forceRereview) env.FORCE_REVIEW = "true";
  // Precheck's repository-skills discovery reads the reviewed checkout.
  env.GITHUB_WORKSPACE = workspace;
  // v2 binding: empty means "unset" everywhere down the stages.
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete env[key];
  }
  return env as Record<string, string>;
}

/** Run the admission decision for one review request: the engine's first
 * stage. Returns the `PrecheckOutput` surface (should_review, skip_reason,
 * fingerprints, resolved SHAs) verbatim; `should_review !== "true"` means the
 * engine stops before any review stage — no model spend. Precheck's legacy
 * stderr diagnostics flow through the precheck spec's injected `diagnostics`
 * sink (no process-stream patching): they are routed to the engine's error
 * sink, so admission does not bypass explicit output sinks. */
export async function runEngineAdmission(
  contract: EngineContract,
  request: ReviewRequest,
  workspace: string,
  adapter: PlatformAdapter,
  error: (line: string) => void,
): Promise<PrecheckOutput> {
  // #726 review: the caller's explicit head pin binds to the SAME supersession
  // check the event head uses — a pin that no longer matches the PR's actual
  // head skips fail-closed (`superseded-head`) instead of being silently
  // ignored. The event head, when present, still wins the projection.
  const eventHeadSha = request.eventHeadSha !== undefined && request.eventHeadSha !== ""
    ? request.eventHeadSha
    : (request.headSha !== "" ? request.headSha : undefined);
  return await runPrecheck({
    env: admissionStageEnv(contract, request, workspace),
    adapter,
    diagnostics: error,
    ...(request.event !== undefined ? { event: request.event } : {}),
    ...(eventHeadSha !== undefined ? { eventHeadSha } : {}),
  });
}
