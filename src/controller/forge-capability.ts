/** The controller daemon's forge capability composition (#1348/#738): the
 * thin, typed binding between the daemon's `ControllerForgeCapability` /
 * follow-up adapter seams and the platform capability layer
 * (`src/platform/`, the GitHub App ingress clients) for ONE platform.
 *
 * COMPOSITION ONLY, like the daemon itself: no new policy, no second
 * reviewer, and above all NO forge CLI anywhere — every read and write
 * goes through the platform adapters, the GitHub App authenticator/client,
 * the Forgejo ingress client, or the publish APIs over the shared typed
 * transport (`requestJson`, origin-bound, credential-free errors).
 *
 * ONE PLATFORM PER INSTANCE (the daemon's invariant): the instance config's
 * `forges` entries must describe exactly one platform, and this module
 * composes the capability for that platform only. `github`, the Gitea
 * family (`forgejo`, and `gitea` under its own identity — #1682) and
 * `gitlab` (its own wire family, #1677) are the served stacks; a
 * Gitea-family composition is ONE adapter set, never a fork of it per
 * identity. A requested platform the composition cannot serve (no GitHub
 * App material, no Forgejo/Gitea token, no GitLab token) fails CLOSED at
 * startup — the daemon never runs with a forge capability that cannot act
 * on its own intake.
 *
 * Secret discipline: material enters through the environment, is bound to
 * the ONE validated origin inside the platform seams, and never appears in
 * a URL, an argv, a durable record, or an error message — every error text
 * is a fixed/bounded phrase or a value the platform seam already guarantees
 * credential-free. Clone credentials travel only as HTTP Basic
 * authorization inside the #732 mirror's git child environment.
 */

import type { FetchLike } from "../platform/http.js";
import { requestJson } from "../platform/http.js";
import { parsePlatformBaseUrl, GITHUB_API_BASE } from "../platform/urls.js";
import { parseGitLabProjectPath, parseRepoRef, repoScopedUrl } from "../platform/repo-ref.js";
import { GitHubAdapter } from "../platform/github.js";
import { ForgejoAdapter } from "../platform/forgejo.js";
import {
  GitLabAdapter,
  gitlabAuthenticatedIdentity,
  gitlabMemberPermission,
  gitlabMergeRequestNoteBody,
  gitlabPrStateWord,
} from "../platform/gitlab.js";
import { forgeProductLabel } from "../platform/forge-identity.js";
import { declaredFamilyForge } from "../platform/resolve.js";
import {
  GitHubPublishApi,
  ForgejoPublishApi,
  GitLabPublishApi,
  type PublishPlatformApi,
} from "../platform/publish-api.js";
import {
  classifyPublicationPayload,
  publishVerdictThroughSharedPath,
  type PublicationEnvelope,
} from "./publication-envelope.js";
import { probePublishedNativeReview, type ProbeExpectedEvent } from "../publish/native-write-probe.js";
import { GitHubAppAuthenticator, isValidInstallationId } from "../ingress/github-app-auth.js";
import { GitHubAppCapabilityClient } from "../ingress/github-app-client.js";
import { ForgejoIngressClient } from "../ingress/api-client.js";
import { buildCloneCredential, buildGitLabCloneCredential } from "../ingress/clone-credentials.js";
import { toFetchCredentials } from "../acquisition/git-env.js";
import { MirrorCache } from "../acquisition/mirror.js";
import { deriveIsFork, derivePrStateReading, type PrStateReading } from "../platform/pr.js";
import { FORGE_COMMENT_MAX_BYTES } from "../platform/comment-ceiling.js";
import { DEFAULT_MANAGED_MARKER } from "../context/pr-thread.js";
import { authorityReadingFromPayload, type AuthorityReading } from "../precheck/comment-authority.js";
import type { FollowUpForgeAdapter } from "../ingress/followup-host.js";
import type { ReviewJob } from "../jobs/types.js";
import type { ControllerForgeCapability } from "./daemon.js";

/** The managed sticky-comment marker (the same identity the production
 * publisher uses): the durable result is published as ONE sticky comment
 * per PR, updated in place — never one comment per head. */
export const CONTROLLER_STICKY_MARKER = DEFAULT_MANAGED_MARKER;

/** The publication id prefix the platform writes report (opaque
 * forge-write references in the durable record — never credentials). */
const GITHUB_PUBLICATION_PREFIX = "github-comment:";
const FORGEJO_PUBLICATION_PREFIX = "forgejo-comment:";
const GITLAB_PUBLICATION_PREFIX = "gitlab-comment:";

/** GitHub's API base and its web origin: the clone URL lives on the WEB
 * host, never on the API host (`api.github.com` serves no git protocol). */
function webOriginFromApiBase(apiBaseUrl: string): string {
  const { base } = parsePlatformBaseUrl(apiBaseUrl, "GitHub API base URL");
  // GHE: `<host>/api/v3` → `https://<host>`.
  if (base.endsWith("/api/v3")) return base.slice(0, -"/api/v3".length);
  // GitHub.com: `https://api.github.com` → `https://github.com`.
  if (base === GITHUB_API_BASE) return "https://github.com";
  if (new URL(base).hostname.startsWith("api.")) {
    return base.replace("//api.", "//");
  }
  return base;
}

/** The forge comment-body ceiling, re-exported from its single home
 * (`src/platform/comment-ceiling.ts`, #1569): the same bound the GitHub
 * App ingress client enforces before its write (`MAX_COMMENT_BYTES` in
 * `src/ingress/github-app-client.ts`), and the bound the review body is
 * guarded against in #1554. It is applied as a BYTE bound, counting UTF-8
 * bytes, the stricter measure: a body over the ceiling is not trimmed by
 * the forge, it is REFUSED, and a refused publication loses the whole
 * result. */
export { FORGE_COMMENT_MAX_BYTES };

/** Assemble `marker + fence + payload + fence` with the fence chosen
 * LONGER than any backtick run inside the payload, so hostile review
 * content can never close its own fence and forge markdown structure
 * around it (the fence-safe rendering rule). UNBOUNDED: use
 * `renderDurableResultBody` (which enforces the ceiling) or
 * `durableResultPayloadFitsCeiling` (which predicts it). */
