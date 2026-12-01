import { V3_CONTRACT } from "../../.v3-generated/contract.generated.js";
import { isSecretValue, type RuntimeConfig } from "../config/types.js";
import type { EnvLike } from "../tools/budget.js";
import { isRepositorySkillPath } from "../context/repository-skills.js";
import { resolvePlatform } from "../platform/resolve.js";

/**
 * The resolved review environment (#809). The v3 public contract is
 * kebab-case (`INPUT_*` from action metadata), but every ported stage reads
 * the SCREAMING_SNAKE environment the v2 composite steps assembled — that
 * surface is pinned by `tests-v3/config.test.ts`. This
 * projection is the typed bridge: contract inputs by mechanical name map,
 * plus the ambient runner context and the derived budget bindings v2
 * exported from config.sh. Downstream stage mutations (REVIEW_ROUTE,
 * TOOL_HARNESS_TIER, ...) go through the same record, exactly like v2's
 * exported shell variables.
 */

export interface RunContext {
  /** The reviewed checkout (GITHUB_WORKSPACE). */
  workspace: string;
  /** Where run artifacts persist (v2: the review step's cwd). */
  runDir: string;
  repo: string;
  prNumber: string;
  headSha: string;
  isForkPr: string;
  platform: string;
  forgejoApiUrl: string;
  /** Where wait_for_ci writes the evidence table (v2: $runner.temp). */
  ciChecksFile: string;
  outputFilePath: string;
  stepSummaryPath: string;
  /** PR_REVIEWER_BASE_REF: the trusted base for repository config. */
  baseRef: string;
  repositorySkillsEnabled?: string;
  repositorySkillPath?: string;
  repositorySkillsRef?: string;
  repositorySkillsPaths?: string;
  repositorySkillsCatalog?: string;
  repositorySkillsFingerprint?: string;
  repositorySkillAddendum?: string;
}

/** Every contract input, projected to the SCREAMING_SNAKE env keys the ported
 * stages read (no INPUT_ prefix — v2's env-block names are the stage ABI). */
