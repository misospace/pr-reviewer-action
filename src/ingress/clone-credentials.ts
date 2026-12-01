import { resolveGitLabEndpoints, resolveRepositoryEndpoints } from "./endpoints.js";
import { parseGitLabProjectPath } from "../platform/repo-ref.js";

export interface CloneCredential {
  readonly cloneUrl: string;
  readonly headerName: "Authorization";
  readonly headerValue: string;
}

/** Build a clone credential for the git HTTP protocol. The token travels
 * ONLY as an HTTP Basic `Authorization` header; it is never embedded in the
 * clone URL. Never throws: returns null on invalid endpoint/repo, or on an
 * empty or CR/LF-bearing token (which would break the header or inject
 * lines into it). */
export function buildCloneCredential(
  endpoint: string,
  repo: string,
  token: string,
  username = "x-access-token"
): CloneCredential | null {
  try {
    const eps = resolveRepositoryEndpoints(endpoint, repo);
    if (eps === null) return null;
    if (token === "" || token.includes("\r") || token.includes("\n")) return null;
    return {
      cloneUrl: eps.cloneUrl,
      headerName: "Authorization",
      headerValue: `Basic ${Buffer.from(`${username}:${token}`).toString("base64")}`,
    };
  } catch {
    return null;
  }
}

/** Build a clone credential for a GITLAB project (#740/#1677).
 *
 * A GitLab repository identity is a NESTED project path
 * (`group/subgroup/project`), so the two-segment repository grammar cannot
 * address it: the path is validated by the platform seam's own validator and
 * the clone URL is the project's git URL on the instance's WEB host (the
 * endpoint is that web base — the REST adapters append `/api/v4`
 * themselves).
 *
 * The credential is GitLab's own git-over-HTTP credential — the access token
 * as the password of the fixed `oauth2` user — again ONLY as an HTTP Basic
 * `Authorization` header, never in the clone URL.
 *
 * Never throws: null on an invalid endpoint or project path, or on an empty
 * or CR/LF-bearing token (which would break the header or inject lines into
 * it). */
export function buildGitLabCloneCredential(
  endpoint: string,
  projectPath: string,
  token: string
): CloneCredential | null {
  try {
    const eps = resolveGitLabEndpoints(endpoint);
    const path = parseGitLabProjectPath(projectPath);
    if (path === null) return null;
    if (token === "" || token.includes("\r") || token.includes("\n")) return null;
    return {
      cloneUrl: `${eps.webBase}/${path}.git`,
      headerName: "Authorization",
      headerValue: `Basic ${Buffer.from(`oauth2:${token}`).toString("base64")}`,
    };
  } catch {
    return null;
  }
}
