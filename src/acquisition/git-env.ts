/** Git child-environment policy for acquisition (#732).
 *
 * Two rules, both normative:
 *
 * - Child environments are allowlists (`buildChildEnv`), never ambient
 *   passthrough. The git base env additionally FORCES the global/system git
 *   config to `/dev/null` and disables terminal prompting, so a tenant's
 *   `~/.gitconfig` (including `safe.directory`, credential helpers, or hook
 *   path overrides) can never reach a controller git invocation —
 *   `safe.directory` cannot become a cross-tenant escape because no
 *   tenant-controlled global/system config is ever read (git also ignores
 *   `safe.directory` from repo-local config by design).
 * - Git credentials never appear in process argv (world-readable via ps)
 *   and are never persisted into repo config or remotes. The fetch
 *   credential travels ONLY through this invocation's environment as
 *   `GIT_CONFIG_KEY_n=http.<host-url>.extraheader` /
 *   `GIT_CONFIG_VALUE_n=Authorization: Basic ...`, which git applies as
 *   transient config for that single command — nothing is written to disk.
 *
 * `PATH` is the one allowlisted key with a fallback (#2030): it is not a
 * secret, and a child env without it resolves binaries only on glibc's default
 * search path, which breaks git on images that install it elsewhere.
 */

import { buildChildEnv, extendAllowlist } from "../runtime/env.js";
import type { CloneCredential } from "../ingress/clone-credentials.js";
import type { FetchCredentials } from "./types.js";

/** Keys inherited from the ambient environment, when set, for the git child. */
export const GIT_ENV_ALLOWLIST = ["PATH", "HOME"] as const;

const GIT_FORCED_ENV: NodeJS.ProcessEnv = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  // Defense in depth: git also reads $XDG_CONFIG_HOME/git/config; pin it to
  // a path that cannot exist so the global scope is closed even if a future
  // git build reads it before the GIT_CONFIG_GLOBAL override.
  XDG_CONFIG_HOME: "/dev/null/nonexistent-xdg-config",
  GIT_TERMINAL_PROMPT: "0",
};

/**
 * Non-secret search path used only when neither the source environment nor the
 * controller process carries `PATH` (#2030). glibc's own fallback when a child
 * env has no `PATH` is `/bin:/usr/bin`, which misses images that install git
 * under `/usr/local/bin`.
 */
const DEFAULT_GIT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** Minimal allowlisted git environment with global/system config neutralized.
 *
 * `fallback` (#2030) supplies `PATH` when the source environment omits it — the
 * review stage env never carries `PATH`, so engine and tool git children would
 * otherwise resolve only on glibc's default search path. Only `PATH` is taken
 * from it; every other key stays strict-allowlist. The forced git config still
 * wins over both. */
export function gitEnv(
  ambient: NodeJS.ProcessEnv = process.env,
  fallback: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const base = buildChildEnv(GIT_ENV_ALLOWLIST, ambient);
  // Empty means unset here too, matching the stage-env convention: a PATH-less
  // child is the failure being fixed, whichever way the source lost it.
  if (!base.PATH) base.PATH = fallback.PATH || DEFAULT_GIT_PATH;
  return { ...base, ...GIT_FORCED_ENV };
}

/** Validate a clone URL for git use: http(s), a hostname, and no embedded
 * credentials (userinfo would leak the credential into the persisted
 * fetch URL/reflog and defeat the env-only rule). Returns the URL string
 * without userinfo, or null when refused. */
export function safeCloneUrl(rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.hostname === "") return null;
  return url.toString();
}

/** Convert the #730 clone credential into the acquisition-layer credential,
 * carrying the clone URL it authorizes. Null when the credential is for a
 * URL this layer refuses (non-http(s), userinfo-bearing). */
export function toFetchCredentials(credential: CloneCredential): FetchCredentials | null {
  const url = safeCloneUrl(credential.cloneUrl);
  if (url === null) return null;
  return { cloneUrl: url, authorization: credential.headerValue };
}

/** The per-invocation env entries carrying the fetch credential for one
 * command against one host. `GIT_CONFIG_KEY_0` is keyed on the
 * scheme-qualified host URL (`http.<scheme>://<host>/.extraheader`) so the
 * header applies to that host only; the value is the Basic authorization
 * pair. The credential's own cloneUrl must match the invocation's URL — a
 * mismatch would send one host's token to another host, so it is refused.
 * Returns {} when `credentials` is absent or any URL was refused. */
export function gitCredentialEnv(
  credentials: FetchCredentials | undefined,
  cloneUrl: string,
): NodeJS.ProcessEnv {
  if (credentials === undefined) return {};
  const boundUrl = safeCloneUrl(credentials.cloneUrl);
  const url = safeCloneUrl(cloneUrl);
  if (boundUrl === null || url === null || boundUrl !== url) return {};
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {};
  }
  const key = `http.${parsed.protocol}//${parsed.hostname}${parsed.port === "" ? "" : `:${parsed.port}`}/.extraheader`;
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: key,
    GIT_CONFIG_VALUE_0: credentials.authorization,
  };
}

/** The exact known-secret set for one fetch credential's diagnostics: the
 * full `Authorization` header value the child env carries, PLUS the bare
 * credential payload derived from it when the header is a `Basic <payload>`
 * pair (#1786 review). `maskKnownSecrets` masks only the literal it is given
 * (plus its URL/base64 variants) and never a representation EMBEDDED in it,
 * and `redactText`'s heuristic needs the `Basic ` scheme still present; a
 * hostile or echoing child that prints just the payload would therefore put
 * credential material into a durable failure reason. The derived payload
 * rides the same variant expansion, so its encoded forms are covered too.
 * Documented residual (same class as base64-of-base64): the mask matches
 * whole literals only, so a TRANSFORMED echo (padding stripped, re-encoded)
 * is not derived and evades — closing it would need decoding arbitrary
 * child output, which no masking pass does. Returns [] when there is no
 * credential. */
export function credentialDiagnosticSecrets(
  credentials: FetchCredentials | undefined,
): string[] {
  if (credentials === undefined) return [];
  const secrets = [credentials.authorization];
  const basic = /^Basic[ \t]+(\S+)/i.exec(credentials.authorization);
  if (basic !== null) secrets.push(basic[1]!);
  return secrets;
}

/** Compose the full child env for one git invocation. */
export function gitInvocationEnv(
  ambient: NodeJS.ProcessEnv,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return { ...gitEnv(ambient), ...extra };
}

export { buildChildEnv, extendAllowlist };