export function stageEnvFromConfig(config: RuntimeConfig): Record<string, string> {
  const env: Record<string, string> = {};
  for (const input of V3_CONTRACT.inputs) {
    const camel = input.id.replace(/-([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
    const value = (config as Record<string, unknown>)[camel];
    if (value === undefined) continue;
    const name = input.id.toUpperCase().replaceAll("-", "_");
    env[name] = isSecretValue(value) ? value.reveal() : String(value);
  }
  return env;
}

export function stageEnvFromContext(context: RunContext): Record<string, string> {
  return {
    GITHUB_WORKSPACE: context.workspace,
    REPO: context.repo,
    PR_NUMBER: context.prNumber,
    PR_HEAD_SHA: context.headSha,
    IS_FORK_PR: context.isForkPr,
    PLATFORM: context.platform,
    FORGEJO_API_URL: context.forgejoApiUrl,
    CI_CHECKS_FILE: context.ciChecksFile,
    GITHUB_OUTPUT: context.outputFilePath,
    ...(context.stepSummaryPath ? { GITHUB_STEP_SUMMARY: context.stepSummaryPath } : {}),
    PR_REVIEWER_BASE_REF: context.baseRef,
    ...(context.repositorySkillsEnabled !== undefined ? { REPOSITORY_SKILLS: context.repositorySkillsEnabled } : {}),
    ...(context.repositorySkillPath !== undefined ? { REPOSITORY_SKILL_PATH: context.repositorySkillPath } : {}),
    ...(context.repositorySkillsRef !== undefined ? { REPOSITORY_SKILLS_REF: context.repositorySkillsRef } : {}),
    ...(context.repositorySkillsPaths !== undefined ? { REPOSITORY_SKILLS_PATHS: context.repositorySkillsPaths } : {}),
    ...(context.repositorySkillsCatalog !== undefined ? { REPOSITORY_SKILLS_CATALOG: context.repositorySkillsCatalog } : {}),
    ...(context.repositorySkillsFingerprint !== undefined ? { REPOSITORY_SKILLS_FINGERPRINT: context.repositorySkillsFingerprint } : {}),
    ...(context.repositorySkillAddendum !== undefined ? { REPOSITORY_SKILL_ADDENDUM: context.repositorySkillAddendum } : {}),
  };
}

/** Ambient runner keys the ports read directly (identity/self-exclusion,
 * forge auth family, runner plumbing). Deliberately NOT a general
 * passthrough: anything else must arrive through config or RunContext.
 * The two SEMANTIC_FIXTURE_* keys are the eval harness's offline-mode
 * seam (#706 wave 0): `buildPlatformReadAdapter` serves every platform
 * read from the fixture directory when both are set. Production runs
 * never set them. */
const AMBIENT_KEYS = [
  "GITHUB_SERVER_URL", "GITHUB_API_URL", "GITHUB_REPOSITORY", "GITHUB_RUN_ID",
  "GITHUB_SHA", "CI_STATUS_CONTEXT", "GH_HOST", "ANTHROPIC_VERSION",
  "SEMANTIC_FIXTURE_MODE", "SEMANTIC_FIXTURE_DIR",
  // Tangled identity signal (#583): DID-first auto resolution in
  // src/platform/resolve.ts reads it from the projected stage env.
  "TANGLED_REPO_DID",
  // #928: env-only knobs the stages read that are not contract inputs. The
  // eval harness relies on HUMAN_REVIEWS_CONTEXT=false to keep replays blind.
  "HUMAN_REVIEWS_CONTEXT", "DEEP_REVIEW_EXECUTION", "AI_FALLBACK_RETRIES", "AI_SMART_RETRIES",
  // #914: the head sha pinned by the dogfood workflow's pre-checkout pr-gate;
  // the comment-command path compares it with the fetched head so a push that
  // races the gate skips (superseded-head) instead of reviewing a mismatch.
  "PR_REVIEWER_GATE_HEAD_SHA",
] as const;

export function buildStageEnv(
  config: RuntimeConfig,
  context: RunContext,
  ambient: NodeJS.ProcessEnv,
): Record<string, string> {
  const env: Record<string, string> = stageEnvFromConfig(config);
  Object.assign(env, stageEnvFromContext(context));
  for (const key of AMBIENT_KEYS) {
    const value = ambient[key];
    if (value !== undefined) env[key] = value;
  }
  // The RESOLVED platform of this run (`stageEnvFromContext` projects the
  // context's platform, which the engine resolved at admission). It — never
  // a hard-coded family test — decides which credential family the stage
  // env binds: #1677 a GitLab run is its own family, and a GitHub token must
  // never reach it (nor satisfy its demand).
  if ((env.PLATFORM ?? "").trim().toLowerCase() === "gitlab") {
    // #1677: the GitLab channel is projected EXPLICITLY and platform-scoped
    // (it is not part of the general `AMBIENT_KEYS` passthrough): the token
    // and the instance web base come from the request ambient, and the
    // GitHub token binding below is NOT applied — a GitLab run never
    // receives a GitHub token, and the GitHub binding must not mask a
    // missing GitLab credential.
    const gitlabToken = ambient.GITLAB_TOKEN ?? "";
    const gitlabApiUrl = ambient.GITLAB_API_URL ?? "";
    if (gitlabToken !== "") env.GITLAB_TOKEN = gitlabToken;
    if (gitlabApiUrl !== "") env.GITLAB_API_URL = gitlabApiUrl;
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
  } else {
    // v2 binding: GH_TOKEN := GH_TOKEN || GITHUB_TOKEN (config.sh) — the
    // ambient binding wins. The token input lands under its contract name and
    // feeds GH_TOKEN only when the ambient has neither.
    if (env.GH_TOKEN === undefined || env.GH_TOKEN === "") {
      const ambientToken = ambient.GH_TOKEN || ambient.GITHUB_TOKEN || "";
      if (ambientToken !== "") {
        env.GH_TOKEN = ambientToken;
      } else {
        const token = config.githubToken;
        env.GH_TOKEN = typeof token === "object" && token !== null && "reveal" in token ? token.reveal() : "";
      }
    }
  }
  // v2: empty means "unset" everywhere down the stages.
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete env[key];
  }
  return env;
}

export interface StageEnv extends EnvLike {
  REPOSITORY_SKILLS?: string;
  REPOSITORY_SKILL_PATH?: string;
  REPOSITORY_SKILLS_REF?: string;
  REPOSITORY_SKILLS_PATHS?: string;
  REPOSITORY_SKILLS_CATALOG?: string;
  REPOSITORY_SKILLS_FINGERPRINT?: string;
  REPOSITORY_SKILL_ADDENDUM?: string;
  [key: string]: string | undefined;
}

/** v2 config.sh: required bindings beyond the contract's required inputs. */
export function validateStageEnv(env: StageEnv): string | null {
  if (!env.REPO) return "Missing required environment variables: REPO";
  if (!env.PR_NUMBER) return "Missing required environment variables: PR_NUMBER";
  if (!env.AI_BASE_URL) return "Missing required environment variables: AI_BASE_URL";
  if (!env.AI_MODEL) return "Missing required environment variables: AI_MODEL";
  // A GitHub token is required to READ the pull and PUBLISH the review on
  // GitHub, and (via its fallback) on Forgejo. A Tangled run does neither with
  // a GitHub token: its reads are public/unauthenticated through the Tangled
  // adapter, and its publication authenticates through AT-Proto, validated at
  // the publish seam (`atprotoConfigFromEnv`). #590: require the token for the
  // token-authenticated backends only — a DID-resolved Tangled run is not
  // gated on a credential it never uses. GitHub/Forgejo resolution is
  // unchanged (the guard was always satisfied by their token).
  const resolved = resolvePlatform(env.PLATFORM, env.FORGEJO_API_URL ?? "", env.GITHUB_SERVER_URL ?? "", env.TANGLED_REPO_DID ?? "");
  // #1677: a GitLab run has its OWN credential family — the `GITLAB_TOKEN`
  // the `PRIVATE-TOKEN` header carries and the instance web base (there is
  // no default endpoint, so `GITLAB_API_URL` is required too). A GitHub
  // token never satisfies this demand: the two families' credentials are
  // disjoint, and a missing GitLab credential must fail closed here
  // instead of being masked by one.
  if (resolved === "gitlab") {
    if (!env.GITLAB_TOKEN) return "Missing GitLab token in GITLAB_TOKEN";
    if (!env.GITLAB_API_URL) return "Missing GitLab API URL in GITLAB_API_URL";
  } else if (resolved !== "tangled" && !env.GH_TOKEN) {
    return "Missing GitHub token in GH_TOKEN or GITHUB_TOKEN";
  }
  if (env.REPOSITORY_SKILLS_PATHS !== undefined) {
    try {
      const paths: unknown = JSON.parse(env.REPOSITORY_SKILLS_PATHS);
      if (!Array.isArray(paths) || paths.length > 24 || paths.some(path => typeof path !== "string" || !isRepositorySkillPath(path))) {
        return "Invalid REPOSITORY_SKILLS_PATHS stage binding";
      }
    } catch {
      return "Invalid REPOSITORY_SKILLS_PATHS stage binding";
    }
  }
  if (env.REPOSITORY_SKILL_PATH && !isRepositorySkillPath(env.REPOSITORY_SKILL_PATH)) {
    return "Invalid REPOSITORY_SKILL_PATH stage binding";
  }
  return null;
}