function assembleDurableResultBody(marker: string, resultPayload: string): string {
  let longest = 0;
  let run = 0;
  for (const char of resultPayload) {
    if (char === "`") {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${marker}\n\n${fence}json\n${resultPayload}\n${fence}`;
}

/** A fenced, marker-carrying comment body for the durable result payload.
 *
 * #1558: the assembled body is bounded against `FORGE_COMMENT_MAX_BYTES`.
 * The payload's own ceiling (`PUBLICATION_PAYLOAD_MAX_CHARS`, and the
 * review bundle's `REVIEW_BUNDLE_MAX_BYTES`) is exactly the comment
 * ceiling, so the marker and the fences used to push the assembled body
 * PAST it — the forge refused the oversized comment and the whole
 * publication was lost (the same failure #1554 fixed for the review
 * body). The payload is a machine document and #1554's policy forbids
 * trimming one, so the guard here is fail-closed: a payload that does
 * not fit the room the marker and the fences leave renders NOTHING and
 * says by how much it overflowed. The durable publisher refuses such a
 * payload BEFORE it persists a record or reaches the forge, so the
 * refusal is a bounded local diagnostic, never a forge rejection. */
export function renderDurableResultBody(marker: string, resultPayload: string): string {
  const body = assembleDurableResultBody(marker, resultPayload);
  const bytes = Buffer.byteLength(body, "utf8");
  if (bytes > FORGE_COMMENT_MAX_BYTES) {
    throw new Error(
      `the durable result comment exceeds the forge comment ceiling by ${bytes - FORGE_COMMENT_MAX_BYTES} byte(s)`,
    );
  }
  return body;
}

/** #1558: whether a result payload survives the durable-result rendering
 * inside the comment ceiling. The test IS the render with the controller's
 * own sticky marker, byte-measured — the fence grows with the payload's
 * longest backtick run, so no static reserve can prove the fit; the
 * exact assembled body is the only honest measure. */
export function durableResultPayloadFitsCeiling(resultPayload: string): boolean {
  return Buffer
    .byteLength(assembleDurableResultBody(CONTROLLER_STICKY_MARKER, resultPayload), "utf8")
    <= FORGE_COMMENT_MAX_BYTES;
}

/** #1926: publication id prefixes for NATIVE-review writes (the durable
 * record says which surface the id names). */
const GITHUB_REVIEW_PUBLICATION_PREFIX = "github-review:";
const FORGEJO_REVIEW_PUBLICATION_PREFIX = "forgejo-review:";
const GITLAB_REVIEW_PUBLICATION_PREFIX = "gitlab-review:";

/** #1941: a verdict publication reached an outcome that can NEVER be
 * reconciled on this platform. Either the seam structurally cannot project
 * the review bodies this publication's handoff is matched on (GitLab), so no
 * later attempt can adopt or disprove the already-sent ambiguous native
 * write, or the authoritative verdict landed (or can only land) WITHOUT a
 * commit binding to the reviewed head — a write that exists cannot be
 * re-attempted or re-bound after the fact, and one the seam can never bind
 * cannot succeed on any later attempt. The durable publisher recognizes this
 * typed error and settles the record TERMINALLY (the existing refused-
 * settlement semantics) instead of retrying forever; the ambiguous write is
 * NEVER resubmitted blind. It is distinct from a transient deferral (an
 * unreadable listing, an unprovable identity), which a later attempt may
 * resolve and which keeps the retry contract. */
export class UnreconcilableVerdictPublication extends Error {
  /** Brand checked by the durable publisher's forge-write catch. */
  readonly unreconcilableVerdict = true;
}

/** #1926: publish a durable verdict-publication envelope through the SHARED
 * publisher (`publishReview` in `review_verdict` mode) — the same code the
 * Action runs — instead of the fenced sticky comment. Each platform
 * composition supplies the authenticated `PublishPlatformApi` and its own
 * PR identity read; disposition mapping, fork fail-closed, body ceilings,
 * and the native event are the shared publisher's, never re-derived here.
 *
 * `retry` (the publisher's later pass over a still-pending record) probes
 * for THIS publication's own already-landed review first: the ambiguous
 * write — accepted createReview, lost response — must not become two
 * native reviews. The probe adopts only a review whose parsed handoff
 * names this publication AND whose forge-reported author is the
 * authenticated publisher; a review it cannot prove its own is not its
 * own. An unreadable/incomplete listing or an unresolvable publisher
 * identity is UNKNOWN, not absence: the pass then THROWS instead of
 * submitting again, and the durable publisher's own bounded
 * attempt/terminal policy decides what happens next — a blind resubmit on
 * an unknown probe is how one ambiguous write becomes two native reviews.
 *
 * Every failure THROWS: the durable publisher records the attempt and
 * retries from the same payload (a superseded head throws too — the gate
 * settles it terminally on the next pass, and the envelope never re-binds
 * to a moved head).
 *
 * The receipt names the landed write exactly: a success whose response
 * carried no review id is confirmed through the same probe (never recorded
 * as an `<prefix>unknown` id the durable record cannot locate), and an
 * id still unconfirmable DEFERS — the next pass reconciles.
 *
 * Exact-head invariant: an AUTHORITATIVE verdict (APPROVE / REQUEST_CHANGES)
 * that reconciles to an UNBOUND landing is never a success. A landed-but-
 * unbound write is terminal (`UnreconcilableVerdictPublication` — settled
 * with disclosure, never resubmitted, because the write exists and cannot be
 * re-attempted, nor re-bound after the fact). Only an ADVISORY COMMENT
 * landing may be recorded unbound, through `nativeUnbound: true`, exactly
 * the disclosure the Action path applies to advisory landings. */
async function publishVerdictPayload(
  envelope: PublicationEnvelope,
  api: PublishPlatformApi,
  options: {
    readonly platform: "github" | "forgejo" | "gitlab";
    readonly repoFullName: string;
    readonly prNumber: number;
    readonly resultHeadSha: string;
    readonly retry: boolean;
    readonly reviewIdPrefix: string;
    readIdentity(): Promise<{ readonly baseSha: string; readonly fork: boolean } | null>;
  },
): Promise<{ readonly publicationId: string; readonly nativeUnbound?: true }> {
  // What this publication submits: the disposition's native event when the
  // envelope carries one. The verdict fallback decides AUTHORITY fail-closed
  // (a legacy envelope saying "approve" is treated as authoritative), but it
  // is NOT a probe expectation — publishReview's computed legacy disposition
  // may demote to COMMENT, so the probes below only cross-check the landed
  // state when the recorded disposition names the event.
  const dispositionEvent: ProbeExpectedEvent | undefined = envelope.finalDisposition?.nativeEvent;
  const expectedEvent: ProbeExpectedEvent
    = dispositionEvent
      ?? ((envelope.review as { verdict?: unknown }).verdict === "approve" ? "APPROVE"
        : (envelope.review as { verdict?: unknown }).verdict === "request_changes" ? "REQUEST_CHANGES"
        : "COMMENT");
  const authoritative = expectedEvent !== "COMMENT";
  if (authoritative && api.commitBindingSupported !== true) {
    // Structural capability gap, read BEFORE any side effect or listing: this
    // seam can never land the verdict bound to the reviewed commit, so no
    // later attempt can succeed either — settle terminally with disclosure
    // (the shared publisher's refuse-before-write rule is the same gate;
    // terminating here keeps the record out of the retry spin). An advisory
    // COMMENT carries no authority and keeps flowing to the shared path.
    throw new UnreconcilableVerdictPublication(
      `verdict publication refused: the ${api.platform} publish seam ${api.commitBindingSupported === false ? "declares it cannot bind" : "does not declare it can bind"} a native verdict to the reviewed commit`,
    );
  }
  if (options.retry) {
    const probe = await probePublishedNativeReview(api, envelope.reviewId, options.resultHeadSha, dispositionEvent);
    if (probe.kind === "landed") {
      // #1941 review: the adopted review's forge-reported commit binding
      // decides what this pass may record. An authoritative landing without
      // the binding is NOT a success this record can claim: the write
      // exists, cannot be re-attempted, and cannot be re-bound after the
      // fact — settle terminally with disclosure instead. An advisory
      // unbound landing is recorded with the disclosure.
      if (!probe.headBound && authoritative) {
        throw new UnreconcilableVerdictPublication(
          "verdict publication unreconcilable: the landed native verdict carries no commit binding to the reviewed head",
        );
      }
      return {
        publicationId: `${options.reviewIdPrefix}${probe.review.id}`,
        ...(probe.headBound ? {} : { nativeUnbound: true as const }),
      };
    }
    if (probe.kind === "unknown") {
      // #1941: a PERMANENT unknown (the seam structurally cannot project the
      // bodies this handoff matches on) can never reconcile, so the pass
      // throws the typed terminal error — the durable publisher settles the
      // record terminally instead of retrying forever. A TRANSIENT unknown
      // keeps the existing deferral contract (a later attempt may resolve
      // it); neither path resubmits the ambiguous write.
      if (probe.permanent === true) {
        throw new UnreconcilableVerdictPublication(
          `verdict publication unreconcilable: ${probe.reason}`,
        );
      }
      throw new Error(`verdict publication retry deferred: ${probe.reason}`);
    }
  }
  const identity = await options.readIdentity();
  if (identity === null) {
    throw new Error("verdict publication refused: the pull request identity is unreadable");
  }
  if (identity.fork && envelope.finalDisposition?.kind === "approve") {
    // Fail-closed cross-check, never an event rewrite: a CERTIFIED approval
    // asserts a same-repository head (the engine refuses to certify one
    // with unknown or fork scope). A publish-time fork read that disagrees
    // with the reviewed identity means the repository moved under the run
    // — refuse the write (retryable) and let the exact-head gate settle
    // the contradiction, rather than stamping an approval onto a fork.
    throw new Error("verdict publication refused: a certified approval contradicts the current fork identity");
  }
  const result = await publishVerdictThroughSharedPath(envelope, {
    prNumber: String(options.prNumber),
    baseSha: identity.baseSha,
    headSha: options.resultHeadSha,
    isForkPr: identity.fork,
    platform: options.platform,
    commentMarker: CONTROLLER_STICKY_MARKER,
  }, api);
  if (result.status === "superseded") {
    throw new Error("verdict publication superseded: the pull request head moved");
  }
  if (result.status !== "published") {
    if (result.native?.fellBack === true) {
      // The shared path's reconciliation found the verdict landed WITHOUT a
      // commit binding and refused to claim it (authoritative unbound is
      // never a submission success). The write exists: it cannot be
      // re-attempted and cannot be re-bound after the fact — settle
      // terminally with disclosure instead of spinning on a retry that can
      // only re-read the same unbound row.
      throw new UnreconcilableVerdictPublication(
        "verdict publication unreconcilable: the landed native verdict carries no commit binding to the reviewed head",
      );
    }
    throw new Error(`verdict publication failed: ${result.error ?? "unknown error"}`);
  }
  // Exact-head invariant: `fellBack` on a PUBLISHED result means an ADVISORY
  // landing without a verified commit binding (authoritative unbound lands
  // terminally above, and an authoritative submission is only attempted on a
  // seam that declares binding support). The durable record discloses it; a
  // bound verdict never carries the flag.
  const nativeUnbound = result.native?.fellBack === true;
  if (result.nativeReviewId === undefined) {
    const confirm = await probePublishedNativeReview(api, envelope.reviewId, options.resultHeadSha, dispositionEvent);
    if (confirm.kind !== "landed") {
      throw new Error(
        "verdict publication deferred: the forge reported no review id and the landed-write probe"
        + ` could not confirm it (${confirm.kind === "unknown" ? confirm.reason : "proven absent"})`,
      );
    }
    if (!confirm.headBound && authoritative) {
      // Same terminal rule as the retry probe: this receipt would name a
      // verdict the forge cannot attribute to the reviewed commit.
      throw new UnreconcilableVerdictPublication(
        "verdict publication unreconcilable: the landed native verdict carries no commit binding to the reviewed head",
      );
    }
    return {
      publicationId: `${options.reviewIdPrefix}${confirm.review.id}`,
      ...(confirm.headBound ? {} : { nativeUnbound: true as const }),
    };
  }
  return {
    publicationId: `${options.reviewIdPrefix}${result.nativeReviewId}`,
    ...(nativeUnbound ? { nativeUnbound: true as const } : {}),
  };
}

/** The PR identity projection the daemon's forced rereview reads (#1772):
 * the head sha, the numeric PR id, the base sha, and the fork
 * derivation — ONE derivation for both platform families.
 *
 * A field the forge did not report reads as its sentinel ("" / 0), and
 * the FORK derivation is the platform seam's own (`deriveIsFork`): an
 * unknown head repo fails closed AS a fork, exactly like every other
 * reader of a PR payload. `null` when the payload is not a usable PR
 * object at all. */
function prIdentityFromPayload(pr: unknown): {
  readonly headSha: string;
  readonly prId: number;
  readonly baseSha: string;
  readonly fork: boolean;
} | null {
  if (typeof pr !== "object" || pr === null) return null;
  const record = pr as Record<string, unknown>;
  const head = typeof record.head === "object" && record.head !== null
    ? (record.head as Record<string, unknown>)
    : null;
  const base = typeof record.base === "object" && record.base !== null
    ? (record.base as Record<string, unknown>)
    : null;
  const id = record.id;
  return {
    headSha: head !== null && typeof head.sha === "string" ? head.sha : "",
    prId: typeof id === "number" && Number.isSafeInteger(id) && id >= 0 ? id : 0,
    baseSha: base !== null && typeof base.sha === "string" ? base.sha : "",
    fork: deriveIsFork(pr),
  };
}

/** Validate a repository full name for raw path composition (fail closed). */
function repoRefOf(repoFullName: string): { readonly owner: string; readonly name: string } {
  const ref = parseRepoRef(repoFullName);
  if (ref === null) throw new Error(`invalid repository identity: ${repoFullName}`);
  return { owner: ref.owner, name: ref.name };
}

/** The composed forge surface for one platform. */
export interface ComposedForge {
  /** The CANONICAL forge platform this composition serves: `github`,
   * `forgejo` or `gitlab`. It is the value every canonical record carries
   * (the generation id, the job, the durable state), so it never carries
   * the `gitea` identity: a `gitea` composition (#1682) serves the same
   * Gitea-family adapters as `forgejo` — Forgejo is a Gitea fork, and the
   * REST `/api/v1`, webhook, and clone surfaces the adapters use are the
   * compatible ones — and reports the `forgejo` family here, exactly as
   * before #1682. GitLab is a wire family of its own (#740), so its
   * canonical platform and its identity coincide. */
  readonly platform: "github" | "forgejo" | "gitlab";
  /** The CONFIGURED identity (#1682): `gitea` for a Gitea instance, whose
   * composition serves the Forgejo-compatible adapters under its own
   * identity. Diagnostics, labels, and operator-facing descriptions read
   * this field. It is never a canonical platform, so a consumer of this
   * type cannot write it into a canonical record. */
  readonly identity: "github" | "forgejo" | "gitea" | "gitlab";
  readonly capability: ControllerForgeCapability;
  readonly followUp: FollowUpForgeAdapter;
  /** The reviewer's own authenticated identity probe (the follow-up
   * consumer's loop/mention guard). */
  botLogin(): Promise<string | null>;
  /** The bounded open-PR lister the missed-webhook reconciliation binds. */
  listOpenPullRequests(repo: string): Promise<{ readonly ok: true; readonly data: unknown[] } | { readonly ok: false; readonly error: string }>;
  /** The installation id the reconciliation poll authenticates as
   * (GitHub only; "" on Forgejo). */
  readonly pollInstallationId: string;
  /** Mint (or reuse) the per-job GitHub installation token as #735
   * worker `forge-publish` material (#1624). GitHub composition only:
   * the Forgejo token is static env-seeded material and needs no mint.
   *
   * The mint is SCOPED to the run's repository — never the installation's
   * full grant. The worker's engine performs the review's forge READS of
   * exactly that repository, so the token handed across the worker
   * boundary carries exactly that grant (`GitHubAppAuthenticator`'s own
   * guidance, `src/ingress/github-app-auth.ts`).
   *
   * The mint runs LATE — at the worker credential resolution the
   * executor performs, never at plan time — and its result is held only
   * in memory between mint and handoff. A rejection carries the
   * authenticator's bounded, credential-free reason; the caller fails
   * closed and never degrades to an unauthenticated or stale token. */
  readonly mintInstallationToken?: (
    installationId: string,
    repoFullName: string,
  ) => Promise<{
    readonly value: string;
    readonly expiresAtMs: number;
  }>;
  /** Bounded, secret-free identity of this composition (startup log). */
  describe(): string;
}

export interface ForgeCompositionInput {
  /** The configured identity platform. `gitea` composes the `forgejo`
   * adapters under the `gitea` identity (#1682): one Gitea-family stack,
   * never a Gitea fork of the adapter code. `gitlab` composes the GitLab
   * adapters under the `gitlab` identity (#1677). */
  readonly platform: "github" | "forgejo" | "gitea" | "gitlab";
  /** The forge integration endpoint from the instance config (validated:
   * absolute http(s), no embedded credentials). For GitLab this is the
   * instance WEB BASE — the REST adapters append `/api/v4` themselves. */
  readonly endpoint: string;
  /** The controller-owned workspace cache root (#732 mirrors). */
  readonly workspaceCacheRoot: string;
  /** GitHub App material (required when platform is `github`). */
  readonly githubAppId?: string;
  readonly githubAppPrivateKeyPem?: string;
  /** The installation id the reconciliation poll authenticates as
   * (required when platform is `github` and reconciliation is enabled). */
  readonly githubPollInstallationId?: string;
  /** The Forgejo/Gitea token (required when platform is `forgejo` or
   * `gitea`); resolved by the caller from the environment
   * (`forgejoTokenFromEnv`, whose `authorized_integration` rejection applies
   * to both #1682 — Gitea has no Forgejo "authorized integration"). */
  readonly forgejoToken?: string;
  /** The RAW GitLab token (required when platform is `gitlab`); resolved by
   * the caller from the environment (`gitlabTokenFromEnv`). It is the raw
   * access token: the GitLab adapters attach it themselves as the
   * `PRIVATE-TOKEN` header, so it is never wrapped in a `Bearer` scheme and
   * never travels in a URL. */
  readonly gitlabToken?: string;
  readonly fetchImpl?: FetchLike;
}

/** Compose the forge capability, follow-up adapter, and reconcile lister
 * for ONE platform. Fails closed on any missing material or an unusable
 * endpoint — before the daemon is constructed, never mid-flight. */
export function composeForgeCapability(input: ForgeCompositionInput): ComposedForge {
  if (input.platform === "github") {
    if (input.githubAppId === undefined || input.githubAppPrivateKeyPem === undefined) {
      throw new Error(
        "the instance config serves github but the GitHub App material is missing (PR_REVIEWER_GITHUB_APP_ID / PR_REVIEWER_GITHUB_APP_PRIVATE_KEY)",
      );
    }
    return composeGitHub(input);
  }
  // #1677: GitLab is a wire family of its own (`/api/v4`, `PRIVATE-TOKEN`,
  // nested project paths, MR notes) — it never composes on another family's
  // adapters, and a missing token is a STARTUP refusal naming the variable
  // the operator has to set.
  if (input.platform === "gitlab") {
    if (input.gitlabToken === undefined) {
      throw new Error(
        "the instance config serves gitlab but no GitLab token is configured (GITLAB_TOKEN)",
      );
    }
    return composeGitLab(input);
  }
  if (input.forgejoToken === undefined) {
    throw new Error(
      `the instance config serves ${input.platform} but no ${forgeProductLabel(input.platform)} token is configured (FORGEJO_TOKEN)`,
    );
  }
  // #1682: `gitea` and `forgejo` are ONE family — the same adapters, client,
  // publish API, and clone transport. The identity (`gitea` vs `forgejo`)
  // only reaches `describe()`; the canonical records this composition feeds
  // are `forgejo`-family either way.
  return composeForgejo(input);
}

// ── GitHub ───────────────────────────────────────────────────────────────

function composeGitHub(input: ForgeCompositionInput): ComposedForge {
  const apiBaseUrl = input.endpoint;
  const webOrigin = webOriginFromApiBase(apiBaseUrl);
  const authenticator = new GitHubAppAuthenticator({
    apiBaseUrl,
    appId: input.githubAppId!,
    privateKeyPem: input.githubAppPrivateKeyPem!,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
  });
  /** Mint (or reuse) the installation token for one job's installation.
   * A classified failure is a bounded, credential-free reason — safe to
   * propagate as an error message. */
  const tokenFor = async (installationId: string): Promise<string> => {
    const result = await authenticator.installationToken(installationId);
    if (!result.ok) throw new Error(`GitHub App authentication failed: ${result.reason}`);
    return result.data.token;
  };
  const bearer = (token: string): string => `Bearer ${token}`;

  /** The App client for one installation, built on the composition's ONE
   * authenticator (#1780 review): every read and write of this App — the
   * publication gate's head read, the forced rereview's identity read, the
   * publish write, the reconcile listing — shares its installation-token
   * cache, so one live scoped token serves the whole publication flow
   * instead of each client construction re-minting one. */
  const clientFor = (installationId: string): GitHubAppCapabilityClient =>
    new GitHubAppCapabilityClient({
      authenticator,
      installationId,
      ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    });

  /** The installation the follow-up lane and the reconcile lister
   * authenticate as. The daemon's follow-up adapter is a single-capability
   * surface; deployments serving one installation set the env id, and an
   * unprovable installation degrades the lane's writes (never
   * mis-authenticates). */
  const fixedInstallationId = input.githubPollInstallationId ?? "";
  const installationIdOf = (_repoFullName: string): string => fixedInstallationId;

  /** The authenticated PR read the publication gate's head check and the
   * forced rereview's identity read share (#1780): the App installation
   * client, exactly like the sibling `publish` write. A private
   * repository's pull request is invisible to an unauthenticated read —
   * the gate would read `null` forever, settle every durable result as
   * unreadable, and never publish — so BOTH reads carry the installation
   * credential and agree on ONE head. With no installation to authenticate
   * as (empty, or an id the authenticator would refuse), this refuses
   * rather than falling back to an unauthenticated read that could only
   * see public repositories; the callers fail closed on `null` (the gate
   * retries, a rereview declines), so the null contract is total and the
   * gate never classifies a constructor throw as a read outcome. */
  const readPullRequestAuthenticated = async (
    repoFullName: string,
    prNumber: number,
    installationId: string,
  ): Promise<unknown | null> => {
    if (!isValidInstallationId(installationId)) return null;
    const client = clientFor(installationId);
    const read = await client.getPullRequest(repoFullName, prNumber);
    return read.ok ? read.data : null;
  };

  const capability: ControllerForgeCapability = {
    async mirrorFor(job: ReviewJob): Promise<MirrorCache> {
      const ref = repoRefOf(job.repoFullName);
      const token = await tokenFor(job.installationId);
      const credential = buildCloneCredential(webOrigin, job.repoFullName, token, "x-access-token");
      if (credential === null) {
        throw new Error(`no clone endpoint could be resolved for ${ref.owner}/${ref.name}`);
      }
      const credentials = toFetchCredentials(credential);
      if (credentials === null) {
        throw new Error(`no clone credential could be built for ${ref.owner}/${ref.name}`);
      }
      return new MirrorCache({
        rootDir: input.workspaceCacheRoot,
        platform: "github",
        repoFullName: job.repoFullName,
        cloneUrl: credentials.cloneUrl,
        credentials,
      });
    },
    async currentHeadSha(job: ReviewJob): Promise<string | null> {
      // #1780: the minted job's installation, the same credential the
      // publish write and the identity read use, so the publication gate
      // passes on private repositories and every read sees one head.
      const identity = prIdentityFromPayload(
        await readPullRequestAuthenticated(job.repoFullName, job.prNumber, job.installationId),
      );
      return identity !== null && identity.headSha !== "" ? identity.headSha : null;
    },
    async readPrIdentity(target: {
      readonly repoFullName: string;
      readonly prNumber: number;
      readonly installationId: string;
    }): Promise<{
      readonly headSha: string;
      readonly prId: number;
      readonly baseSha: string;
      readonly fork: boolean;
    } | null> {
      return prIdentityFromPayload(
        await readPullRequestAuthenticated(target.repoFullName, target.prNumber, target.installationId),
      );
    },
    async publish(input_: {
      readonly job: ReviewJob;
      readonly resultPayload: string;
      readonly resultHeadSha: string;
      readonly retry: boolean;
    }): Promise<{
      readonly publicationId: string;
      readonly nativeUnbound?: true;
    }> {
      const classified = classifyPublicationPayload(input_.resultPayload);
      if (classified.kind === "invalid") {
        // Defense in depth: the publisher's replay branch refuses this
        // shape before the write is ever attempted.
        throw new Error("durable publication payload is a corrupt verdict-publication envelope");
      }
      if (classified.kind === "envelope") {
        const token = await tokenFor(input_.job.installationId);
        const api = new GitHubPublishApi({
          repo: input_.job.repoFullName,
          prNumber: String(input_.job.prNumber),
          token: bearer(token),
          baseUrl: apiBaseUrl,
          ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
        });
        return publishVerdictPayload(classified.envelope, api, {
          platform: "github",
          repoFullName: input_.job.repoFullName,
          prNumber: input_.job.prNumber,
          resultHeadSha: input_.resultHeadSha,
          retry: input_.retry,
          reviewIdPrefix: GITHUB_REVIEW_PUBLICATION_PREFIX,
          readIdentity: async () => prIdentityFromPayload(
            await readPullRequestAuthenticated(
              input_.job.repoFullName,
              input_.job.prNumber,
              input_.job.installationId,
            ),
          ),
        });
      }
      const client = clientFor(input_.job.installationId);
      const written = await client.upsertIssueComment(
        input_.job.repoFullName,
        input_.job.prNumber,
        CONTROLLER_STICKY_MARKER,
        renderDurableResultBody(CONTROLLER_STICKY_MARKER, input_.resultPayload),
      );
      if (!written.ok) throw new Error(`the GitHub publication failed: ${written.error}`);
      return { publicationId: `${GITHUB_PUBLICATION_PREFIX}${written.id ?? "unknown"}` };
    },
  };

  /** Authenticate every follow-up REST read as the fixed installation used
   * by this single-capability lane; never fall back to public-only reads. */
  const followUpAdapter = async (repo: string, prNumber: string): Promise<GitHubAdapter | null> => {
    if (!isValidInstallationId(fixedInstallationId)) return null;
    const minted = await authenticator.installationToken(fixedInstallationId, {
      repositories: [repo],
    });
    if (!minted.ok) throw new Error(`GitHub App authentication failed: ${minted.reason}`);
    const token = minted.data.token;
    return new GitHubAdapter({
      repo,
      prNumber,
      token: bearer(token),
      baseUrl: apiBaseUrl,
      ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    });
  };

  const followUp: FollowUpForgeAdapter = {
    async readPermission(repoFullName: string, login: string): Promise<AuthorityReading | null> {
      const ref = repoRefOf(repoFullName);
      if (!/^[A-Za-z0-9-]{1,64}$/.test(login)) return null;
      const adapter = await followUpAdapter(repoFullName, "0");
      if (adapter === null) return null;
      const result = await adapter.ghApi(
        `/repos/${ref.owner}/${ref.name}/collaborators/${encodeURIComponent(login)}/permission`,
      );
      if ("error" in result) return null;
      return authorityReadingFromPayload(result.data);
    },
    async readComment(repoFullName: string, commentId: string): Promise<string> {
      // Validate the identity BEFORE minting an installation token (the
      // call's result is not needed here; `repoScopedUrl` below re-checks).
      repoRefOf(repoFullName);
      if (!/^[1-9][0-9]{0,18}$/.test(commentId)) {
        throw new Error("invalid comment id");
      }
      const token = await tokenFor(installationIdOf(repoFullName));
      const url = repoScopedUrl(
        authenticator.apiBase,
        repoFullName,
        "/issues/comments",
        `/${commentId}`,
      );
      if (url === null) throw new Error("invalid comment read target");
      const { status, data } = await requestJson(url, {
        method: "GET",
        token: bearer(token),
        allowedOrigin: authenticator.origin,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
      if (status !== 200) throw new Error(`the comment read failed with status ${status}`);
      const body = (data as Record<string, unknown> | null)?.body;
      if (typeof body !== "string") throw new Error("the comment read returned no body");
      return body;
    },
    async fetchThreadComments(repoFullName: string, prNumber: number): Promise<readonly unknown[]> {
      const adapter = await followUpAdapter(repoFullName, String(prNumber));
      if (adapter === null) throw new Error("no valid GitHub App installation is configured");
      const listed = await adapter.listPrConversationComments();
      if (!listed.ok) throw new Error(`the thread read failed: ${listed.error}`);
      return listed.data;
    },
    async readPrState(repoFullName: string, prNumber: number): Promise<PrStateReading> {
      const adapter = await followUpAdapter(repoFullName, String(prNumber));
      if (adapter === null) return derivePrStateReading(null);
      return derivePrStateReading(await adapter.getPr());
    },
    async postComment(repoFullName: string, prNumber: number, body: string): Promise<boolean> {
      const token = await tokenFor(installationIdOf(repoFullName));
      const api = new GitHubPublishApi({
        repo: repoFullName,
        prNumber: String(prNumber),
        token: bearer(token),
        baseUrl: apiBaseUrl,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
      const posted = await api.postIssueComment(body);
      return posted.ok === true && posted.created === true;
    },
    async resolveHeadSha(repoFullName: string, prNumber: number): Promise<string | null> {
      const adapter = await followUpAdapter(repoFullName, String(prNumber));
      if (adapter === null) return null;
      const pr = await adapter.getPr();
      if (typeof pr !== "object" || pr === null) return null;
      const head = (pr as Record<string, unknown>).head;
      const sha = typeof head === "object" && head !== null
        ? (head as Record<string, unknown>).sha
        : undefined;
      return typeof sha === "string" && sha !== "" ? sha : null;
    },
    async resolvePrIdentity(repoFullName: string, prNumber: number): Promise<{ prId: number; baseSha: string } | null> {
      const adapter = await followUpAdapter(repoFullName, String(prNumber));
      if (adapter === null) return null;
      const pr = await adapter.getPr();
      if (typeof pr !== "object" || pr === null) return null;
      const record = pr as Record<string, unknown>;
      const id = typeof record.id === "number" && Number.isSafeInteger(record.id) ? record.id : 0;
      const base = typeof record.base === "object" && record.base !== null
        ? (record.base as Record<string, unknown>).sha
        : undefined;
      return {
        prId: id,
        baseSha: typeof base === "string" ? base : "",
      };
    },
  };

  const lister = isValidInstallationId(fixedInstallationId)
    ? clientFor(fixedInstallationId)
    : null;

  return {
    platform: "github",
    identity: "github",
    capability,
    followUp,
    botLogin: () => authenticator.appIdentity(),
    listOpenPullRequests: (repo) =>
      lister === null
        ? Promise.resolve({ ok: false as const, error: "no reconcile installation is configured" })
        : lister.listOpenPullRequests(repo),
    pollInstallationId: fixedInstallationId,
    mintInstallationToken: async (installationId: string, repoFullName: string) => {
      // Scope the mint to the run's repository: the worker boundary must
      // never see the installation's full grant. A malformed identity
      // refuses inside the authenticator before the URL is built.
      const result = await authenticator.installationToken(installationId, {
        repositories: [repoFullName],
      });
      if (!result.ok) {
        // The authenticator's reason is its own bounded, credential-free
        // classification — safe to propagate as an error message (same
        // discipline as `tokenFor`); the credential broker's refusal
        // reason stays fixed and never echoes it.
        throw new Error(`GitHub App authentication failed: ${result.reason}`);
      }
      return {
        value: result.data.token,
        // InstallationToken.expiresAt is epoch SECONDS (a conservative
        // fallback is proven when the response omits it); the #735
        // SecretMaterial contract is epoch ms.
        expiresAtMs: result.data.expiresAt * 1000,
      };
    },
    describe: () => `github app ${input.githubAppId} via ${authenticator.origin}`,
  };
}

// ── Forgejo / Gitea (one family, #1682) ─────────────────────────────────

function composeForgejo(input: ForgeCompositionInput): ComposedForge {
  const endpoint = input.endpoint;
  const token = input.forgejoToken!;
  // The CONFIGURED identity (#1682): the product the operator declared
  // (`forgejo` or `gitea`). The seam owns that mapping
  // (`declaredFamilyForge`), so the composition never branches on a product
  // name of its own.
  //
  // The identity reaches the ADAPTERS, not only the diagnostics: they
  // refuse what the declared product does not have (the Forgejo-only
  // `authorized_integration` mode) and name the product in their own
  // failures, so a direct caller cannot skip the guard the composition
  // applied.
  const identity = declaredFamilyForge(input.platform);
  const ingress = new ForgejoIngressClient({
    endpoint,
    token,
    forge: identity,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
  });

  const capability: ControllerForgeCapability = {
    async mirrorFor(job: ReviewJob): Promise<MirrorCache> {
      const ref = repoRefOf(job.repoFullName);
      const credential = buildCloneCredential(endpoint, job.repoFullName, token, "x-access-token");
      if (credential === null) {
        throw new Error(`no clone endpoint could be resolved for ${ref.owner}/${ref.name}`);
      }
      const credentials = toFetchCredentials(credential);
      if (credentials === null) {
        throw new Error(`no clone credential could be built for ${ref.owner}/${ref.name}`);
      }
      return new MirrorCache({
        rootDir: input.workspaceCacheRoot,
        // The DECLARED identity keys the mirror directory (#1682): one
        // controller can host a `forgejo` AND a `gitea` integration, and
        // both may carry the same `owner/repo` name — keying the wire
        // family would hand one product the other product's mirror.
        platform: identity,
        repoFullName: job.repoFullName,
        cloneUrl: credentials.cloneUrl,
        credentials,
      });
    },
    async currentHeadSha(job: ReviewJob): Promise<string | null> {
      const adapter = new ForgejoAdapter({
        repo: job.repoFullName,
        prNumber: String(job.prNumber),
        baseUrl: endpoint,
        token,
        forge: identity,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
      const pr = await adapter.getPr();
      if (typeof pr !== "object" || pr === null) return null;
      const head = (pr as Record<string, unknown>).head;
      const sha = typeof head === "object" && head !== null
        ? (head as Record<string, unknown>).sha
        : undefined;
      return typeof sha === "string" && sha !== "" ? sha : null;
    },
    async readPrIdentity(target: {
      readonly repoFullName: string;
      readonly prNumber: number;
      readonly installationId: string;
    }): Promise<{
      readonly headSha: string;
      readonly prId: number;
      readonly baseSha: string;
      readonly fork: boolean;
    } | null> {
      // The Gitea family authenticates with its STATIC token, so the
      // installation id is irrelevant here: the same adapter read the
      // sibling methods use, one derivation.
      const adapter = new ForgejoAdapter({
        repo: target.repoFullName,
        prNumber: String(target.prNumber),
        baseUrl: endpoint,
        token,
        forge: identity,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
      return prIdentityFromPayload(await adapter.getPr());
    },
    async publish(input_: {
      readonly job: ReviewJob;
      readonly resultPayload: string;
      readonly resultHeadSha: string;
      readonly retry: boolean;
    }): Promise<{
      readonly publicationId: string;
      readonly nativeUnbound?: true;
    }> {
      const api = new ForgejoPublishApi({
        repo: input_.job.repoFullName,
        prNumber: String(input_.job.prNumber),
        baseUrl: endpoint,
        token,
        forge: identity,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
      const classified = classifyPublicationPayload(input_.resultPayload);
      if (classified.kind === "invalid") {
        throw new Error("durable publication payload is a corrupt verdict-publication envelope");
      }
      if (classified.kind === "envelope") {
        return publishVerdictPayload(classified.envelope, api, {
          platform: "forgejo",
          repoFullName: input_.job.repoFullName,
          prNumber: input_.job.prNumber,
          resultHeadSha: input_.resultHeadSha,
          retry: input_.retry,
          reviewIdPrefix: FORGEJO_REVIEW_PUBLICATION_PREFIX,
          readIdentity: async () => {
            const adapter = new ForgejoAdapter({
              repo: input_.job.repoFullName,
              prNumber: String(input_.job.prNumber),
              baseUrl: endpoint,
              token,
              forge: identity,
              ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
            });
            return prIdentityFromPayload(await adapter.getPr());
          },
        });
      }
      const written = await api.upsertStickyComment(
        CONTROLLER_STICKY_MARKER,
        renderDurableResultBody(CONTROLLER_STICKY_MARKER, input_.resultPayload),
      );
      if (!written.ok) throw new Error(`the ${identity} publication failed: ${written.error ?? "unknown error"}`);
      return { publicationId: `${FORGEJO_PUBLICATION_PREFIX}${written.commentId ?? "unknown"}` };
    },
  };

  const followUp: FollowUpForgeAdapter = {
    async readPermission(repoFullName: string, login: string): Promise<AuthorityReading | null> {
      const ref = repoRefOf(repoFullName);
      if (!/^[A-Za-z0-9-]{1,64}$/.test(login)) return null;
      const listed = await ingress.getJson(
        `/repos/${ref.owner}/${ref.name}/collaborators/${encodeURIComponent(login)}/permission`,
      );
      if (!listed.ok) return null;
      return authorityReadingFromPayload(listed.data);
    },
    async readComment(repoFullName: string, commentId: string): Promise<string> {
      const ref = repoRefOf(repoFullName);
      if (!/^[1-9][0-9]{0,18}$/.test(commentId)) {
        throw new Error("invalid comment id");
      }
      const listed = await ingress.getJson(
        `/repos/${ref.owner}/${ref.name}/issues/comments/${commentId}`,
      );
      if (!listed.ok) throw new Error("the comment read failed");
      const body = (listed.data as Record<string, unknown> | null)?.body;
      if (typeof body !== "string") throw new Error("the comment read returned no body");
      return body;
    },
    async fetchThreadComments(repoFullName: string, prNumber: number): Promise<readonly unknown[]> {
      const adapter = new ForgejoAdapter({
        repo: repoFullName,
        prNumber: String(prNumber),
        baseUrl: endpoint,
        token,
        forge: identity,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
      const listed = await adapter.listPrConversationComments();
      if (!listed.ok) throw new Error(`the thread read failed: ${listed.error}`);
      return listed.data;
    },
    async readPrState(repoFullName: string, prNumber: number): Promise<PrStateReading> {
      const adapter = new ForgejoAdapter({
        repo: repoFullName,
        prNumber: String(prNumber),
        baseUrl: endpoint,
        token,
        forge: identity,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
      return derivePrStateReading(await adapter.getPr());
    },
    async postComment(repoFullName: string, prNumber: number, body: string): Promise<boolean> {
      const api = new ForgejoPublishApi({
        repo: repoFullName,
        prNumber: String(prNumber),
        baseUrl: endpoint,
        token,
        forge: identity,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
      const posted = await api.postIssueComment(body);
      return posted.ok === true && posted.created === true;
    },
    async resolveHeadSha(repoFullName: string, prNumber: number): Promise<string | null> {
      const adapter = new ForgejoAdapter({
        repo: repoFullName,
        prNumber: String(prNumber),
        baseUrl: endpoint,
        token,
        forge: identity,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
      const pr = await adapter.getPr();
      if (typeof pr !== "object" || pr === null) return null;
      const head = (pr as Record<string, unknown>).head;
      const sha = typeof head === "object" && head !== null
        ? (head as Record<string, unknown>).sha
        : undefined;
      return typeof sha === "string" && sha !== "" ? sha : null;
    },
    async resolvePrIdentity(repoFullName: string, prNumber: number): Promise<{ prId: number; baseSha: string } | null> {
      const adapter = new ForgejoAdapter({
        repo: repoFullName,
        prNumber: String(prNumber),
        baseUrl: endpoint,
        token,
        forge: identity,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      });
      const pr = await adapter.getPr();
      if (typeof pr !== "object" || pr === null) return null;
      const record = pr as Record<string, unknown>;
      const id = typeof record.id === "number" && Number.isSafeInteger(record.id) ? record.id : 0;
      const base = typeof record.base === "object" && record.base !== null
        ? (record.base as Record<string, unknown>).sha
        : undefined;
      return {
        prId: id,
        baseSha: typeof base === "string" ? base : "",
      };
    },
  };

  return {
    // The CANONICAL platform stays the `forgejo` family: every canonical
    // record this composition feeds carries it, and the `gitea` identity
    // (#1682) never enters one. The identity rides in its own field.
    platform: "forgejo",
    // The identity is whatever was configured (`forgejo` or `gitea`, #1682).
    identity,
    capability,
    followUp,
    botLogin: async () => {
      const who = await ingress.getJson("/user");
      if (!who.ok) return null;
      const login = (who.data as Record<string, unknown> | null)?.login;
      return typeof login === "string" && login !== "" ? login : null;
    },
    listOpenPullRequests: (repo) => ingress.listOpenPullRequests(repo),
    pollInstallationId: "",
    describe: () => `${identity} via ${ingress.endpoints.origin}`,
  };
}

// ── GitLab (its own wire family, #740/#1677) ──────────────────────────────

/** A plain object (never an array) — the shape the payload reads below
 * require before a field is read. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function composeGitLab(input: ForgeCompositionInput): ComposedForge {
  const endpoint = input.endpoint;
  // The RAW access token: the platform seam's own adapters attach it as
  // the `PRIVATE-TOKEN` header, so it is never wrapped in a `Bearer`
  // scheme, never in a URL, and never in a diagnostic.
  const token = input.gitlabToken!;
  // The instance WEB BASE: the platform seam's adapters append `/api/v4`
  // themselves, so a configured base that already carries the API path
  // would address an endpoint that does not exist. Refused at startup (a
  // misconfiguration is caught on the configuration, not on the first
  // read).
  const { base, origin } = parsePlatformBaseUrl(endpoint, "GitLab endpoint");
  if (base.endsWith("/api/v4")) {
    throw new Error(
      "the instance config serves gitlab but its endpoint already carries the GitLab API path (/api/v4): the platform adapters append it themselves",
    );
  }
  /** The seam options every GitLab read of this composition shares: the
   * web base, the raw token, and the injected transport. */
  const seam = {
    baseUrl: endpoint,
    token,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
  };

  const adapterFor = (repo: string, prNumber: string): GitLabAdapter =>
    new GitLabAdapter({
      repo,
      prNumber,
      baseUrl: endpoint,
      token,
      ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    });

  const publishApiFor = (repo: string, prNumber: string): GitLabPublishApi =>
    new GitLabPublishApi({
      repo,
      prNumber,
      token,
      baseUrl: endpoint,
      ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    });

  /** The project's merge request, read through the platform adapter (the
   * GitHub-PR shape the shared derivation consumes). A failed or unusable
   * read is `null` — the same contract the GitHub composition's
   * authenticated read has — never a fabricated pull request. */
  const readPr = async (repo: string, prNumber: number): Promise<unknown | null> => {
    try {
      return await adapterFor(repo, String(prNumber)).getPr();
    } catch {
      return null;
    }
  };

  const capability: ControllerForgeCapability = {
    async mirrorFor(job: ReviewJob): Promise<MirrorCache> {
      // A GitLab repository identity is a NESTED project path
      // (`group/subgroup/project`), so the two-segment repository grammar
      // cannot address it.
      const path = parseGitLabProjectPath(job.repoFullName);
      if (path === null) {
        throw new Error("the GitLab project path is not a usable nested project identity");
      }
      const credential = buildGitLabCloneCredential(endpoint, path, token);
      if (credential === null) {
        throw new Error(`no clone endpoint could be resolved for the GitLab project ${path}`);
      }
      const credentials = toFetchCredentials(credential);
      if (credentials === null) {
        throw new Error(`no clone credential could be built for the GitLab project ${path}`);
      }
      return new MirrorCache({
        rootDir: input.workspaceCacheRoot,
        platform: "gitlab",
        repoFullName: job.repoFullName,
        cloneUrl: credentials.cloneUrl,
        credentials,
      });
    },
    async currentHeadSha(job: ReviewJob): Promise<string | null> {
      const identity = prIdentityFromPayload(await readPr(job.repoFullName, job.prNumber));
      return identity !== null && identity.headSha !== "" ? identity.headSha : null;
    },
    async readPrIdentity(target: {
      readonly repoFullName: string;
      readonly prNumber: number;
      readonly installationId: string;
    }): Promise<{
      readonly headSha: string;
      readonly prId: number;
      readonly baseSha: string;
      readonly fork: boolean;
    } | null> {
      // The GitLab family authenticates with its STATIC token, so the
      // installation id is irrelevant here: the same adapter read the
      // sibling methods use, one derivation.
      return prIdentityFromPayload(await readPr(target.repoFullName, target.prNumber));
    },
    async publish(input_: {
      readonly job: ReviewJob;
      readonly resultPayload: string;
      readonly resultHeadSha: string;
      readonly retry: boolean;
    }): Promise<{
      readonly publicationId: string;
      readonly nativeUnbound?: true;
    }> {
      const api = publishApiFor(input_.job.repoFullName, String(input_.job.prNumber));
      const classified = classifyPublicationPayload(input_.resultPayload);
      if (classified.kind === "invalid") {
        throw new Error("durable publication payload is a corrupt verdict-publication envelope");
      }
      if (classified.kind === "envelope") {
        return publishVerdictPayload(classified.envelope, api, {
          platform: "gitlab",
          repoFullName: input_.job.repoFullName,
          prNumber: input_.job.prNumber,
          resultHeadSha: input_.resultHeadSha,
          retry: input_.retry,
          reviewIdPrefix: GITLAB_REVIEW_PUBLICATION_PREFIX,
          readIdentity: () => readPr(input_.job.repoFullName, input_.job.prNumber)
            .then((pr) => prIdentityFromPayload(pr)),
        });
      }
      const written = await api.upsertStickyComment(
        CONTROLLER_STICKY_MARKER,
        renderDurableResultBody(CONTROLLER_STICKY_MARKER, input_.resultPayload),
      );
      if (!written.ok) throw new Error(`the gitlab publication failed: ${written.error ?? "unknown error"}`);
      return { publicationId: `${GITLAB_PUBLICATION_PREFIX}${written.commentId ?? "unknown"}` };
    },
  };

  const followUp: FollowUpForgeAdapter = {
    async readPermission(repoFullName: string, login: string): Promise<AuthorityReading | null> {
      const path = parseGitLabProjectPath(repoFullName);
      if (path === null) return null;
      const membership = await gitlabMemberPermission({ ...seam, repo: path, login });
      if (!membership.ok) {
        // An account that resolves to nothing, and a membership payload
        // that carries no usable access level, prove NOTHING (null); a
        // membership the caller may not SEE is a failed read — never the
        // forge's "not a member" answer.
        if (membership.reason === "unknown-account" || membership.reason === "unusable-payload") {
          return null;
        }
        throw new Error(
          membership.status > 0
            ? `the GitLab permission read failed with status ${membership.status}`
            : "the GitLab permission read failed",
        );
      }
      // The SUBJECT is the membership payload's own account, never the
      // lookup's input: the shared authority classifier fails closed when
      // the subject is not the actor.
      return authorityReadingFromPayload({
        permission: membership.permission,
        role_name: "",
        user: { login: membership.subjectLogin },
      });
    },
    async readComment(repoFullName: string, commentId: string): Promise<string> {
      const path = parseGitLabProjectPath(repoFullName);
      if (path === null) throw new Error("invalid GitLab project path");
      if (!/^[1-9][0-9]{0,18}$/.test(commentId)) {
        throw new Error("invalid comment id");
      }
      const body = await gitlabMergeRequestNoteBody({ ...seam, repo: path, commentId });
      if (body === null) throw new Error("the GitLab comment read found no such note");
      if (body === "") throw new Error("the GitLab comment read returned no body");
      return body;
    },
    async fetchThreadComments(repoFullName: string, prNumber: number): Promise<readonly unknown[]> {
      const listed = await adapterFor(repoFullName, String(prNumber)).listPrConversationComments();
      if (!listed.ok) throw new Error(`the thread read failed: ${listed.error}`);
      return listed.data;
    },
    async readPrState(repoFullName: string, prNumber: number): Promise<PrStateReading> {
      const pr = await readPr(repoFullName, prNumber);
      if (!isRecord(pr)) return derivePrStateReading(pr);
      return derivePrStateReading({ ...pr, state: gitlabPrStateWord(pr.state) });
    },
    async postComment(repoFullName: string, prNumber: number, body: string): Promise<boolean> {
      const posted = await publishApiFor(repoFullName, String(prNumber)).postIssueComment(body);
      return posted.ok === true && posted.created === true;
    },
    async resolveHeadSha(repoFullName: string, prNumber: number): Promise<string | null> {
      const pr = await readPr(repoFullName, prNumber);
      if (!isRecord(pr)) return null;
      const head = pr.head;
      const sha = isRecord(head) ? head.sha : undefined;
      return typeof sha === "string" && sha !== "" ? sha : null;
    },
    async resolvePrIdentity(repoFullName: string, prNumber: number): Promise<{ prId: number; baseSha: string } | null> {
      const pr = await readPr(repoFullName, prNumber);
      if (!isRecord(pr)) return null;
      const id = typeof pr.id === "number" && Number.isSafeInteger(pr.id) ? pr.id : 0;
      const base = isRecord(pr.base) ? pr.base.sha : undefined;
      return {
        prId: id,
        baseSha: typeof base === "string" ? base : "",
      };
    },
  };

  return {
    // GitLab is a wire family of its own: the canonical platform and the
    // configured identity coincide.
    platform: "gitlab",
    identity: "gitlab",
    capability,
    followUp,
    botLogin: async () => await gitlabAuthenticatedIdentity(seam),
    listOpenPullRequests: async (repo: string) => {
      const path = parseGitLabProjectPath(repo);
      if (path === null) {
        return { ok: false as const, error: "invalid GitLab project path" };
      }
      const listed = await adapterFor(path, "0").listOpenMergeRequests();
      return listed.ok
        ? { ok: true as const, data: listed.data }
        : { ok: false as const, error: listed.error };
    },
    pollInstallationId: "",
    describe: () => `gitlab via ${origin}`,
  };
}
