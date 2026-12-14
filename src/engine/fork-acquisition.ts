/** Fork head acquisition (signoff runtime).
 *
 * A privileged fork run must never check out or execute fork code, and
 * the trusted base checkout is never the fork's reviewed head. This seam
 * acquires the reviewed head into an engine-owned BARE object store —
 * fetch only: canonical PR-head refspecs addressed by the forge, no
 * checkout, no execution, credentials riding solely in the child env.
 * The snapshot gate then reads that store object-by-object like any
 * other snapshot source.
 *
 * The store is the #732 acquisition mirror (`MirrorCache`): corruption-
 * safe, argv-only, and refspec-addressed by the forge's canonical PR-head
 * namespace (`refs/pull/*`, `refs/merge-requests/*` — never a
 * contributor-controlled branch name, so a forced push cannot move an
 * already-pinned review and fork branch coordinates never become trust
 * inputs).
 */

import { isForgeId } from "../platform/resolve.js";
import { forgejoTokenFromEnv } from "../platform/forgejo-auth.js";
import { buildCloneCredential, buildGitLabCloneCredential } from "../ingress/clone-credentials.js";
import { AcquisitionError, MirrorCache, toFetchCredentials } from "../acquisition/index.js";

export interface ForkHeadStoreRequest {
  /** The run's RESOLVED platform declaration (admission's fold). */
  readonly platform: string;
  /** Repository identity: `owner/name`, or the GitLab project path. */
  readonly repo: string;
  /** Credential-family token for the fetch (never logged, never in a
   * refusal reason). Empty fails closed. */
  readonly token: string;
  /** Controller-owned cache root for the bare store. */
  readonly rootDir: string;
  /** The platform endpoints the clone URL resolves from — each already
   * validated by its own seam; empty entries simply do not resolve. */
  readonly endpoints: {
    readonly githubServerUrl: string;
    readonly forgejoApiUrl: string;
    readonly gitlabApiUrl: string;
  };
  readonly fetchTimeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type ForkHeadStoreAcquisition =
  | { readonly path: string }
  | { readonly refusal: string };

/** Resolve the git clone endpoint for one resolved platform: the web base
 * the git protocol answers on. GitHub's is the runner's server URL; the
 * Gitea family's is admission's effective forge URL (the adapters append
 * their own `/api/v1`, so this is the web base); GitLab's is its instance
 * base. Null when the platform carries no endpoint the fetch can prove. */
function cloneEndpointFor(platform: string, context: { githubServerUrl: string; forgejoApiUrl: string; gitlabApiUrl: string }): string | null {
  if (platform === "github") return context.githubServerUrl !== "" ? context.githubServerUrl : null;
  if (platform === "gitlab") return context.gitlabApiUrl !== "" ? context.gitlabApiUrl : (context.forgejoApiUrl !== "" ? context.forgejoApiUrl : null);
  if (platform === "forgejo" || platform === "gitea") return context.forgejoApiUrl !== "" ? context.forgejoApiUrl : null;
  return null;
}

/** Acquire the reviewed head into a bare object store. Never throws: every
 * failure is a refusal reason (bounded, credential-free) the caller folds
 * into the authority-withheld path. The store is left in place on success
 * (cache semantics; the operator owns its lifecycle). */
export async function acquireForkHeadStore(request: ForkHeadStoreRequest): Promise<ForkHeadStoreAcquisition> {
  if (!isForgeId(request.platform)) {
    return { refusal: `fork head acquisition has no git fetch seam for platform '${request.platform}'` };
  }
  if (request.repo === "" || request.token === "") {
    return { refusal: "fork head acquisition lacks a repository identity or a credential" };
  }
  // The endpoint is the caller's resolved context, already validated by the
  // platform seam; buildCloneCredential re-validates and refuses embedded
  // credentials or a CR/LF-bearing token.
  const endpoint = cloneEndpointFor(request.platform, request.endpoints);
  if (endpoint === null) {
    return { refusal: `no clone endpoint resolves for platform '${request.platform}'` };
  }
  const credential = request.platform === "gitlab"
    ? buildGitLabCloneCredential(endpoint, request.repo, request.token)
    : buildCloneCredential(endpoint, request.repo, request.token);
  const fetchCredentials = credential !== null ? toFetchCredentials(credential) : null;
  if (credential === null || fetchCredentials === null) {
    return { refusal: "no usable clone credential for the fork head fetch" };
  }
  let mirror: MirrorCache;
  try {
    mirror = new MirrorCache({
      rootDir: request.rootDir,
      platform: request.platform,
      repoFullName: request.repo,
      cloneUrl: credential.cloneUrl,
      credentials: fetchCredentials,
      ...(request.fetchTimeoutMs !== undefined ? { fetchTimeoutMs: request.fetchTimeoutMs } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    });
  } catch (error) {
    return { refusal: `fork head acquisition refused (${error instanceof AcquisitionError ? error.code : "invalid_config"})` };
  }
  try {
    await mirror.ensureMirror();
  } catch (error) {
    return {
      refusal: `fork head acquisition failed (${error instanceof AcquisitionError ? error.code : "fetch_failed"})`,
    };
  }
  return { path: mirror.path };
}
