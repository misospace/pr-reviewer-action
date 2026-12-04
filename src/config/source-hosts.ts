import { parseAllowedHosts } from "../context/enrichment.js";
import { compareCodePoints } from "../platform/jq.js";
import { contractInputDefault } from "./contract.js";
import { ALLOWED_SOURCE_HOSTS_MODE_VALUES } from "./schema.js";

/** #1929: the ONE place the effective `allowed-source-hosts` authority is
 * resolved. The loader calls it, so every consumer that reads the projected
 * `ALLOWED_SOURCE_HOSTS` stage binding (linked-source fetch, `web_fetch` and
 * its per-hop re-check, the npm package transport) receives the same merged
 * list; no consumer merges for itself, and none can widen what is resolved
 * here. */

const MODE_OVERWRITE = ALLOWED_SOURCE_HOSTS_MODE_VALUES[0]!;
const MODE_APPEND = ALLOWED_SOURCE_HOSTS_MODE_VALUES[1]!;

/** The hosts this action ships with, read from the contract default (#1251's
 * single-source accessor) rather than a second copy: a default added upstream
 * in a later release is inherited by append automatically. Fails closed if the
 * contract ever declares the input without a default, because an append with
 * no defaults would silently mean "restrict to the configured hosts". */
function defaultSourceHosts(): Set<string> {
  const declared = contractInputDefault("allowed-source-hosts");
  if (declared === undefined) throw new Error("Contract input 'allowed-source-hosts' declares no default");
  return parseAllowedHosts(declared);
}

/** The effective value of `allowed-source-hosts` for a resolved mode.
 *
 * `overwrite` returns the configured text verbatim, so an existing workflow
 * that selects no mode keeps byte-identical authority. `append` keeps the
 * shipped defaults in their declared order and adds only the configured hosts
 * they do not already contain, using the existing normalization (trim,
 * lowercase, comma split, dedupe) for both sides — so a redundant or
 * differently-cased addition contributes nothing, and omitted or empty
 * additions leave the defaults untouched. */
export function resolveAllowedSourceHosts(configured: string, mode: string): string {
  if (mode === "" || mode === MODE_OVERWRITE) return configured;
  if (mode !== MODE_APPEND) {
    throw new Error(`Input 'allowed-source-hosts-mode' must be one of: ${ALLOWED_SOURCE_HOSTS_MODE_VALUES.join(", ")}`);
  }
  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const host of [...defaultSourceHosts(), ...parseAllowedHosts(configured)]) {
    if (seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
  }
  return hosts.join(",");
}

/** The same allowlist in canonical form (normalized, code-point sorted,
 * deduplicated): the representation the precheck fingerprint records, so a
 * reordering of the list is not mistaken for a change of authority. */
export function canonicalSourceHosts(value: string): string {
  return [...parseAllowedHosts(value)].sort(compareCodePoints).join(",");
}

/** The shipped defaults in that same canonical form. */
export function canonicalDefaultSourceHosts(): string {
  return canonicalSourceHosts([...defaultSourceHosts()].join(","));
}
