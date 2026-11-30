import { bindGitLabFamilyStageEnv } from "./gitlab-auth.js";

/** One forge family's stage-env binding: it writes its own credential and
 * endpoint channel into a shared stage env and touches nothing else. */
type FamilyStageEnvBinder = (env: Record<string, string | undefined>, forgeApiUrl: string) => void;

/** Declared forge family -> the binder living with that family's adapter.
 * Serving a new forge is ONE entry here, never a patch to a shared stage. */
const FAMILY_STAGE_ENV_BINDERS: ReadonlyMap<string, FamilyStageEnvBinder> = new Map([
  ["gitlab", bindGitLabFamilyStageEnv],
]);

/** Bind a declared forge family's stage-env channel, or decline it.
 *
 * The seam exists so the review engine never names a forge product: it hands
 * over the declaration it already holds (the request's `platform`, falling
 * back to ambient `PLATFORM`) and asks the family registry to bind itself.
 * Returns `true` when a family adapter handled the declaration and mutated
 * `env`; returns `false` — leaving `env` untouched — for every declaration the
 * registry does not claim, so the caller applies its own defaults.
 *
 * `forgeApiUrl` is the request's single forge-endpoint field; each family
 * interprets it as its own base URL. */
export function bindDeclaredFamilyStageEnv(
  env: Record<string, string | undefined>,
  declaredPlatform: string,
  forgeApiUrl: string,
): boolean {
  const binder = FAMILY_STAGE_ENV_BINDERS.get(declaredPlatform.trim().toLowerCase());
  if (binder === undefined) return false;
  binder(env, forgeApiUrl);
  return true;
}
