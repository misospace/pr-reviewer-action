/** Deterministic PR classification — v3 port of `pr_reviewer/classifier.py`
 * (#675).
 *
 * Rule-based only: no model calls, no network. Analyzes changed files, diff
 * content, canonical linked issues, and linked-metadata completeness to
 * produce the structured classification consumed by routing, must-check
 * generation, and the specialist role selector.
 *
 * The pattern sets, rule tables, and their precedence are copied verbatim
 * from the Python module. The internal result is camelCase (#669 naming
 * contract); `classificationToArtifact` is the explicit serializer to the
 * persisted v2-identical snake_case `classification.json` schema. */

import type { ChangedFile, IssueLabel, LinkedIssue } from "../context/types.js";
import type { DependencyScopeEntry, DependencyScopeResult } from "../enforcement/evidence-receipts.js";

/** The authoritative pr_kind enumeration (order = documentation order). */
export const PR_KINDS: readonly string[] = [
  "renovate_digest_only",
  "image_digest_only",
  "renovate_image_update",
  // #1379: vendor-agnostic dependency-update kinds — the same pure-diff
  // shapes as the #1336 Renovate twins without the forge-authorship gate,
  // placed after their twins so first-match-wins keeps every Renovate PR on
  // its existing kind (and its existing artifacts).
  "image_update",
  "renovate_chart_update",
  "chart_update",
  "dependency_upgrade",
  "platform_version_update",
  "action_update",
  "app_code",
  "k8s_manifest",
  "auth_changes",
  "public_route_changes",
  "file_serving_changes",
  "path_handling_changes",
  "secret_handling_changes",
  "db_or_migration_changes",
];

/** The authoritative risk-flag enumeration. */
export const RISK_FLAGS: readonly string[] = [
  "linked_security_issue",
  "linked_audit_issue",
  "linked_priority_p0",
  "linked_priority_p1",
  "file_serving_changes",
  "path_handling_changes",
  "auth_changes",
  "secret_handling_changes",
  "dependency_security_sensitive",
];

// ---------------------------------------------------------------------------
// Pattern sets (verbatim from pr_reviewer/classifier.py)
// ---------------------------------------------------------------------------

/** Renovate digest-only: lockfile files that contain only hash/digest changes
 * (no version bumps). */
const RENOVATE_DIGEST_FILE_PATTERNS: readonly RegExp[] = [
  /package-lock\.json/,
  /npm-shrinkwrap\.json/,
  /yarn\.lock/,
  /pnpm-lock\.yaml/,
];

/** Manifest files that can pin a container image by digest: Kubernetes/Helm/
 * compose YAML and Dockerfiles (#909). */
const IMAGE_DIGEST_FILE_PATTERNS: readonly RegExp[] = [
  /\.ya?ml$/i,
  /(^|\/)Dockerfile(\..+)?$/i,
  /\.dockerfile$/i,
];

/** Dependency-related files (lockfiles, manifests). */
const DEPENDENCY_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Pipfile\.lock|requirements\.txt|Gemfile\.lock|Cargo\.lock|go\.mod|go\.sum|composer\.lock|mix\.lock|build\.gradle|pom\.xml|setup\.py|setup\.cfg|pyproject\.toml|pubspec\.yaml|\.npmrc|\.yarnrc)$/,
];

/** Kubernetes manifest patterns. */
const K8S_PATTERNS: readonly RegExp[] = [
  /(helmrelease|deployment|statefulset|daemonset|kustomization)\.ya?ml$/i,
  /configmap\.ya?ml$/,
  /secret\.ya?ml$/,
  /service\.ya?ml$/,
  /ingress\.ya?ml$/,
  /\.k8s\.ya?ml$/,
  /k8s\//,
  /helm\//,
];

/** Common source-file extensions across ecosystems. */
const SRC_EXT = "(py|js|jsx|ts|tsx|go|rb|java|kt|cs|php|rs|scala|swift)";

/** Auth-related changes. */
const AUTH_PATTERNS: readonly RegExp[] = [
  new RegExp(`(auth|login|oauth|oidc|saml|jwt|token|mfa|2fa|session)[_.-]?\\w*\\.${SRC_EXT}$`, "i"),
  /middleware[_.-]?auth/i,
  /permissions?\.ya?ml$/,
  /rbac\.ya?ml$/,
  /role[-_].*binding/i,
  /\.env(\.example)?$/i,
  /(auth|authn|authz)[-_]?(controller|service|guard|middleware|handler)/i,
];

/** Public route changes. NB: `routes` (plural) only — a bare `route.<ext>` is
 * the mandated name of every Next.js App Router API handler and must not
 * match (#531). */
const PUBLIC_ROUTE_PATTERNS: readonly RegExp[] = [
  new RegExp(`(routes|urls?|api|endpoints?|controller)\\.${SRC_EXT}$`, "i"),
  /router[_.-]?py$/,
  /urlpatterns/,
  /app\.route\(/,
  /@\w+\.route\(/,
  /(registerEndpoint|@(Get|Post|Put|Delete|Patch|RequestMapping))/i,
];

/** File serving changes — directory names or file patterns. */
const FILE_SERVING_PATTERNS: readonly RegExp[] = [
  /^(static|public|assets|uploads|media|files)[/_.-]/i,
  /(static|public|assets|uploads|media|files)\//i,
  /send_file/,
  /send_from_directory/,
  /FileServer/,
  /serveStatic/,
  /staticfiles?\//,
];

/** Path handling changes (#749 signal model) — classification requires a real
 * untrusted-path surface. The former model scanned raw diff content for broad
 * path-API mentions (`pathlib`, `os.path`, ...), so ordinary trusted path
 * scaffolding classified as path_handling_changes and injected traversal /
 * edge-case-path must_check items into benign PRs (the PR #748 false
 * positive: `ROOT = Path(__file__).resolve().parent.parent` in a test
 * helper). The model below distinguishes:
 *
 *   trusted path bookkeeping (never fires alone)
 *     - repository-root discovery: `Path(__file__).resolve().parent...`,
 *       `os.path.dirname(os.path.abspath(__file__))`, `__dirname` joins;
 *     - self-location `readlink` (#1034): `os.readlink(__file__)`, shell
 *       `readlink [-f] "$0"` / `"${BASH_SOURCE[0]}"` as a whole statement or
 *       inside `dirname`/`cd`, the Python and shell symlink-resolution loops,
 *       the shell loop's relative-link `case` variant (#1653) and its
 *       one-line `DIR` join variant (#1671). It holds for ordinary code
 *       only: rebinding the anchor, a
 *       template line that is really string content, a second file and
 *       obfuscated spellings can evade it, as `getattr(os, "read" + "link")`
 *       evades the class scan already;
 *     - module resolution specifiers (`from "../x.js"` — kept from #720);
 *     - path-library usage with no untrusted input flow
 *       (`Path("/etc/myapp/config.yaml")`, `path_join(base, "static")`);
 *     - signals found only in test/fixture files (static fixture paths).
 *
 *   material path-handling changes (fire the kind, flag, and must_check)
 *     - traversal literals outside specifiers and trusted-anchor calls;
 *     - path normalization/sanitization/containment logic;
 *     - untrusted (request/user/...) values reaching path construction;
 *     - archive extraction and symlink-sensitive operations;
 *     - identifier-shaped path vocabulary in changed filenames.
 *
 * Every signal is recorded in the `path_handling_provenance` artifact field
 * (bounded, class-categorized — never raw unbounded PR text) so a future
 * false positive is debuggable without reading classifier internals. */

/** Filename-backed signal vocabulary: identifier-shaped path terms in changed
 * FILENAMES (e.g. `filepath.ts`, `path_join.py`, `sanitize_path.go`). A
 * filename hit means the PR modifies dedicated path-handling code. */
const PATH_HANDLING_FILENAME_PATTERNS: readonly RegExp[] = [
  /filepath|pathname/i,
  // Identifier-shaped joins only (sanitize_path, cleanPath, resolvePath):
  // a prose line like "sanitizes ... paths" in documentation must not read
  // as a code signal.
  /sanitize[\w]*path|path[\w]*sanitize|clean[\w]*path/i,
  /path_join|joinpath|resolve[\w]*path|path[\w]*resolve/i,
];

/** Path traversal literals: "../" or "..\". Scanned ONLY over neutralized
 * diff text (see neutralizePathFalsePositives): module specifiers and
 * trusted-anchor calls are removed first, so neither an ESM import like
 * `from "../runtime/subprocess.js"` (#679 false positive) nor trusted
 * repository-root joins like `path.resolve(__dirname, "../templates")`
 * count as traversal. */
const PATH_TRAVERSAL_PATTERN = /\.\.\/|\.\.\\/i;

/** A module specifier is the quoted path inside an ESM/CJS import construct —
 * `from "../x.js"`, `require("../x")`, `import("../x")`, a side-effect
 * `import "../x.css"`. Specifier literals are module resolution, not
 * filesystem path handling. Only the quoted literal is neutralized: other
 * content on the same source line (a real `../` traversal next to a require
 * call) must still count as traversal. */
const SPECIFIER_QUOTED =
  /\bfrom\s*(['"])[^'"]*\1|\brequire\s*\(\s*(['"])[^'"]*\2|\bimport\s*\(\s*(['"])[^'"]*\3|\bimport\s+(['"])[^'"]*\4/gi;

/** Trusted path anchors: tokens whose value is the location of the source
 * file itself. Expressions built from them are repository-root discovery,
 * never attacker-controlled path surfaces. (Replacement-only: carries /g.) */
const TRUSTED_ANCHOR_TOKEN =
  /\b(?:__file__|__dirname|__filename)\b|\bimport\.meta\.(?:url|dirname|filename)\b/g;

/** A `Path(__file__)...` chain: the anchor plus bounded pure-chaining calls
 * (.resolve(), .parent, .parents[N], .joinpath("..."), ...). One level of
 * call arguments is consumed; deeper nesting fails to match and stays in the
 * scanned text (conservative). joinpath arguments go through the same
 * untrusted-refusal check as anchor calls (see
 * refuseUntrustedAnchorNeutralization). (Replacement-only: carries /g.) */
const PATHLIB_ANCHOR_CHAIN =
  /\bPath\s*\(\s*(?:__file__|__filename)\s*\)(?:\s*\.\s*(?:resolve|absolute|parent|parents\[\d+\]|joinpath|name|stem|as_posix|as_uri|is_dir|is_file|exists|stat)\b\s*(?:\(\s*[^()]*\))?)*/g;
/** Anchor-anchored path calls: a path construction/resolution call whose FIRST
 * argument is a trusted anchor — `path.resolve(__dirname, "../templates")`,
 * `os.path.join(os.path.dirname(__file__), "data.json")`, `resolve(__file__)`.
 * The whole call is trusted bookkeeping ONLY when the remaining arguments are
 * demonstrably static (string literals or plain identifiers from the bounded
 * trusted vocabulary): an untrusted operand anywhere in the call REFUSES
 * neutralization so the untrusted-join signal can fire on it
 * (`path.resolve(__dirname, request.args["path"])` is a real surface).
 * Only one argument level is consumed (no nested parens in the tail);
 * unmatched forms stay in the scanned text (conservative).
 * (Replacement-only: carries /g.) */
const ANCHOR_PATH_CALL =
  /(?:[.]|\b)(?:join|resolve|normalize|realpath|abspath|normpath|dirname|basename|joinpath)\s*\(\s*(?:__file__|__dirname|__filename|import\.meta\.(?:url|dirname|filename)|(?:os\.path\.)?(?:dirname|basename|abspath|realpath)\s*\(\s*(?:__file__|__dirname|__filename)\s*\)|Path\s*\(\s*(?:__file__|__filename)\s*\)(?:\.(?:resolve|parent|parents\[\d+\]|absolute)\b)*)\s*(?:,\s*[^()]*)?\)/g;

/** A quoted string literal with NO interpolation marker (`{`, `$`, `%`): its
 * content is static data. Interpolation-shaped literals are deliberately NOT
 * stripped, so `f"{user}"` / `` `${x}` `` keep their inner text visible to the
 * untrusted-token check (fail toward detection). */
/** Static string-literal lexer: replaces STATIC literal contents with an
 * empty literal while preserving interpolation-shaped ones (`f"{x}"`,
 * `` `${y}` ``, `%`-forms), whose inner text stays visible to the
 * untrusted-token check (fail toward detection). A paired-quote char walk
 * (escape-aware) replaces the former regex approximation, which could
 * consume code between two ADJACENT quotes — `f'{x}', request.args['p']`
 * lost its `request` operand to the span between the quotes. */
function stripStaticStringLiterals(line: string): string {
  const out: string[] = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i] ?? "";
    if (ch === "'" || ch === '"' || ch === "`") {
      let j = i + 1;
      let content = "";
      let closed = false;
      while (j < n) {
        const c = line[j] ?? "";
        if (c === "\\" && j + 1 < n) {
          content += line.slice(j, j + 2);
          j += 2;
          continue;
        }
        if (c === ch) {
          closed = true;
          break;
        }
        content += c;
        j += 1;
      }
      if (closed) {
        if (content.includes("{") || content.includes("$") || content.includes("%")) {
          out.push(ch + content + ch);
        } else {
          out.push(ch + ch);
        }
        i = j + 1;
      } else {
        out.push(ch + content);
        i = n;
      }
    } else {
      out.push(ch);
      i += 1;
    }
  }
  return out.join("");
}

/** Simple assignment target: a leading identifier bound with `=` or `:=`
 * (const/let/var-style prefixes tolerated; the unified-diff `+`/`-`/space
 * marker is skipped). Deliberately NOT a general lvalue grammar — tuples,
 * subscripts, and attribute targets yield no one-hop edge. */
/** Simple assignment target: a leading identifier bound with `=` or `:=`
 * (const/let/var-style prefixes tolerated; the unified-diff `+`/`-`/space
 * marker is skipped). A BOUNDED type annotation is allowed between the
 * target and the `=` (`name: str = ...`, `const n: string = ...`) — typed
 * assignments are idiomatic modern Python/TS, not exotic lvalues. Tuples,
 * subscripts, and attribute targets still yield no one-hop edge. `==`
 * comparisons never match. */
/** Declaration keywords must be separate TOKENS (trailing `\s+`) so
 * `variable`/`constant`/`localpath`/`values` are identifiers, never
 * keyword+suffix. */
const UNTRUSTED_ASSIGNMENT =
  /^[+\-]?\s*(?:(?:const|let|var|final|val|my|our|local)\s+)?\s*([A-Za-z_]\w*)\s*(?::\s*[^=()]{0,60})?=(?!=)/;

/** Closing brackets mapped to their openers, for division-operand scanning. */
const DIVISION_OPERAND_CLOSERS: Readonly<Record<string, string>> = {
  ")": "(",
  "]": "[",
  "}": "{",
};

/** The expression belonging to a `/` path-division: scanned from the operand
 * start to the end of THAT expression, at the operand's starting nesting
 * level. Terminates on the first top-level `,` or `;`, or on an unmatched
 * closing bracket (one that closes an enclosing context the operand did not
 * open). Bracket nesting is tracked per type (`()`, `[]`, `{}`) and quoted
 * spans are skipped whole (escape-aware), so delimiters inside a
 * call/subscript/container — or inside a string literal — that belong to the
 * operand never terminate it, while sibling expressions at the operand's own
 * level cannot donate untrusted tokens. Operates on the already quote-lexed
 * representation; surviving quotes are interpolation-shaped literals. */
function divisionOperand(text: string): string {
  const out: string[] = [];
  const depth: Record<string, number> = { "(": 0, "[": 0, "{": 0 };
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i] ?? "";
    if (ch === "'" || ch === '"' || ch === "`") {
      let j = i + 1;
      while (j < n) {
        const c = text[j] ?? "";
        if (c === "\\" && j + 1 < n) {
          j += 2;
          continue;
        }
        if (c === ch) break;
        j += 1;
      }
      out.push(text.slice(i, j + 1));
      i = j < n ? j + 1 : n;
      continue;
    }
    if (ch in depth) {
      depth[ch] = (depth[ch] ?? 0) + 1;
    } else if (ch in DIVISION_OPERAND_CLOSERS) {
      const opener = DIVISION_OPERAND_CLOSERS[ch] ?? "";
      if ((depth[opener] ?? 0) === 0) break; // closes an enclosing context
      depth[opener] = (depth[opener] ?? 0) - 1;
    } else if ((ch === "," || ch === ";") && !Object.values(depth).some((d) => d > 0)) {
      break;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

/** Assignment-target identifier of a line whose QUOTE-STRIPPED RHS reaches an
 * untrusted source (a one-hop def/use candidate). Null when the line is not a
 * simple assignment or its RHS carries no untrusted token — static quoted
 * words like `label = "request"` are data, not flow, and never create an
 * edge. */
function untrustedAssignmentTarget(line: string): string | null {
  const m = UNTRUSTED_ASSIGNMENT.exec(line);
  if (!m || !m[1]) return null;
  const rhs = stripStaticStringLiterals(line.slice(m.index + m[0].length));
  if (matchesAny(rhs, UNTRUSTED_SOURCE_PATTERNS)) return m[1];
  return null;
}

/** Assignment-target identifiers carried by adjacent untrusted-source lines:
 * the one-hop def/use candidates for the line being neutralized or scanned.
 * Bounded by construction (at most two neighbors). */
function oneHopUntrustedTargets(prevLine: string, nextLine: string): string[] {
  const targets: string[] = [];
  for (const line of [prevLine, nextLine]) {
    const ident = untrustedAssignmentTarget(line);
    if (ident && !targets.includes(ident)) targets.push(ident);
  }
  return targets;
}

/** Escape-free word-boundary membership: `ident` is `[A-Za-z_]\w*` by
 * construction, so the pattern has no metacharacters. */
function mentionsIdentifier(text: string, ident: string): boolean {
  return new RegExp(`\\b${ident}\\b`).test(text);
}

function neutralizePathFalsePositives(
  line: string,
  prevLine = "",
  nextLine = "",
): string {
  /** One diff line with trusted path scaffolding neutralized (replaced by
   * an empty literal). Line structure is preserved: neutralization is
   * literal-scoped, so material signals elsewhere on the same line still
   * match. The adjacent RAW lines feed the one-hop def/use check: an anchor
   * call is NOT neutralized when one of its operands is a variable that an
   * adjacent untrusted-source line assigns — otherwise
   * `name = request.args["path"]` / `path.resolve(__dirname, name)` would
   * lose its construction call before the untrusted-join scan sees it. */
  const oneHop = oneHopUntrustedTargets(prevLine, nextLine);
  const refuse = (match: string): string => {
    const staticText = stripStaticStringLiterals(match);
    if (matchesAny(staticText, UNTRUSTED_SOURCE_PATTERNS)) return match;
    if (oneHop.some((ident) => mentionsIdentifier(staticText, ident))) return match;
    return '""';
  };
  // Chain refusal: beyond the usual operand checks, the `Path(__file__)...`
  // chain is also NOT neutralized when it continues into a `/` division
  // whose tail reaches an untrusted source or a one-hop target —
  // `Path(__file__).parent / request.args['p']` is a real untrusted-path
  // surface, and neutralizing the chain would delete the `Path(` head the
  // operand scanner needs.
  const refuseChain = (match: string, offset: number): string => {
    const refused = refuse(match);
    if (refused !== '""') return refused;
    const staticTail = stripStaticStringLiterals(line.slice(offset + match.length));
    const tailEnd = pathlibDivisionTail(staticTail);
    if (tailEnd === null) return refused;
    const tailOperand = divisionOperand(staticTail.slice(tailEnd));
    if (matchesAny(tailOperand, UNTRUSTED_SOURCE_PATTERNS)) return match;
    if (oneHop.some((ident) => mentionsIdentifier(tailOperand, ident))) return match;
    return '""';
  };
  return line
    .replace(SPECIFIER_QUOTED, '""')
    .replace(ANCHOR_PATH_CALL, refuse)
    .replace(PATHLIB_ANCHOR_CHAIN, refuseChain)
    .replace(TRUSTED_ANCHOR_TOKEN, '""');
}

const DIFF_MARKERS: ReadonlySet<string> = new Set(["+", "-", " "]);

/** The unified-diff line marker, or NUL for a header line that has none. */
function diffMarker(line: string): string {
  const first = line[0] ?? "";
  return DIFF_MARKERS.has(first) ? first : "\u0000";
}

/** #1034: a script reading its OWN symlink (`os.readlink(__file__)`, shell
 * `readlink "$0"`, the portable symlink-resolution loop) is self-location
 * bookkeeping like `realpath(__file__)`, not a symlink-sensitive surface.
 * Recognition is closed and line-whole: a handful of complete statements and
 * five loop templates of consecutive lines — the Python loop, the shell loop,
 * the shell loop's relative-link `case` variant with and without its hop cap
 * (#1653), and the one-line `DIR` join variant (#1671) — matched by static
 * patterns, so an untrusted operand, an intervening reassignment or a second
 * operation on the line keeps firing. It reads each line as ordinary code: a
 * rebound anchor, a template line that is really string content, or a second
 * file that changes what the anchor means can evade it. */
type SelfLocationFamilies = { python: boolean; shell: boolean };

/** Language gate: `.py`/`.pyw` Python, `.sh`/`.bash` shell, an extensionless
 * file (a `bin/` wrapper) either, anything else (a dotfile included) neither. */
function selfLocationFamilies(path: string | null): SelfLocationFamilies {
  const base = path?.split("/").pop() ?? "";
  if (base === "" || base.startsWith(".")) return { python: false, shell: false };
  if (!base.includes(".")) return { python: true, shell: true };
  const kind = fileKindToken(base);
  return { python: kind === "py" || kind === "pyw", shell: kind === "sh" || kind === "bash" };
}

/** Identifiers are bounded so a pathological name fails to match rather than
 * costing time. */
const SELF_LOCATION_IDENT = String.raw`[A-Za-z_]\w{0,63}`;
const SH_ANCHOR_WORD = String.raw`(?:\$0|\$\{BASH_SOURCE\[0\]\})`;
const SH_ANCHOR = String.raw`"${SH_ANCHOR_WORD}"`;
const SH_READLINK_ANCHOR = String.raw`readlink[ \t]+(?:-f[ \t]+)?${SH_ANCHOR}`;
/** A literal path after the resolved directory (`")/.."`, `")/lib"`): plain
 * path characters only, bounded. */
const SH_PATH_SUFFIX = String.raw`(?:/[\w.-]{0,64}){0,8}`;
const SH_DIRNAME_ANCHOR = String.raw`\$\(dirname[ \t]+"\$\(${SH_READLINK_ANCHOR}\)"\)${SH_PATH_SUFFIX}`;

/** Whole-statement direct forms. Python: `[NAME =] os.readlink(__file__)`.
 * Shell: `readlink [-f] A`, `NAME="$(readlink [-f] A)"`,
 * `NAME="$(dirname "$(readlink [-f] A)")"`, `cd "$(dirname "$(readlink [-f] A)")"`,
 * with A a quoted `$0` or `${BASH_SOURCE[0]}` and an optional `local`. An
 * assignment's right-hand side is not word-split, so its outer quotes are
 * optional, as a matched pair (`("?)...\N`); the shell loop lines take the
 * same rule. */
const PY_DIRECT_STATEMENT = new RegExp(
  String.raw`^[ \t]*(?:${SELF_LOCATION_IDENT}[ \t]*=[ \t]*)?os\.readlink[ \t]*\([ \t]*__file__[ \t]*(?:,[ \t]*)?\)[ \t]*$`,
);
const SH_DIRECT_STATEMENT = new RegExp(
  String.raw`^[ \t]*(?:${SH_READLINK_ANCHOR}|(?:local[ \t]+)?${SELF_LOCATION_IDENT}=("?)\$\(${SH_READLINK_ANCHOR}\)\1|(?:local[ \t]+)?${SELF_LOCATION_IDENT}=("?)${SH_DIRNAME_ANCHOR}\2|cd[ \t]+"${SH_DIRNAME_ANCHOR}")[ \t]*$`,
);

/** Python loop template lines; indentation is captured and compared as text. */
const PY_LOOP_ANCHOR = new RegExp(String.raw`^([ \t]*)(${SELF_LOCATION_IDENT})[ \t]*=[ \t]*__file__[ \t]*$`);
const PY_LOOP_GUARD = new RegExp(
  String.raw`^([ \t]*)while[ \t]+os\.path\.islink[ \t]*\([ \t]*(${SELF_LOCATION_IDENT})[ \t]*\)[ \t]*:[ \t]*$`,
);
const PY_LOOP_UPDATE = new RegExp(
  String.raw`^([ \t]*)(${SELF_LOCATION_IDENT})[ \t]*=[ \t]*os\.readlink[ \t]*\([ \t]*(${SELF_LOCATION_IDENT})[ \t]*\)[ \t]*$`,
);

/** Shell loop template lines. */
const SH_LOOP_ANCHOR = new RegExp(String.raw`^[ \t]*(${SELF_LOCATION_IDENT})=("?)${SH_ANCHOR_WORD}\2[ \t]*$`);
const SH_LOOP_GUARD = new RegExp(
  String.raw`^[ \t]*while[ \t]+(?:\[[ \t]+-[Lh][ \t]+"\$(${SELF_LOCATION_IDENT})"[ \t]+\]|\[\[[ \t]+-[Lh][ \t]+"\$(${SELF_LOCATION_IDENT})"[ \t]+\]\])[ \t]*;[ \t]*do[ \t]*$`,
);
const SH_LOOP_READ = new RegExp(
  String.raw`^[ \t]*(${SELF_LOCATION_IDENT})=("?)\$\(readlink[ \t]+"\$(${SELF_LOCATION_IDENT})"\)\2[ \t]*$`,
);
const SH_LOOP_COPY = new RegExp(
  String.raw`^[ \t]*(${SELF_LOCATION_IDENT})=("?)\$(${SELF_LOCATION_IDENT})\2[ \t]*$`,
);
const SH_LOOP_DONE = /^[ \t]*done[ \t]*$/;
/** #1653 relative-link variant: the loop body's `case` on the `readlink`
 * result. `case "$L" in`, an absolute arm `/*) T="$L" ;;`, a relative arm
 * `*) T="$(dirname "$T")/$L" ;;`, then `esac`. Arm bodies are whole-line and
 * identifier-consistent with the loop head, so a `break`, a rebound arm target
 * or a different link variable keeps firing. */
const SH_LOOP_CASE = new RegExp(
  String.raw`^[ \t]*case[ \t]+"\$(${SELF_LOCATION_IDENT})"[ \t]+in[ \t]*$`,
);
const SH_LOOP_CASE_ABS = new RegExp(
  String.raw`^[ \t]*/\*\)[ \t]*(${SELF_LOCATION_IDENT})=("?)\$(${SELF_LOCATION_IDENT})\2[ \t]*;;[ \t]*$`,
);
const SH_LOOP_CASE_REL = new RegExp(
  String.raw`^[ \t]*\*\)[ \t]*(${SELF_LOCATION_IDENT})=("?)\$\(dirname[ \t]+"\$(${SELF_LOCATION_IDENT})"\)/\$(${SELF_LOCATION_IDENT})\2[ \t]*;;[ \t]*$`,
);
const SH_LOOP_CASE_END = /^[ \t]*esac[ \t]*$/;
/** #1653 hop cap: the wrapper's own hop counter, which bounds the walk. The
 * counter is one identifier across three whole lines: the optional `H=0`
 * initializer between the anchor and the guard, the `[ "$H" -ge N ] && exit 1`
 * test and the `H=$((H + 1))` increment. The threshold is an integer compared
 * with `-ge` or `-gt` and the cap's own action is the exit, so a `break`
 * instead of an exit, another comparison, a non-integer threshold, a cap line
 * that also reassigns the anchor, a second statement on the line or a counter
 * bound to another variable keeps firing. */
const SH_HOP_INIT = new RegExp(String.raw`^[ \t]*(${SELF_LOCATION_IDENT})=[ \t]*0[ \t]*$`);
const SH_HOP_CAP = new RegExp(
  String.raw`^[ \t]*\[[ \t]+"\$(${SELF_LOCATION_IDENT})"[ \t]+-(?:ge|gt)[ \t]+[0-9]+[ \t]*\][ \t]+&&[ \t]+exit(?:[ \t]+[0-9]+)?[ \t]*$`,
);
const SH_HOP_INC = new RegExp(
  String.raw`^[ \t]*(${SELF_LOCATION_IDENT})=\$\(\(\1[ \t]*\+[ \t]*1[ \t]*\)\)[ \t]*$`,
);
/** #1671 one-line `DIR` join resolver template lines. The loop folds the
 * `readlink` result back into the anchor and joins a relative hop from a
 * `dirname` variable with a one-line conditional: `D="$(dirname "$T")"`,
 * then the fold (the loop read pattern, both identifiers the anchor) and the
 * join `[[ $T != /* ]] && T="$DIR/$T"` in either order, then `done`. Join
 * expansions stay bare `$DIR/$T`: a rebound `DIR`, an extended `&&` chain, an
 * unquoted command operand or a mismatched identifier keeps firing. */
const SH_LOOP_ONEHOP_DIR = new RegExp(
  String.raw`^[ \t]*(${SELF_LOCATION_IDENT})=("?)\$\(dirname[ \t]+"\$(${SELF_LOCATION_IDENT})"\)\2[ \t]*$`,
);
const SH_LOOP_ONEHOP_JOIN = new RegExp(
  String.raw`^[ \t]*\[\[[ \t]*("?)\$(${SELF_LOCATION_IDENT})\1[ \t]+!=[ \t]+/\*[ \t]*\]\][ \t]*&&[ \t]*(${SELF_LOCATION_IDENT})=("?)\$(${SELF_LOCATION_IDENT})/\$(${SELF_LOCATION_IDENT})\4[ \t]*$`,
);

/** Python template at run position k: `T = __file__`, `while os.path.islink(T):`
 * at the same indentation, one body line `T = os.readlink(T)` indented under
 * it, then a dedent to the guard's level (or further) or the end of the run.
 * Returns the body line's position, or null. */
function pythonSelfLocationLoop(codes: readonly string[], k: number): number | null {
  const anchor = PY_LOOP_ANCHOR.exec(codes[k] ?? "");
  const guard = PY_LOOP_GUARD.exec(codes[k + 1] ?? "");
  const update = PY_LOOP_UPDATE.exec(codes[k + 2] ?? "");
  if (!anchor || !guard || !update) return null;
  const [, indent = "", ident = ""] = anchor;
  if (guard[1] !== indent || guard[2] !== ident) return null;
  const bodyIndent = update[1] ?? "";
  if (bodyIndent.length <= indent.length || !bodyIndent.startsWith(indent)) return null;
  if (update[2] !== ident || update[3] !== ident) return null;
  for (let j = k + 3; j < codes.length; j++) {
    const code = codes[j] ?? "";
    if (code.trim() === "") continue;
    const lead = /^[ \t]*/.exec(code)?.[0] ?? "";
    return indent.startsWith(lead) ? k + 2 : null;
  }
  return k + 2;
}

/** The hop counter's line positions: the cap test, the increment and the
 * optional initializer. */
type HopSlots = { cap: number; inc: number; init: number };

/** Shell template, five consecutive lines: `T="${BASH_SOURCE[0]}"` (or `"$0"`),
 * `while [ -L "$T" ]; do`, `L="$(readlink "$T")"`, then either `T="$L"` and
 * `done`, or the #1653 relative-link `case` tail and `done`, or the #1671
 * one-line `DIR` join tail and `done`. The #1653 hop cap wraps the
 * relative-link variant: an optional `H=0` between the anchor and the guard,
 * then the cap test and the counter increment as the loop's first two body
 * lines. Returns the readlink line's position, or null. */
function shellSelfLocationLoop(codes: readonly string[], k: number): number | null {
  const anchor = SH_LOOP_ANCHOR.exec(codes[k] ?? "");
  if (!anchor) return null;
  const ident = anchor[1] ?? "";
  // The #1671 variant folds the link back into the anchor, so it has no
  // separate link variable and cannot use the layouts below.
  const dirJoin = shellRelativeDirJoinLoop(codes, k, ident);
  if (dirJoin !== null) return dirJoin;
  // Each layout is a fixed set of consecutive lines. The plain loop reads the
  // link right after the guard; the hop-capped loop reads it after the cap
  // test and the increment, and the counter's initializer sits between the
  // anchor and the guard when the diff shows it.
  const layouts: { guard: number; read: number; tail: number; hop: HopSlots | null }[] = [
    { guard: k + 1, read: k + 2, tail: k + 3, hop: null },
    { guard: k + 1, read: k + 4, tail: k + 5, hop: { cap: k + 2, inc: k + 3, init: -1 } },
    { guard: k + 2, read: k + 5, tail: k + 6, hop: { cap: k + 3, inc: k + 4, init: k + 1 } },
  ];
  for (const layout of layouts) {
    const guard = SH_LOOP_GUARD.exec(codes[layout.guard] ?? "");
    if (!guard || (guard[1] ?? guard[2]) !== ident) continue;
    const read = SH_LOOP_READ.exec(codes[layout.read] ?? "");
    if (!read) continue;
    const link = read[1] ?? "";
    if (link === ident || read[3] !== ident) continue;
    const copy = SH_LOOP_COPY.exec(codes[layout.tail] ?? "");
    if (copy) {
      // The hop cap belongs to the relative-link variant; the #1042 copy
      // template keeps its own five-line shape.
      if (
        !layout.hop &&
        copy[1] === ident &&
        copy[3] === link &&
        SH_LOOP_DONE.test(codes[layout.tail + 1] ?? "")
      ) {
        return layout.read;
      }
      continue;
    }
    if (!shellRelativeLinkCaseTail(codes, layout.tail, ident, link)) continue;
    if (layout.hop && !shellHopCap(codes, layout.hop, ident, link)) continue;
    return layout.read;
  }
  return null;
}

/** #1653 hop cap: the counter is one identifier across its lines — the
 * optional `H=0` initializer, the `[ "$H" -ge N ] && exit 1` test and the
 * `H=$((H + 1))` increment — and it is neither the anchor nor the link, so a
 * cap on the loop's own variable keeps firing. */
function shellHopCap(
  codes: readonly string[],
  slots: HopSlots,
  ident: string,
  link: string,
): boolean {
  const cap = SH_HOP_CAP.exec(codes[slots.cap] ?? "");
  const inc = SH_HOP_INC.exec(codes[slots.inc] ?? "");
  if (!cap || !inc) return false;
  const hop = cap[1] ?? "";
  if (hop !== inc[1] || hop === ident || hop === link) return false;
  if (slots.init < 0) return true;
  const init = SH_HOP_INIT.exec(codes[slots.init] ?? "");
  if (!init) return false;
  return init[1] === hop;
}

/** #1653 relative-link tail: four consecutive lines after the readlink line —
 * `case "$L" in`, `/*) T="$L" ;;`, `*) T="$(dirname "$T")/$L" ;;`, `esac` —
 * then `done`. The opener must read the link variable; the absolute arm must
 * reassign the anchor from the link; the relative arm must reassign the anchor
 * from the anchor's own `dirname` joined with the link. A `break`, a second
 * statement or a rebound variable anywhere in the tail keeps firing. The hop
 * cap that may wrap the loop lives in its head, before this tail. */
function shellRelativeLinkCaseTail(
  codes: readonly string[],
  k: number,
  ident: string,
  link: string,
): boolean {
  const opener = SH_LOOP_CASE.exec(codes[k] ?? "");
  const abs = SH_LOOP_CASE_ABS.exec(codes[k + 1] ?? "");
  const rel = SH_LOOP_CASE_REL.exec(codes[k + 2] ?? "");
  if (!opener || !abs || !rel || !SH_LOOP_CASE_END.test(codes[k + 3] ?? "")) return false;
  if ((opener[1] ?? "") !== link) return false;
  if (abs[1] !== ident || (abs[3] ?? "") !== link) return false;
  return (
    rel[1] === ident &&
    (rel[3] ?? "") === ident &&
    (rel[4] ?? "") === link &&
    SH_LOOP_DONE.test(codes[k + 4] ?? "")
  );
}

/** #1671 one-line `DIR` join tail, reached only when the anchor line and a
 * guard reading the same variable match the loop head: `D="$(dirname "$T")"`,
 * then the fold `T="$(readlink "$T")"` and the join `[[ $T != /* ]] &&
 * T="$DIR/$T"` in either order, then `done`. The `dirname` operand, the fold
 * and the join all read the anchor; the join reassigns the anchor from the
 * `dirname` variable joined with the anchor. A rebound or intervening `DIR`
 * assignment, an extended `&&` chain, an unquoted command operand, a hop cap
 * or `break` anywhere in the body, or a foreign variable keeps firing.
 * Returns the fold line's position, or null. */
function shellRelativeDirJoinLoop(codes: readonly string[], k: number, ident: string): number | null {
  const guard = SH_LOOP_GUARD.exec(codes[k + 1] ?? "");
  if (!guard || (guard[1] ?? guard[2]) !== ident) return null;
  const dir = SH_LOOP_ONEHOP_DIR.exec(codes[k + 2] ?? "");
  if (!dir || dir[1] === ident || dir[3] !== ident) return null;
  const dirIdent = dir[1] ?? "";
  const fold = (i: number): boolean => {
    const read = SH_LOOP_READ.exec(codes[i] ?? "");
    return read !== null && read[1] === ident && read[3] === ident;
  };
  const join = (i: number): boolean => {
    const j = SH_LOOP_ONEHOP_JOIN.exec(codes[i] ?? "");
    return j !== null && j[2] === ident && j[3] === ident && j[5] === dirIdent && j[6] === ident;
  };
  const done = (i: number): boolean => SH_LOOP_DONE.test(codes[i] ?? "");
  if (join(k + 3) && fold(k + 4) && done(k + 5)) return k + 4;
  if (fold(k + 3) && join(k + 4) && done(k + 5)) return k + 3;
  return null;
}

/** Lines whose `readlink` is a recognised self-location read. A direct
 * statement is line-local. Loops are matched per diff side: the new side reads
 * added and context lines, the old side removed and context lines, and a
 * header line ends both runs; a context line counts only when both sides
 * recognise it. */
function selfLocationReadlinkLines(lines: readonly string[], path: string | null): Set<number> {
  const families = selfLocationFamilies(path);
  const approved = new Set<number>();
  if (!families.python && !families.shell) return approved;
  const codes = lines.map((line) => line.slice(1));
  const inLoop = { "+": new Set<number>(), "-": new Set<number>() };
  for (const side of ["+", "-"] as const) {
    let run: number[] = [];
    const flush = (): void => {
      const runCodes = run.map((index) => codes[index] ?? "");
      for (let k = 0; k < run.length; k++) {
        const hit =
          (families.python ? pythonSelfLocationLoop(runCodes, k) : null) ??
          (families.shell ? shellSelfLocationLoop(runCodes, k) : null);
        if (hit !== null) inLoop[side].add(run[hit] ?? -1);
      }
      run = [];
    };
    lines.forEach((line, index) => {
      const marker = diffMarker(line);
      if (marker === "\u0000") flush();
      else if (marker === side || marker === " ") run.push(index);
    });
    flush();
  }
  lines.forEach((line, index) => {
    const marker = diffMarker(line);
    if (marker === "\u0000") return;
    const code = codes[index] ?? "";
    const direct =
      (families.python && PY_DIRECT_STATEMENT.test(code)) || (families.shell && SH_DIRECT_STATEMENT.test(code));
    const onNew = inLoop["+"].has(index);
    const onOld = inLoop["-"].has(index);
    const loop = marker === "+" ? onNew : marker === "-" ? onOld : onNew && onOld;
    if (direct || loop) approved.add(index);
  });
  return approved;
}

/** A recognised line with `readlink` blanked. The line matched a whole
 * statement, so any other occurrence is inside an identifier
 * (`readlink_result = os.readlink(__file__)`). */
function blankSelfLocationReadlink(line: string): string {
  return line.replaceAll("readlink", '""');
}

/** Characters that end a statement or expression, after which a comment marker
 * cannot be part of a larger token (a URL scheme, a division, a regex). */
const STATEMENT_TERMINATORS: ReadonlySet<string> = new Set([";", ")", "}", "]", ",", "{"]);

/** True when a line-comment marker at index `i` is a comment rather than part
 * of a token that merely contains the same characters. Two shapes qualify:
 * right after a statement terminator (`x=1;// note`, `);// note`), where a URL
 * scheme, an unspaced floor division, or an escaped regex slash is impossible;
 * or at code start / after whitespace (`// note`, `# note`, `x = 1  # note`).
 * `requireTrailingSpace` additionally demands whitespace or end-of-line after
 * the marker: `#` and `--` need it (a CSS hex colour `#fff` and a
 * pre-decrement `--i` both follow whitespace or the line start), while `//`
 * does not (its non-comment uses — `a//b` floor division, `https://`, `/a\//`
 * — are always attached to a non-space character). When the marker is
 * ambiguous the text is scanned as CODE, which can only add signal, never hide
 * it: this rule fails toward detection. */
function commentMarkerAt(
  chars: readonly string[],
  i: number,
  prefix: number,
  length: number,
  requireTrailingSpace: boolean,
): boolean {
  const prev = i > 0 ? chars[i - 1] ?? "" : "";
  if (STATEMENT_TERMINATORS.has(prev)) return true;
  if (i !== prefix && !/\s/.test(prev)) return false;
  if (!requireTrailingSpace) return true;
  const next = chars[i + length] ?? "";
  return next === "" || /\s/.test(next);
}

/** The only `/*` refused outright as a cross-line block opener is one preceded
 * by a backslash — the escaped slash of a regex literal (`/\*foo\//`). In a
 * language that actually has `/*` block comments, every other `/*` outside a
 * string IS a comment (C maximal munch makes `a/*b` a comment opener, and
 * globs are a shell concept shell never reaches here — see
 * `commentMarkersFor`). Whether the candidate really is a comment is then
 * decided by `findBlockClose`: an opener with no closer is left as code rather
 * than blanking what follows. A single-line `/* ... *​/` is blanked inline
 * regardless, since its closer is on the same line and cannot leak. */
function isBlockOpener(chars: readonly string[], i: number): boolean {
  return (i > 0 ? chars[i - 1] ?? "" : "") !== "\\";
}

/** Search bound for a block comment's closer. A real comment is far shorter; a
 * phantom opener simply fails to find one and is discarded. */
const MAX_BLOCK_CARRY_LINES = 200;

/** File-type token used to pick the comment markers: the extension after the
 * last dot (`ts` for `src/app.ts`, `gitignore` for `.gitignore`), or the whole
 * basename when there is no dot (`makefile`). */
function fileKindToken(path: string): string {
  const base = path.split("/").pop() ?? "";
  const lower = base.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot >= 0 ? lower.slice(dot + 1) : lower;
}

/** Comment syntax is a fact about the file's language, not something local
 * syntax can decide: `rm -rf /*foo` and `x = 1 /* note` are
 * character-identical shapes, and only the language tells them apart. A
 * marker that is not a comment in the file's language must NEVER blank text —
 * in shell, `/*` is a glob, `--` an end-of-options terminator
 * (`cp -- ../etc/passwd dest`), and `//` a doubled slash or (in Python) spaced
 * floor division (`x = total // workers; open("../out")`), so blanking there
 * hides real code: a false negative. Unknown file types get no comment
 * blanking at all, which also fails toward detection. `#` is gated too: it is
 * a comment in most scripting and config languages but a preprocessor
 * directive in C (`# define X ../y`) and an ID selector in CSS. */

/** `#` line comments: shell family, Python, Ruby, Perl, and the config
 * languages that borrow the convention. Tcl and Dockerfile are deliberately
 * absent: there `#` is a comment only in command position (start of command /
 * comment line), which the shared standalone-or-terminator placement rule
 * cannot express — blanking a mid-line `#` there would hide real arguments
 * (`set p [file join # ../etc/passwd]`). No blanking fails toward
 * detection. */
const HASH_LINE_COMMENT_KINDS = new Set([
  "sh", "bash", "zsh", "ksh", "csh", "tcsh", "fish", "bashrc", "zshrc",
  "bash_profile", "profile", "py", "pyw", "pyi", "rb", "rake", "gemspec",
  "raku", "pl", "pm", "r", "jl", "ps1", "psm1", "psd1", "yaml", "yml",
  "toml", "ini", "cfg", "conf", "cnf", "env", "properties", "cmake", "mk",
  "make", "makefile", "graphql", "gql", "nim", "nims", "cr",
  "coffee", "hcl", "tf", "tfvars", "nix", "ex", "exs", "gitignore",
  "gitattributes", "gitmodules", "gitconfig", "editorconfig", "crontab",
]);

/** `//` line comments: the C family and languages that borrowed it. Markup
 * formats (HTML, component templates) and mixed-grammar files (jsx/tsx —
 * JSX text between elements — and PHP, which interleaves HTML text between
 * `?>` and `<?php`) are deliberately absent: a `//` there can be literal
 * text, and blanking it would hide real code that follows on the line. If
 * the lightweight lexer cannot prove something is a comment, it is scanned
 * as code; embedded script comments simply fire instead. */
const SLASH_LINE_COMMENT_KINDS = new Set([
  "js", "mjs", "cjs", "ts", "cts", "mts", "c", "h", "cc", "cpp",
  "cxx", "hpp", "hh", "cs", "java", "go", "rs", "swift", "kt", "kts", "scala",
  "sc", "dart", "zig", "jsonc", "json5", "sass", "scss",
  "less", "proto", "fbs", "thrift", "groovy", "gradle", "ino", "glsl", "vert",
  "frag", "comp", "hlsl", "hcl", "tf", "tfvars",
]);

/** `--` line comments: SQL, Lua, Haskell, Ada, Elm. */
const DASH_LINE_COMMENT_KINDS = new Set([
  "sql", "lua", "hs", "lhs", "ada", "adb", "ads", "elm", "vhdl", "vhd",
]);

/** `/* ... *​/` block comments: the C family, CSS, SQL, and schema/HCL
 * languages. Markup and mixed-grammar formats are absent for the same
 * reason as above. */
const BLOCK_COMMENT_KINDS = new Set([
  "js", "mjs", "cjs", "ts", "cts", "mts", "c", "h", "cc", "cpp",
  "cxx", "hpp", "hh", "cs", "java", "go", "rs", "swift", "kt", "kts", "scala",
  "sc", "dart", "css", "scss", "sass", "less", "sql",
  "jsonc", "json5", "proto", "fbs", "thrift", "groovy", "gradle", "ino",
  "glsl", "vert", "frag", "comp", "hlsl", "hcl", "tf", "tfvars", "nix",
]);

/** Which comment markers the file's language actually has. A null path (a
 * headerless or synthetic chunk) yields none: with no language there is no
 * basis for treating any marker as a comment, and scanning everything as code
 * is the conservative direction. */
function commentMarkersFor(path: string | null): {
  hash: boolean;
  slash: boolean;
  dash: boolean;
  block: boolean;
} {
  if (path === null) {
    return { hash: false, slash: false, dash: false, block: false };
  }
  const kind = fileKindToken(path);
  return {
    hash: HASH_LINE_COMMENT_KINDS.has(kind),
    slash: SLASH_LINE_COMMENT_KINDS.has(kind),
    dash: DASH_LINE_COMMENT_KINDS.has(kind),
    block: BLOCK_COMMENT_KINDS.has(kind),
  };
}
/** The closing marker for a block opened at column `startCol` of the stream
 * line at `startK`, or null when none appears within `MAX_BLOCK_CARRY_LINES`
 * lines. The search is quote-agnostic: the first closing marker wins, because
 * quotes have no syntax inside a block comment — a quoted one is still text
 * that closes it (the C/JS/CSS rule). */
function findBlockClose(
  lines: readonly string[],
  indices: readonly number[],
  startK: number,
  startCol: number,
): { k: number; col: number } | null {
  for (let k = startK; k < indices.length && k <= startK + MAX_BLOCK_CARRY_LINES; k++) {
    const text = lines[indices[k] ?? 0] ?? "";
    const col = text.indexOf("*/", k === startK ? startCol : 0);
    if (col !== -1) return { k, col };
  }
  return null;
}

/** Blank one diff stream's lines — the line indices belonging to one side of
 * the diff. A cross-line block comment is blanked only once its closing marker
 * is actually found within the stream, so an opener that never closes (a
 * phantom such as a shell glob or a regex literal) is left as code and can
 * never hide the real traversal that follows it. Returns the replacement text
 * for the lines it touched. */
function blankStream(
  lines: readonly string[],
  indices: readonly number[],
  markers: { hash: boolean; slash: boolean; dash: boolean; block: boolean },
): Map<number, string> {
  const chars = new Map<number, string[]>();
  const charsFor = (index: number): string[] => {
    let arr = chars.get(index);
    if (arr === undefined) {
      arr = (lines[index] ?? "").split("");
      chars.set(index, arr);
    }
    return arr;
  };
  let k = 0;
  let col = 0;
  while (k < indices.length) {
    const index = indices[k] ?? 0;
    const line = lines[index] ?? "";
    const arr = charsFor(index);
    const n = arr.length;
    const prefix = DIFF_MARKERS.has(diffMarker(line)) ? 1 : 0;
    let i = col;
    let jumped = false;
    let quote: string | null = null;
    while (i < n) {
      const ch = arr[i] ?? "";
      if (quote !== null) {
        if (ch === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        i += 1;
        continue;
      }
      if (markers.block && ch === "/" && arr[i + 1] === "*") {
        // Quote-agnostic: the first closing marker wins. Quotes have no
        // syntax inside a block comment, so skipping a quoted one to keep
        // scanning would pair quotes across the executable code that follows
        // and blank it — a false negative.
        const close = line.indexOf("*/", i + 2);
        if (close === -1) {
          if (isBlockOpener(arr, i)) {
            const end = findBlockClose(lines, indices, k, i + 2);
            if (end !== null) {
              for (let c = i; c < n; c++) arr[c] = " ";
              for (let m = k + 1; m < end.k; m++) {
                const mid = charsFor(indices[m] ?? 0);
                for (let c = 0; c < mid.length; c++) mid[c] = " ";
              }
              const closer = charsFor(indices[end.k] ?? 0);
              for (let c = 0; c <= end.col + 1 && c < closer.length; c++) closer[c] = " ";
              k = end.k;
              col = end.col + 2;
              jumped = true;
              break;
            }
          }
          i += 1;
          continue;
        }
        for (let c = i; c <= close + 1 && c < n; c++) arr[c] = " ";
        i = close + 2;
        continue;
      }
      if (
        markers.slash &&
        ch === "/" &&
        arr[i + 1] === "/" &&
        commentMarkerAt(arr, i, prefix, 2, false)
      ) {
        for (let c = i; c < n; c++) arr[c] = " ";
        break;
      }
      if (markers.hash && ch === "#" && commentMarkerAt(arr, i, prefix, 1, true)) {
        for (let c = i; c < n; c++) arr[c] = " ";
        break;
      }
      if (
        markers.dash &&
        ch === "-" &&
        arr[i + 1] === "-" &&
        commentMarkerAt(arr, i, prefix, 2, true)
      ) {
        for (let c = i; c < n; c++) arr[c] = " ";
        break;
      }
      i += 1;
    }
    if (!jumped) {
      k += 1;
      col = 0;
    }
  }
  return new Map([...chars].map(([index, arr]) => [index, arr.join("")]));
}

/** Blank every comment span in a diff chunk's lines, replacing it with spaces
 * so line structure and character offsets are preserved. Language-aware: only
 * markers that are comments in the chunk file's language are blanked
 * (`commentMarkersFor`) — a `/*` in a shell file is a glob, not a comment, and
 * blanking it would hide the real code that follows. Quote-aware (a `#`,
 * `//`, or `--` inside a string literal is data, not a marker) and
 * block-aware, so a JSDoc continuation line — which carries no marker of its
 * own — is blanked along with the `/**` that opened it.
 *
 * Every rule here fails toward detection, because a false negative (a real
 * traversal hidden) is worse than a false positive (a prose mention fired):
 *   - a unified diff's `-` lines are the old file and its `+`/context lines are
 *     the new one, and each stream is blanked independently, so a removed
 *     line's `/*` can never blank an added line's code;
 *   - a line-comment marker must be a standalone token or follow a statement
 *     terminator (`commentMarkerAt`), so a CSS hex colour, a URL scheme, an
 *     escaped regex slash, and an unspaced floor division stay code;
 *   - a cross-line block is blanked only when its closer is found
 *     (`findBlockClose`), so a phantom opener cannot blank what follows, and
 *     the closer search takes the FIRST closing marker — quotes have no
 *     syntax inside a comment, so a quoted one still closes it;
 *   - a cross-line opener must look like a comment, not a glob (`build/*`,
 *     `src/*.py`, `rm -rf /*` — see `isBlockOpener`), because with a
 *     quote-agnostic closer a glob could pair with a later closing marker and
 *     blank the code in between;
 *   - only markers that are comments in the chunk file's language are blanked
 *     (`commentMarkersFor`); unknown types blank nothing, and languages whose
 *     marker placement is stricter than the shared rule (Tcl, Dockerfile `#`)
 *     blank nothing rather than guess;
 *   - commentFree is the SOLE comment authority: every downstream scan
 *     (lexical classes, fs evidence, operand extraction) consumes these
 *     comment-free lines and never re-interprets markers itself;
 *   - quote state is per-line, so a marker inside a string that spans lines —
 *     a heredoc body, a triple-quoted docstring — is still treated as a
 *     comment and blanks the rest of its line: a known, accepted limitation;
 *   - an unterminated quote is left as-is, so the rest of the line is still
 *     scanned rather than being swallowed as a comment. */
function blankCommentSpans(lines: string[], path: string | null): string[] {
  const markers = commentMarkersFor(path);
  const out = lines.slice();
  const streams = new Map<string, number[]>();
  lines.forEach((line, index) => {
    const marker = diffMarker(line);
    const key = marker === "-" ? "-" : marker === "\u0000" ? "\u0000" : "+";
    const bucket = streams.get(key);
    if (bucket === undefined) streams.set(key, [index]);
    else bucket.push(index);
  });
  for (const indices of streams.values()) {
    for (const [index, text] of blankStream(lines, indices, markers)) out[index] = text;
  }
  return out;
}

function neutralizeChunkLines(commentFree: string[], path: string | null): string[] {
  /** Neutralize a diff chunk line by line, feeding each line its adjacent
   * comment-free neighbors for the one-hop untrusted-flow refusal. A
   * recognised self-location `readlink` (#1034) is blanked first. */
  const selfLocation = selfLocationReadlinkLines(commentFree, path);
  return commentFree.map((line, index) =>
    neutralizePathFalsePositives(
      selfLocation.has(index) ? blankSelfLocationReadlink(line) : line,
      index > 0 ? commentFree[index - 1] ?? "" : "",
      index + 1 < commentFree.length ? commentFree[index + 1] ?? "" : "",
    ),
  );
}

/** Material content signal classes: each entry is (signal class, patterns).
 * These are usage-shaped signals — a bare path-library import or API mention
 * matches none of them. Scanned per diff chunk over neutralized text. */
/** Lexical code-only material classes: identifier/path vocabulary that only
 * carries signal in EXECUTABLE source. Documentation files and comments
 * mention or describe these words (`# sanitize_path handles configured
 * paths`, `Use sanitize_path before opening files.`) without constructing
 * any path, so these classes are skipped for documentation-only files and
 * scanned over comment-stripped code text. Deliberately NOT a phrase
 * blacklist: the distinction is executable-vs-prose context. The remaining
 * content classes scan the same comment-free text (see blankCommentSpans), so
 * a mention that survives only inside a comment is discounted for every
 * class, not just these two — `diff_comment` in the provenance records it. */
const LEXICAL_CODE_ONLY_CLASSES = new Set<string>([
  "path_containment_or_sanitization",
  "path_reference_identifier",
]);

/** Documentation-only file types: prose, not executable source. */
const DOCUMENTATION_EXTENSIONS = [".md", ".rst", ".rest", ".txt", ".adoc"];

function isDocumentationPath(path: string): boolean {
  const lower = path.toLowerCase();
  return DOCUMENTATION_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Markdown documentation: the only file type whose prose the navigation-link
 * discount reads. The discount's syntax model — inline links, fenced code
 * blocks, inline code spans — is Markdown syntax. Other documentation types
 * (`rst`, `txt`, `adoc`) keep the ordinary scan and fail toward detection: a
 * Markdown-link-shaped string in an `.rst` file is literal text, not rendered
 * navigation (#1354). */
function isMarkdownPath(path: string): boolean {
  return path.toLowerCase().endsWith(".md");
}

/** #1354: an ordinary parent-relative Markdown navigation link
 * (`[Guide](../README.md)`) is repo-internal navigation in rendered
 * documentation, not a filesystem traversal surface. In DOCUMENTATION chunks
 * only, the `traversal_literal` scan view blanks the destination of a
 * Markdown inline link whose target is a relative path; everything else on
 * the line — including traversal prose in the link text — keeps its existing
 * semantics, and a suppressed destination is recorded as a discounted
 * `diff_nav_link` signal rather than silently dropped. Executable files keep
 * the unblanked view and fail toward detection: a quoted traversal literal
 * there fires even when it is Markdown-link-shaped. Scheme (`https:`),
 * protocol-relative (`//`), root-absolute (`/`) and fragment (`#`)
 * destinations are left as-is: they are not repo-internal navigation.
 *
 * The discount is a PROSE rule: it applies to rendered documentation text
 * only. A line inside a fenced code block, and a link-shaped match inside an
 * inline code span, are example/quoted code, not prose — they keep the
 * ordinary traversal semantics and fail toward detection (#1354).
 *
 * The discount is also a MARKDOWN rule: the syntax model above exists only in
 * Markdown, so it applies to Markdown documentation only. A link-shaped
 * string in another documentation type (`rst`, `txt`, `adoc`) is literal
 * text, not rendered navigation, and keeps its ordinary scan semantics.
 *
 * The blanked region is a DESTINATION, not the paren group: a group that
 * CommonMark does not read as a destination is not navigation either, and an
 * escaped `\[` is not a link opener at all. The label reads backslash escapes
 * too, so an escaped `\]` cannot close a label and start a link. See
 * `markdownDestinationSpan` and `escapedMarkdownLinkOpener`.
 *
 * Known limit of a diff-local Markdown view, accepted because reading it the
 * other way would cost the feature it exists for: an INDENTED code block and
 * a fence opened ABOVE the shown hunk are invisible here, so their link-shaped
 * content is read as prose. The exposed surface stays bounded to a traversal
 * inside a relative link destination — the exact shape this discount is for. */
const MARKDOWN_INLINE_LINK_PATTERN = /!?\[(?:[^\]\\]|\\.)*\]\([^)]*\)/g;

/** A Markdown fence line: an optional container prefix (a blockquote marker
 * or a list marker), then whitespace, then a run of 3 or more backticks or 3
 * or more tildes. The run's character and length are the fence's identity.
 *
 * The indentation limit is loose on purpose. CommonMark allows up to three
 * spaces of indent RELATIVE to the container, and the container's indent (a
 * list item, a blockquote) is not in the diff, so a fence nested in a list
 * can carry four spaces or more, and a fence can open on the same line as a
 * list bullet. Reading such a line as a fence keeps the block's content code,
 * which fails toward detection: a fence recognized too eagerly turns a
 * discount into a fired signal, never the other way round. */
const MARKDOWN_FENCE_PATTERN = /^\s*(?:>\s*)*(?:(?:[-*+]|\d+[.)])\s+)?\s*(`{3,}|~{3,})/;

/** The open fence of one diff stream. */
type MarkdownFence = { char: string; length: number };

function isRelativeNavigationDestination(destination: string): boolean {
  const unwrapped = destination.startsWith("<") && destination.endsWith(">")
    ? destination.slice(1, -1)
    : destination;
  if (unwrapped === "") return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(unwrapped)) return false;
  if (unwrapped.startsWith("//")) return false;
  if (unwrapped.startsWith("/")) return false;
  if (unwrapped.startsWith("#")) return false;
  return true;
}

/** Markdown's inline whitespace (CommonMark's blank characters, minus the
 * newlines a diff line cannot carry). */
function isMarkdownInlineBlank(char: string): boolean {
  return char === " " || char === "\t" || char === "\f" || char === "\r";
}

/** A C0 control character or DEL. Neither can appear in a destination, and a
 * line that carries one inside a link-shaped group is not rendered
 * navigation: the scan keeps firing (#1354, fail toward detection). */
function isControlCharacter(char: string): boolean {
  const code = char.charCodeAt(0);
  return code < 0x20 || code === 0x7f;
}

/** The destination inside an inline link's paren group, as [start, end)
 * offsets in the group text, or `null` when the group holds no destination.
 *
 * CommonMark: a destination is either the angle form, which carries no
 * unescaped blank or control character and ends at its `>`, or a run that
 * stops at the first blank character. What follows a destination is a title or
 * ordinary text — never a navigation target — so it is NOT blanked: the
 * traversal in `[Guide](guide.md "see ../../etc/passwd")` is a title, and the
 * traversal in `[a](see open("../../etc/passwd")` is code text in a group that
 * was never a destination at all (#1354).
 *
 * A backslash escapes nothing in the plain form: a raw blank ends the run
 * whether or not it is escaped, so `[a](../x\ ../../etc/passwd)` has the
 * destination `../x\` and the traversal after it keeps the scan — a link shape
 * whose destination ends at an escaped blank renders no link that could reach
 * outside the repo (#1354, fail toward detection). */
function markdownDestinationSpan(group: string): [number, number] | null {
  let start = 0;
  while (start < group.length && isMarkdownInlineBlank(group[start] ?? "")) start += 1;
  if (start >= group.length) return null;
  if (group[start] === "<") {
    for (let index = start + 1; index < group.length; index += 1) {
      const char = group[index] ?? "";
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === ">") return [start, index + 1];
      if (isMarkdownInlineBlank(char) || isControlCharacter(char)) return null;
    }
    return null;
  }
  let end = start;
  while (end < group.length) {
    const char = group[end] ?? "";
    if (isMarkdownInlineBlank(char)) break;
    if (isControlCharacter(char)) return null;
    end += 1;
  }
  return end > start ? [start, end] : null;
}

/** A `[` preceded by an odd number of backslashes is an escaped literal
 * bracket, not a link opener (CommonMark), so the link shape it starts is
 * literal text and keeps the ordinary scan (#1354). */
function escapedMarkdownLinkOpener(text: string, bracket: number): boolean {
  let backslashes = 0;
  for (let index = bracket - 1; index >= 0 && text[index] === "\\"; index -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function blankMarkdownNavDestinations(text: string): string {
  const codeSpans = inlineCodeSpans(text);
  return text.replace(MARKDOWN_INLINE_LINK_PATTERN, (...args: unknown[]) => {
    const match = args[0] as string;
    // The match offset is the second-to-last callback argument, because the
    // last one is the whole string. Reading it by position keeps this guard
    // correct if the link pattern ever gains a capture group, which would
    // otherwise shift the arguments and silence the code-span rule.
    const offset = args[args.length - 2] as number;
    // A link-shaped match that starts inside an inline code span is quoted
    // code, not a navigation link: it is left as-is, so the traversal literal
    // inside it keeps its ordinary semantics.
    if (codeSpans.some(([start, end]) => offset >= start && offset < end)) return match;
    // An escaped `\[` (or `\![`) opens no link, so nothing on its right is a
    // destination.
    const bracket = match.startsWith("!") ? offset + 1 : offset;
    if (escapedMarkdownLinkOpener(text, bracket)) return match;
    // The destination group is the paren group after the label's `]`: the
    // label itself may contain parentheses (`[docs (see ../x)](guide.md)`), so
    // the boundary is the `](` pair, not the first `(`.
    const open = match.lastIndexOf("](");
    const group = match.slice(open + 2, match.length - 1);
    const span = markdownDestinationSpan(group);
    if (span === null) return match;
    const destination = group.slice(span[0], span[1]);
    if (!isRelativeNavigationDestination(destination)) return match;
    return (
      match.slice(0, open + 2 + span[0]) +
      " ".repeat(span[1] - span[0]) +
      match.slice(open + 2 + span[1])
    );
  });
}

/** The inline code spans of a line, as [start, end) index ranges. A backtick
 * run opens a span and the NEXT run of EXACTLY the same length closes it; a
 * run with no such partner is literal text. The discount is a prose rule, so
 * a link-shaped match inside a code span is quoted code and keeps its
 * ordinary scan semantics — the code-span reading fails toward detection. */
function inlineCodeSpans(text: string): [number, number][] {
  const runs: { start: number; length: number }[] = [];
  const pattern = /`+/g;
  let match = pattern.exec(text);
  while (match !== null) {
    runs.push({ start: match.index, length: match[0].length });
    match = pattern.exec(text);
  }
  const spans: [number, number][] = [];
  let open: { start: number; length: number } | null = null;
  for (const run of runs) {
    if (open === null) {
      open = run;
      continue;
    }
    // A run of a different length cannot close the span: it is its content.
    if (run.length !== open.length) continue;
    spans.push([open.start, run.start + run.length]);
    open = null;
  }
  return spans;
}

/** One step of the Markdown fence state machine for a single diff stream: is
 * this line code, and what fence (if any) is open afterwards. With no open
 * fence, a fence-shaped line is an opener — but a BACKTICK fence whose info
 * string contains a backtick is not an opener (CommonMark), so it stays
 * ordinary content. With an open fence, a closer repeats the SAME character,
 * is at least as long as the opener's run, and has nothing but whitespace
 * after it; a fence-shaped line with the other character neither closes the
 * open fence nor opens a second one — it is ordinary content inside the open
 * fence, so the block stays open. */
function markdownFenceStep(
  content: string,
  open: MarkdownFence | null,
): { isCode: boolean; open: MarkdownFence | null } {
  const match = MARKDOWN_FENCE_PATTERN.exec(content);
  if (open === null) {
    if (match === null) return { isCode: false, open: null };
    const run = match[1] ?? "";
    const info = content.slice(match[0].length);
    if (run.startsWith("`") && info.includes("`")) return { isCode: false, open: null };
    return { isCode: true, open: { char: run[0] ?? "`", length: run.length } };
  }
  if (match === null) return { isCode: true, open };
  const run = match[1] ?? "";
  if (run[0] !== open.char || run.length < open.length) return { isCode: true, open };
  if (content.slice(match[0].length).trim() !== "") return { isCode: true, open };
  return { isCode: true, open: null };
}

/** Which chunk lines are Markdown PROSE, per line. A `+` line belongs to the
 * NEW file only, a `-` line to the OLD file only, and a context line to BOTH,
 * so one fence state is tracked per stream. A context line is prose only when
 * BOTH streams say prose: disagreement is read as code, the conservative
 * direction (more scrutiny, never fewer). A line with no diff marker (a hunk
 * header, an index line) is not content, and the fence state carries across
 * it, so a fence opened in one hunk still covers the next. The discount is a
 * prose rule: code contexts keep their ordinary scan and fail toward
 * detection. */
function markdownProseLines(lines: readonly string[]): boolean[] {
  // A line with no diff marker is not content, and it keeps the prose view:
  // git prints the section heading after the second `@@`, and that heading is
  // file text, so a navigation link in it is navigation like any other.
  const prose: boolean[] = new Array(lines.length).fill(true);
  let openNew: MarkdownFence | null = null;
  let openOld: MarkdownFence | null = null;
  lines.forEach((line, index) => {
    const marker = diffMarker(line);
    if (marker === "\u0000") return;
    const content = line.slice(1);
    let newCode = false;
    let oldCode = false;
    if (marker === "+" || marker === " ") {
      const step = markdownFenceStep(content, openNew);
      openNew = step.open;
      newCode = step.isCode;
    }
    if (marker === "-" || marker === " ") {
      const step = markdownFenceStep(content, openOld);
      openOld = step.open;
      oldCode = step.isCode;
    }
    prose[index] = !newCode && !oldCode;
  });
  return prose;
}

/** The symlink-operation class name, shared with `symlinkCodeView`, which
 * decides what counts as executable text for it (#1331). */
const SYMLINK_SENSITIVE_CLASS = "symlink_sensitive";

const PATH_HANDLING_CONTENT_CLASSES: readonly (readonly [string, readonly RegExp[]])[] = [
  // Explicit traversal literals (outside specifiers/anchor calls).
  ["traversal_literal", [PATH_TRAVERSAL_PATTERN]],
  // Path normalization / sanitization / containment logic: identifier-shaped
  // sanitize/validate/check vocabulary (kept from #720) plus the containment
  // and normalization APIs (`commonpath`, `is_relative_to`, `realpath`,
  // `abspath`, `normpath`, safe-join variants) that appear almost exclusively
  // in real boundary checks. Trusted anchor calls are neutralized before this
  // scans, so `os.path.realpath(__file__)` bookkeeping does not fire.
  ["path_containment_or_sanitization", [
    /sanitize[\w]*path|path[\w]*sanitize|clean[\w]*path|safe[\w]*path|path[\w]*safe/i,
    /validate[\w]*path|path[\w]*valid|check[\w]*path|path[\w]*check/i,
    /commonpath|is_relative_to/i,
    /realpath|abspath|normpath/i,
    /safe[_\w]*join|safejoin/i,
  ]],
  // Archive extraction: zip-slip surfaces. Member names are attacker-
  // influenceable even when the archive path itself is constant.
  ["archive_extraction", [
    /extractall|unpack_archive|safe_extract/i,
    /\b(?:zipfile|tarfile)\b/i,
    /\b(?:ZipFile|TarFile)\b/i,
    /\bunzip\s*\(/i,
  ]],
  // Symlink-sensitive filesystem operations. A recognised self-location
  // `readlink` (#1034) is blanked before this scan runs. Quoted text is inert
  // data for this class too (#1331), but through `symlinkCodeView`, which
  // recovers the executable command forms that live inside quote-shaped
  // syntax rather than dropping the whole span.
  [SYMLINK_SENSITIVE_CLASS, [
    /symlink|readlink|lstat|follow_symlinks|O_NOFOLLOW/i,
  ]],
  // Identifier-shaped path references (`filepath`) — variables and
  // identifiers named after the path they denote. More specific than the
  // removed `pathlib`/`os.path` mention patterns and kept deliberately.
  // `pathname` is handled separately below (PATHNAME_IDENTIFIER_PATTERN):
  // unlike `filepath`, it has a common non-filesystem meaning (a WHATWG
  // URL's `.pathname`, `location.pathname`) that is syntactically identical
  // to a path variable named `pathname` (#854/#871).
  ["path_reference_identifier", [/filepath/i]],
];

/** #871 follow-up: `pathname` alone (`url.pathname`, `const pathname = ...`)
 * is exactly as likely to be a WHATWG URL component as a filesystem path —
 * #854's false positive was `const pathname = base.pathname.replace(...)` in
 * a network client with no filesystem access at all. #749's own principle
 * ("path handling requires a real untrusted-PATH surface") says a bare
 * mention is not that surface. It only counts as the
 * path_reference_identifier signal when the same file/hunk ALSO shows
 * evidence of a filesystem/path-construction API — the same head vocabulary
 * PATH_CONSTRUCTION_HEADS recognizes (fs.*, path.join/resolve, open/fopen,
 * readFile, os.path.*, Path(...), send_file, shutil.*, ...). A file that
 * only ever touches URLs (#854's shape) never shows that evidence, so
 * `pathname` never fires there; a file that also does real path
 * construction keeps the signal. This is deliberately coarser than the
 * per-call operand scan used elsewhere (file-wide, not call-scoped) — it is
 * a permissive gate that only ever makes `pathname` fire LESS often, so the
 * imprecision only trades in the safe direction. */
const PATHNAME_IDENTIFIER_PATTERN = /\bpathname\b/i;

/** Path construction heads: a callee that opens a filesystem-path
 * construction call. The untrusted-source scan reads ONLY the call's
 * argument list — extracted with the balanced-paren scanner at ANY nesting
 * depth — never the assignment LHS, trailing comments, or sibling
 * statements, so incidental lexical words outside the construction cannot
 * donate a token. Heads are (pattern, flags, isPathlib) triples; the pathlib
 * constructor stays case-sensitive (case-insensitive `path(` would match
 * method names) and is the only head whose operands continue through `/`
 * division chaining (pathlib's path-join operator). */
const PATH_CONSTRUCTION_HEADS: readonly (readonly [string, string, boolean])[] = [
  ["os\\.path\\.(?:join|normpath|realpath|abspath|relpath|commonpath)", "i", false],
  ["\\bpath\\.(?:join|resolve|normalize|dirname|basename)", "i", false],
  ["\\bjoinpath", "i", false],
  ["\\bfilepath\\.\\w+", "i", false],
  ["\\b(?:open|fopen)", "i", false],
  ["\\b(?:readFile|writeFile|readFileSync|writeFileSync|appendFile|createReadStream|createWriteStream|openSync)", "i", false],
  ["\\b(?:send_file|send_from_directory|sendFile|FileResponse|serveStatic|FileServer|StaticFiles)", "i", false],
  ["\\bshutil\\.(?:copy|copy2|copyfile|copytree|move|rmtree|unpack_archive)", "i", false],
  ["\\bos\\.(?:mkdir|makedirs|unlink|rename|remove)", "i", false],
  ["\\bPath", "", true],
];

const PATH_CONSTRUCTION_HEAD_PATTERNS: readonly { pattern: RegExp; isPathlib: boolean }[] =
  PATH_CONSTRUCTION_HEADS.map(([head, flags, isPathlib]) => ({
    pattern: new RegExp(`${head}\\s*\\(`, `${flags}g`),
    isPathlib,
  }));

/** #871 follow-up: file-wide (not call-scoped) existence check for "this file
 * touches a filesystem/path-construction API somewhere" — see
 * PATHNAME_IDENTIFIER_PATTERN above. Built from the same head vocabulary as
 * PATH_CONSTRUCTION_HEADS but as a fresh, non-global regex (a `.test()` used
 * for existence-only, never `matchAll`, so no `lastIndex` state to leak
 * across calls, unlike PATH_CONSTRUCTION_HEAD_PATTERNS above). */
const FS_API_EVIDENCE_PATTERN = new RegExp(
  PATH_CONSTRUCTION_HEADS.map(([head]) => `(?:${head})\\s*\\(`).join("|"),
  "i",
);

/** Cap on continuation lines accumulated for one open construction call.
 * Continuation lines are operand-list text by construction (the call is
 * still open), so this is a boundedness horizon, not a precision filter. */
export const MAX_CONSTRUCTION_CONTINUATION_LINES = 8;

/** Values an attacker plausibly controls when they reach a filesystem path:
 * HTTP request data, user/model input, CLI arguments, and file-object names —
 * `.filename` ATTRIBUTE ACCESS (`file.filename`, `f.filename`) is the classic
 * unsafe-upload operand; a BARE `filename` identifier is deliberately NOT a
 * source (a trusted constant named filename flowing into a path is
 * bookkeeping, and the identifier reference alone is not proof of attacker
 * influence). Deliberately EXCLUDED: environment variables and process cwd —
 * env/config paths are operator-owned infrastructure (the PR #748 lesson: CI
 * scripts join env-provided output paths constantly and are not attacker
 * surfaces) — and `upload` directory vocabulary: `UPLOAD_DIR`/`uploads/`
 * names are ubiquitous in TRUSTED paths; the upload risk lives in the
 * filename operand, which has its own shape. */
const UNTRUSTED_SOURCE_PATTERNS: readonly RegExp[] = [
  /\brequest\b/i,
  /\breq\b/i,
  /\buser\b|\buser_/i,
  /\binput/i,
  /\bquery\b/i,
  /\bparams\b/i,
  /\bform\b|formdata/i,
  /\bpayload\b/i,
  /\bheaders?\b/i,
  /\bcookies?\b/i,
  /\bstdin\b/i,
  /\bargv\b/i,
  /\.\s*filename\b/i,
  /\boriginalname\b/i,
  /\buntrusted|\bunsanitized|\battacker/i,
  // #871 follow-up: a WHATWG URL's `.pathname` (or `.pathname =`) is an
  // untrusted URL component exactly like `.filename` is an untrusted upload
  // name — real when it reaches a filesystem/path-construction call
  // (`path.join(root, url.pathname)`), bookkeeping-adjacent noise otherwise.
  // Property-access-only, like `.filename` above: a bare `pathname`
  // identifier is not itself proof of an untrusted URL component.
  /\.\s*pathname\b/i,
];

/** Test/fixture file conventions, cross-language. Signals found only in test
 * files are fixture construction ("static paths under test directories"),
 * not a shippable untrusted-path surface; they are discounted (recorded in
 * provenance as `diff_test_file`, never fire). */
const TEST_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:tests?|testing|spec|specs|__tests__|fixtures?|testdata)\//i,
  /(?:^|\/)(?:conftest\.py|test_[^/]*\.py|[^/]*_test\.(?:py|go|rs|rb|java|kt|cs)|[^/]*\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts))$/i,
];

function isTestPath(path: string): boolean {
  /** True when a file path follows test/fixture conventions. */
  return matchesAny(path, TEST_FILE_PATTERNS);
}

/** Bounded unified-diff chunk header: `diff --git a/<path> b/<path>`. Used to
 * attribute diff content to the file it belongs to so test-file signals can
 * be discounted. Diffs without git headers (raw synthetic text) form a single
 * chunk with an unknown file, which is treated conservatively as non-test. */
const DIFF_GIT_HEADER = /^diff --git a\/(\S+) b\/(\S+)\s*$/;

function splitDiffChunks(diffText: string): [string | null, string[]][] {
  /** Split a unified diff into (filePathOrNull, lines) chunks on
   * `diff --git` headers. Best-effort: a header line whose paths cannot be
   * parsed is kept as content (conservative mis-attribution only ever keeps
   * scrutiny, never drops it). */
  const chunks: [string | null, string[]][] = [];
  let currentFile: string | null = null;
  let current: string[] = [];
  for (const line of diffText.split("\n")) {
    const m = DIFF_GIT_HEADER.exec(line);
    if (m) {
      if (current.length > 0) chunks.push([currentFile, current]);
      currentFile = m[2] ?? null;
      current = [];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) chunks.push([currentFile, current]);
  return chunks;
}

/** Provenance bounds: attacker-controlled diff text is never emitted raw or
 * unbounded. Samples are control-character-free bounded line excerpts; counts
 * are capped so a pathological diff cannot flood the artifact. */
export const MAX_PATH_SIGNALS = 8;
export const MAX_PATH_FILES = 8;
export const MAX_PATH_SAMPLES = 3;
export const MAX_PATH_SAMPLE_CHARS = 160;

function pathSample(line: string): string {
  /** Bounded, control-character-free excerpt of a matched line. */
  let cleaned = "";
  for (const ch of line) {
    const code = ch.codePointAt(0) ?? 0;
    cleaned += code < 0x20 || code === 0x7f ? " " : ch;
  }
  return cleaned.trim().slice(0, MAX_PATH_SAMPLE_CHARS);
}

function symlinkSample(raw: string, ownView: string, view: string, patterns: readonly RegExp[]): string {
  /** #1335: the symlink view can match a run CARRIED from a following line —
   * an exec call's argument list past the line break, or argv moved one
   * element per line — where the line being scanned alone would record an
   * excerpt that never contains the matched token (the pre-#1331 scan
   * sampled the argv line itself, because that line matched on its own).
   * The excerpt is redirected to the carried run ONLY when the scanned line
   * cannot explain the hit itself: `ownView` is the same code view computed
   * over the scanned line ALONE, so it keeps that line's own recovery —
   * backtick, command substitution, argv-position token — whose raw excerpt
   * already shows both the token and the construct that fired, and
   * redirecting there would drop the diff marker and leave a bare token
   * that reads like the inert value-position form #1331 just stopped
   * firing; and it drops the inert text the fired view drops too (quotes,
   * comments, trusted scaffolding), so a mention the scan deliberately
   * discounts on the opener cannot pin the sample to the inert form while
   * the real trigger sits on a following line. The redirected excerpt obeys
   * the same bounds and sanitization as every other sample. Firing,
   * attribution, and the discount branches are untouched: sample text only.
   * SEARCH: every run of the scanned line's OWN recovery appears identically
   * inside `ownView` (same text, same joining newlines), so when `ownView`
   * misses, any run of the full view that matches is carried text by
   * construction. */
  if (!matchesAny(ownView, patterns)) {
    for (const run of view.split("\n")) {
      if (matchesAny(run, patterns)) return pathSample(run);
    }
  }
  return pathSample(raw);
}

/** Lexical view of a line for the code-only material classes: every quoted
 * span is removed (quote chars doubled, contents dropped — string contents,
 * interpolation included, are data, not code identifiers). Comments are NOT
 * handled here: the comment-free lines from `blankCommentSpans` are the sole
 * comment authority, so this runs only on text that has already been through
 * them. Keeping the quote characters is what makes removal non-adjacent, so
 * stripping can never spell a token that was not already there; that guarantee
 * is what the #1331 containment argument below relies on, and the span rule is
 * shared with `quotedSpanEnd`. */
function stripQuotedSpans(line: string): string {
  const out: string[] = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i] ?? "";
    if (ch === "'" || ch === '"' || ch === "`") {
      const close = quotedSpanEnd(line, i);
      out.push(ch + ch);
      i = close === null ? n : close + 1;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

/** #1331 exec-call heads: a call that EXECUTES text, so what it executes as
 * command text is recovered from its argument list even where it contains
 * prose-shaped whitespace. Two branches: an unambiguous command verb in ANY
 * position (`exec`, Go `exec.Command`, Java `Runtime.getRuntime().exec`,
 * `system`, `spawn…`, Ruby `Open3.capture*`), and a generic verb (`run`,
 * `call`, `check_output`, `Popen`) only behind a known exec module —
 * recognizing any `run(` would donate arbitrary prose. #1334 review round 4
 * names `popen` and `shell_exec` explicitly so a shell-string executor's
 * command string is recovered wherever it is spelled (the `Popen` branch
 * already covered `os.popen` case-insensitively; the bare spellings of both
 * heads did not match at all). Global: every exec call on a line contributes
 * the command text it executes. */
const EXEC_ARGV_HEAD_PATTERN = new RegExp(
  String.raw`(?:`
    + String.raw`(?:^|[^\w$])(?:exec|execl|execle|execlp|execv|execve|execvp|execvpe|execSync|execFile(?:Sync)?|system|popen|shell_exec|spawn\w*|command(?:Sync)?|capture\w*)`
    + String.raw`|\b(?:subprocess|child_process|execa|os|open3|syscall)\s*\.\s*(?:run|call|check_call|check_output|getoutput|getstatusoutput|Popen|exec\w*|spawn\w*|command(?:Sync)?|capture\w*)`
    + String.raw`)\s*\(`,
  "gi",
);

/** File types for which a backtick opens a STRING rather than a command: the
 * JavaScript family. Everywhere else this classifier reaches a backtick is
 * command substitution (shell, Ruby, Perl), and an unknown or extensionless
 * type recovers too — mistaking a shell substitution for a template literal
 * would hide a real operation, which is the wrong direction to fail in. */
const TEMPLATE_LITERAL_EXTENSIONS = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "mts", "cts", "json", "json5",
]);

/** File types whose quoted strings NEVER execute shell command substitution
 * while being evaluated: in these languages `$(...)` inside a quoted span is
 * inert data (#1331 review: Python `message = "$(readlink $1)"` must not
 * fire). The languages that DO evaluate `$(...)` at string-evaluation time —
 * the shell family and PowerShell — are not listed; nor are YAML, Makefile
 * and Dockerfile, whose string content is routinely handed to a shell
 * (JSON stays listed, following the backtick precedent already set in
 * `TEMPLATE_LITERAL_EXTENSIONS` — a data format whose strings are inert), and
 * an unknown or extensionless type recovers too — mistaking a shell
 * substitution for inert string data would hide a real operation, which is
 * the wrong direction to fail in. A string that a listed language passes
 * to a shell is still recovered by the exec-argument rule, which is
 * language-agnostic. */
const COMMAND_SUBSTITUTION_INERT_EXTENSIONS = new Set([
  ...TEMPLATE_LITERAL_EXTENSIONS,
  "py", "pyi", "pyw", "rb", "rake", "pl", "pm", "php", "go", "rs",
  "java", "kt", "kts", "scala", "swift", "cs", "c", "h", "cc", "cpp",
  "cxx", "hpp", "hh", "hxx", "m", "mm", "lua", "dart", "ex", "exs",
  "erl", "hrl", "hs", "jl", "r", "sql", "tcl", "vb",
]);

/** Bounds on the #1331 recovery work, because the scanned text is
 * attacker-controlled diff content. A line longer than the first bound scans
 * as the pre-#1331 view (detection kept, recovery not paid for); at most this
 * many characters are recovered per line, shared with an argument list carried
 * across lines; and at most this many exec calls per line contribute. Without
 * them, a single minified or hostile line of repeated unclosed `exec(` turns
 * the per-head walk into O(calls × line length) per line. */
const MAX_SYMLINK_SCAN_LINE_CHARS = 4000;
const MAX_SYMLINK_RECOVERED_CHARS = 4000;
const MAX_EXEC_HEADS_PER_LINE = 8;

/** Index of the quote that closes the span opening at `start`, or null when
 * it never closes. THE shared span rule: `stripQuotedSpans`, the argv-token
 * scan and the quote-aware paren walk must agree on where a string ends. */
function quotedSpanEnd(text: string, start: number): number | null {
  const quote = text[start] ?? "";
  let j = start + 1;
  while (j < text.length) {
    const ch = text[j] ?? "";
    if (ch === "\\" && j + 1 < text.length) {
      j += 2;
      continue;
    }
    if (ch === quote) return j;
    j += 1;
  }
  return null;
}

/** The quoted spans of `text` as RAW slices (escapes left as written, an
 * unterminated quote yields the remainder) with their open index and close
 * index (null when the span never closes), so a caller can judge the
 * position a span occupies. Rawness is what keeps the containment guarantee
 * of `symlinkCodeView` honest: a word that only exists once escapes are
 * unwrapped (`"sym\link"`) is not a signal. */
function quotedSpans(text: string): { text: string; open: number; close: number | null }[] {
  const spans: { text: string; open: number; close: number | null }[] = [];
  for (let i = 0; i < text.length; i++) {
    const quote = text[i];
    if (quote !== "'" && quote !== '"' && quote !== "`") continue;
    const close = quotedSpanEnd(text, i);
    spans.push({ text: text.slice(i + 1, close ?? text.length), open: i, close });
    if (close === null) break;
    i = close;
  }
  return spans;
}

/** Whether the whitespace-free quoted span opening at `open` (closing at
 * `close`, null when unterminated) sits where an argv/path TOKEN lives
 * (#1331 review: whitespace-free alone does not make quoted prose a token —
 * `raise RuntimeError("symlink")` is a diagnostic value). It does when it is
 * in list-element position — preceded by `[` or `,`, or followed by `,`
 * (`["readlink", user_path]` at any nesting or line break,
 * `exec.Command("readlink", p)`). The sole argument of a call, even carried
 * to its own line by the formatter, is a value, not an argv element, and
 * stays inert; an argument that is NOT the sole one (`log("symlink",
 * level)`) keeps the token, the toward-detection direction. #1334 review
 * round 4 retired the earlier path-shaped rule (any span containing `/`): a
 * quoted constant path in non-argv position (`bin_path = "/usr/bin/readlink"`)
 * is trusted constant-path scaffolding — no execution, no untrusted source —
 * and the normative rule requires a real untrusted-path surface, so being
 * path-shaped adds nothing that list-element position does not already cover.
 * Exec calls recover their command text independently, so dropping
 * value-position tokens cannot hide a shell-string executor or an
 * interpreter operand. */
function isArgvPathTokenPosition(line: string, open: number, close: number | null): boolean {
  let j = open - 1;
  while (j >= 0 && (line[j] === " " || line[j] === "\t")) j -= 1;
  const prev = line[j];
  if (prev === "[" || prev === ",") return true;
  let k = (close ?? line.length - 1) + 1;
  while (k < line.length && (line[k] === " " || line[k] === "\t")) k += 1;
  return line[k] === ",";
}

/** Quote-aware paren walk: the index of the `)` that brings `depth` to zero
 * (null when the text ends with the call still open) plus the depth the text
 * leaves behind, so a caller can continue on the next line. A paren inside a
 * quoted span is command text rather than call structure, so
 * `["bash", "-c", "echo )", "readlink -f x"]` never closes the call early. */
function scanCallDepth(text: string, depth: number, start = 0): { close: number | null; depth: number } {
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const close = quotedSpanEnd(text, i);
      i = close === null ? text.length : close;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth <= 0) return { close: i, depth };
    }
  }
  return { close: null, depth };
}

/** The argument-list text of an exec call whose `(` is still open at the end
 * of `index`: the opening line's remainder plus the following lines up to the
 * balanced closer, within `MAX_CONSTRUCTION_CONTINUATION_LINES` — the same
 * bound `constructionOperandSpans` gives an open construction call — and
 * within `maxChars`, so the walk stays bounded even when the closer never
 * comes. Auto-formatted argv is therefore still read as the call's content. */
function openCallArgumentText(
  lines: string[],
  index: number,
  argsStart: number,
  maxChars: number,
): string {
  let depth = 1;
  let size = 0;
  const parts: string[] = [];
  const limit = Math.min(lines.length, index + 1 + MAX_CONSTRUCTION_CONTINUATION_LINES);
  for (let i = index; i < limit; i++) {
    const text = (lines[i] ?? "").slice(i === index ? argsStart : 0);
    const scanned = scanCallDepth(text, depth);
    depth = scanned.depth;
    parts.push(scanned.close === null ? text : text.slice(0, scanned.close));
    size += text.length;
    if (scanned.close !== null || size >= maxChars) break;
  }
  return parts.join("\n");
}

/** #1334 review: heads whose FIRST argument is a shell command STRING rather
 * than an argv list — `os.system`/`popen`, `subprocess.getoutput`/
 * `getstatusoutput`, `shell_exec`, Ruby `Open3.capture*`, and the Node
 * spellings (`exec`, `execSync`, anything `execa.*`) whose string argument is
 * handed to a shell. The list-form `subprocess` heads (`run`, `call`,
 * `check_*`, `Popen`) count only behind an explicit `shell=True`/`shell:
 * true` marker: without it the first argument is the program name or a
 * staged-command variable, and reading a whitespace-containing string there
 * as command text would re-admit exactly the inert prose this class just
 * stopped firing. `execFile`/`spawn` stay argv: their string arguments are
 * operands, and Node `spawn` never invokes a shell. */
const SHELL_STRING_MARKER_PATTERN = /\bshell\s*[=:]\s*(?:True|true)\b/;

function isShellStringHead(callee: string, args: string): boolean {
  const last = callee.split(".").pop()?.trim() ?? "";
  if (last === "popen") return true;
  if (/^(?:system|getoutput|getstatusoutput|shell_exec|execa|exec|execSync|capture\w*)$/i.test(last)) return true;
  if (/^(?:run|call|check_call|check_output|Popen)$/i.test(last)) {
    return SHELL_STRING_MARKER_PATTERN.test(args);
  }
  return /^execa\./i.test(callee);
}

/** Programs whose argv turns a following flag's argument into executed
 * command text: the shell family plus the Windows interpreters. */
const SHELL_INTERPRETER_TOKENS = new Set([
  "sh", "bash", "dash", "zsh", "ksh", "csh", "tcsh", "fish", "cmd", "powershell", "pwsh",
]);

function isShellInterpreterToken(token: string): boolean {
  const base = token.replace(/\.exe$/i, "").split("/").pop() ?? "";
  return SHELL_INTERPRETER_TOKENS.has(base.toLowerCase());
}

/** An interpreter command token anywhere in the argument list before the
 * flag — bare or quoted, path-prefixed (`/bin/sh`) — so a wrapper argv
 * (`["timeout", "5", "bash", "-c", …]`, `["sudo", "bash", "-c", …]`) still
 * hands its flag's operand to an interpreter (#1334 review round 3). */
function hasInterpreterToken(args: string): boolean {
  for (const { text } of quotedSpans(args)) {
    if (isShellInterpreterToken(text.trim())) return true;
  }
  return /\b(?:sh|bash|dash|zsh|ksh|csh|tcsh|fish|cmd|powershell|pwsh)\b/i.test(stripQuotedSpans(args));
}

/** The interpreter flags whose argument is a command line (`sh -c`,
 * `cmd /c`, PowerShell `-Command`). The flag may be a quoted argv element
 * (`"-c"`), which is consumed whole so the remainder after it starts outside
 * the string; the bare spelling carries no quote context and can match
 * inside string data — a toward-detection direction, still a raw slice.
 * Matched only inside already-recovered command contexts and
 * behind a recognized interpreter token — at the raw line level `-c` is
 * ambiguous (`grep -c "symlink"` counts matches, it executes nothing), so
 * the line-level scan never elevates on it. */
const INTERPRETER_FLAG_PATTERN =
  /(?:^|(?<=[^\w-]))(?:"(?:-c|\/c|-Command)"|'(?:-c|\/c|-Command)'|-c|\/c|-Command)(?![\w-])/i;

/** Bound on command-text recovery nesting: a line's executed command strings
 * are the first execution level below it, and a command string's own
 * interpreter flags are the second. Deeper nesting keeps only the unwrapped
 * text's quoted-data-stripped view, which can only fire. */
const MAX_COMMAND_RECOVERY_DEPTH = 2;

/** First top-level argument of an argument-list text: up to the first comma
 * no bracket, brace or quoted span shelters, so `["a", "b"]` and
 * `"cmd" + p` stay one argument while `os.popen(cmd, "r")` splits. */
function firstTopLevelArg(args: string): string {
  let depth = 0;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const close = quotedSpanEnd(args, i);
      i = close === null ? args.length : close;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth <= 0) return args.slice(0, i);
      depth -= 1;
    } else if (ch === "," && depth <= 0) return args.slice(0, i);
  }
  return args;
}

/** The code view of text a call executes as a shell command: the host-level
 * quoted spans are the boundary between the host language and the command
 * line, so their CONTENTS are the command text and are unwrapped; inside the
 * command line the same quoted-data rule applies one level down — quoted
 * prose stays inert (`echo 'too many symlink levels'` executes no symlink
 * operation), while command substitution and backticks are evaluated by the
 * shell that receives the text regardless of the host file kind. At the
 * depth cap only the unwrapped text's quoted-data-stripped view is kept —
 * the quote stays the data marker at every level (#1334 review round 3:
 * keeping raw text there let quoted prose fire again one nesting level
 * down). */
function commandTextView(text: string, depth: number, keep: (part: string) => void): void {
  let unwrapped = "";
  let last = 0;
  for (const { text: content, open, close } of quotedSpans(text)) {
    unwrapped += `${text.slice(last, open)}\n${content}\n`;
    last = close === null ? text.length : close + 1;
  }
  unwrapped += text.slice(last);
  keep(depth >= MAX_COMMAND_RECOVERY_DEPTH ? stripQuotedSpans(unwrapped) : symlinkCodeView([unwrapped], 0, true, true, depth));
}

/** #1331 code view for the symlink class: quoted text is inert DATA, so a
 * diagnostic string (`raise SystemExit("too many symlink levels")`,
 * `echo "too many symlink levels" >&2`) stops creating path-handling
 * scrutiny — while the executable shapes that merely LOOK quoted are recovered
 * explicitly, which is what the issue requires instead of a blanket
 * `stripQuotedSpans`:
 *   - a whitespace-free quoted span in ARGV/PATH-TOKEN position is a token,
 *     never prose: in list-element position — preceded by `[`/`,` or
 *     followed by `,` (`["readlink", user_path]` at any nesting or line
 *     break, `exec.Command("readlink", p)`); a whitespace-free span in VALUE
 *     position — the sole argument of a call, `raise
 *     RuntimeError("symlink")` — is diagnostic data and stays inert
 *     (#1331 review); a quoted constant path in non-argv position
 *     (`bin_path = "/usr/bin/readlink"`) is trusted constant-path
 *     scaffolding and stays inert too (#1334 review round 4 retired the
 *     path-shaped rule — an untrusted-path surface is required);
 *   - a command substitution executes its contents, quoted or not, in the
 *     file kinds whose language evaluates it: `target="$(readlink "$1")"`
 *     in shell (and PowerShell), gated by
 *     `COMMAND_SUBSTITUTION_INERT_EXTENSIONS` (#1331 review: a Python string
 *     such as `message = "$(readlink $1)"` is inert data); outside the
 *     JavaScript family the backtick spelling too (shell, Ruby, Perl,
 *     extensionless scripts);
 *   - what a call EXECUTES as command text is recovered, not its whole
 *     argument list (#1334 review: `subprocess.check_output(["echo",
 *     "too many symlink levels"])` passes prose to echo — operand data): the
 *     first argument of a shell-string executor (`os.system`,
 *     `subprocess.getoutput`, Node `exec`, `execa.*`, list-form
 *     `subprocess` heads behind `shell=True`) is unwrapped to the command
 *     line it carries, an interpreter argv (`["bash", "-c", …]`) recovers
 *     its `-c` operand, and a whitespace-free first argument is the command
 *     token (`subprocess.run("readlink")`); within recovered command text
 *     the same quoted-data rule applies one level down, with substitution
 *     and backticks evaluated because the receiving context is a shell;
 * CONTAINMENT: every scanned run is a raw slice of this line or of this
 * call's own argument list, and runs are never concatenated adjacently
 * (`stripQuotedSpans` keeps the quote characters, recovered runs are joined
 * with newlines, unwrapped command contents are carried on their own
 * lines), so the class's match set stays a SUBSET of the pre-#1331 chunk
 * scan — a carried argument list is text of a following line that scan
 * already read unquoted. The precision correction can drop signals but
 * cannot invent one.
 * DECLARED LIMITS, all in the concealment direction: whitespace-containing
 * quoted text behind a call `EXEC_ARGV_HEAD_PATTERN` does not recognize
 * (`runner.run("readlink -f " + p)`, pinned in the tests) — the same rule
 * covers PowerShell `Invoke-Expression "readlink -f $p"`, a whitespace-
 * containing command string behind a list-form exec head with no shell
 * marker (`subprocess.run("readlink -f x")`; the `shell=True` spelling
 * still fires), an argv list staged in a whitespace-containing variable
 * before `subprocess.run(args)` (a whitespace-free staged list is a
 * `[`-position token and still fires), and a shell command staged the same
 * way — bare or whitespace-containing — and invoked later as `$cmd`, since
 * linking those statements is the taint tracking this model refuses to be
 * (`cmd = "readlink"` no longer fires: a value-position token is prose, so
 * a staged command reads like one); a whitespace-free span that is the sole
 * argument of a non-exec call, on the line or carried to its own line by
 * the formatter (`runner.run("readlink")`); and — the concealment family
 * the unrecognized-head rule already declared, widened by the
 * value-position rule — a whitespace-free quoted command word inside a
 * whitespace-separated argv the head pattern does not name
 * (`sudo "readlink" "$1"`, `find . -exec "readlink" {} \;`): list-element
 * position is comma-modeled, so shell-style whitespace argv conceals it —
 * and comma-modeled position also keeps a whitespace-free single-word
 * operand of a non-symlink program (`["echo", "readlink"]`) firing, since
 * argv tokens are position-modeled, not program-modeled; the tail of an
 * open exec call longer than `MAX_CONSTRUCTION_CONTINUATION_LINES` or
 * `MAX_SYMLINK_RECOVERED_CHARS`; the `(MAX_EXEC_HEADS_PER_LINE + 1)`-th exec
 * call of one line, which cannot contribute once its predecessors consumed
 * the head budget — predecessors that, since round 4 names `popen` and
 * `shell_exec` explicitly, include quoted prose that merely mentions a head
 * spelling (eight `log("popen(x)")` calls starve a real exec call later on
 * the line), a widening of this declared family the explicit spellings
 * bought; command text nested deeper than
 * `MAX_COMMAND_RECOVERY_DEPTH`, kept only as their quoted-data-stripped
 * view; a line
 * longer than `MAX_SYMLINK_SCAN_LINE_CHARS`, which keeps the pre-#1331 view
 * without the recovery; and a word that only exists after escapes are
 * unwrapped — which also keeps escaped INNER quotes
 * (`os.system("sh -c 'echo \"too many symlink levels\"'")`) visible one
 * nesting level down, since span pairing is lexical and unescaping escapes
 * to repair it would invent exactly such words. Unquoted words inside an
 * executed command string
 * (`os.system("echo too many symlink levels")`) still fire — unquoted text
 * was always code-level in the pre-#1331 scan, and the quote is the data
 * marker at every execution level. Comments are handled upstream:
 * `blankCommentSpans` is the sole comment authority. */
function symlinkCodeView(
  lines: string[],
  index: number,
  backtickIsCommand: boolean,
  substitutionIsCommand: boolean,
  depth = 0,
): string {
  const line = lines[index] ?? "";
  // A minified, generated or hostile over-long line keeps the pre-#1331 view:
  // scanning it as-is can only fire, and the per-head walks below stay bounded.
  if (line.length > MAX_SYMLINK_SCAN_LINE_CHARS) return line;
  const recovered: string[] = [];
  let budget = MAX_SYMLINK_RECOVERED_CHARS;
  const keep = (text: string): void => {
    if (text === "" || budget <= 0) return;
    recovered.push(text.length <= budget ? text : text.slice(0, budget));
    budget -= Math.min(text.length, budget);
  };
  for (let i = 0; i < line.length && budget > 0; i++) {
    if (substitutionIsCommand && line[i] === "$" && line[i + 1] === "(") {
      const { close } = scanCallDepth(line, 1, i + 2);
      keep(line.slice(i + 2, close ?? line.length));
      if (close === null) break;
      i = close;
      continue;
    }
    if (backtickIsCommand && line[i] === "`") {
      const close = quotedSpanEnd(line, i);
      keep(line.slice(i + 1, close ?? line.length));
      if (close === null) break;
      i = close;
    }
  }
  let heads = 0;
  for (const head of line.matchAll(EXEC_ARGV_HEAD_PATTERN)) {
    if (heads >= MAX_EXEC_HEADS_PER_LINE || budget <= 0) break;
    heads += 1;
    const argsStart = head.index + head[0].length;
    const { close } = scanCallDepth(line, 1, argsStart);
    const args = close === null
      ? openCallArgumentText(lines, index, argsStart, budget)
      : line.slice(argsStart, close);
    // #1334 review: only what the call executes as command text is
    // recovered. A shell-string executor's first argument IS the command
    // line; an argv call contributes its command token and — when an
    // interpreter token precedes the command flag (#1334 review round 3:
    // wrappers such as `["timeout", "5", "bash", "-c", …]` count) — the
    // flag's command operand, never its operand arguments.
    const callee = head[0].replace(/\s*\($/, "").replace(/^[^\w$]+/, "");
    if (isShellStringHead(callee, args)) {
      commandTextView(firstTopLevelArg(args), depth + 1, keep);
      continue;
    }
    const commandSpan = quotedSpans(args)[0];
    if (commandSpan) {
      const token = commandSpan.text.trim();
      if (!/\s/.test(token)) keep(token);
    }
    if (depth < MAX_COMMAND_RECOVERY_DEPTH) {
      const flag = INTERPRETER_FLAG_PATTERN.exec(args);
      if (flag && hasInterpreterToken(args.slice(0, flag.index))) {
        commandTextView(args.slice(flag.index + flag[0].length), depth + 1, keep);
      }
    }
  }
  for (const { text: span, open, close } of quotedSpans(line)) {
    const token = span.trim();
    if (token !== "" && !/\s/.test(token) && isArgvPathTokenPosition(line, open, close)) {
      keep(token);
      continue;
    }
    // Inside an already-recovered command line, a quoted span directly after
    // an interpreter's command flag is that flag's command operand
    // (`os.system("sh -c 'readlink -f x'")`) — executed text, not data. The
    // word before the flag must name the interpreter (#1334 review round 3:
    // `grep -c "…"`, `cut -c "…"` count or cut, they execute nothing). At
    // the raw line level `-c` never elevates: it is ambiguous there.
    if (depth >= 1 && depth < MAX_COMMAND_RECOVERY_DEPTH) {
      const before = line.slice(Math.max(0, open - 16), open).replace(/[ \t]+$/, "");
      if (/(?:^|[^\w.-])(?:-c|\/c|-Command)$/i.test(before)) {
        const word = (before
          .replace(/(?:-c|\/c|-Command)$/i, "")
          .replace(/[ \t]+$/, "")
          .split(/\s+/)
          .pop() ?? "").replace(/^[^\w./]+/, "");
        if (isShellInterpreterToken(word)) {
          commandTextView(span, depth + 1, keep);
        }
      }
    }
  }
  const code = stripQuotedSpans(line);
  return recovered.length === 0 ? code : `${code}\n${recovered.join("\n")}`;
}

/** Index of the `)` that closes a construction call opened `depth` paren
 * levels up, or null when the text ends with the call still open. Nested
 * parens are tracked, so a nested call closing inside the line never
 * terminates the scan early — only the paren that returns the depth to
 * zero does. */
function balancedClose(text: string, depth: number, start = 0): number | null {
  for (let pos = start; pos < text.length; pos++) {
    const ch = text[pos];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth <= 0) return pos;
    }
  }
  return null;
}

/** Pathlib division chaining: after a complete `Path(...)` call, an operand
 * may continue through attribute/method chains and one or more `/`
 * path-join divisions (`Path(__file__).parent / request.args['p']`).
 * Hand-scanned rather than a regex: the equivalent pattern is
 * backtrack-prone on adversarial input and the scanned text is
 * attacker-controlled PR diff content (CodeQL py/js redos). Returns the end
 * index (exclusive) of the tail, or null. */
function pathlibDivisionTail(line: string, start = 0): number | null {
  let i = start;
  const n = line.length;
  while (i < n && (line[i] === " " || line[i] === "\t")) i++;
  while (i < n && line[i] === ".") {
    let j = i + 1;
    while (j < n && /[\w\[\]]/.test(line[j] ?? "")) j++;
    if (j === i + 1) return null; // a bare `.` with no name is not a chain link
    i = j;
    if (i < n && line[i] === "(") {
      const k = line.indexOf(")", i + 1);
      if (k === -1) return null;
      i = k + 1;
    }
    while (i < n && (line[i] === " " || line[i] === "\t")) i++;
  }
  if (i < n && line[i] === "/") return i + 1;
  return null;
}

/** The operand text of the path-construction call(s) actually matched on line
 * `index`: complete one-level-nested argument lists, and — for a call left
 * open across the line break — the balanced continuation lines up to and
 * including the closing paren. Only call arguments are included: trailing
 * comments (already blanked in the comment-free lines this consumes —
 * `blankCommentSpans` is the sole comment authority) and sibling statements
 * after the closer are excluded, and nested parentheses are tracked so an
 * inner `)` never ends the scan while outer operands remain. Static quoted
 * literals are stripped before extraction. Empty string when the line
 * constructs no path. */
function constructionOperandSpans(lines: string[], index: number): string {
  const line = stripStaticStringLiterals(lines[index] ?? "");
  const spans: string[] = [];
  for (const { pattern, isPathlib } of PATH_CONSTRUCTION_HEAD_PATTERNS) {
    for (const m of line.matchAll(pattern)) {
      const close = balancedClose(line, 1, m.index + m[0].length);
      if (close === null) {
        // Open call: the continuation lines ARE the operand list. The
        // opening-line remainder's own paren balance seeds the depth
        // (`os.path.join(foo(`), so a nested call's `)` cannot close the
        // scan before later operands.
        const piece = line.slice(m.index + m[0].length);
        let depth = 1 + (piece.match(/\(/g) ?? []).length - (piece.match(/\)/g) ?? []).length;
        let accumulated = piece;
        for (let j = index + 1; j < Math.min(index + 1 + MAX_CONSTRUCTION_CONTINUATION_LINES, lines.length); j++) {
          const continuation = stripStaticStringLiterals(lines[j] ?? "");
          const c = balancedClose(continuation, depth);
          if (c === null) {
            accumulated += `\n${continuation}`;
            depth += (continuation.match(/\(/g) ?? []).length - (continuation.match(/\)/g) ?? []).length;
          } else {
            accumulated += `\n${continuation.slice(0, c + 1)}`;
            depth = 0;
            break;
          }
        }
        spans.push(accumulated);
      } else {
        let operand = line.slice(m.index + m[0].length, close + 1);
        if (isPathlib) {
          const tailEnd = pathlibDivisionTail(line, close + 1);
          if (tailEnd !== null) {
            operand += "/" + divisionOperand(line.slice(tailEnd));
          }
        }
        spans.push(operand);
      }
    }
  }
  return spans.join("\n");
}

/** One bounded path-handling signal: the matched class/category, its backing
 * (filename vs diff content vs discounted test-file content), attributed
 * files, and bounded line excerpts. */
export interface PathHandlingSignal {
  signal: string;
  source: "filename" | "diff" | "diff_test_file" | "filename_test_file" | "diff_comment" | "diff_nav_link";
  files: string[];
  samples: string[];
}

type SignalBucketKey = string; // `${signal}\u0000${source}`

function recordSignal(
  buckets: Map<SignalBucketKey, PathHandlingSignal>,
  signal: string,
  source: PathHandlingSignal["source"],
  file: string | null,
  sample: string | null,
): void {
  /** Merge one raw hit into a signal bucket (dedup by class + backing,
   * bounded file/sample lists, stable first-seen order). */
  const key: SignalBucketKey = `${signal}\u0000${source}`;
  let entry = buckets.get(key);
  if (entry === undefined) {
    if (buckets.size >= MAX_PATH_SIGNALS) return;
    entry = { signal, source, files: [], samples: [] };
    buckets.set(key, entry);
  }
  if (file && !entry.files.includes(file) && entry.files.length < MAX_PATH_FILES) {
    entry.files.push(file);
  }
  if (sample && !entry.samples.includes(sample) && entry.samples.length < MAX_PATH_SAMPLES) {
    entry.samples.push(sample);
  }
}

/** Bounded provenance for the path-handling signal model — why path handling
 * fired, and which signals were deliberately discounted: test-file backing
 * (`diff_test_file` / `filename_test_file`), prose mentions that survive
 * only inside a comment (`diff_comment`, #960), and parent-relative Markdown
 * navigation link destinations (`diff_nav_link`, #1354). */
export interface PathHandlingProvenance {
  fired: boolean;
  signals: PathHandlingSignal[];
  discounted: PathHandlingSignal[];
}

export function evaluatePathHandlingSignals(
  filenames: readonly string[],
  diffText: string,
): { fired: PathHandlingSignal[]; discounted: PathHandlingSignal[] } {
  /** Evaluate the #749 path-handling signal model.
   *
   * Returns `{fired, discounted}`: bounded signal lists. `fired` drives the
   * kind/flag/must_check; `discounted` records trusted-scaffolding and
   * test-file signals that were deliberately not allowed to fire, so a
   * future false positive is debuggable from the artifact alone. */
  const firedBuckets = new Map<SignalBucketKey, PathHandlingSignal>();
  const discountedBuckets = new Map<SignalBucketKey, PathHandlingSignal>();

  // 1) Filename-backed signals: identifier-shaped path vocabulary in the
  // changed-file list. Test-file hits are discounted.
  for (const name of filenames) {
    if (!matchesAny(name, PATH_HANDLING_FILENAME_PATTERNS)) continue;
    const isTest = isTestPath(name);
    recordSignal(
      isTest ? discountedBuckets : firedBuckets,
      "path_identifier_filename",
      isTest ? "filename_test_file" : "filename",
      name,
      null,
    );
  }

  // 2) Diff-content signals, attributed per chunk so test-file content can
  // be discounted. All classes scan neutralized text (trusted scaffolding
  // removed); only the untrusted-join class adds the ±1-line window.
  // A chunk without a git-header filename (headerless/synthetic diff) can
  // still be discounted when EVERY changed file is a test file — the whole
  // diff is then test content. Mixed or unknown file sets fire
  // conservatively.
  const allFilesAreTests =
    filenames.length > 0 && filenames.every((name) => isTestPath(name));
  for (const [chunkFile, lines] of splitDiffChunks(diffText)) {
    if (lines.length === 0) continue;
    // A headerless chunk has no language of its own; fall back to the single
    // changed file when there is exactly one, and blank nothing otherwise.
    const chunkPath = chunkFile ?? (filenames.length === 1 ? filenames[0] ?? null : null);
    const commentFree = blankCommentSpans(lines, chunkPath);
    const neutralized = neutralizeChunkLines(commentFree, chunkPath);
    const isTest =
      chunkFile !== null ? isTestPath(chunkFile) : allFilesAreTests;
    const buckets = isTest ? discountedBuckets : firedBuckets;
    const source: PathHandlingSignal["source"] = isTest ? "diff_test_file" : "diff";

    // Documentation-only chunks carry no executable context. A headerless
    // chunk is treated like the test discount: docs-skip only when EVERY
    // changed file is documentation; mixed or unknown sets stay
    // conservative (lexical classes still scan).
    const isDocumentation =
      chunkFile !== null
        ? isDocumentationPath(chunkFile)
        : filenames.length > 0 && filenames.every((name) => isDocumentationPath(name));

    // #1354: the navigation-link discount is a PROSE rule and a MARKDOWN
    // rule, so it applies only to Markdown prose lines. Fenced example
    // content is code and keeps the ordinary traversal semantics; other
    // documentation types keep the ordinary scan entirely.
    const navLinkMarkdown =
      chunkFile !== null
        ? isDocumentationPath(chunkFile) && isMarkdownPath(chunkFile)
        : filenames.length > 0 &&
          filenames.every((name) => isDocumentationPath(name) && isMarkdownPath(name));
    const proseLines = navLinkMarkdown ? markdownProseLines(lines) : null;

    // #1331: a backtick opens a command substitution except in the JavaScript
    // family; `$(...)` executes only where the language evaluates it at
    // string-evaluation time (shell family, PowerShell — see
    // COMMAND_SUBSTITUTION_INERT_EXTENSIONS). A chunk with no file type of
    // its own recovers for both, because unknown state must fail toward
    // detection rather than read a substitution as a template literal.
    const backtickIsCommand =
      chunkPath === null || !TEMPLATE_LITERAL_EXTENSIONS.has(fileKindToken(chunkPath));
    const substitutionIsCommand =
      chunkPath === null || !COMMAND_SUBSTITUTION_INERT_EXTENSIONS.has(fileKindToken(chunkPath));

    for (const [className, patterns] of PATH_HANDLING_CONTENT_CLASSES) {
      const codeOnly = LEXICAL_CODE_ONLY_CLASSES.has(className);
      if (codeOnly && isDocumentation) continue;
      // Each class gets its own view of the same comment-free text: the
      // lexical classes drop every quoted span, the symlink class drops them
      // only where they are inert data (#1331), the rest scan as-is.
      const symlinkClass = className === SYMLINK_SENSITIVE_CLASS;
      const traversalClass = className === "traversal_literal";
      const navLinkScope = traversalClass && proseLines !== null;
      let fired = false;
      for (let index = 0; index < neutralized.length; index++) {
        const raw = lines[index] ?? "";
        // commentFree is the sole comment authority; the code views only
        // additionally handle quoted spans.
        const base = neutralized[index] ?? "";
        // #1354: the navigation-link discount applies to Markdown prose
        // lines only. A fenced or inline-code line scans unblanked, exactly
        // like an executable file, and so does a non-Markdown documentation
        // file.
        const prose = proseLines === null ? false : (proseLines[index] ?? false);
        const scanLine = codeOnly
          ? stripQuotedSpans(base)
          : symlinkClass
            ? symlinkCodeView(neutralized, index, backtickIsCommand, substitutionIsCommand)
            : navLinkScope && prose
              ? blankMarkdownNavDestinations(base)
              : base;
        if (matchesAny(scanLine, patterns)) {
          if (!fired) {
            recordSignal(
              buckets,
              className,
              source,
              chunkFile,
              symlinkClass
                ? symlinkSample(
                    raw,
                    symlinkCodeView([neutralized[index] ?? ""], 0, backtickIsCommand, substitutionIsCommand),
                    scanLine,
                    patterns,
                  )
                : pathSample(raw),
            );
            fired = true;
          }
          continue;
        }
        // #1354: a hit that survives outside comments but is suppressed only
        // by the navigation-link view is a Markdown nav destination, not a
        // traversal literal. Record it as discounted (never fired, never
        // silently dropped) so the decision is explainable from the artifact
        // alone. A code line is not prose: it must fire, not be discounted.
        if (
          navLinkScope && prose &&
          matchesAny(commentFree[index] ?? "", patterns) &&
          !matchesAny(blankMarkdownNavDestinations(commentFree[index] ?? ""), patterns)
        ) {
          recordSignal(discountedBuckets, className, "diff_nav_link", chunkFile, pathSample(raw));
          continue;
        }
        // #960: a hit that survives in the raw line but is gone once comments
        // are blanked is a prose mention, not a path surface. Record it as
        // discounted (never fired) so the neutralization is explainable from
        // the artifact alone, and so a future false positive is diagnosable
        // without reading classifier internals.
        if (matchesAny(commentFree[index] ?? "", patterns)) continue;
        if (matchesAny(raw, patterns)) {
          recordSignal(discountedBuckets, className, "diff_comment", chunkFile, pathSample(raw));
        }
      }
    }

    // #871 follow-up: `pathname` alone only counts as the
    // path_reference_identifier signal when this file/hunk also shows
    // filesystem/path-construction API evidence — otherwise it is exactly
    // as likely to be a WHATWG URL component (`url.pathname`,
    // `location.pathname`) as a filesystem path variable (#854/#749).
    if (!isDocumentation) {
      const fsEvidence = lines.some((_line, index) =>
        FS_API_EVIDENCE_PATTERN.test(stripQuotedSpans(commentFree[index] ?? "")),
      );
      if (fsEvidence) {
        for (let index = 0; index < neutralized.length; index++) {
          const scanLine = stripQuotedSpans(neutralized[index] ?? "");
          if (!PATHNAME_IDENTIFIER_PATTERN.test(scanLine)) continue;
          recordSignal(buckets, "path_reference_identifier", source, chunkFile, pathSample(lines[index] ?? ""));
          break;
        }
      }
    }

    // Untrusted-source join: the scan reads ONLY the operand text of the
    // construction call(s) matched on the line — never the assignment LHS,
    // comments, or sibling statements. Same-line construction with an
    // untrusted operand fires directly; adjacent lines fire only on a
    // one-hop def/use edge (the untrusted line's assignment target is used
    // inside the call's operands). Co-occurrence never fires.
    for (let index = 0; index < lines.length; index++) {
      const rawLine = lines[index] ?? "";
      const flowText = constructionOperandSpans(commentFree, index);
      if (!flowText) continue;
      if (matchesAny(flowText, UNTRUSTED_SOURCE_PATTERNS)) {
        recordSignal(buckets, "untrusted_source_join", source, chunkFile, pathSample(rawLine));
        continue;
      }
      for (const adjIndex of [index - 1, index + 1]) {
        if (adjIndex < 0 || adjIndex >= lines.length) continue;
        const target = untrustedAssignmentTarget(commentFree[adjIndex] ?? "");
        if (target && mentionsIdentifier(flowText, target)) {
          recordSignal(buckets, "untrusted_source_join", source, chunkFile, pathSample(rawLine));
          break;
        }
      }
    }
  }

  return { fired: [...firedBuckets.values()], discounted: [...discountedBuckets.values()] };
}

/** Path-handling kind rule: fires only when the signal model found a
 * material (non-discounted) untrusted-path surface. */
function isPathHandling(files: readonly ChangedFile[], diffText: string): boolean {
  return evaluatePathHandlingSignals(files.map((file) => file.filename), diffText).fired.length > 0;
}

/** Secret handling changes. */
const SECRET_HANDLING_PATTERNS: readonly RegExp[] = [
  new RegExp("(secret|credential|password|api.?key|private.?key|token)[_.-]?\\w*\\.(py|js|ts|go|rb|yaml|yml|json)$", "i"),
  /secrets?\.ya?ml$/,
  /vault|hashicorp|aws.?secrets/i,
  /base64\.(decode|encode)/i,
];

/** DB / migration changes. */
const DB_MIGRATION_PATTERNS: readonly RegExp[] = [
  /(migration|migrate|migrations?)/i,
  /schema\.(py|rb|ts|js|sql|prisma)$/i,
  new RegExp(`models?\\.${SRC_EXT}$`, "i"),
  /(entity|entities|repository)\.(java|kt|cs|ts)$/i,
  /\.sql$/i,
  /alembic|django.*migrat|sequelize|migrate_/i,
  /prisma\/schema\.prisma$/,
];

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

// ---------------------------------------------------------------------------
// Classification result
// ---------------------------------------------------------------------------

/** The typed canonical classification (#675). Consumers (routing, role
 * selection, corpus) receive this object — never a re-read of
 * `classification.json` with a subtly different schema. Internal fields are
 * camelCase (#669); the persisted artifact shape is produced only by
 * `classificationToArtifact`. */
export interface PRClassification {
  prKind: string;
  riskFlags: string[];
  riskFlagsWithFiles: Record<string, string[]>;
  /** Subset of (prKind + riskFlags) safe to drive smart-model routing:
   * linked-issue flags and any file-based signal backed by an actual changed
   * filename. Content-only pattern matches are excluded (#159). */
  routeSignals: string[];
  changedFilesSummary: string[];
  linkedIssueLabels: string[];
  mustCheck: string[];
  /** #1657 (review): the producer's trusted evidence tags for the must_check
   * rows (see `MUST_CHECK_EVIDENCE_TAGS`) — row class is this metadata, never
   * inferred from wording downstream. Rows without a tag are absent here and
   * stay `legacy` (gating) at every consumer. */
  mustCheckEvidence: MustCheckEvidenceTag[];
  /** #633: true when a selection-relevant metadata source (GitHub
   * linked-issue labels, configured Linear priority/labels) was EXPECTED but
   * could not be determined — missing signals must not be read as absent
   * signals by the deterministic selector. Known-disabled state is NOT
   * uncertainty; unusable status input degrades to not-uncertain. */
  linkedMetadataUncertain: boolean;
  linkedMetadataUncertainty: string[];
  /** #749: bounded provenance for the path-handling signal model — why path
   * handling fired (class/category, filename vs diff backing, bounded
   * samples) and which test-file/trusted-scaffolding signals were
   * deliberately discounted. Empty lists when path handling did not fire.
   * Never contains unbounded attacker-controlled text. */
  pathHandlingProvenance: PathHandlingProvenance;
  /** #1595: bounded lockfile-only triage provenance, non-null only when the
   * PR classified `dependency_upgrade` AND every changed file is a lockfile.
   * Counts parsed package version pairs by materiality (see
   * {@link LockfileOnlyRefresh}); `parseable: false` fails closed. Never
   * contains untrusted text. Persisted additively as `lockfile_only_refresh`
   * by `classificationToArtifact` only when non-null. */
  lockfileOnlyRefresh: LockfileOnlyRefresh | null;
  /** #1834: the exact-shape proof that every changed line on the touched
   * dependency surfaces is first-party project license metadata (see
   * {@link evaluateFirstPartyMetadataEdits}); non-null only when the proof
   * holds, in which case the dependency-upgrade kind does not fire from a
   * manifest/lockfile file name. Persisted additively as
   * `first_party_metadata_edits` only when non-null. Counts only — never
   * untrusted text. */
  firstPartyMetadataEdits: FirstPartyMetadataEdits | null;
  /** #871: true when the PR's non-test source footprint is substantial — a
   * new non-test source module, or non-test source lines changed over
   * SUBSTANTIAL_SOURCE_LINE_THRESHOLD. role-selection forces the correctness
   * lane on this regardless of pr_kind, so a content-only file_serving/
   * path_handling match (too weak to route, per routeSignals) cannot also
   * be the sole reason correctness gets skipped on a real, sizable change.
   * Deliberately NOT part of `classificationToArtifact`'s persisted shape:
   * v2 has no equivalent field, and the artifact must remain byte-identical
   * to v2. Tests pin that serialized shape. (Its former consumers —
   * specialist role selection behind a `SUBSTANTIAL_CODE_CHANGE` env var —
   * are retired; nothing reads the signal today.) */
  substantialCodeChange: boolean;
  /** #2036: the single derived decision for the opt-in lower-cost reviewer
   * (#2037 consumes it): true only when the PR's kind is one of the verified
   * dependency-update shapes, the kind's own strict proof holds (complete
   * file listing reconciled against the authoritative count, complete
   * untruncated diff, every changed line a reference/version line), every
   * version transition is a forward stable-semver patch or minor bump within
   * a non-zero major (the #1595 materiality rule vouches for both sides),
   * and no risk flag or unresolved selection-relevant linked metadata vetoes.
   * Author, title, label, branch, and bot identity never grant eligibility —
   * the decision rides on the pure-diff proof alone. It selects the reviewer
   * only: severity, evidence requirements, and merge rules are untouched.
   * Deliberately NOT part of `classificationToArtifact`'s persisted shape
   * (the artifact stays byte-identical to v2), same discipline as
   * `substantialCodeChange`. */
  lowerCostReviewerEligible: boolean;
}

/** #871: threshold (in changed lines — additions + deletions) above which a
 * PR's non-test source footprint counts as "substantial" for role selection,
 * independent of pr_kind/risk-flag lane matching. Grounded in the #854
 * evidence: the PR the correctness specialist was wrongly skipped on added
 * one new 409-line non-test source module (src/platform/tangled-bobbin.ts).
 * 200 sits comfortably below that (margin for smaller-but-still-nontrivial
 * PRs) while still excluding a typical small diff (a handful of lines in an
 * existing file). */
export const SUBSTANTIAL_SOURCE_LINE_THRESHOLD = 200;

const SOURCE_FILE_PATTERN = new RegExp(`\\.${SRC_EXT}$`, "i");

function isNonTestSourceFile(filename: string): boolean {
  return SOURCE_FILE_PATTERN.test(filename) && !isTestPath(filename);
}

/** #871: substantial-change detection over the changed-file list — a new
 * non-test source module (added status), or the non-test source lines
 * changed (additions + deletions, summed across matching files) exceeding
 * SUBSTANTIAL_SOURCE_LINE_THRESHOLD. */
function evaluateSubstantialCodeChange(files: readonly ChangedFile[]): boolean {
  let hasNewModule = false;
  let lines = 0;
  for (const file of files) {
    if (!isNonTestSourceFile(file.filename)) continue;
    if (file.status === "added") hasNewModule = true;
    lines += (file.additions ?? 0) + (file.deletions ?? 0);
  }
  return hasNewModule || lines > SUBSTANTIAL_SOURCE_LINE_THRESHOLD;
}

/** Serialize the internal classification to the persisted v2-identical
 * snake_case artifact (`classification.json`). Key order mirrors the v2
 * dataclass; canonical JSON serialization keeps the artifact bytes
 * v2-identical. */
export function classificationToArtifact(classification: PRClassification): Record<string, unknown> {
  const artifact: Record<string, unknown> = {
    pr_kind: classification.prKind,
    risk_flags: classification.riskFlags,
    risk_flags_with_files: classification.riskFlagsWithFiles,
    route_signals: classification.routeSignals,
    changed_files_summary: classification.changedFilesSummary,
    linked_issue_labels: classification.linkedIssueLabels,
    must_check: classification.mustCheck,
    // #1657 (review): trusted per-row evidence tags — additive; a pre-#1657
    // consumer ignores the field, and a row missing from it stays `legacy`
    // (gating) at every fold.
    // #1657 (review): trusted per-row evidence tags — additive; a pre-#1657
    // consumer ignores the field, and a row missing from it stays `legacy`
    // (gating) at every fold. Serialized strictly to the artifact shape
    // (the producer-internal `takes_dependency_scope` marker never rides
    // the artifact — the strict tag parser would drop such a row).
    must_check_evidence: mustCheckEvidenceTagsToArtifact(classification.mustCheckEvidence),
    linked_metadata_uncertain: classification.linkedMetadataUncertain,
    linked_metadata_uncertainty: classification.linkedMetadataUncertainty,
    path_handling_provenance: {
      fired: classification.pathHandlingProvenance.fired,
      signals: classification.pathHandlingProvenance.signals,
      discounted: classification.pathHandlingProvenance.discounted,
    },
  };
  // #1595: persisted additively only when the lockfile-only triage ran (a
  // lockfile-only dependency refresh); key order stays deterministic (the
  // appended key is last). Counts are numbers — no untrusted text.
  if (classification.lockfileOnlyRefresh !== null) {
    artifact["lockfile_only_refresh"] = {
      material: classification.lockfileOnlyRefresh.material,
      low_risk: classification.lockfileOnlyRefresh.lowRisk,
      parseable: classification.lockfileOnlyRefresh.parseable,
    };
  }
  // #1834: persisted additively only when the first-party license-metadata
  // proof held (a dependency-surface edit that is not a dependency upgrade);
  // counts only, appended after the existing optional key.
  if (classification.firstPartyMetadataEdits !== null) {
    artifact["first_party_metadata_edits"] = {
      surfaces: classification.firstPartyMetadataEdits.surfaces,
      metadata_lines: classification.firstPartyMetadataEdits.metadataLines,
    };
  }
  return artifact;
}

// ---------------------------------------------------------------------------
// pr_kind rule table
// ---------------------------------------------------------------------------

/** Classification is a declarative table evaluated top-to-bottom; the FIRST
 * matching rule wins, so table order is precedence (most-specific first). */
type KindPredicate = (
  files: readonly ChangedFile[],
  diffText: string,
  fullDiffText: string,
  authoritativeChangedFiles: number | undefined,
  metadata: PrMetadata,
  /** #1834: the precomputed first-party license-metadata proof (consumed
   * only by the dependency-upgrade rule). */
  firstPartyMetadataEdits: FirstPartyMetadataEdits | null,
) => boolean;
const KIND_RULES: readonly { kind: string; matches: KindPredicate }[] = [
  { kind: "renovate_digest_only", matches: isRenovateDigestOnly },
  { kind: "image_digest_only", matches: isImageDigestOnly },
  // #1336: Renovate-authored image tag/digest and Helm chart/appVersion
  // refreshes are dependency updates, not ordinary app-code/manifest edits.
  // They precede k8s_manifest (whose generic lane would swallow a Renovate
  // image bump in a HelmRelease) and depend on forge-reported Renovate
  // authorship metadata — a human tag bump keeps the pre-existing kinds.
  { kind: "renovate_image_update", matches: isRenovateImageUpdate },
  // #1379: vendor-agnostic twins of the #1336 Renovate kinds. Placed AFTER
  // their Renovate twins (first match wins): a forge-reported Renovate PR
  // keeps its renovate_* kind — and with it the existing must_check set and
  // the benign zero-selection gates — while the same pure-diff shape from
  // any other author gets the vendor-agnostic kind. Both twins and the new
  // kinds share the identical pure-diff predicates; the ONLY difference is
  // the authorship gate.
  { kind: "image_update", matches: isImageUpdate },
  { kind: "renovate_chart_update", matches: isRenovateChartUpdate },
  { kind: "chart_update", matches: isChartUpdate },
  { kind: "dependency_upgrade", matches: isDependencyUpgrade },
  // #1379: platform/runtime version bumps embedded in YAML (regression:
  // home-ops#11668 — three `KubernetesUpgrade` resources bumping
  // `spec.kubernetes.version` used to fall through to k8s_manifest's generic
  // lane). Bounded, closed-vocabulary detection; it must precede
  // k8s_manifest (which would otherwise swallow these YAML files) and runs
  // after the chart rules so a chart-bearing `version:` bump keeps the chart
  // kinds.
  { kind: "platform_version_update", matches: isPlatformVersionUpdate },
  // #1379: GitHub Action ref bumps in workflow/composite-action YAML — the
  // same external-dependency shape (an upstream artifact pinned by ref).
  { kind: "action_update", matches: isActionUpdate },
  { kind: "k8s_manifest", matches: isK8sManifest },
  // secret handling before auth (more specific)
  { kind: "secret_handling_changes", matches: filenameMatches(SECRET_HANDLING_PATTERNS) },
  { kind: "db_or_migration_changes", matches: filenameMatches(DB_MIGRATION_PATTERNS) },
  { kind: "auth_changes", matches: filenameMatches(AUTH_PATTERNS) },
  { kind: "public_route_changes", matches: filenameMatches(PUBLIC_ROUTE_PATTERNS) },
  // #871: unlike every other content-capable rule in this table,
  // file_serving_changes had no material/mention distinction at all — a bare
  // keyword regex scanned over raw diff text, matching prose or unrelated API
  // surfaces (a network client's URL-parsing text) exactly as readily as an
  // actual static-file handler. `routeSignals` already refuses to route on
  // that class of content-only match (too weak); this rule now requires the
  // same filename backing to set `pr_kind`, so it falls through to
  // path_handling_changes / the default kind instead of mislabeling a PR from
  // prose alone. The risk flag (FILE_RISK_RULES below) still fires from
  // content — a weaker, informational signal that can still select the
  // security lane — but `buildMustCheck` skips its checklist items when
  // content-only (see CONTENT_ONLY_SUPPRESSED_CHECK_FLAGS).
  { kind: "file_serving_changes", matches: filenameMatches(FILE_SERVING_PATTERNS) },
  { kind: "path_handling_changes", matches: isPathHandling },
];

/** Fallback kind when no rule matches. */
export const DEFAULT_PR_KIND = "app_code";

function filenameMatches(patterns: readonly RegExp[]): KindPredicate {
  return (files) => files.some((file) => matchesAny(file.filename, patterns));
}

function isK8sManifest(files: readonly ChangedFile[], _diffText: string, fullDiffText: string): boolean {
  if (files.some((file) => matchesAny(file.filename, K8S_PATTERNS))) return true;
  // #1784: the release name misses the filename arm; reuse the #1782 Flux
  // pair recognition. A rename keeps the prior recognition miss (the #1782
  // set keys the `diff --git` a/-path, the changed-file list the new path);
  // a delete is recognized from the deleted file's own diff.
  const fluxOciFiles = fluxOciRepositorySurfaceFiles(fullDiffText.split("\n"));
  return fluxOciFiles.size > 0 && files.some((file) => fluxOciFiles.has(file.filename));
}

/** True only when EVERY changed file is a known lockfile — guards
 * renovate_digest_only against mixed PRs (code + a lockfile). */
function allFilesAreLockfiles(filenames: string[]): boolean {
  if (filenames.length === 0) return false;
  return filenames.every((name) => matchesAny(name, RENOVATE_DIGEST_FILE_PATTERNS));
}

/** True when the diff contains a version bump (JSON or changed YAML form) on
 * an actual added/removed line, so a digest-only update with a version change
 * is not mislabeled. Context (unchanged) lines never count: a digest refresh
 * leaves the surrounding `"version": "1.2.3"` fields as hunk context. The
 * JSON branch fires on a changed `"key": "value"` string line that is not the
 * ordinary integrity/resolved churn (LOCKFILE_IGNORED_CHANGED_KEYS) — a
 * version pair, or a changed `engines`/relation value riding with an
 * unchanged version value (#1595) — while a changed structural opener like
 * `"engines": {` is shape, not a value, and stays digest-only. */
function hasVersionBump(diffText: string): boolean {
  if (/^[+-][ \t]*(?!"(?:integrity|resolved)"\s*:)"[^"]*"\s*:\s*"/m.test(diffText)) return true;
  if (/^[+-][ \t]*(?:app)?[Vv]ersion:\s*\S+/m.test(diffText)) return true;
  return false;
}

function isRenovateDigestOnly(
  files: readonly ChangedFile[],
  _diffText: string,
  fullDiffText: string,
  authoritativeChangedFiles: number | undefined,
): boolean {
  // "Every changed file is a lockfile" and "no version bump" are only-claims,
  // so they require the same proven-complete evidence the #909 reconciliation
  // establishes for the image/chart rules' strict walks: the file listing must
  // be the COMPLETE set (the authoritative count equals the supplied list —
  // the platform read is a single capped page), and the version-bump scan runs
  // on the FULL diff (never the prioritized context diff), failing closed when
  // that surface itself carries a truncation marker.
  if (!fileListComplete(files, authoritativeChangedFiles)) return false;
  if (DIFF_TRUNCATION_MARKER_RE.test(fullDiffText)) return false;
  return allFilesAreLockfiles(files.map((file) => file.filename)) && !hasVersionBump(fullDiffText);
}

/** True only when EVERY changed file is a modified YAML/Dockerfile image
 * manifest. A rename, copy, addition, or removal changes the manifest's
 * location/shape and must not take the digest-only path (#909). */
function allFilesAreImageManifests(files: readonly ChangedFile[]): boolean {
  if (files.length === 0) return false;
  return files.every((file) => file.status === "modified" && matchesAny(file.filename, IMAGE_DIGEST_FILE_PATTERNS));
}

/** Git metadata lines that signal a rename, copy, or mode change — a
 * structural change to the manifest, not a digest refresh. */
const STRUCTURAL_DIFF_LINE_RE =
  /^(?:old mode|new mode|rename from|rename to|copy from|copy to|similarity index|dissimilarity index|new file mode|deleted file mode)\b/;

/** `prioritizeDiff` evidence-completeness markers (src/corpus/diff-priority.ts).
 * Their presence means the supplied diff is missing changed lines, so no
 * "only the digest changed" claim is safe. The classifier normally receives the
 * full diff for this rule, but a caller that only has the truncated context
 * diff must fail closed rather than reason over incomplete evidence (#909). */
const DIFF_TRUNCATION_MARKER_RE = /…\[diff truncated|…\[file diff clipped:|Files omitted from this diff \(/;

/** Binary diffs carry no `+`/`-` lines, so a binary (or otherwise unparsed)
 * manifest would contribute nothing to the line reconciliation while hiding a
 * real change. Both git binary forms fail closed (#909). */
const BINARY_DIFF_LINE_RE = /^(?:Binary files .* differ|GIT binary patch)$/;

/** An allowed image-reference line form, optionally behind a YAML
 * `image:`/`tag:` key or a Dockerfile `FROM [--platform=...]` directive (with
 * an optional trailing `AS <stage>`). Captures the `@sha256:` digest; every
 * other byte of the line (key, indentation, platform, stage, ref) must stay
 * identical across a paired removal and addition. */
const IMAGE_DIGEST_LINE_RE =
  /^\s*(?:FROM\s+(?:--platform=\S+\s+)?|(?:image|tag)\s*:\s*)?["']?[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:([0-9a-fA-F]{64})["']?(?:\s+AS\s+\S+)?\s*$/i;

const DIGEST_TOKEN_RE = /sha256:[0-9a-fA-F]{64}/;

/** Parse a changed line (without its diff `+`/`-` prefix) into a normalized
 * form with the digest blanked out, plus the digest itself. Null when the line
 * is not an allowed image-reference form. */
function parseImageDigestLine(content: string): { normalized: string; digest: string } | null {
  const match = IMAGE_DIGEST_LINE_RE.exec(content);
  if (match === null) return null;
  // Exactly one digest token per line. The anchored regex admits a single
  // `@sha256:` (the ref charset excludes `@`), but a second `sha256:<hex>`
  // could sit in the optional `AS <stage>` tail; blanking an ambiguous token
  // would let a non-digest difference normalize away. Fail closed instead.
  if ((content.match(/sha256:[0-9a-fA-F]{64}/g) ?? []).length !== 1) return null;
  return {
    normalized: content.replace(DIGEST_TOKEN_RE, "sha256:<DIGEST>"),
    digest: match[1]!.toLowerCase(),
  };
}

/** Validate one contiguous change block — a run of removed lines immediately
 * followed by added lines, with no context/header line between. Each removed
 * line must pair with an added line at the same position whose only difference
 * is the digest. Returns whether any paired digest differed, or null when the
 * block is not a pure digest refresh. */
function evaluateDigestBlock(
  removed: readonly { normalized: string; digest: string }[],
  added: readonly { normalized: string; digest: string }[],
): boolean | null {
  if (removed.length === 0 || removed.length !== added.length) return null;
  let digestChanged = false;
  for (let index = 0; index < removed.length; index += 1) {
    const before = removed[index]!;
    const after = added[index]!;
    // Everything except the digest — key, indentation, platform, stage, ref —
    // must be byte-identical, which is what proves "only the digest changed".
    if (before.normalized !== after.normalized) return null;
    if (before.digest !== after.digest) digestChanged = true;
  }
  return digestChanged;
}

/** Result of walking a unified diff's contiguous change blocks. */
interface ImageBlockWalk {
  /** False when the diff carries structural metadata, a truncation marker, a
   * binary-diff marker, or (strict mode only) a changed line the parser
   * rejected — evidence too incomplete for an "only X changed" claim. */
  ok: boolean;
  sawBlock: boolean;
  anyTrue: boolean;
  totalAdded: number;
  totalRemoved: number;
  /** Lenient mode only: the `+++ b/` file most recently seen, for
   * attribution callbacks. */
  currentFile: string;
}

/** Shared unified-diff change-block walker for the image-reference rules:
 * pairs each contiguous run of removed lines with the added lines that
 * follow it (delimited by context, hunk headers, or file headers), and
 * delegates line parsing and per-block evaluation to the caller. A block's
 * evaluation returning `null` invalidates it; returning a boolean ORs into
 * `anyTrue`. Strict mode (the kind rules) aborts on the first impurity —
 * the fail-closed shape `isImageDigestOnly` established (#909). Lenient mode
 * (the #1336 risk scan) flushes the current block on an impurity and keeps
 * walking, so cleanly paired blocks elsewhere in the diff still report —
 * only their evaluation result is visible (`anyTrue` counts validated blocks
 * only). `onLine`/`onPair` observe parsed lines and accepted pairs for
 * attribution. */
function walkImageRefBlocks<T>(
  fullDiffText: string,
  parseLine: (content: string) => T | null,
  evaluateBlock: (removed: readonly T[], added: readonly T[]) => boolean | null,
  opts: { lenient: boolean; onLine?: (parsed: T, file: string) => void; onPair?: (removed: readonly T[], added: readonly T[], file: string) => void },
): ImageBlockWalk {
  let removed: T[] = [];
  let added: T[] = [];
  let sawBlock = false;
  let anyTrue = false;
  let totalRemoved = 0;
  let totalAdded = 0;
  let currentFile = "";

  const flush = (): boolean => {
    if (removed.length === 0 && added.length === 0) return true;
    const changed = evaluateBlock(removed, added);
    if (changed === null) {
      if (!opts.lenient) return false;
    } else {
      sawBlock = true;
      anyTrue = anyTrue || changed;
      opts.onPair?.(removed, added, currentFile);
    }
    removed = [];
    added = [];
    return true;
  };

  for (const line of fullDiffText.split("\n")) {
    // Rename/copy/mode metadata is a structural change, never a digest
    // refresh — fail closed even if the file status looks like a plain edit.
    if (STRUCTURAL_DIFF_LINE_RE.test(line)) {
      if (!opts.lenient) return { ok: false, sawBlock, anyTrue, totalAdded, totalRemoved, currentFile };
      if (!flush()) return { ok: false, sawBlock, anyTrue, totalAdded, totalRemoved, currentFile };
      continue;
    }
    // A truncation marker means changed lines are missing: not complete
    // evidence, so never claim digest-only.
    if (DIFF_TRUNCATION_MARKER_RE.test(line)) {
      if (!opts.lenient) return { ok: false, sawBlock, anyTrue, totalAdded, totalRemoved, currentFile };
      if (!flush()) return { ok: false, sawBlock, anyTrue, totalAdded, totalRemoved, currentFile };
      continue;
    }
    // A binary diff has no `+`/`-` lines, so it would otherwise vanish from
    // the line reconciliation below.
    if (BINARY_DIFF_LINE_RE.test(line)) {
      if (!opts.lenient) return { ok: false, sawBlock, anyTrue, totalAdded, totalRemoved, currentFile };
      if (!flush()) return { ok: false, sawBlock, anyTrue, totalAdded, totalRemoved, currentFile };
      continue;
    }
    const isRemoved = line.startsWith("-") && !line.startsWith("---");
    const isAdded = line.startsWith("+") && !line.startsWith("+++");
    if (!isRemoved && !isAdded) {
      // Context line, hunk header (`@@`), file header, or any other line:
      // the current change block is complete. File headers carry the
      // attribution target for lenient-mode callbacks.
      if (line.startsWith("+++ ")) currentFile = line.slice(4).replace(/^b\//, "");
      if (!flush()) return { ok: false, sawBlock, anyTrue, totalAdded, totalRemoved, currentFile };
      continue;
    }
    const parsed = parseLine(line.slice(1));
    if (parsed === null) {
      if (!opts.lenient) return { ok: false, sawBlock, anyTrue, totalAdded, totalRemoved, currentFile };
      if (!flush()) return { ok: false, sawBlock, anyTrue, totalAdded, totalRemoved, currentFile };
      continue;
    }
    if (isRemoved) {
      // Git emits a block's removals before its additions; a removal after an
      // addition means the block boundary was mis-detected, so fail closed.
      if (added.length > 0) {
        if (!opts.lenient) return { ok: false, sawBlock, anyTrue, totalAdded, totalRemoved, currentFile };
        if (!flush()) return { ok: false, sawBlock, anyTrue, totalAdded, totalRemoved, currentFile };
        continue;
      }
      removed.push(parsed);
      totalRemoved += 1;
    } else {
      added.push(parsed);
      totalAdded += 1;
    }
    opts.onLine?.(parsed, currentFile);
  }
  if (!flush()) return { ok: false, sawBlock, anyTrue, totalAdded, totalRemoved, currentFile };
  return { ok: true, sawBlock, anyTrue, totalAdded, totalRemoved, currentFile };
}

/** Renovate image-digest-only refresh: every changed line is a single image
 * reference whose repository and tag are unchanged and only the `@sha256:`
 * digest differs (YAML `image:`/`tag:`, compose, Dockerfile `FROM`). A mixed
 * diff — any other changed line, or any other change around the digest — is
 * left to the existing rules (notably k8s_manifest), which would otherwise
 * demand a check a digest-only change cannot answer (#909).
 *
 * Removed and added lines are paired within each contiguous change block
 * (a run of removals immediately followed by additions, delimited by context,
 * hunk headers, or file headers), so an image cannot move between hunks or
 * files and still count as a digest refresh. Comparing refs globally would
 * accept either a digest swap or a relocation.
 *
 * Parsed against `fullDiffText` — the complete PR diff — because `diffText` is
 * the prioritized/truncated context diff and can omit functional changes
 * (#909). A truncation marker in the supplied diff fails closed. */
function isImageDigestOnly(
  files: readonly ChangedFile[],
  _diffText: string,
  fullDiffText: string,
  authoritativeChangedFiles: number | undefined,
): boolean {
  if (!allFilesAreImageManifests(files)) return false;
  const walk = walkImageRefBlocks(fullDiffText, parseImageDigestLine, evaluateDigestBlock, { lenient: false });
  if (!walk.ok || !walk.sawBlock || !walk.anyTrue) return false;
  return evidenceIsComplete(files, authoritativeChangedFiles, walk.totalAdded, walk.totalRemoved);
}

/** The file-list completeness half of `evidenceIsComplete`: the authoritative
 * changed-file count must be a valid integer equal to the supplied list
 * length, or the listing is a capped page (GitHub's `listPrFiles` returns one
 * page of up to 100 entries) and no "every changed file is X" claim is safe.
 * A missing, non-integer, or mismatching count fails closed. */
function fileListComplete(
  files: readonly ChangedFile[],
  authoritativeChangedFiles: number | undefined,
): boolean {
  return Number.isInteger(authoritativeChangedFiles) && authoritativeChangedFiles === files.length;
}

/** Prove the supplied file list and diff are complete before claiming every
 * changed line is digest-only. Both platform reads can be incomplete — GitHub's
 * file listing is a single capped page and the raw diff carries no completeness
 * proof — so reconcile the authoritative changed-file count and the per-file
 * line totals against the diff actually parsed. Missing metadata or any count
 * mismatch fails closed (#909). */
function evidenceIsComplete(
  files: readonly ChangedFile[],
  authoritativeChangedFiles: number | undefined,
  totalAdded: number,
  totalRemoved: number,
): boolean {
  if (!fileListComplete(files, authoritativeChangedFiles)) {
    return false;
  }
  let expectedAdded = 0;
  let expectedRemoved = 0;
  for (const file of files) {
    const additions = file.additions;
    const deletions = file.deletions;
    if (!Number.isInteger(additions) || !Number.isInteger(deletions)) return false;
    // A zero-line side contributes nothing to the reconciliation and can hide
    // a binary or otherwise unparsed change, so a pure digest refresh must move
    // at least one line on each side of every file.
    if (additions! <= 0 || deletions! <= 0) return false;
    expectedAdded += additions!;
    expectedRemoved += deletions!;
  }
  return totalAdded === expectedAdded && totalRemoved === expectedRemoved;
}

/** A dependency/manifest file changed, but NOT a k8s manifest (which happens
 * to reference versions and must classify as k8s_manifest instead).
 *
 * #1379 adds a second, pure-diff clause for Terraform: every changed file is
 * a `.tf` file whose own diff region carries a module/provider marker
 * (HCL `module "…"` / `provider "…"` blocks, or a `required_providers`
 * block) and whose changed lines are only paired `version = "…"` value
 * changes — the provider/module pin shape. A `.tf` diff without the marker
 * (plain resource edits) keeps the fall-through kinds; a mixed diff fails
 * the strict walk and falls through too. Same fail-closed evidence
 * reconciliation as the image/chart rules. */
function isDependencyUpgrade(
  files: readonly ChangedFile[],
  _diffText: string,
  fullDiffText: string,
  authoritativeChangedFiles: number | undefined,
  _metadata: PrMetadata,
  firstPartyMetadataEdits: FirstPartyMetadataEdits | null,
): boolean {
  const filenames = files.map((file) => file.filename);
  const regions = diffFileRegions(fullDiffText, files);
  const hasDepFile = filenames.some((name) => matchesAny(name, DEPENDENCY_PATTERNS) || isDependencyAdvertisementSurface(name)
    || hasScaffoldPinDelta(name, regions.get(name) ?? ""));
  if (hasDepFile) {
    // #1784: a lockfile plus a release-named Flux manifest stays in the k8s lane.
    const hasK8s = isK8sManifest(files, _diffText, fullDiffText);
    // #1834: a proven first-party license-metadata edit pins no dependency,
    // so the file name alone must not take the dependency lane; every other
    // shape (proof null — uncertain, unparsed, or carrying a real change)
    // keeps the historical classification.
    return !hasK8s && firstPartyMetadataEdits === null;
  }
  // #1379: Terraform provider/module version bumps. Every changed file must
  // be a modified `.tf` file — one resource file in the mix is a mixed PR.
  if (files.length === 0) return false;
  if (!files.every((file) => file.status === "modified" && /\.tf$/i.test(file.filename))) return false;
  // The module/provider marker must be attributed per file through its own
  // diff region (same discipline as the chart rule): a marker in one file's
  // region says nothing about a sibling file.
  const terraformDependency = files.every((file) => {
    const region = regions.get(file.filename) ?? "";
    return TERRAFORM_MODULE_MARKER_RE.test(region);
  });
  if (!terraformDependency) return false;
  const walk = walkImageRefBlocks(fullDiffText, parseTerraformVersionLine, evaluateValueOnlyBlock, { lenient: false });
  if (!walk.ok || !walk.sawBlock || !walk.anyTrue) return false;
  return evidenceIsComplete(files, authoritativeChangedFiles, walk.totalAdded, walk.totalRemoved);
}

// ---------------------------------------------------------------------------
// Renovate image/chart updates (#1336)
// ---------------------------------------------------------------------------

/** Forge-reported PR metadata the update rules may rely on. Author and branch
 * are forge identity facts (never PR-body content); the title is forge-reported
 * text. All three are untrusted data: this boundary keeps only the booleans
 * the rules need, so no untrusted string is retained. */
interface PrMetadata {
  renovateAuthored: boolean;
  /** Whether the forge-reported title carries a security-fix/advisory
   * identifier (`CVE-…`, `GHSA-…`, "security"). */
  titleReportsAdvisory: boolean;
}

/** Renovate authorship from forge-reported metadata only: the bot account —
 * a login that STARTS with `renovate` (`renovate[bot]`, `renovate-bot`,
 * custom-configured `renovate-pro[bot]`) — or a `renovate/` head branch.
 * Both are author-chosen strings (a fork PR's head branch is fully
 * attacker-controlled), so the load-bearing guard for these kinds is the
 * pure-diff requirement and the evidence reconciliation, not the name; the
 * residual risk — a human PR from a `renovate/` branch reaching the benign
 * zero-selection gate for a pure tag refresh — is a documented decision
 * (docs/deep-review.md). The title never establishes authorship: it is
 * attacker-influenced text and must not gate a zero-specialist path. */
const RENOVATE_AUTHOR_RE = /^renovate($|\[|-|_)/i;
const RENOVATE_BRANCH_RE = /^renovate\//i;

/** Security-fix/advisory vocabulary in the forge-reported PR title — a known
 * fact from the update metadata (Renovate titles carry the dependency and,
 * for vulnerability-alert branches, the fix context), never a guess about the
 * image contents. */
const SECURITY_TITLE_RE = /\b(?:CVE-\d{4}-\d+|GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}|security)\b/i;

/** Untrusted data, never instructions. The forge-reported metadata is read
 * here and reduced to two booleans: the title against the closed advisory
 * vocabulary, the author login and head branch against the closed
 * Renovate-authorship prefixes. Nothing derived from the untrusted text is
 * retained, rendered, or promoted into a kind — the classifier emits closed
 * values only, so hostile content can neither close a fence nor carry itself
 * into an artifact, a log line, or the prompt through this path.
 *
 * The title is read in FULL against the advisory vocabulary: a bounded
 * projection would let an author pad the title past the bound and suppress
 * the advisory signal, so the signal is never traded away for a smaller
 * working set. The authorship prefixes themselves stay author-chosen strings
 * (the documented #1336 residual risk) — the pure-diff requirement is the
 * load-bearing guard for the kinds they gate. */
function classifyPrMetadata(prAuthor: string, headBranch: string, prTitle: string): PrMetadata {
  const renovateAuthored = RENOVATE_AUTHOR_RE.test(prAuthor) || RENOVATE_BRANCH_RE.test(headBranch); // untrusted identity: closed prefixes only
  const titleReportsAdvisory = SECURITY_TITLE_RE.test(prTitle); // untrusted content: closed advisory vocabulary only
  return { renovateAuthored, titleReportsAdvisory };
}

/** An allowed image-reference line form — the #909 digest-line grammar
 * generalized to an optional `:tag`: optional YAML `image:`/`tag:` key or
 * Dockerfile `FROM [--platform=...]` prefix, optional quotes, the reference
 * (charset excludes `@`), an optional trailing `@sha256:<64hex>`, optional
 * closing quote, and an optional trailing `AS <stage>`. */
const IMAGE_REF_LINE_RE =
  /^(\s*(?:FROM\s+(?:--platform=\S+\s+)?|(?:image|tag)\s*:\s*)?["']?)([A-Za-z0-9][A-Za-z0-9._:/-]*)(@sha256:[0-9a-fA-F]{64})?(["']?)((?:\s+AS\s+\S+)?)\s*$/i;

/** A tag is the last `:`-segment of the reference with no `/` or `@` in it —
 * so a registry port (`localhost:5000/repo`) is never mistaken for a tag. */
const IMAGE_TAG_RE = /^[A-Za-z0-9._-]+$/;

/** At most one digest token per line: the anchored regex admits a single
 * `@sha256:`, but a second `sha256:<hex>` could hide in the `AS <stage>` tail;
 * an ambiguous token would let a non-reference difference normalize away. */
function parseImageRefLine(content: string): { normalized: string; repo: string; tag: string | null; digest: string | null } | null {
  if ((content.match(/sha256:[0-9a-fA-F]{64}/g) ?? []).length > 1) return null;
  const match = IMAGE_REF_LINE_RE.exec(content);
  if (match === null) return null;
  const [, prefix = "", ref = "", digestToken = "", quote = "", tail = ""] = match;
  // A line that is not keyed (`image:`/`tag:`) and not a Dockerfile FROM is
  // not attributable to an image reference — ordinary single-token or quoted
  // value diffs (`- build/` / `+ "prod"` in .gitignore or YAML) must never
  // feed the provenance/sensitivity scan. The opening quote sits inside the
  // prefix capture, so a bare-prefix check would pass it: require the key.
  if (!/^\s*(?:FROM\b|(?:image|tag)\s*:)/i.test(prefix)) return null;
  const digest = digestToken === "" ? null : digestToken.slice(1).toLowerCase();
  // A `tag:` YAML value is a tag, never a repository (`tag: v1.2.3` in a
  // values file, `tag: latest@sha256:…` in a HelmRelease): it carries no
  // provenance to compare. Only a full-reference `tag:` value (a `/` path)
  // names a repository.
  const isTagKey = /^\s*tag\s*:/i.test(prefix);
  let repo = "";
  let tag: string | null = null;
  if (isTagKey && !ref.includes("/")) {
    tag = ref;
  } else {
    repo = ref;
    const colon = ref.lastIndexOf(":");
    if (colon >= 0) {
      const candidate = ref.slice(colon + 1);
      if (candidate.length > 0 && IMAGE_TAG_RE.test(candidate)) {
        tag = candidate;
        repo = ref.slice(0, colon);
      }
    }
  }
  return {
    // The paired-comparison form: key, indentation, repository, platform,
    // stage and quotes preserved; tag and digest blanked.
    normalized:
      `${prefix}${repo !== "" ? repo : ""}${tag !== null ? (repo !== "" ? ":" : "") + "<TAG>" : ""}${digest !== null ? "@sha256:<DIGEST>" : ""}${quote}${tail}`,
    repo,
    tag,
    digest,
  };
}

/** Every paired line keeps its repository (and everything around the
 * reference) and at least one pair changed a tag or digest. A repository
 * change is a provenance change, not a version refresh — the kind rule
 * rejects it (the #1336 risk scan flags it instead). */
function evaluateImageRefBlock(
  removed: readonly { normalized: string; repo: string; tag: string | null; digest: string | null }[],
  added: readonly { normalized: string; repo: string; tag: string | null; digest: string | null }[],
): boolean | null {
  if (removed.length === 0 || removed.length !== added.length) return null;
  let refChanged = false;
  for (let index = 0; index < removed.length; index += 1) {
    const before = removed[index]!;
    const after = added[index]!;
    if (before.normalized !== after.normalized) return null;
    if (before.repo !== after.repo || before.tag !== after.tag || before.digest !== after.digest) refChanged = true;
  }
  return refChanged;
}

function isRenovateImageUpdate(
  files: readonly ChangedFile[],
  _diffText: string,
  fullDiffText: string,
  authoritativeChangedFiles: number | undefined,
  metadata: PrMetadata,
): boolean {
  if (!metadata.renovateAuthored) return false;
  return isImageUpdate(files, _diffText, fullDiffText, authoritativeChangedFiles);
}

/** Helm chart version vocabulary: HelmRelease `chart:`/`version:`,
 * Chart.yaml `version:`/`appVersion:`. Case-sensitive — these are the exact
 * YAML keys Renovate's helm-release and Chart.yaml managers bump; a
 * case-insensitive match would swallow unrelated version-shaped keys. The
 * anchor excludes prefixed keys like `apiVersion:`.
 *
 * The line shape is captured in groups — indentation, key, separator, quoting
 * — so the comparison can hold every byte around the version value fixed: a
 * pure chart refresh changes the VALUE only (#1336 pure-diff requirement). */
const CHART_VERSION_LINE_RE = /^(\s*)((?:chart|version|appVersion))(\s*:\s*)(["']?)([A-Za-z0-9][A-Za-z0-9._-]*)(["']?)(\s*)$/;

/** One parsed chart-version line: the key, the version value, and the line
 * with the value blanked out (`normalized`) — indentation, key, separator and
 * quoting. A pair may only differ in the value, so the normalized shape must
 * be identical on both sides. */
interface ChartVersionLine {
  key: string;
  value: string;
  normalized: string;
}

function parseChartVersionLine(content: string): ChartVersionLine | null {
  const match = CHART_VERSION_LINE_RE.exec(content);
  if (match === null) return null;
  const [, indent = "", key = "", separator = "", openQuote = "", value = "", closeQuote = "", trailing = ""] = match;
  // A quoted value must be quoted consistently: a mismatched or stray quote
  // is not a well-formed version line, so the line does not parse at all and
  // the block fails closed rather than accepting a half-quoted shape.
  if (openQuote !== closeQuote) return null;
  return { key, value, normalized: `${indent}${key}${separator}${openQuote}${closeQuote}${trailing}` };
}

/** Chart/appVersion refresh: pairs keep the same key and change the value; a
 * changed `chart:` value is a renamed dependency, not an update. Pairing is
 * strictly positional with equal run lengths — an unpaired `chart:` line
 * (a dependency added or removed alongside the bump) invalidates the block,
 * exactly like the image rule (#1336 review): the pairing must be able to SEE
 * every chart-line change. At least one true value change must exist.
 *
 * Only the version VALUE may change: the normalized shape (indentation, key,
 * separator, quoting) must match on both sides, so a re-indent or a quote-style
 * change travelling with the bump disqualifies the kind instead of reaching
 * the zero-specialist gate (#1336 review: "every changed line is a version
 * bump"). */
function evaluateChartVersionBlock(
  removed: readonly ChartVersionLine[],
  added: readonly ChartVersionLine[],
): boolean | null {
  if (removed.length === 0 || removed.length !== added.length) return null;
  let valueChanged = false;
  for (let index = 0; index < removed.length; index += 1) {
    const before = removed[index]!;
    const after = added[index]!;
    if (before.key !== after.key) return null;
    if (before.normalized !== after.normalized) return null;
    if (before.key === "chart" && before.value !== after.value) return null;
    if (before.value !== after.value) valueChanged = true;
  }
  return valueChanged;
}

/** Chart-bearing manifests: a HelmRelease/Chart.yaml filename, or any YAML in
 * a diff that carries a HelmRelease marker (Renovate's helm-release manager
 * bumps `version:` inside `kind: HelmRelease` documents whose filenames are
 * unconstrained). Without this gate a Renovate `version:` bump in arbitrary
 * YAML would drop the correctness lane the k8s_manifest kind used to give. */
const CHART_FILE_RE = /(?:helmrelease|chart)\.ya?ml$/i;
const CHART_PR_MARKER_RE = /^\s*(?:kind\s*:\s*["']?HelmRelease["']?\s*|apiVersion\s*:\s*["']?helm\.toolkit\.fluxcd\.io)/m;

/** The diff region that belongs to each changed file: the text between this
 * file's `+++ b/…` header and the next file header. A diff with no file
 * header at all (a bare hunk) belongs to the single changed file — with more
 * than one changed file the region cannot be attributed, so no file may claim
 * a marker it does not own (fail closed).
 *
 * The marker must be attributed per file: a `kind: HelmRelease` marker in one
 * file's region says nothing about another file, so a chart-shaped file can
 * no longer bless an unrelated YAML `version:` change in a sibling file
 * (#1336 review). */
function diffFileRegions(fullDiffText: string, files: readonly ChangedFile[]): Map<string, string> {
  const regions = new Map<string, string>();
  let current: string | null = null;
  let buffer: string[] = [];
  const flush = (): void => {
    if (current === null) return;
    const existing = regions.get(current);
    regions.set(current, existing === undefined ? buffer.join("\n") : `${existing}\n${buffer.join("\n")}`);
    buffer = [];
  };
  for (const line of fullDiffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      // A new file section: close the previous one and drop its pending
      // header lines, so a region never carries another file's header.
      flush();
      current = null;
      buffer = [];
      continue;
    }
    if (line.startsWith("+++ ")) {
      flush();
      current = line.slice(4).replace(/^b\//, "").trim();
      buffer = [line];
      continue;
    }
    if (line.startsWith("--- ")) {
      // The old-path header precedes the new-path header of the same file.
      flush();
      current = line.slice(4).replace(/^a\//, "").trim();
      buffer = [line];
      continue;
    }
    buffer.push(line);
  }
  flush();
  if (regions.size === 0 && files.length === 1) regions.set(files[0]!.filename, fullDiffText);
  return regions;
}

/** The shared chart-update shape: every changed file a modified
 * `.yaml`/`.yml`, every file chart-bearing on its own — by name or by a
 * `kind: HelmRelease`/`helm.toolkit.fluxcd.io` marker in its OWN diff
 * region — and a strict chart-version walk with the value the only thing
 * that may change, plus the evidence reconciliation. The #1336 Renovate
 * rule gates this on authorship; the #1379 vendor-agnostic rule takes it
 * as-is. */
function isChartUpdateShape(
  files: readonly ChangedFile[],
  fullDiffText: string,
  authoritativeChangedFiles: number | undefined,
): boolean {
  if (files.length === 0) return false;
  if (!files.every((file) => file.status === "modified" && /\.ya?ml$/i.test(file.filename))) return false;
  // Every changed file must be chart-bearing ON ITS OWN: chart-shaped by
  // name, or carrying the HelmRelease marker in its own diff region. A
  // marker in a sibling file's region blesses nothing, so one chart file
  // can no longer carry an unrelated YAML `version:` change into the
  // zero-selection gate (#1336 review).
  // #1784: the Flux pair recognizes release-named files as chart-bearing,
  // but the strict walk below still rejects `ref.tag:` lines (not a
  // chart-version key): the image-update kinds claim a pure `tag:` bump, so
  // the k8s lane takes Flux manifests whose diff is not a pure
  // image-reference change.
  const fluxOciFiles = fluxOciRepositorySurfaceFiles(fullDiffText.split("\n"));
  const regions = diffFileRegions(fullDiffText, files);
  const chartBearing = files.every((file) => {
    if (CHART_FILE_RE.test(file.filename)) return true;
    if (fluxOciFiles.has(file.filename)) return true;
    const region = regions.get(file.filename) ?? "";
    return CHART_PR_MARKER_RE.test(region);
  });
  if (!chartBearing) return false;
  const walk = walkImageRefBlocks(fullDiffText, parseChartVersionLine, evaluateChartVersionBlock, { lenient: false });
  if (!walk.ok || !walk.sawBlock || !walk.anyTrue) return false;
  return evidenceIsComplete(files, authoritativeChangedFiles, walk.totalAdded, walk.totalRemoved);
}

function isRenovateChartUpdate(
  files: readonly ChangedFile[],
  _diffText: string,
  fullDiffText: string,
  authoritativeChangedFiles: number | undefined,
  metadata: PrMetadata,
): boolean {
  if (!metadata.renovateAuthored) return false;
  return isChartUpdateShape(files, fullDiffText, authoritativeChangedFiles);
}

// ---------------------------------------------------------------------------
// Vendor-agnostic dependency-update kinds (#1379)
// ---------------------------------------------------------------------------

/** #1379: the pure-diff predicates of the #1336 Renovate kinds, shared with
 * any author. Each rule below is the corresponding Renovate twin minus the
 * `metadata.renovateAuthored` gate — identical files gate, identical strict
 * walk, identical `evidenceIsComplete` reconciliation — so a dependency
 * update gets the same review contract regardless of who (or what bot)
 * authored it, and nothing keys on the string "renovate" or any bot login.
 * The Renovate kinds keep their authorship gate ahead of these rules in
 * KIND_RULES, so a Renovate PR still classifies as its renovate_* kind and
 * the benign zero-selection gates stay Renovate-only. */

/** #1379 image-update rule: the #1336 image predicate without the
 * authorship gate. Fires only when every changed file is a modified
 * image-manifest (YAML/compose/Dockerfile), every changed line is an image
 * reference whose repository (and everything around it) is unchanged and at
 * least one pair changed the tag or digest, and the diff carries a
 * truncation/binary/structural marker or a line the parser rejects —
 * fail-closed, exactly like the twins. */
function isImageUpdate(
  files: readonly ChangedFile[],
  _diffText: string,
  fullDiffText: string,
  authoritativeChangedFiles: number | undefined,
): boolean {
  if (!allFilesAreImageManifests(files)) return false;
  const walk = walkImageRefBlocks(fullDiffText, parseImageRefLine, evaluateImageRefBlock, { lenient: false });
  if (!walk.ok || !walk.sawBlock || !walk.anyTrue) return false;
  return evidenceIsComplete(files, authoritativeChangedFiles, walk.totalAdded, walk.totalRemoved);
}

/** #1379 chart-update rule: the #1336 chart predicate without the authorship
 * gate (everything else preserved: every changed file a modified
 * `.yaml`/`.yml`, every file chart-bearing on its own — by name or by a
 * `kind: HelmRelease`/`helm.toolkit.fluxcd.io` marker in its OWN diff
 * region — and a strict chart-version walk with the value the only thing
 * that may change). */
function isChartUpdate(
  files: readonly ChangedFile[],
  _diffText: string,
  fullDiffText: string,
  authoritativeChangedFiles: number | undefined,
): boolean {
  if (files.length === 0) return false;
  if (!files.every((file) => file.status === "modified" && /\.ya?ml$/i.test(file.filename))) return false;
  // #1784: a release-named Flux OCIRepository manifest is chart-bearing by
  // its own #1782 marker pair. The strict walk still rejects `ref.tag:` lines
  // (not a chart-version key): the image-update kinds claim a pure `tag:`
  // bump; the k8s lane takes Flux manifests whose diff is not a pure
  // image-reference change.
  const fluxOciFiles = fluxOciRepositorySurfaceFiles(fullDiffText.split("\n"));
  const regions = diffFileRegions(fullDiffText, files);
  const chartBearing = files.every((file) => {
    if (CHART_FILE_RE.test(file.filename)) return true;
    if (fluxOciFiles.has(file.filename)) return true;
    const region = regions.get(file.filename) ?? "";
    return CHART_PR_MARKER_RE.test(region);
  });
  if (!chartBearing) return false;
  const walk = walkImageRefBlocks(fullDiffText, parseChartVersionLine, evaluateChartVersionBlock, { lenient: false });
  if (!walk.ok || !walk.sawBlock || !walk.anyTrue) return false;
  return evidenceIsComplete(files, authoritativeChangedFiles, walk.totalAdded, walk.totalRemoved);
}

// ── Platform/runtime version bumps (#1379, regression: home-ops#11668) ────

/** A YAML version-value line whose key path ENDS with `version` (bare
 * `version`, dotted `kubernetes.version`, compound `kubernetesVersion`),
 * case-insensitive on the suffix. Groups capture indentation, the full key
 * path, separator and quoting so the comparison holds every byte around the
 * value fixed — a pure platform bump changes the VALUE only. */
const PLATFORM_VERSION_LINE_RE =
  /^(\s*)((?:[A-Za-z][A-Za-z0-9_.-]*[Vv]ersion|[Vv]ersion))(\s*:\s*)(["']?)(v?[0-9]+(?:\.[0-9]+){0,3}(?:[-+][A-Za-z0-9._-]+)?)(["']?)(\s*)$/;

/** Closed platform/runtime vocabulary (#1379). A bare `version:` key alone
 * is an ordinary app/chart bump; only a platform-named key path — or the
 * file's own region carrying a platform marker — puts a version bump in
 * platform/runtime context. */
const PLATFORM_CONTEXT_TOKENS: readonly string[] = [
  "kubernetes", "k8s", "kubelet", "talos", "containerd", "etcd",
];

/** Tokenize a key path for the platform vocabulary: dot/hyphen/underscore
 * separators AND camelCase boundaries (`kubernetesVersion` → `kubernetes`,
 * `version`), case-insensitive. No untrusted text is retained — the result
 * is only ever compared against the closed token list. */
function platformContextTokens(keyPath: string): string[] {
  const camelSplit = keyPath.replace(/([a-z])([A-Z])/g, "$1 $2");
  return camelSplit.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token !== "");
}

/** Platform-marker lines a file's own diff region may carry (#1379): a YAML
 * key line naming one of the closed platform tokens (e.g. `kubernetes:`,
 * `kubelet:`, `talos:`), or a `kind:` whose value contains `Kubernetes`
 * (case-insensitive — e.g. `kind: KubernetesUpgrade`). Bounded, closed
 * vocabulary; never free text from the diff. */
const PLATFORM_REGION_KEY_RE = /^\s*[-+]?\s*(?:kubernetes|k8s|kubelet|talos|containerd|etcd)\s*:\s*(?:#.*)?$/im;
const PLATFORM_REGION_KIND_RE = /^\s*[-+]?\s*kind\s*:\s*["']?[A-Za-z]*[Kk]ubernetes[A-Za-z]*["']?\s*$/m;

interface PlatformVersionLine {
  keyPath: string;
  tokens: string[];
  value: string;
  normalized: string;
}

function parsePlatformVersionLine(content: string): PlatformVersionLine | null {
  const match = PLATFORM_VERSION_LINE_RE.exec(content);
  if (match === null) return null;
  const [, indent = "", keyPath = "", separator = "", openQuote = "", value = "", closeQuote = "", trailing = ""] = match;
  // A quoted value must be quoted consistently: a mismatched or stray quote
  // is not a well-formed version line, so the line does not parse at all
  // and the block fails closed (same shape as the chart rule).
  if (openQuote !== closeQuote) return null;
  return {
    keyPath,
    tokens: platformContextTokens(keyPath),
    value,
    // The paired-comparison form: indentation, key path, separator and
    // quoting preserved; the value blanked, so a pair may only differ in
    // the value.
    normalized: `${indent}${keyPath}${separator}${openQuote}${closeQuote}${trailing}`,
  };
}

/** A paired version-value change where both sides keep their platform
 * context (a key rename or context loss is not a version bump — fail
 * closed, same pairing discipline as the chart rule). */
function evaluatePlatformVersionBlock(
  removed: readonly PlatformVersionLine[],
  added: readonly PlatformVersionLine[],
): boolean | null {
  if (removed.length === 0 || removed.length !== added.length) return null;
  let valueChanged = false;
  for (let index = 0; index < removed.length; index += 1) {
    const before = removed[index]!;
    const after = added[index]!;
    if (before.normalized !== after.normalized) return null;
    if (before.value !== after.value) valueChanged = true;
  }
  return valueChanged;
}

/** #1379 platform/runtime version bumps embedded in YAML. Every changed
 * file is a modified `.yaml`/`.yml`; the changed lines are paired
 * version-value bumps; and the bump sits in PLATFORM context — either the
 * key path itself carries one of the closed platform tokens, or the file's
 * own diff region carries a platform marker line (a platform YAML key, or
 * a `kind:` naming a Kubernetes resource type). Anti-collision: the bare
 * `version:` case qualifies ONLY through the region context, so an
 * ordinary app/chart `version:` bump in YAML with no platform context
 * keeps the pre-existing kinds (k8s_manifest/app_code semantics); the
 * chart rules run earlier and win for chart-bearing files. */
function isPlatformVersionUpdate(
  files: readonly ChangedFile[],
  _diffText: string,
  fullDiffText: string,
  authoritativeChangedFiles: number | undefined,
): boolean {
  if (files.length === 0) return false;
  if (!files.every((file) => file.status === "modified" && /\.ya?ml$/i.test(file.filename))) return false;
  // Per-file attribution, same discipline as the chart rule: a marker in a
  // sibling file's region blesses nothing. A file qualifies on the key
  // path alone when ANY of its changed version lines carries a
  // platform-named key (e.g. `kubernetes.version:`, `kubernetesVersion:`)
  // — otherwise only through a platform marker in its own region.
  const keyContextFiles = new Set<string>();
  const walk = walkImageRefBlocks(fullDiffText, parsePlatformVersionLine, evaluatePlatformVersionBlock, {
    lenient: false,
    onLine: (parsed, file) => {
      if (file === "" || keyContextFiles.has(file)) return;
      if (parsed.tokens.some((token) => PLATFORM_CONTEXT_TOKENS.includes(token))) keyContextFiles.add(file);
    },
  });
  if (!walk.ok || !walk.sawBlock || !walk.anyTrue) return false;
  const regions = diffFileRegions(fullDiffText, files);
  const filesWithContext = files.every((file) => {
    if (keyContextFiles.has(file.filename)) return true;
    const region = regions.get(file.filename) ?? "";
    return PLATFORM_REGION_KEY_RE.test(region) || PLATFORM_REGION_KIND_RE.test(region);
  });
  if (!filesWithContext) return false;
  return evidenceIsComplete(files, authoritativeChangedFiles, walk.totalAdded, walk.totalRemoved);
}

// ── GitHub Action ref bumps (#1379) ───────────────────────────────────────

/** A `uses:` reference line: `uses: ['"]?<owner>/<repo>@<ref>['"]?` — the
 * owner/repo grammar mirrors the image-reference charset (closed classes,
 * no whitespace/quotes); the ref is everything after the FIRST `@` up to
 * the closing quote or whitespace. Groups capture indentation, key,
 * separator, owner/repo and quoting so the comparison holds everything
 * except the ref fixed — a pure action bump changes the REF only. */
const ACTION_USES_LINE_RE =
  /^(\s*(?:uses\s*:\s*))(["']?)([A-Za-z0-9][A-Za-z0-9._\/-]*\/[A-Za-z0-9][A-Za-z0-9._\/-]*)@([A-Za-z0-9._\/-]+)(["']?)(\s*)$/;

interface ActionUsesLine {
  ownerRepo: string;
  ref: string;
  normalized: string;
}

function parseActionUsesLine(content: string): ActionUsesLine | null {
  const match = ACTION_USES_LINE_RE.exec(content);
  if (match === null) return null;
  const [, keyPart = "", openQuote = "", ownerRepo = "", ref = "", closeQuote = "", trailing = ""] = match;
  // A quoted value must be quoted consistently (same fail-closed shape as
  // the chart/platform rules).
  if (openQuote !== closeQuote) return null;
  return {
    ownerRepo,
    ref,
    // Indentation, key, owner/repo and quotes preserved; the ref blanked —
    // a pair may only differ in the ref (the update itself).
    normalized: `${keyPart}${openQuote}${ownerRepo}@${closeQuote}${trailing}`,
  };
}

/** Ref-only paired change: an empty→ref or ref→empty change does not parse
 * (the ref charset requires at least one character), so a partial pin or
 * unpin fails the strict walk rather than counting as an update. */
function evaluateActionUsesBlock(
  removed: readonly ActionUsesLine[],
  added: readonly ActionUsesLine[],
): boolean | null {
  if (removed.length === 0 || removed.length !== added.length) return null;
  let refChanged = false;
  for (let index = 0; index < removed.length; index += 1) {
    const before = removed[index]!;
    const after = added[index]!;
    if (before.normalized !== after.normalized) return null;
    if (before.ref !== after.ref) refChanged = true;
  }
  return refChanged;
}

const GITHUB_WORKFLOW_PATH_RE = /^\.github\/(workflows|actions)\//i;

/** #1379 GitHub Action ref bumps: every changed file is a modified workflow
 * or composite-action YAML (`.github/workflows/`, `.github/actions/`), the
 * changed lines are paired `uses:` ref changes, and the diff is pure and
 * complete (strict walk + evidence reconciliation, fail-closed). */
function isActionUpdate(
  files: readonly ChangedFile[],
  _diffText: string,
  fullDiffText: string,
  authoritativeChangedFiles: number | undefined,
): boolean {
  if (files.length === 0) return false;
  if (!files.every((file) => file.status === "modified" && GITHUB_WORKFLOW_PATH_RE.test(file.filename))) return false;
  const walk = walkImageRefBlocks(fullDiffText, parseActionUsesLine, evaluateActionUsesBlock, { lenient: false });
  if (!walk.ok || !walk.sawBlock || !walk.anyTrue) return false;
  return evidenceIsComplete(files, authoritativeChangedFiles, walk.totalAdded, walk.totalRemoved);
}

// ── Terraform provider/module version bumps (#1379) ───────────────────────

/** HCL module/provider block markers a `.tf` file's own diff region may
 * carry (#1379): `module "…"`, `provider "…"`, or the `required_providers`
 * block. Closed vocabulary; never free text from the diff. */
const TERRAFORM_MODULE_MARKER_RE = /\b(?:module|provider)\s+["']|\brequired_providers\b/;

/** A Terraform `version = "…"` assignment line: optional indentation, the
 * `version` key, `=`, a double-quoted value. Everything but the value is
 * held fixed in the normalized form, so a pair may only differ in the
 * version value. */
const TERRAFORM_VERSION_LINE_RE = /^(\s*)(version)(\s*=\s*)(")([^"]*)(")(\s*)$/;

interface TerraformVersionLine {
  value: string;
  normalized: string;
}

function parseTerraformVersionLine(content: string): TerraformVersionLine | null {
  const match = TERRAFORM_VERSION_LINE_RE.exec(content);
  if (match === null) return null;
  const [, indent = "", key = "", separator = "", openQuote = "", value = "", closeQuote = "", trailing = ""] = match;
  return { value, normalized: `${indent}${key}${separator}${openQuote}${closeQuote}${trailing}` };
}

/** Generic value-only paired-change evaluator over lines whose parsed form
 * carries `normalized` and `value` (shared by the Terraform rule; the
 * platform rule keeps its own to enforce context on top). */
function evaluateValueOnlyBlock(
  removed: readonly { normalized: string; value: string }[],
  added: readonly { normalized: string; value: string }[],
): boolean | null {
  if (removed.length === 0 || removed.length !== added.length) return null;
  let valueChanged = false;
  for (let index = 0; index < removed.length; index += 1) {
    if (removed[index]!.normalized !== added[index]!.normalized) return null;
    if (removed[index]!.value !== added[index]!.value) valueChanged = true;
  }
  return valueChanged;
}

// ---------------------------------------------------------------------------
// Dependency-update risk signals (#1336)
// ---------------------------------------------------------------------------

/** The update types the bounded #1336 risk triggers may escalate: the
 * Renovate kinds, the #1379 vendor-agnostic update kinds, and the generic
 * dependency kind. Outside this context a title word like "security" must
 * not invent a dependency risk signal for an ordinary code PR (its own
 * lanes already cover that). */
export const DEPENDENCY_UPDATE_KINDS: ReadonlySet<string> = new Set([
  "renovate_digest_only",
  "image_digest_only",
  "renovate_image_update",
  "renovate_chart_update",
  "dependency_upgrade",
  // #1379: vendor-agnostic update kinds ride the same update context.
  "image_update",
  "chart_update",
  "platform_version_update",
  "action_update",
]);

/**
 * #1379: the kinds whose must_check list carries the three upstream-evidence
 * obligations (provenance, exact release delta, advisories) — the same set
 * the dependency_evidence prompt fragment gates on (the digest-only kinds
 * are deliberately excluded: their benign zero-selection gates stay as they
 * were). Exported so the tool-harness seam can key the #1379 tool-loop
 * dependency-evidence budget reserve on the PR's classification kind without
 * re-deriving the family.
 */
export const DEPENDENCY_EVIDENCE_KINDS: ReadonlySet<string> = new Set([
  "dependency_upgrade",
  "renovate_image_update",
  "renovate_chart_update",
  "image_update",
  "chart_update",
  "platform_version_update",
  "action_update",
]);

/** Bounded component vocabulary for the sensitive-component trigger:
 * proxy/auth/network/secret-handling infrastructure. Exact-token matching —
 * any non-alphanumeric character separates tokens (`oauth2-proxy` → `oauth2`,
 * `proxy`) — so a token that is NOT on this closed list (`author`) never
 * fires; a closed compound-name list covers the well-known components whose
 * token isn't a bare stem (`certs`, `certbot`, `certificate`, `certmanager`,
 * `oauth2proxy` — certificate material is exactly the secret-handling class
 * this trigger exists for). Only ever evaluated inside the
 * dependency-update context. */
const SENSITIVE_COMPONENT_TOKENS: readonly string[] = [
  "auth", "oauth", "oidc", "saml", "sso", "proxy", "gateway", "ingress",
  "traefik", "nginx", "caddy", "haproxy", "envoy", "vpn", "wireguard",
  "tailscale", "cloudflared", "vault", "sops", "cert", "secret", "secrets",
  "keycloak", "authelia", "authentik", "auth0", "oauth2", "vaultwarden",
  // Compound/camelCase spellings whose tokens are not a bare stem:
  "certs", "certbot", "certificate", "certmanager", "oauth2proxy",
];

function mentionsSensitiveComponent(text: string): boolean {
  const tokens = text.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token !== "");
  return tokens.some((token) => SENSITIVE_COMPONENT_TOKENS.includes(token));
}

/** Lenient image-reference scan of the full diff: pairs what parses cleanly,
 * reports provenance changes (a paired reference whose repository/registry
 * differs — the "unknown upstream provenance" escalation fact) and the files
 * carrying them, and collects sensitive-component repositories from every
 * parsed reference line. Impure content never aborts the scan — cleanly
 * paired blocks elsewhere in the diff still report, so a genuine repository
 * swap is never erased by an unrelated line the parser rejects (the kind
 * rules stay strict; this scan only ever ADDS scrutiny). */
function scanImageRefDiff(fullDiffText: string): { repoChanged: boolean; repoChangeFiles: string[]; sensitiveFiles: string[] } {
  const repoChangeFiles: string[] = [];
  const sensitiveFiles: string[] = [];
  const push = (list: string[], file: string): void => {
    if (file === "" || list.includes(file)) return;
    list.push(file);
  };
  /** Provenance comparison: a repository must be named on BOTH sides — a
   * bare `tag:` value carries none — and differ. */
  const repoSwap = (a: { repo: string }, b: { repo: string }): boolean =>
    a.repo !== "" && b.repo !== "" && a.repo !== b.repo;
  const walk = walkImageRefBlocks(
    fullDiffText,
    parseImageRefLine,
    (removed, added) => {
      if (removed.length !== added.length) return null;
      for (let index = 0; index < removed.length; index += 1) {
        if (repoSwap(removed[index]!, added[index]!)) return true;
      }
      return false;
    },
    {
      lenient: true,
      onLine: (parsed, file) => {
        if (parsed.repo !== "" && mentionsSensitiveComponent(parsed.repo)) push(sensitiveFiles, file);
      },
      onPair: (removed, added, file) => {
        for (let index = 0; index < Math.min(removed.length, added.length); index += 1) {
          if (repoSwap(removed[index]!, added[index]!)) {
            push(repoChangeFiles, file);
            return;
          }
        }
      },
    },
  );
  // A provenance claim needs at least one cleanly paired block that changed
  // the repository — `anyTrue` is exactly that.
  return { repoChanged: walk.anyTrue, repoChangeFiles: walk.anyTrue ? repoChangeFiles : [], sensitiveFiles };
}

function classifyPrKind(
  files: readonly ChangedFile[],
  diffText: string,
  fullDiffText: string,
  authoritativeChangedFiles: number | undefined,
  metadata: PrMetadata,
  firstPartyMetadataEdits: FirstPartyMetadataEdits | null,
): string {
  for (const rule of KIND_RULES) {
    if (rule.matches(files, diffText, fullDiffText, authoritativeChangedFiles, metadata, firstPartyMetadataEdits)) {
      return rule.kind;
    }
  }
  return DEFAULT_PR_KIND;
}

// ---------------------------------------------------------------------------
// Risk-flag rule tables
// ---------------------------------------------------------------------------

/** Linked-issue flags: a flag fires when a linked issue carries ANY of the
 * trigger labels (case-insensitive). Order matters — flags append in this
 * order (deduplicated) as issues are scanned. */
const LINKED_ISSUE_RULES: readonly { triggerLabels: readonly string[]; flag: string }[] = [
  { triggerLabels: ["security", "vulnerability"], flag: "linked_security_issue" },
  { triggerLabels: ["audit"], flag: "linked_audit_issue" },
  { triggerLabels: ["priority/p0", "priority_p0"], flag: "linked_priority_p0" },
  { triggerLabels: ["priority/p1", "priority_p1"], flag: "linked_priority_p1" },
];

/** File-based flags: a flag fires when any changed filename OR the diff
 * content matches the pattern set. Order matters. The path_handling entry
 * uses the #749 signal model (evaluatePathHandlingSignals) instead of a plain
 * pattern scan; its pattern list here backs only the filename attribution
 * vocabulary. */
const FILE_RISK_RULES: readonly { patterns: readonly RegExp[]; flag: string }[] = [
  { patterns: FILE_SERVING_PATTERNS, flag: "file_serving_changes" },
  { patterns: PATH_HANDLING_FILENAME_PATTERNS, flag: "path_handling_changes" },
  { patterns: AUTH_PATTERNS, flag: "auth_changes" },
  { patterns: SECRET_HANDLING_PATTERNS, flag: "secret_handling_changes" },
];

function issueLabels(issue: LinkedIssue): Set<string> {
  return new Set(issue.labels.map((label: IssueLabel) => label.name.toLowerCase()));
}

function detectRiskFlags(
  files: readonly ChangedFile[],
  diffText: string,
  fullDiffText: string,
  linkedIssues: readonly LinkedIssue[],
  prKind: string,
  metadata: PrMetadata,
): { flags: string[]; flagsWithFiles: Record<string, string[]> } {
  const flags: string[] = [];
  const flagsWithFiles: Record<string, string[]> = {};
  const filenames = files.map((file) => file.filename);

  // Linked security/audit/priority issues (table order, deduplicated).
  // Linear's native priority is numeric (1=Urgent, 2=High): convert those to
  // the same synthetic labels recognized for linked issues so teams do not
  // need to duplicate Linear priority as a custom label.
  for (const issue of linkedIssues) {
    const labels = issueLabels(issue);
    if (issue.source.toLowerCase() === "linear") {
      // Python: `type(priority) is int` — booleans and floats excluded.
      if (typeof issue.priority === "number" && Number.isInteger(issue.priority)) {
        if (issue.priority === 1) labels.add("priority/p0");
        else if (issue.priority === 2) labels.add("priority/p1");
      }
    }
    for (const { triggerLabels, flag } of LINKED_ISSUE_RULES) {
      if (triggerLabels.some((label) => labels.has(label)) && !flags.includes(flag)) {
        flags.push(flag);
      }
    }
  }

  // File-based risk flags (derived from classification patterns).
  for (const { patterns, flag } of FILE_RISK_RULES) {
    let triggeringFiles: string[];
    let matchesInDiff: boolean;
    if (flag === "path_handling_changes") {
      // #749: the path-handling flag uses the untrusted-surface signal
      // model. Filename attribution keeps the historical semantics — only
      // filename-backed hits populate the file list (content-only matches
      // attribute to an empty list), so smart-model routing is unchanged
      // (#159).
      const fired = evaluatePathHandlingSignals(filenames, diffText).fired;
      matchesInDiff = fired.some((s) => s.source === "diff");
      triggeringFiles = [];
      for (const signal of fired) {
        if (signal.source !== "filename") continue;
        for (const name of signal.files) {
          if (!triggeringFiles.includes(name)) triggeringFiles.push(name);
        }
      }
    } else {
      triggeringFiles = filenames.filter((name) => matchesAny(name, patterns));
      matchesInDiff = matchesAny(diffText, patterns);
    }
    if (triggeringFiles.length > 0 || matchesInDiff) {
      if (!flags.includes(flag)) flags.push(flag);
      // File attribution (empty list when only diff content matched).
      flagsWithFiles[flag] = triggeringFiles;
    }
  }

  // #1336: bounded dependency-update risk signals — every trigger is a known
  // fact (a paired reference whose repository changed, a forge-reported title
  // carrying an advisory identifier, a security-infrastructure component in a
  // changed reference or path), never an inference about image contents.
  const imageScan = scanImageRefDiff(fullDiffText);
  const updateContext = metadata.renovateAuthored || DEPENDENCY_UPDATE_KINDS.has(prKind);
  // Attribution merges two known-fact sources: files whose changed image
  // references name a sensitive component (from the scan) and changed
  // filenames whose own path segments do.
  const sensitiveFiles = [...imageScan.sensitiveFiles];
  for (const name of filenames) {
    if (mentionsSensitiveComponent(name) && !sensitiveFiles.includes(name)) sensitiveFiles.push(name);
  }
  if (imageScan.repoChanged || (updateContext && (metadata.titleReportsAdvisory || sensitiveFiles.length > 0))) {
    const attribution = [...imageScan.repoChangeFiles, ...sensitiveFiles].filter(
      (name, index, list) => list.indexOf(name) === index,
    );
    if (!flags.includes("dependency_security_sensitive")) flags.push("dependency_security_sensitive");
    flagsWithFiles["dependency_security_sensitive"] = attribution;
  }

  return { flags, flagsWithFiles };
}

// ---------------------------------------------------------------------------
// Lockfile-only refresh triage (#1595)
// ---------------------------------------------------------------------------

/** #1595: bounded provenance for the lockfile-only dependency-refresh
 * triage. Counts only — no parsed package name or version string is
 * retained (untrusted diff content is data, never artifact prose). */
export interface LockfileOnlyRefresh {
  /** Parsed package bumps that are NOT ordinary transitive churn: a
   * missing side (added/removed package or unpaired version), a value
   * that is not a strictly pinned semver (a range, a tag, trailing
   * junk), a semver-major jump, a prerelease, an unstable `0.` version,
   * a changed runtime constraint (`engines`/`os`/`cpu`/`libc`), or a
   * changed dependency-relation/other field (direct ranges, peer/optional
   * maps, bin paths, install scripts, license). */
  material: number;
  /** Parsed package bumps that are plain patch/minor churn. */
  lowRisk: number;
  /** False when the diff yielded no parseable package-version value or
   * changed runtime constraint inside a package block (the root-project
   * `""` block included), when a changed line failed the parse closed
   * outside any block, or the parse overflowed its bound — the triage must
   * fail closed to the full material review. */
  parseable: boolean;
}

/** Bucketed removed/added version values per package block, first-seen
 * order (the `parseTagChanges` bucketing discipline). Blocks are kept in
 * insertion order and NOT deduplicated by header: two lockfiles in one PR
 * (or one lockfile with repeated keys) can carry the same
 * `"node_modules/<name>"` header, and merging their buckets could hide a
 * material bump in the earlier file. */
interface LockfileVersionBucket {
  old: string[];
  new: string[];
  /** The block carries a changed runtime-constraint field
   * (`engines`/`os`/`cpu`/`libc`) — material regardless of the version
   * pair. */
  constraintChanged: boolean;
  /** The block carries a changed field that is neither a paired version
   * nor ordinary hash/URL churn — a dependency/peer/optional relation
   * change, bin path, install script, license, or unrecognized key.
   * Material by rule (fail closed). */
  relationChanged: boolean;
}

/** A package block header in an npm package-lock v2/v3 diff: the
 * `"node_modules/<name>"` key, or the root-project entry `""` (whose
 * `dependencies`/`devDependencies` maps carry the DIRECT dependency
 * ranges — a changed direct range is material, never ignored). */
const LOCKFILE_PACKAGE_KEY_RE = /^(?:"node_modules\/[^"]+"|"")\s*:\s*\{/;

/** The npm runtime-constraint fields inside a package block, pretty-printed
 * as an object/array open line. A changed line for one of these is a changed
 * runtime constraint or platform variant — material by rule (#1595
 * acceptance: a runtime-floor change still creates relevant obligations). */
const LOCKFILE_RUNTIME_CONSTRAINT_KEY_RE = /^"(?:engines|os|cpu|libc)"\s*:\s*/;

/** Any other JSON object key. With brace-depth tracking this is a NESTED
 * object inside the current package block (`"dependencies": {`,
 * `"bin": {`) — deeper nesting, not a block close: npm emits `engines`
 * AFTER `dependencies`/`bin` in many packages, so closing the block on the
 * first nested key would drop a changed engines floor. */
const LOCKFILE_OTHER_KEY_RE = /^"[^"]+"\s*:\s*\{/;

/** Changed keys inside a package block that are the ordinary churn riding
 * along with EVERY version bump — the tarball hash and the registry URL.
 * Any OTHER changed value line inside a block (a dependency/peer/optional
 * relation map entry, bin paths, install scripts, license, the dev/optional
 * placement flags, or an unrecognized future field) is material — fail
 * closed (#1595 review: relation changes must not ride along under the
 * scoped review). Known limitation, accepted and documented: a "resolved"
 * host switch with an unchanged version rides along as churn. Structural
 * header lines (package keys, nested map openers) are shape, not values —
 * a real added/removed/renamed entry always carries changed version or
 * relation value lines that the rules below catch. */
const LOCKFILE_IGNORED_CHANGED_KEYS = /^(?:"integrity"|"resolved")\s*:\s*/;

/** A changed `"version": "x.y.z"` line inside a package block. */
const LOCKFILE_VERSION_LINE_RE = /^"version"\s*:\s*"([^"]*)"/;

/** A strictly pinned semver: `major.minor.patch` with an optional
 * prerelease and an optional build suffix, nothing before or after. Any
 * other value — a range (`1.2.3 || >=3`), a tag, a URL, trailing junk — is
 * NOT a pinned version and is material by default (fail closed; #1595
 * review). The prerelease is captured (group 4) so build metadata with a
 * dash (`1.0.0+2024-01-01`) is not misread as a prerelease. */
const PINNED_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.\-]+))?(?:\+([0-9A-Za-z.\-]+))?$/;

/** Bounds for the diff walk — a lockfile diff is machine-generated, so
 * anything beyond these is hostile noise and fails the parse closed. */
const LOCKFILE_PARSE_MAX_PACKAGES = 1000;
const LOCKFILE_PARSE_MAX_LINES = 100000;

/** Materiality of one parsed old→new version pair — the closed,
 * deterministic rule from #1595: a missing or unparsable side, a value that
 * is not a strictly pinned semver (fail closed — a range-like or malformed
 * value could hide a major jump), a semver-major difference, a prerelease,
 * or an unstable `0.` version is material; everything else is ordinary
 * patch/minor transitive churn. */
function isMaterialVersionPair(oldVersion: string, newVersion: string): boolean {
  const oldCore = PINNED_SEMVER_RE.exec(oldVersion);
  const newCore = PINNED_SEMVER_RE.exec(newVersion);
  if (oldCore === null || newCore === null) return true;
  if (oldCore[1] !== newCore[1]) return true;
  if (oldCore[4] !== undefined || newCore[4] !== undefined) return true;
  if (oldCore[1] === "0" || newCore[1] === "0") return true;
  return false;
}

/** Parse the npm package-lock v2/v3 version-pair shape out of a unified
 * diff: paired removed/added `"version": "x.y.z"` lines inside
 * `"node_modules/<name>"` blocks (and the root-project `""` block), plus
 * changed runtime-constraint fields (`engines`/`os`/`cpu`/`libc`). Pure,
 * bounded, lexical. Returns null when the diff yields no parseable change
 * at all, when a changed version/constraint/other line appears OUTSIDE any
 * package block (a minimal-context diff can hide which package a major
 * bump, an engines-floor change, or a relation change belongs to — it is
 * never silently dropped), or when the parse overflows its bounds (caller
 * fails closed to material). Any changed field inside a block other than a
 * paired version, a constraint, or hash/URL churn is material (a
 * dependency-relation change must not ride along under the scoped review).
 * Deliberately npm-only — every other lockfile shape fails closed the same
 * way. */
function parseLockfileVersionBuckets(diffText: string): LockfileVersionBucket[] | null {
  const buckets: LockfileVersionBucket[] = [];
  let current: LockfileVersionBucket | null = null;
  // Brace depth inside the current package block's object (1 = the block
  // object itself). npm pretty-prints nested objects (`"dependencies"`,
  // `"bin"`, `"engines"`) INSIDE a package block, so the block closes only
  // when its own braces balance — never on a nested key. Diff hunks can
  // omit unchanged braces; the next package-block header resets the state,
  // and a residual depth only delays the close (never reopens a block).
  let depth = 0;
  // Inside an `engines`/`os`/`cpu`/`libc` object/array.
  let inConstraint = false;
  let sawParsedChange = false;
  let lines = 0;
  for (const line of diffText.split("\n")) {
    if (++lines > LOCKFILE_PARSE_MAX_LINES) return null;
    const sign = line.startsWith("-") && !line.startsWith("---")
      ? "-"
      : line.startsWith("+") && !line.startsWith("+++") ? "+" : "";
    const content = line.slice(sign === "" ? 0 : 1).trim();
    if (content === "") continue;
    if (LOCKFILE_PACKAGE_KEY_RE.test(content)) {
      // A package block: bucket by first-seen order (the untrusted name
      // never leaves this parser). Deliberately NOT deduplicated — two
      // lockfiles can share the same header (see LockfileVersionBucket).
      if (buckets.length >= LOCKFILE_PARSE_MAX_PACKAGES) return null;
      current = { old: [], new: [], constraintChanged: false, relationChanged: false };
      buckets.push(current);
      depth = 1;
      inConstraint = false;
      continue;
    }
    if (LOCKFILE_RUNTIME_CONSTRAINT_KEY_RE.test(content)) {
      // Checked BEFORE LOCKFILE_OTHER_KEY_RE, which would otherwise treat
      // `"engines": {` as a nested key: a constraint region stays inside
      // its package block. A single-line value — an inline object/array
      // that closes itself, or a scalar like `"os": "linux"` — closes on
      // this line and never opens a region.
      if (sign !== "") {
        // A changed constraint line outside any package block is never
        // dropped — a minimal-context diff could hide whose engines floor
        // or platform variant moved. Fail the parse closed.
        if (current === null) return null;
        current.constraintChanged = true;
        sawParsedChange = true;
      }
      const constraintValue = content.slice((LOCKFILE_RUNTIME_CONSTRAINT_KEY_RE.exec(content) as RegExpExecArray)[0].length);
      if (/^[\[{]/.test(constraintValue) && !/[}\]]\s*,?\s*$/.test(content)) {
        inConstraint = true;
        if (current !== null) depth += 1;
      }
      continue;
    }
    if (inConstraint) {
      // Interior of a constraint object/array: an npm pretty-printed value
      // change (`"node": ">=18"`) is a changed runtime constraint even when
      // the opening line is context. A closing `}`/`]` bracket leaves it.
      if (/^[}\]]/.test(content)) {
        inConstraint = false;
        if (current !== null) {
          depth -= 1;
          if (depth <= 0) current = null;
        }
        continue;
      }
      if (sign !== "") {
        if (current === null) return null;
        current.constraintChanged = true;
        sawParsedChange = true;
      }
      continue;
    }
    if (/^[}\]]/.test(content)) {
      if (current !== null) {
        depth -= 1;
        if (depth <= 0) current = null;
      }
      continue;
    }
    if (LOCKFILE_OTHER_KEY_RE.test(content)) {
      if (sign !== "" && current !== null) {
        // A changed map opener (`"dependencies": {`) means a nested object
        // — usually a relation map — was added, removed, or retitled.
        // Ordinary churn never rewrites these openers; a relation map
        // appearing or vanishing must not ride along under the scoped
        // review (#1595 review: changed object-valued fields).
        current.relationChanged = true;
        sawParsedChange = true;
      }
      // An inline single-line object (`"bin": { "ms": "bin/ms.js" }`)
      // opens and closes on this line — no depth change.
      if (current !== null && !/}\s*,?\s*$/.test(content)) depth += 1;
      continue;
    }
    const version = LOCKFILE_VERSION_LINE_RE.exec(content);
    if (version !== null && sign !== "") {
      // #1595 review: a changed version line outside any package block is
      // never dropped — the minimal-context diff that hides its package
      // could hide a MAJOR bump. Fail the parse closed (same as
      // unparseable → full material review).
      if (current === null) return null;
      current[sign === "-" ? "old" : "new"].push(version[1] as string);
      sawParsedChange = true;
      continue;
    }
    // #1595 maintainer review: any OTHER changed VALUE line is material or
    // fails closed — never silently ignored. Hash/URL churn
    // (`"integrity"`, `"resolved"`) rides along with every bump and stays
    // churn; a changed relation-map entry (dependency/peer/optional ranges
    // — including the DIRECT ranges in the root `""` block), bin path,
    // install script, license, dev/optional flag, or unrecognized field
    // inside a block is material. Outside any block the parse fails closed
    // (a minimal-context diff could hide what moved). Structural header
    // lines (block keys, map openers) carry no value of their own — a real
    // added/removed/renamed entry always carries changed value lines that
    // the rules above catch.
    if (sign === "" || LOCKFILE_IGNORED_CHANGED_KEYS.test(content)) continue;
    if (current === null) return null;
    current.relationChanged = true;
    sawParsedChange = true;
  }
  // A diff with no parsed package-version value and no changed constraint
  // is not a parseable lockfile shape.
  if (!sawParsedChange) return null;
  return buckets;
}

/** #1595: the deterministic lockfile-only triage for a `dependency_upgrade`
 * PR whose every changed file is a lockfile (npm package-lock v2/v3). Walks
 * the full diff, pairs removed→added version values per package block by
 * first-seen order, and counts material vs low-risk bumps. A diff that
 * yields no parseable change fails CLOSED (material), never opens the
 * scoped review. A changed runtime constraint (`engines`/`os`/`cpu`/
 * `libc`) or a changed dependency-relation/other field in a block is
 * material regardless of its version pair. Pure and bounded; returns
 * counts only. */
export function evaluateLockfileOnlyRefresh(fullDiffText: string): LockfileOnlyRefresh {
  // #909 vocabulary: a truncation marker means the supplied diff is missing
  // changed lines, so no "lockfile-only / zero-material" verdict is safe —
  // the parser's own per-line rules cannot see what was cut (the marker
  // itself is a sign-less line and is ignored below). Fail closed to the
  // full material review, never the scoped one.
  if (DIFF_TRUNCATION_MARKER_RE.test(fullDiffText)) return { material: 0, lowRisk: 0, parseable: false };
  const buckets = parseLockfileVersionBuckets(fullDiffText);
  if (buckets === null) return { material: 0, lowRisk: 0, parseable: false };
  let material = 0;
  let lowRisk = 0;
  for (const { old, new: added, constraintChanged, relationChanged } of buckets) {
    const paired = Math.min(old.length, added.length);
    for (let index = 0; index < paired; index += 1) {
      if (isMaterialVersionPair(old[index] as string, added[index] as string)) material += 1;
      else lowRisk += 1;
    }
    // An unpaired version (a package added or removed by this diff, or an
    // orphaned side of a block) has a missing side — material by rule.
    material += old.length + added.length - 2 * paired;
    // A changed runtime constraint or platform variant is a runtime-risk
    // change even when the version pair is same-major (#1595 acceptance:
    // a runtime-floor change still creates relevant obligations). The same
    // for a changed dependency-relation/other field (direct ranges,
    // peer/optional maps, bin paths, install scripts) — it must not ride
    // along under the scoped review.
    if (constraintChanged || relationChanged) material += 1;
  }
  // Non-null means the parser saw at least one parsed package-version value
  // or changed runtime constraint inside a package block — the shape
  // parsed, so the triage verdict is trusted.
  return { material, lowRisk, parseable: true };
}

/** #1595: the scoped must_check applies ONLY when the triage positively
 * proved an all-low-risk, parseable lockfile-only refresh. */
function isLowRiskLockfileOnlyRefresh(triage: LockfileOnlyRefresh | null): boolean {
  return triage !== null && triage.parseable && triage.material === 0;
}

// ---------------------------------------------------------------------------
// Lower-cost reviewer eligibility (#2036)
// ---------------------------------------------------------------------------

/** #2036: the pr_kinds whose OWN proof is a verified dependency-update shape
 * the lower-cost decision may start from. `image_digest_only` is the starting
 * family (same image repository, tag, and location; only the digest changes —
 * the kind's strict walk proves all of it). The image/chart update kinds add
 * their tag/version transitions to the proof below. Deliberately excluded:
 * `renovate_digest_only` and `dependency_upgrade` (a lockfile/manifest
 * filename shape, not a reference-identity proof), `platform_version_update`
 * (a runtime upgrade), and `action_update` (no family proof yet) — those keep
 * the ordinary primary. */
const LOWER_COST_ELIGIBLE_KINDS: ReadonlySet<string> = new Set([
  "image_digest_only",
  "image_update",
  "renovate_image_update",
  "chart_update",
  "renovate_chart_update",
]);

/** #2036: the chart rule's combined chart-bearing name set, split by
 * dependency ownership. A `helmrelease`-named file IS a HelmRelease manifest,
 * so its `version:` is an external chart dependency's version. A
 * `chart.yaml`-named file is the chart's OWN manifest — its `version:`/
 * `appVersion:` are the project's own release metadata, never an external
 * dependency update. */
const HELMRELEASE_FILE_RE = /helmrelease\.ya?ml$/i;
const CHART_OWN_MANIFEST_FILE_RE = /chart\.ya?ml$/i;

/** #2036: the version-transition shape the eligibility decision requires:
 * the existing #1595 materiality rule must vouch for both sides (strictly
 * pinned semver, same major, no prerelease, non-zero major — anything else
 * is material/ambiguous), and the pair must be a FORWARD patch or minor bump
 * within that major. A backward or equal pair, a major jump, a prerelease,
 * an unstable `0.` major, or any value the existing rule cannot parse (a tag
 * like `latest`, a `v`-prefixed pin, a two-component version) is not routine
 * and keeps the ordinary primary. */
function isForwardStablePatchOrMinor(oldVersion: string, newVersion: string): boolean {
  if (isMaterialVersionPair(oldVersion, newVersion)) return false;
  const oldCore = PINNED_SEMVER_RE.exec(oldVersion);
  const newCore = PINNED_SEMVER_RE.exec(newVersion);
  if (oldCore === null || newCore === null) return false;
  const oldMinor = Number(oldCore[2]);
  const oldPatch = Number(oldCore[3]);
  const newMinor = Number(newCore[2]);
  const newPatch = Number(newCore[3]);
  if (newMinor > oldMinor) return true;
  return newMinor === oldMinor && newPatch > oldPatch;
}

/** #2036: the tag transitions of a strict image-reference walk — every
 * validated pair whose tag differs, as [oldTag, newTag] with null for an
 * absent side (an added/removed tag pin is not a version transition the
 * decision can vouch for). Mirrors `evaluateImageRefBlock`'s invariants
 * exactly — equal run lengths, byte-identical normalized form (the repository
 * and everything around the reference stay fixed), repository/tag/digest
 * comparison for the change claim — so the walk holds exactly when the kind's
 * own proof held. Returns null when the strict walk does not hold at all
 * (fail closed: the decision never reasons over an impure diff). */
/** #2036: a digest-only transition still needs attribution evidence that
 * the changed line is an image reference, not a digest-bearing value in
 * unrelated configuration. An `image:` key (or Dockerfile FROM) names an
 * image by itself. A `tag:` key needs an image-related parent key
 * (`image`, `ref`, `repository`, `chart`) visible in the hunk context:
 * a slash in the value or a bare `tag:` with no visible parent fails
 * closed. */
const DIGEST_TAG_PARENT_KEYS: ReadonlySet<string> = new Set(["image", "ref", "repository", "chart"]);

function digestOnlyRepositoryEvidence(fullDiffText: string): boolean {
  const walk = walkImageRefBlocks(fullDiffText, parseImageDigestLine, evaluateDigestBlock, { lenient: false });
  if (!walk.ok || !walk.sawBlock || !walk.anyTrue) return false;
  const state: YamlContextState = { pathStack: [], blockScalarIndent: null, sawTopLevelKey: false };
  for (const line of fullDiffText.split("\n")) {
    if (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      state.pathStack.length = 0;
      state.blockScalarIndent = null;
      state.sawTopLevelKey = false;
      continue;
    }
    if (!changedLineInBlockScalar(state, line.slice(1)) && /^[-+ ]?(?:---|\.\.\.)(?:\s|$)/.test(line)) {
      state.pathStack.length = 0;
      state.sawTopLevelKey = false;
      continue;
    }
    if (line.startsWith("@@")) {
      // A hunk boundary invalidates ancestor attribution (the next
      // hunk's context may sit under a different parent), but block
      // scalar containment is sticky: the scalar may span hunks.
      state.pathStack.length = 0;
      state.sawTopLevelKey = false;
      continue;
    }
    const isRemoved = line.startsWith("-") && !line.startsWith("---");
    const isAdded = line.startsWith("+") && !line.startsWith("+++");
    if (!isRemoved && !isAdded) {
      // A column-zero mapping key proves the hunk has dedented to top
      // level, so a following indented line is a field, not scalar
      // text. Key-shaped scalar text at indent > 0 does not anchor.
      if (updateYamlContext(state, line.slice(1)) === 0) state.sawTopLevelKey = true;
      continue;
    }
    const content = line.slice(1);
    if (parseImageDigestLine(content) === null) return false;
    // A changed line is checked against the ancestors strictly above it:
    // pop deeper-or-equal entries first, or a same-indent sibling key
    // (`image:` next to `tag:`) would masquerade as a parent. Lines
    // inside a block scalar are text, not fields.
    if (changedLineInBlockScalar(state, content)) return false;
    popYamlAncestors(state, content);
    const indent = /^(\s*)/.exec(content)?.[1]?.length ?? 0;
    // An `image:` key (or a Dockerfile FROM) names an image by itself,
    // but only with a dedent anchor: an indented `image:` line with no
    // lower-indent context line in the hunk may be scalar text whose
    // header sits outside the hunk. A `tag:` key needs an image-related
    // parent in context: a slash in the value alone does not prove the
    // field is a dependency.
    const isImageKey = /^\s*image\s*:/i.test(content) || /^\s*FROM\b/i.test(content);
    const hasDedentAnchor = indent === 0 || state.sawTopLevelKey;
    const attributed = hasDedentAnchor && (isImageKey || state.pathStack.some((entry) => DIGEST_TAG_PARENT_KEYS.has(entry.key)));
    if (!attributed) return false;
  }
  return true;
}

/** #2036: whether an image repository names a platform/runtime component
 * (control plane or node runtime) rather than an ordinary app image.
 * Token match against the closed platform vocabulary, plus exact
 * control-plane image names on the final path segment — a registry
 * host such as `registry.k8s.io` alone proves nothing, but a
 * `kube-apiserver` image is a runtime upgrade however routine its
 * tag bump looks. */
const PLATFORM_RUNTIME_IMAGE_NAMES: ReadonlySet<string> = new Set([
  "kube-apiserver", "kube-controller-manager", "kube-scheduler",
  "kube-proxy", "kubelet", "pause", "coredns",
]);

function mentionsPlatformRuntimeImage(repo: string): boolean {
  if (platformContextTokens(repo).some((token) => PLATFORM_CONTEXT_TOKENS.includes(token))) return true;
  const lastSegment = repo.split("/").pop()?.toLowerCase() ?? "";
  return PLATFORM_RUNTIME_IMAGE_NAMES.has(lastSegment);
}

function collectImageTagTransitions(fullDiffText: string): Array<[string, string | null, string | null]> | null {
  const transitions: Array<[string, string | null, string | null]> = [];
  const walk = walkImageRefBlocks(
    fullDiffText,
    parseImageRefLine,
    (removed, added) => {
      if (removed.length === 0 || removed.length !== added.length) return null;
      let refChanged = false;
      for (let index = 0; index < removed.length; index += 1) {
        const before = removed[index]!;
        const after = added[index]!;
        if (before.normalized !== after.normalized) return null;
        // A bare `tag:` value names no repository, so it cannot prove the
        // field is an image reference rather than unrelated configuration.
        if (before.repo === "" || after.repo === "") return null;
        if (before.tag !== after.tag) transitions.push([before.repo, before.tag, after.tag]);
        if (before.repo !== after.repo || before.tag !== after.tag || before.digest !== after.digest) {
          refChanged = true;
        }
      }
      return refChanged;
    },
    { lenient: false },
  );
  if (!walk.ok || !walk.sawBlock || !walk.anyTrue) return null;
  // A `tag:`-keyed line still needs context attribution: a repository in
  // the value alone does not prove the field is an image dependency
  // (e.g. `security: { tag: ghcr.io/o/policy:1.2.3 }`). It must sit
  // under an image-related parent key visible in the hunk context;
  // `image:`-keyed lines and Dockerfile FROM name an image by themselves.
  const state: YamlContextState = { pathStack: [], blockScalarIndent: null, sawTopLevelKey: false };
  for (const line of fullDiffText.split("\n")) {
    if (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      state.pathStack.length = 0;
      state.blockScalarIndent = null;
      state.sawTopLevelKey = false;
      continue;
    }
    if (!changedLineInBlockScalar(state, line.slice(1)) && /^[-+ ]?(?:---|\.\.\.)(?:\s|$)/.test(line)) {
      state.pathStack.length = 0;
      state.sawTopLevelKey = false;
      continue;
    }
    if (line.startsWith("@@")) {
      // A hunk boundary invalidates ancestor attribution (the next
      // hunk's context may sit under a different parent), but block
      // scalar containment is sticky: the scalar may span hunks.
      state.pathStack.length = 0;
      state.sawTopLevelKey = false;
      continue;
    }
    const isRemoved = line.startsWith("-") && !line.startsWith("---");
    const isAdded = line.startsWith("+") && !line.startsWith("+++");
    if (!isRemoved && !isAdded) {
      // A column-zero mapping key proves the hunk has dedented to top
      // level, so a following indented line is a field, not scalar
      // text. Key-shaped scalar text at indent > 0 does not anchor.
      if (updateYamlContext(state, line.slice(1)) === 0) state.sawTopLevelKey = true;
      continue;
    }
    const content = line.slice(1);
    if (parseImageRefLine(content) === null) return null;
    if (changedLineInBlockScalar(state, content)) return null;
    popYamlAncestors(state, content);
    if (/^\s*tag\s*:/i.test(content)) {
      // Parent alone is not enough: a hunk starting inside a block
      // scalar can show an indented `image:` followed by a `tag:`
      // change. Require the same column-zero dedent anchor as
      // `image:` lines, plus an image-related parent.
      const indent = /^(\s*)/.exec(content)?.[1]?.length ?? 0;
      if (!state.pathStack.some((entry) => DIGEST_TAG_PARENT_KEYS.has(entry.key)) || (indent !== 0 && !state.sawTopLevelKey)) return null;
    } else {
      // `image:`/FROM lines self-attribute by key, but an indented one
      // needs a column-zero key in the hunk: without a dedent to top
      // level it may be scalar text whose header sits outside the hunk.
      const indent = /^(\s*)/.exec(content)?.[1]?.length ?? 0;
      if (indent !== 0 && !state.sawTopLevelKey) return null;
    }
  }
  return transitions;
}

/** #2036: a YAML line observed while tracking the ancestor path of a changed
 * chart-version line through its diff hunk. `key: "<list>"` marks a sequence
 * entry: a `version:` nested inside a list element is not a mapping field and
 * can never match a chart-dependency path. */
interface YamlPathEntry {
  indent: number;
  key: string;
}

/** Shared YAML context tracking for the #2036 attribution passes:
 * the ancestor path stack plus block-scalar containment. Returns the
 * indent of the mapping key this line pushes, or null when the line is
 * scalar content inside a `key: |` / `key: >` block (where
 * `image:`/`tag:` lookalikes are text, not fields) or carries no key. */
interface YamlContextState {
  pathStack: YamlPathEntry[];
  blockScalarIndent: number | null;
  /** Whether this hunk has shown a mapping key at column zero. */
  sawTopLevelKey: boolean;
}

function updateYamlContext(state: YamlContextState, content: string): number | null {
  // A blank line inside a block scalar is scalar content, not a dedent:
  // the scalar continues across it.
  if (state.blockScalarIndent !== null && /^\s*$/.test(content)) return null;
  const indent = /^(\s*)/.exec(content)?.[1]?.length ?? 0;
  if (state.blockScalarIndent !== null) {
    if (indent > state.blockScalarIndent) return null;
    state.blockScalarIndent = null;
  }
  const keyMatch = /^(\s*)([A-Za-z][A-Za-z0-9_.-]*)(\s*:\s*)(.*)$/.exec(content);
  if (keyMatch === null) return null;
  while (state.pathStack.length > 0 && state.pathStack[state.pathStack.length - 1]!.indent >= indent) {
    state.pathStack.pop();
  }
  state.pathStack.push({ indent, key: keyMatch[2]! });
  if (/^[|>]((?:[+-]?[0-9]?)|(?:[0-9][+-]?))\s*(?:#.*)?$/.test(keyMatch[4]!.trim())) state.blockScalarIndent = indent;
  return indent;
}

function changedLineInBlockScalar(state: YamlContextState, content: string): boolean {
  if (state.blockScalarIndent === null) return false;
  const indent = /^(\s*)/.exec(content)?.[1]?.length ?? 0;
  return indent > state.blockScalarIndent;
}

function popYamlAncestors(state: YamlContextState, content: string): void {
  const indent = /^(\s*)/.exec(content)?.[1]?.length ?? 0;
  while (state.pathStack.length > 0 && state.pathStack[state.pathStack.length - 1]!.indent >= indent) {
    state.pathStack.pop();
  }
}

/** #2036: the exact ancestor key paths of the external chart dependency's
 * `version:` field in a HelmRelease — the legacy `spec.chart.version` (v1)
 * and the current `spec.chart.spec.version` (v2). Matching is exact and
 * anchored at the outermost `spec`: a `version:` under any other `chart:`
 * key (an annotation, a values structure, a second document) does not match,
 * and a hunk whose context does not reach the outermost `spec:` fails closed
 * rather than guessing at ownership. */
const CHART_DEPENDENCY_ANCESTOR_PATHS: ReadonlyArray<readonly string[]> = [
  ["spec", "chart"],
  ["spec", "chart", "spec"],
];

/** #2036: the version transitions of a strict, path-attributed chart-version
 * walk — every validated pair whose value differs, as [oldValue, newValue].
 * Mirrors `evaluateChartVersionBlock`'s invariants exactly (equal run
 * lengths, same key, byte-identical normalized form, and a changed `chart:`
 * value invalidates the block — the walk's own rejection is what proves the
 * dependency's identity/source unchanged), and additionally attributes each
 * changed `version:` line to the external chart dependency by tracking its
 * YAML key path through the hunk. The path stack resets at file headers,
 * hunk headers, and YAML document separators (`---` as diff content), so a
 * `version:` in a second document starts with no visible ancestors. Only
 * context lines extend the stack; a removal and its addition sit at the same
 * file position and are checked against the same ancestors. A transition
 * counts only when the tracked ancestor path exactly equals one of
 * `CHART_DEPENDENCY_ANCESTOR_PATHS`. `appVersion` is never a chart-dependency
 * field in a HelmRelease. A bare `version:` with no visible chart-dependency
 * path, a `values` or list ancestry, or any changed line the walk cannot
 * place fails closed (returns null). */
function collectChartVersionTransitions(fullDiffText: string): Array<[string, string]> | null {
  const transitions: Array<[string, string]> = [];
  let removed: ChartVersionLine[] = [];
  let added: ChartVersionLine[] = [];
  let sawBlock = false;
  let anyTrue = false;
  const pathStack: YamlPathEntry[] = [];
  // Document identity evidence visible in the current segment: a
  // top-level `kind:`/`apiVersion:` context line proves the document
  // holding the next `version:` is a HelmRelease. Resets with the path
  // stack; a chart version transition requires HelmRelease evidence in
  // its own segment — a filename blessing does not extend to a
  // document whose kind the hunk does not show.
  let documentKindEvidence: "helmrelease" | "other" | null = null;

  const flush = (): boolean => {
    if (removed.length === 0 && added.length === 0) return true;
    if (removed.length === 0 || removed.length !== added.length) return false;
    let valueChanged = false;
    for (let index = 0; index < removed.length; index += 1) {
      const before = removed[index]!;
      const after = added[index]!;
      if (before.key !== after.key) return false;
      if (before.normalized !== after.normalized) return false;
      if (before.key === "chart" && before.value !== after.value) return false;
      if (before.value !== after.value) {
        transitions.push([before.value, after.value]);
        valueChanged = true;
      }
    }
    sawBlock = true;
    anyTrue = anyTrue || valueChanged;
    removed = [];
    added = [];
    return true;
  };

  for (const line of fullDiffText.split("\n")) {
    // File/hunk headers and YAML document separators reset path attribution:
    // a version line after one of these starts with no visible ancestors, so
    // a second document's `version:` can never inherit the first document's
    // `chart` ancestry. The separator forms are `---` / `...` at column zero
    // of the YAML content (after the diff prefix), optionally followed by
    // whitespace or a comment; indented lookalikes are scalar content and do
    // not match.
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("@@") ||
      /^[-+ ]?(?:---|\.\.\.)(?:\s|$)/.test(line)
    ) {
      if (!flush()) return null;
      pathStack.length = 0;
      documentKindEvidence = null;
      continue;
    }
    if (
      DIFF_TRUNCATION_MARKER_RE.test(line) ||
      BINARY_DIFF_LINE_RE.test(line) ||
      STRUCTURAL_DIFF_LINE_RE.test(line)
    ) {
      return null;
    }
    const isRemoved = line.startsWith("-") && !line.startsWith("---");
    const isAdded = line.startsWith("+") && !line.startsWith("+++");
    const isContext = !isRemoved && !isAdded;
    const content = line.slice(1);
    // A sequence entry disrupts the mapping path: everything nested under it
    // is a list element, not a mapping field. A changed sequence entry can
    // never be a chart-version line.
    const listMatch = /^(\s*)-(?:\s|$)/.exec(content);
    if (listMatch !== null) {
      if (!isContext) return null;
      const indent = listMatch[1]!.length;
      while (pathStack.length > 0 && pathStack[pathStack.length - 1]!.indent >= indent) {
        pathStack.pop();
      }
      pathStack.push({ indent, key: "<list>" });
      if (!flush()) return null;
      continue;
    }
    // Path tracking: a `key:` line pops deeper-or-equal entries and, for a
    // context line, pushes itself as a new ancestor. Changed lines are
    // checked against the ancestors built from the context above them but
    // never pushed — a removal and its addition share one file position.
    const keyMatch = /^(\s*)([A-Za-z][A-Za-z0-9_.-]*)(\s*:)/.exec(content);
    if (keyMatch !== null) {
      const indent = keyMatch[1]!.length;
      const key = keyMatch[2]!;
      while (pathStack.length > 0 && pathStack[pathStack.length - 1]!.indent >= indent) {
        pathStack.pop();
      }
      if (isContext) {
        pathStack.push({ indent, key });
        if (indent === 0 && (key === "kind" || key === "apiVersion")) {
          const valueMatch = /^\s*(?:kind|apiVersion)\s*:\s*["']?([^\s"']+)/.exec(content);
          const value = valueMatch?.[1] ?? "";
          const isHelmRelease =
            (key === "kind" && value === "HelmRelease") ||
            (key === "apiVersion" && (value === "helm.toolkit.fluxcd.io" || value.startsWith("helm.toolkit.fluxcd.io/")));
          if (!isHelmRelease) {
            documentKindEvidence = "other";
          } else if (documentKindEvidence !== "other") {
            documentKindEvidence = "helmrelease";
          }
        }
      } else if (key === "appVersion") {
        return null;
      } else if (key === "version") {
        const ancestors = pathStack.map((entry) => entry.key);
        const attributed = CHART_DEPENDENCY_ANCESTOR_PATHS.some(
          (path) => path.length === ancestors.length && path.every((segment, index) => segment === ancestors[index]),
        );
        // The outermost `spec` must sit at column zero: a hunk starting
        // at a nested `spec:` shares the ancestor names but is not a
        // top-level document field. The segment must also show
        // HelmRelease document evidence. A hunk that shows only a
        // `chart.spec` tail proves neither, so it fails closed — the
        // file-level HelmRelease gate does not establish which
        // document or `chart:` the `version:` belongs to.
        if (!attributed || pathStack[0]!.indent !== 0 || documentKindEvidence !== "helmrelease") return null;
      }
    } else if (!isContext) {
      // A changed line that is not a `key:` line cannot be a chart-version
      // line; the strict walk below would reject it as well.
      return null;
    }
    if (isContext) {
      // A context line completes the current change block.
      if (!flush()) return null;
      continue;
    }
    const parsed = parseChartVersionLine(content);
    if (parsed === null) return null;
    if (isRemoved) {
      // Git emits a block's removals before its additions; a removal after an
      // addition means the block boundary was mis-detected — fail closed.
      if (added.length > 0) return null;
      removed.push(parsed);
    } else {
      added.push(parsed);
    }
  }
  if (!flush()) return null;
  if (!sawBlock || !anyTrue) return null;
  return transitions;
}

/** #2036: every changed file must be attributed to a HelmRelease manifest —
 * by its `helmrelease` name, or by the HelmRelease marker (`kind:
 * HelmRelease` / `apiVersion: helm.toolkit.fluxcd.io`) in its OWN diff region
 * (the chart rule's own per-file attribution discipline). The chart's own
 * manifest is never attributed as an external dependency, marker or not:
 * with several documents in one file the version line's owner is ambiguous,
 * and ambiguity keeps the ordinary primary. */
function chartUpdateIsExternalDependency(files: readonly ChangedFile[], fullDiffText: string): boolean {
  if (files.length === 0) return false;
  const regions = diffFileRegions(fullDiffText, files);
  return files.every((file) => {
    if (CHART_OWN_MANIFEST_FILE_RE.test(file.filename)) return false;
    if (HELMRELEASE_FILE_RE.test(file.filename)) return true;
    const region = regions.get(file.filename) ?? "";
    return CHART_PR_MARKER_RE.test(region);
  });
}

/** #2036: the single derived eligibility decision the lower-cost reviewer
 * (#2037) consumes. A PR qualifies only when its kind is one of the verified
 * dependency-update shapes, the kind's own strict proof (complete file listing
 * reconciled against the authoritative count, complete untruncated diff, every
 * changed line a reference/version line) holds, every version transition is a
 * forward stable-semver patch or minor bump within a non-zero major, and no
 * risk flag or unresolved selection-relevant linked metadata (#633) vetoes.
 * Author, title, label, branch, and bot identity never grant eligibility —
 * the decision rides on the pure-diff proof alone, so the same update from
 * Renovate, Dependabot, a shared automation account, or a human gets the same
 * decision. It selects the reviewer only: severity, evidence requirements,
 * and merge rules are untouched. */
function deriveLowerCostReviewerEligibility(
  prKind: string,
  files: readonly ChangedFile[],
  fullDiffText: string,
  riskFlags: readonly string[],
  linkedMetadataUncertain: boolean,
): boolean {
  if (!LOWER_COST_ELIGIBLE_KINDS.has(prKind)) return false;
  // Vetoes: any risk flag (risk signals may only make routing more
  // conservative), or a selection-relevant metadata source that was expected
  // but could not be determined — missing signals are not absent signals.
  if (riskFlags.length > 0) return false;
  if (linkedMetadataUncertain) return false;
  // The starting family: the kind's proof already established that the
  // digest is the only thing that changed — but a bare top-level `tag:`
  // value still needs repository or nesting attribution (see
  // digestOnlyRepositoryEvidence).
  if (prKind === "image_digest_only") return digestOnlyRepositoryEvidence(fullDiffText);
  if (prKind === "image_update" || prKind === "renovate_image_update") {
    const transitions = collectImageTagTransitions(fullDiffText);
    if (transitions === null) return false;
    return transitions.every(
      ([repo, oldTag, newTag]) =>
        !mentionsPlatformRuntimeImage(repo) &&
        oldTag !== null && newTag !== null && isForwardStablePatchOrMinor(oldTag, newTag),
    );
  }
  // Chart kinds: the version must belong to an EXTERNAL chart dependency —
  // the chart's own manifest carries the project's own release metadata and
  // never qualifies, and a file with no HelmRelease attribution proves
  // neither ownership nor source.
  if (!chartUpdateIsExternalDependency(files, fullDiffText)) return false;
  const transitions = collectChartVersionTransitions(fullDiffText);
  if (transitions === null) return false;
  return transitions.every(([oldValue, newValue]) => isForwardStablePatchOrMinor(oldValue, newValue));
}

// ---------------------------------------------------------------------------
// First-party project license metadata edits (#1834)
// ---------------------------------------------------------------------------

/** #1834: the exact-shape proof that every changed line on the PR's touched
 * dependency surfaces is FIRST-PARTY project license metadata — the project's
 * own `license` in an npm manifest, the mirror of that field in a lockfile
 * root-project or workspace package entry, or a pyproject.toml
 * `license`/`license-files` key. Such a PR pins no dependency declaration,
 * resolved identity, version, source, or integrity, so it is not a dependency
 * upgrade and must not enter the upstream-evidence obligation lane (the
 * AGPL-migration PRs whose license-field edits were read as upgrades).
 *
 * The proof FAILS CLOSED — no exemption, the historical filename-driven
 * classification stands — for every shape it cannot attribute exactly: any
 * other changed line on a dependency surface (a version, range, source,
 * integrity or relation edit), a license line whose enclosing object is a
 * third-party `node_modules` entry or a dependency map, a license edit whose
 * structural context is missing from its hunk, an added/removed/renamed
 * surface, a touched surface this grammar cannot parse (any other lockfile or
 * manifest), a truncated diff, an incomplete file listing, or a touched
 * surface whose observed +/- lines disagree with the listing's authoritative
 * per-file counts. Counts only: no package name, key, or license value is
 * ever retained. */
export interface FirstPartyMetadataEdits {
  /** Dependency-surface files the proof covered. */
  surfaces: number;
  /** First-party license value lines the proof attributed. */
  metadataLines: number;
}

/** pyproject.toml joins the npm shapes as a surface this grammar reads. */
const PROJECT_METADATA_TOML_RE = /(^|\/)pyproject\.toml$/;

/** A license metadata value line in an npm JSON surface: exactly one
 * `"license": "<string>"` pair. An object-valued or multi-line spelling
 * changes an opener or a body line and fails closed. */
const PROJECT_LICENSE_JSON_LINE_RE = /^"license"\s*:\s*"[^"]*"\s*,?$/;

/** A one-line `license`/`license-files` assignment in pyproject.toml; the
 * captured VALUE is then classified by shape (below). A multi-line spelling
 * changes an opener or a body line and fails closed. */
const PROJECT_LICENSE_TOML_LINE_RE = /^(license-files|license)\s*=\s*(.+)$/;

/** A TOML table header line (`[table]` / `[[array.of.tables]]`) in full
 * dotted-key grammar, quoted key components included — a quoted header is
 * real table context, never an invisible line. Escapes inside a quoted
 * component are treated as unparseable (fail closed). */
const PROJECT_METADATA_TOML_TABLE_RE =
  /^\[\[?\s*((?:[A-Za-z0-9_-]+|"[^"\\]*"|'[^']*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"[^"\\]*"|'[^']*'))*)\s*\]\]?$/;

/** A quoted header spelling (`["project"]`, `[project."optional-dependencies"]`)
 * or a bracketed line this grammar cannot parse leaves the enclosing table
 * uncertain, so it scopes nothing the allowlist below can accept. */
const UNATTRIBUTED_TOML_TABLE = "\u0000uncertain-table";

/** The TOML tables whose `license`/`license-files` key is project license
 * metadata. EVERYWHERE ELSE the same keys carry dependency semantics:
 * `[tool.poetry.dependencies]`, `[project.optional-dependencies]` and
 * `[dependency-groups]` entries are keyed by PACKAGE name (a package may be
 * named `license`), so any other visible table fails the proof closed —
 * including its quoted key spellings (`["project.optional-dependencies"]`
 * and `[project."optional-dependencies"]` are the same tables). With NO
 * visible table (a deep single-line hunk) only a value shape that spells no
 * dependency value in ANY table is accepted: bare SPDX strings and
 * `text`/`file` license tables (no admitted key is a Poetry/PEP 508 source
 * or version key). An array (`license-files = [...]`) is exactly the
 * `[dependency-groups]`/`[project.optional-dependencies]` entry value shape,
 * so it proves metadata only from a visible allowlist table. */
const PROJECT_LICENSE_TOML_TABLES: ReadonlySet<string> = new Set([
  "project", "project.license", "tool.poetry",
]);

/** PEP 440 pre-release/dev/post segment keywords; the dotless-pin shape is
 * digits followed by one of these (optionally then digits, e.g. `0a1`). */
const PEP440_SEGMENT_KEYWORD_RE = /^(?:a|b|c|rc|alpha|beta|pre|preview|dev|post|r|rev)$/i;

/** URL scheme prefix (RFC 3986 charset, so `git+https` counts): a
 * scheme-bearing string is a source reference, never an SPDX expression. */
const LICENSE_SOURCE_URL_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/** Poetry pre-2.0 keyword constraints stored verbatim in
 * `tool.poetry.dependencies` — string-valued pins no version guard sees. No
 * SPDX expression is one of these words. */
const POETRY_KEYWORD_CONSTRAINT_RE = /^(?:latest|next|previous)$/i;

/** True when a quoted TOML string is a license expression, never a package
 * version specifier. Every PEP 440 / Poetry specifier starts with a digit or
 * spells an operator (`*`, `^`, `~`, `<`, `>`, `=`, `!`) or contains `|`,
 * possibly behind PEP 440's insignificant leading `v`, or is one of Poetry's
 * legacy keyword channels (`latest`/`next`/`previous`); no SPDX expression
 * does — the one documented license spelling with angle brackets
 * ("SEE LICENSE IN <file>") is allowed by exact prefix. A digit-leading
 * value is admitted only as digit-then-LETTERS-END whose letters are not a
 * PEP 440 segment keyword: that admits the digit-leading SPDX ids ("0BSD")
 * while rejecting every dotless prerelease/dev pin (`0a`, `0a1`, `1rc`,
 * `2dev1`, `v2dev`) a package named `license` could be pinned to. A
 * scheme-bearing value (`https://…`, `git+ssh://…`) is a source reference —
 * PEP 508 direct references and Poetry VCS URLs spell dependencies that way
 * and `+` is not an operator character the guard above catches — so it is
 * rejected before any other shape is considered. */
function isProjectLicenseString(value: string): boolean {
  if (LICENSE_SOURCE_URL_RE.test(value)) return false;
  if (value.startsWith("SEE LICENSE IN ")) return true;
  if (POETRY_KEYWORD_CONSTRAINT_RE.test(value)) return false;
  if (/[<>=~^!|*]/.test(value)) return false;
  const version = /^[vV](?=[0-9])/.test(value) ? value.slice(1) : value;
  if (/^[0-9]/.test(version)) {
    const pin = /^([0-9]+)([A-Za-z]+)$/.exec(version);
    return pin !== null && !PEP440_SEGMENT_KEYWORD_RE.test(pin[2] ?? "");
  }
  return value !== "";
}

/** True when `key = value` on a pyproject.toml line is a first-party license
 * metadata assignment: `license` takes an SPDX string or a
 * `{ text = "…" }` / `{ file = "…" }` / `{ text = "…", file = "…" }` table
 * (the legacy setuptools spelling carries both; optionally with a glob
 * `files` array) — value shapes no dependency value spells, so a contextless
 * hunk may still attribute them by shape;
 * `license-files` takes an array of glob strings, the same value shape a
 * dependency-group entry has, so it counts ONLY when `attributed` proves a
 * visible allowlist table. Source tables (`{ git = … }`), version ranges,
 * marker arrays and dependency lists — the spellings of a dependency named
 * `license` — match nothing here. The shape guard must see the value the
 * package manager sees, so any spelling whose raw inner text TOML decodes
 * differently fails closed before the guard runs. */
function isProjectLicenseTomlAssignment(key: string, value: string, attributed: boolean): boolean {
  const basic = /^"(.*)"$/.exec(value);
  // A basic string decodes escapes and a `"""` spelling is one string, so the
  // raw inner text can hide the decoded value from the shape guard
  // (`"\u0031.0"` IS the pin `1.0`; `"""1.0"""` IS `1.0`): any escape or
  // inner quote fails closed. A plain literal string ('…') is verbatim.
  if (basic !== null && /["\\]/.test(basic[1] ?? "")) return false;
  const literal = basic === null ? /^'(.*)'$/.exec(value) : null;
  if (literal !== null && (literal[1] ?? "").includes("'")) return false;
  const textValue = basic ?? literal;
  if (key === "license") {
    if (textValue !== null) return isProjectLicenseString(textValue[1] ?? "");
    const table = /^\{\s*(?:text|file)\s*=\s*(?:"[^"]*"|'[^']*')(?:\s*,\s*(?:text|file)\s*=\s*(?:"[^"]*"|'[^']*'))?(?:\s*,\s*files\s*=\s*\[[^[\]]*\])?\s*,?\s*\}$/.exec(value);
    if (table === null) return false;
    const files = /files\s*=\s*\[([^[\]]*)\]/.exec(value);
    return files === null || tomlGlobArrayIsClean(files[1] ?? "");
  }
  // license-files: an array of plain glob strings (no nested tables, no
  // unquoted tokens). An array under a dependency-keyed group that merely
  // happens to spell `license-files` is a valid dependency-group entry, so
  // the value shape proves nothing — require the visible table.
  if (!attributed) return false;
  const array = /^\[\s*([^[\]]*)\s*\]$/.exec(value);
  if (array === null) return false;
  return tomlGlobArrayIsClean(array[1] ?? "");
}

/** One-line TOML string-array body: every element a quoted path/glob with no
 * version-specifier or source characters (globs may keep `*` and `?`), and a
 * path SHAPE — a `/`, `.`, glob char, or an uppercase run the way license
 * files are actually named. With the visible-table attribution above this is
 * defense-in-depth, not the sole proof: package names carry `.` too. */
function tomlGlobArrayIsClean(body: string): boolean {
  const trimmed = body.trim();
  if (trimmed === "") return true;
  for (const element of trimmed.split(",")) {
    const item = /^"([^"]*)"$/.exec(element.trim()) ?? /^'([^']*)'$/.exec(element.trim());
    if (item === null) return false;
    const path = item[1] ?? "";
    if (/[<>=~^!|]/.test(path)) return false;
    if (!/[*?/.]|[A-Z]/.test(path)) return false;
  }
  return true;
}

/** A pretty-printed JSON object opener (`"key": {`), the empty key included —
 * the lockfile root-project entry is keyed `""`. */
const PROJECT_METADATA_OPENER_RE = /^"((?:[^"\\]|\\.)*)"\s*:\s*\{$/;
/** A pretty-printed array opener — elements are content, not metadata. */
const PROJECT_METADATA_ARRAY_OPENER_RE = /^"((?:[^"\\]|\\.)*)"\s*:\s*\[$/;
/** A one-line scalar pair: string (escapes allowed), number, boolean, null. */
const PROJECT_METADATA_PAIR_RE =
  /^"((?:[^"\\]|\\.)+)"\s*:\s*(?:"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)\s*,?$/;
/** A one-line balanced inline object/array value — opens no frame. */
const PROJECT_METADATA_INLINE_RE = /^"[^"]*"\s*:\s*[\[{].*[}\]]\s*,?$/;
/** A bare string element inside a pretty-printed array. */
const PROJECT_METADATA_ARRAY_ITEM_RE = /^"(?:[^"\\]|\\.)*"\s*,?$/;
/** A close/punctuation-only line. */
const PROJECT_METADATA_CLOSE_RE = /^[}\],]+$/;
/** Frame labels: the file's root object (a bare `{` seen with an empty
 * stack), an anonymous object (a bare `{` nested — never attributable), and
 * the suffix marking an array frame. */
const METADATA_ROOT_FRAME = "\u0000root";
const METADATA_ANON_FRAME = "\u0000anon";
const METADATA_ARRAY_SUFFIX = "\u0000arr";

/** The file's project-license metadata line count, or null when the region
 * holds a changed line this grammar cannot attribute to first-party license
 * metadata. Attribution is hunk-local (frame state resets at every `@@`, the
 * #1657 discipline): a JSON license line counts only when the hunk's visible
 * structure places it directly inside a first-party object. */
function countProjectMetadataLines(
  region: string,
  surface: MetadataGrammarSurface,
  metadataLineIndexes?: Set<number>,
  allowMixedChanges = false,
): number | null {
  const toml = surface === "toml";
  const isLockfile = surface === "lockfile";
  let frames: string[] = [];
  // The last TOML table header VISIBLE in this hunk (null = none visible —
  // e.g. the deep single-line change the real miso-gallery diff shows).
  let tomlTable: string | null = null;
  let licenseLines = 0;
  let lines = 0;
  const regionLines = region.split("\n");
  for (let lineIndex = 0; lineIndex < regionLines.length; lineIndex += 1) {
    const raw = regionLines[lineIndex] ?? "";
    if (++lines > DEPENDENCY_SCOPE_MAX_LINES) return null;
    if (raw.startsWith("@@") || raw.startsWith("diff --git ")
      || raw.startsWith("--- ") || raw.startsWith("+++ ")) {
      frames = [];
      tomlTable = null;
      continue;
    }
    if (BINARY_DIFF_LINE_RE.test(raw)) return null;
    if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
    const sign = raw.startsWith("-") ? "-" : raw.startsWith("+") ? "+" : "";
    const content = (sign === "" ? raw : raw.slice(1)).trim();
    if (content === "") continue;
    if (toml) {
      const table = PROJECT_METADATA_TOML_TABLE_RE.exec(content);
      if (table !== null || content.startsWith("[")) {
        // A changed table header is a shape change; a context header scopes
        // every following line of this hunk. Any quoting, mismatched bracket
        // pairing, or unparseable bracket line scopes an unattributable
        // table — even `["project"]`, whose quoting means the same table —
        // and never inherits the previously visible one.
        if (sign !== "") return null;
        const name = (table?.[1] ?? "").replace(/\s*\.\s*/g, ".");
        const paired = content.startsWith("[[") === content.endsWith("]]");
        // An `[[array-of-tables]]` header is never a project table (PEP 621
        // and Poetry define these as plain tables), so it may not scope the
        // allowlist even when the dotted name matches.
        tomlTable = table === null || !paired || content.startsWith("[[")
          || /["']/.test(name)
          ? UNATTRIBUTED_TOML_TABLE
          : name;
        continue;
      }
      if (sign === "") continue;
      const assignment = PROJECT_LICENSE_TOML_LINE_RE.exec(content);
      if (assignment === null) return null;
      if (tomlTable !== null && !PROJECT_LICENSE_TOML_TABLES.has(tomlTable)) return null;
      if (!isProjectLicenseTomlAssignment(assignment[1] ?? "", (assignment[2] ?? "").trim(),
        tomlTable !== null)) return null;
      if (metadataLineIndexes !== undefined) metadataLineIndexes.add(lineIndex);
      licenseLines += 1;
      continue;
    }
    if (content === "{") {
      // A changed structural opener is a shape change, never metadata.
      if (sign !== "") return null;
      frames.push(frames.length === 0 ? METADATA_ROOT_FRAME : METADATA_ANON_FRAME);
      continue;
    }
    if (PROJECT_METADATA_CLOSE_RE.test(content)) {
      if (sign !== "") return null;
      for (const ch of content) {
        if ((ch === "}" || ch === "]") && frames.length > 0) frames.pop();
      }
      continue;
    }
    if (PROJECT_METADATA_INLINE_RE.test(content)) {
      // A changed inline object/array value could be anything; context
      // opens no frame.
      if (sign !== "") return null;
      continue;
    }
    const opener = PROJECT_METADATA_OPENER_RE.exec(content);
    if (opener !== null) {
      if (sign !== "") return null;
      const key = opener[1] ?? "";
      // JSON-escaped key spellings (`\u002f`-style path re-spellings) hide
      // which entry a line belongs to — never attributable.
      if (key.includes("\\")) return null;
      frames.push(key);
      continue;
    }
    const arrayOpener = PROJECT_METADATA_ARRAY_OPENER_RE.exec(content);
    if (arrayOpener !== null) {
      if (sign !== "") return null;
      const key = arrayOpener[1] ?? "";
      if (key.includes("\\")) return null;
      frames.push(`${key}${METADATA_ARRAY_SUFFIX}`);
      continue;
    }
    const pair = PROJECT_METADATA_PAIR_RE.exec(content);
    if (pair !== null) {
      if (sign === "") continue;
      if (!PROJECT_LICENSE_JSON_LINE_RE.test(content)) {
        if (allowMixedChanges) continue;
        return null;
      }
      const top = frames[frames.length - 1] ?? "";
      if (top.endsWith(METADATA_ARRAY_SUFFIX)) return null;
      if (isLockfile ? !lockfileLicenseFramesAreFirstParty(frames)
        : !(frames.length === 1 && frames[0] === METADATA_ROOT_FRAME)) return null;
      if (metadataLineIndexes !== undefined) metadataLineIndexes.add(lineIndex);
      licenseLines += 1;
      continue;
    }
    if (PROJECT_METADATA_ARRAY_ITEM_RE.test(content)
      && (frames[frames.length - 1] ?? "").endsWith(METADATA_ARRAY_SUFFIX)) {
      if (sign !== "") return null;
      continue;
    }
    // Unknown syntax may change the enclosing structure, even in context.
    if (allowMixedChanges || sign !== "") return null;
  }
  return licenseLines;
}

/** The license line's enclosing entry inside an npm lockfile is provably the
 * project's own: the full chain `packages → entry` (a `packages` child that
 * is not a `node_modules/…` package is the root-project mirror or a
 * workspace), or — for deep hunks that show the entry opener but never the
 * `packages` header — a lone `""` opener (only the root project's entry is
 * keyed `""`) or a repo-relative directory path (every third-party package
 * under `packages` is keyed `node_modules/…`, and the legacy `dependencies`
 * mirror keys bare or `@`-scoped names, neither an unscoped path). Anything
 * else — including a license line nested inside an entry's own
 * `dependencies` map, where a package could be named `license` — fails. */
function lockfileLicenseFramesAreFirstParty(frames: readonly string[]): boolean {
  const firstPartyEntryKey = (key: string): boolean =>
    !key.endsWith(METADATA_ARRAY_SUFFIX) && !key.startsWith("@")
    && !key.startsWith(METADATA_ROOT_FRAME) && !key.startsWith(METADATA_ANON_FRAME)
    && !/(^|\/)node_modules(\/|$)/.test(key);
  if (frames.length === 2 && frames[0] === "packages") {
    const entry = frames[1] ?? "";
    return firstPartyEntryKey(entry) && !entry.startsWith("\u0000");
  }
  if (frames.length === 1) {
    const entry = frames[0] ?? "";
    if (entry === "") return true;
    // A lone path-key frame proves a workspace entry ONLY because the
    // third-party spellings above are excluded; the root `{` was not
    // visible, so `entry.includes("/")` is what separates a workspace path
    // from a bare legacy-section package name.
    return firstPartyEntryKey(entry) && entry.includes("/");
  }
  return false;
}

/** The grammar surfaces this file's reader understands. */
type MetadataGrammarSurface = "toml" | "lockfile" | "manifest";

/** The grammar surface an EXACT filename names, or null when this grammar
 * cannot read it (a `node_modules` entry, or any lockfile/manifest it does not
 * parse — poetry, requirements, gradle, …). */
function exactMetadataSurface(filename: string): MetadataGrammarSurface | null {
  if (/(^|\/)node_modules\//.test(filename)) return null;
  if (PROJECT_METADATA_TOML_RE.test(filename)) return "toml";
  if (NPM_LOCKFILE_SHAPE_RE.test(filename)) return "lockfile";
  if (NPM_MANIFEST_SHAPE_RE.test(filename)) return "manifest";
  return null;
}

/** A trailing template/variant extension on an otherwise-readable surface
 * (`package.json.tmpl`, `pyproject.toml.orig`); stripping it reaches the
 * surface the template generates. */
const TEMPLATE_VARIANT_SUFFIX_RE =
  /(?:\.(?:tmpl|template|tpl|orig|in|example|dist|sample|bak|j2|jinja2?|erb|tt2?))+$/i;

/** The surface a touched file may be read as: an exact metadata surface, or an
 * advertised template/variant whose base this grammar reads. A template over a
 * surface the grammar cannot parse (`poetry.lock.tmpl`) stays null, so it
 * breaks the claim exactly like the unparsed surface it advertises. */
function metadataGrammarSurface(filename: string): MetadataGrammarSurface | null {
  const exact = exactMetadataSurface(filename);
  if (exact !== null) return exact;
  const base = filename.replace(TEMPLATE_VARIANT_SUFFIX_RE, "");
  return base === filename ? null : exactMetadataSurface(base);
}

function isProjectMetadataSurface(filename: string): boolean {
  return exactMetadataSurface(filename) !== null;
}

/** Basename that advertises dependency pins in a spelling a naive name match
 * would miss — a template or variant of a known manifest/lockfile name
 * (`package.json.tmpl`, `pyproject.toml.orig`, `requirements-dev.txt`) — so a
 * touched one never sits outside the license-metadata claim: a template whose
 * base this grammar reads is parsed as that base (see
 * {@link metadataGrammarSurface}); one whose base it cannot read breaks the
 * claim. The name itself is required but not its ending: `(?![A-Za-z0-9])` lets any
 * suffix through (`*.tmpl`, `*.orig`, `*.j2`) while a longer word
 * (`go.model.ts`, `setup.pytorch.md`) stays a non-surface. Kept a superset of
 * {@link UNPARSED_DEPENDENCY_SURFACE_RES}. */
const DEPENDENCY_ADVERTISEMENT_SHAPE_RE =
  /(^|\/)(?:package[.-]json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.ya?ml|pnpm-workspace\.ya?ml|bun\.lockb?|deno\.(?:jsonc?|lock)|poetry\.lock|uv\.lock|pipfile(?:\.lock)?|requirements[-\w.]*\.txt|conda-lock\.ya?ml|pyproject\.toml|setup\.(?:py|cfg)|go\.(?:mod|sum)|cargo\.(?:toml|lock)|gemfile(?:\.lock)?|composer\.(?:json|lock)|mix\.(?:exs|lock)|pubspec\.(?:ya?ml|lock)|(?:build|settings)\.gradle(?:\.kts)?|(?:libs\.versions|versions)\.toml|podfile(?:\.lock)?|packages\.lock\.json|pom\.xml|project\.assets\.json|packages\.config)(?![A-Za-z0-9])/i;

function isDependencyAdvertisementSurface(filename: string): boolean {
  return DEPENDENCY_ADVERTISEMENT_SHAPE_RE.test(filename);
}

// A hunk-local, explicit JSON dependency object is required; isolated pins are ambiguous.
function hasScaffoldPinDelta(filename: string, region: string): boolean {
  if (!/(?:^|\/)(?:templates?|scaffolds?)\//i.test(filename)
    && !/\.(?:tpl|tmpl|template|j2)$/i.test(filename)) return false;
  const section = /^ [ \t]*"(?:dependencies|devDependencies|peerDependencies|optionalDependencies)"[ \t]*:[ \t]*\{[ \t]*$/;
  const pin = /^([+-])[ \t]*"([@\w./-]+)"[ \t]*:[ \t]*"([~^<>=*\d][\w.+*<>=~^|-]*\d[\w.+*<>=~^|-]*)"[ \t]*,?[ \t]*$/;
  let inDependencies = false;
  let removed = new Map<string, Set<string>>();
  let added = new Map<string, Set<string>>();
  const hasDelta = (): boolean => [...removed].some(([key, values]) =>
    [...(added.get(key) ?? [])].some((value) => !values.has(value)));
  for (const line of region.split("\n")) {
    if (line.startsWith("@@ ") || (inDependencies && !/^[ +\-][ \t]*"[^"\n]+"[ \t]*:[ \t]*"[^"\n]*"[ \t]*,?[ \t]*$/.test(line))) {
      if (hasDelta()) return true;
      inDependencies = false;
      removed = new Map();
      added = new Map();
    }
    if (section.test(line)) {
      inDependencies = true;
      continue;
    }
    if (!inDependencies) continue;
    const match = pin.exec(line);
    if (match === null) continue;
    const values = match[1] === "+" ? added : removed;
    const key = match[2]!;
    if (!values.has(key)) values.set(key, new Set());
    values.get(key)!.add(match[3]!);
  }
  return hasDelta();
}

/** The `+`/`-` content-line counts of one file's diff regions: the same
 * counts the platform's file listing reports. Hunk/file headers, `index`
 * lines and `\ No newline` markers are not edits. A content line starting
 * with `++ `/`-- ` collides with the `+++ `/`--- ` header spelling and goes
 * uncounted, which only ever fails the reconciliation, never blesses it. */
function countRegionLineChanges(region: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const raw of region.split("\n")) {
    if (raw.startsWith("+++ ") || raw.startsWith("--- ") || raw.startsWith("\\")) continue;
    if (raw.startsWith("+")) added += 1;
    else if (raw.startsWith("-")) removed += 1;
  }
  return { added, removed };
}

/** Evaluate the #1834 first-party license-metadata proof over the COMPLETE
 * diff. Non-null ONLY when at least one license metadata line was attributed,
 * every changed line on every touched dependency surface is such a line, and
 * each touched surface's observed `+`/`-` lines equal the listing's
 * authoritative per-file counts (see {@link FirstPartyMetadataEdits}); every
 * uncertain shape returns null so the caller keeps the historical
 * `dependency_upgrade` classification. */
export function evaluateFirstPartyMetadataEdits(
  files: readonly ChangedFile[],
  fullDiffText: string,
  authoritativeChangedFiles: number | undefined,
): FirstPartyMetadataEdits | null {
  const regions = diffFileRegions(fullDiffText, files);
  const touched = files.filter((file) =>
    isProjectMetadataSurface(file.filename)
    || matchesAny(file.filename, DEPENDENCY_PATTERNS)
    || isDependencyAdvertisementSurface(file.filename)
    || hasScaffoldPinDelta(file.filename, regions.get(file.filename) ?? ""));
  if (touched.length === 0) return null;
  // "No dependency delta anywhere" is an only-claim: it needs the proven-
  // complete listing and the untruncated diff, exactly like the #909 rules.
  if (!fileListComplete(files, authoritativeChangedFiles)) return null;
  if (DIFF_TRUNCATION_MARKER_RE.test(fullDiffText)) return null;
  // Listing-vs-diff reconciliation: a file the diff names but the
  // proven-complete listing does not means the two reads disagree, and the
  // claim surface is then not the reviewed change set. An unresolvable
  // `diff --git` header (git's quoted-path form) names no file at all and
  // fails closed exactly like the scope parser's rule for the same shape.
  const listed = new Set(files.map((file) => file.filename));
  for (const line of fullDiffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const header = DIFF_GIT_HEADER.exec(line);
      if (header === null || !listed.has(header[2] ?? "")) return null;
    } else if (line.startsWith("+++ b/")) {
      const path = line.slice(6).trim();
      if (path !== "/dev/null" && !listed.has(path)) return null;
    }
  }
  let surfaces = 0;
  let metadataLines = 0;
  for (const file of touched) {
    // A surface this grammar cannot read (any other lockfile or manifest, or a
    // template over one) breaks the claim; so does a surface the edit did not
    // merely modify. An advertised template of a readable surface is parsed AS
    // that surface, so its license-only hunks count and its pin hunks fail.
    const surface = metadataGrammarSurface(file.filename);
    if (surface === null) return null;
    if (file.status !== "modified") return null;
    const region = regions.get(file.filename);
    if (region === undefined) return null;
    // #909 discipline per touched file: a hunk the diff read dropped (or a
    // listing without authoritative counts) must not let license-only hunks
    // certify a surface that also moved a dependency.
    const observed = countRegionLineChanges(region);
    if (file.additions !== observed.added || file.deletions !== observed.removed) return null;
    const counted = countProjectMetadataLines(region, surface);
    if (counted === null) return null;
    surfaces += 1;
    metadataLines += counted;
  }
  if (metadataLines === 0) return null;
  return { surfaces, metadataLines };
}

// ---------------------------------------------------------------------------
// Checklist derivation
// ---------------------------------------------------------------------------

/** Checklist items per risk class. Keys are pr_kind values AND the file-based
 * risk flags (which share names), so a flag like auth_changes detected on an
 * app_code PR still pulls in the auth checklist (#157).
 *
 * #1379: the dependency families carry three deterministic upstream-evidence
 * obligations — provenance, the exact old→new upstream delta, and the
 * security-advisory check — whose unresolved coverage prevents a clean
 * published verdict (strictReviewResult: incomplete required checks ⇒
 * review_result "partial", never "clean"). `renovate_digest_only` and
 * `image_digest_only` are deliberately untouched: a digest-only refresh has
 * no upstream version range to evidence, and their benign zero-selection
 * gates stay exactly as-is. */
const IMAGE_EVIDENCE_CHECKS: readonly string[] = [
  "establish upstream provenance for the updated image: publisher and canonical source repository",
  "inspect the exact old→new upstream release delta for the updated image",
  "check upstream security advisories for the updated image version range, or report the advisory check as not performed",
];
const CHART_EVIDENCE_CHECKS: readonly string[] = [
  "establish upstream provenance for the updated chart: publisher and canonical source repository",
  "inspect the exact old→new upstream release delta for the updated chart",
  "check upstream security advisories for the updated chart version range, or report the advisory check as not performed",
];
const DEPENDENCY_EVIDENCE_CHECKS: readonly string[] = [
  "establish upstream provenance for the updated dependency: publisher and canonical source repository",
  "inspect the exact old→new upstream release delta for the updated dependency",
  "check upstream security advisories for the updated dependency version range, or report the advisory check as not performed",
];
const PLATFORM_EVIDENCE_CHECKS: readonly string[] = [
  "establish upstream provenance for the updated platform/runtime component: publisher and canonical source repository",
  "inspect the exact old→new upstream release delta for the updated platform/runtime component",
  "check upstream security advisories for the updated platform/runtime component version range, or report the advisory check as not performed",
];
// #1379: an action ref bump is a dependency update of the packaged-action
// kind — it carries the generic dependency wording (deviation noted in the
// issue thread: the spec names no dedicated family for action_update).
const ACTION_EVIDENCE_CHECKS = DEPENDENCY_EVIDENCE_CHECKS;

// #1657 (review): TRUSTED EVIDENCE-CLASS TAGS — the producer declares, next
// to the rows it emits, whether a check is an attention signal, an
// explicitly-objective mechanical gate (with its gate kind and acquisition
// obligations), or an ordinary semantic review question. Row class is THIS
// metadata, never inferred from the row's wording downstream: an untagged
// row is `legacy` and keeps pre-#1657 gating semantics, so a newly added
// sentence without a tag fails safe (gating), and a dynamic/hand-written
// check can never become non-gating because its text happens to look like
// a review prompt. Keys are the exact static sentences above.
type MustCheckEvidenceTag = {
  text: string;
  row_class: "attention" | "objective" | "review-prompt";
  gate?: "ci-evidence" | "dependency-evidence" | "source-identity";
  obligations?: ("provenance" | "release_delta" | "security_advisory")[];
  /** #1657 (review round 2): rows whose trusted scope comes from the
   * producer's parse of the PR's own changed dependency surfaces. #1763:
   * the image and chart rows now take the producer's parsed scope too —
   * the parse reads container-image / OCI-chart surfaces. Platform rows
   * still carry NO scope source — they fail closed (never kind-only
   * credit) until a reliable parse exists. */
  takes_dependency_scope?: boolean;
  dependency_scope?: DependencyScopeEntry[];
};

const REVIEW_PROMPT_TAG: MustCheckEvidenceTag["row_class"] = "review-prompt";

const MUST_CHECK_EVIDENCE_TAGS: Readonly<Record<string, MustCheckEvidenceTag>> = Object.assign(
  Object.fromEntries([
    // Attention/routing rows: attention signals, not propositions.
    ["treat as critical — verify all changes thoroughly", { text: "treat as critical — verify all changes thoroughly", row_class: "attention" }],
    ["treat as high priority — verify correctness carefully", { text: "treat as high priority — verify correctness carefully", row_class: "attention" }],
  ] as Array<[string, MustCheckEvidenceTag]>),
  // The upstream-evidence families: explicitly-objective acquisition gates,
  // one row per obligation kind (positional — the family arrays are const).
  Object.fromEntries(
    [IMAGE_EVIDENCE_CHECKS, CHART_EVIDENCE_CHECKS, DEPENDENCY_EVIDENCE_CHECKS, PLATFORM_EVIDENCE_CHECKS].flatMap(
      (family) => {
        // #1763: the producer's scope parse now covers container-image and
        // OCI-chart surfaces, so the image and chart families carry it like
        // the npm family. Platform rows still fail closed (no scope → no
        // kind-only credit) until a reliable parse exists for them.
        const takesScope = family === DEPENDENCY_EVIDENCE_CHECKS
          || family === IMAGE_EVIDENCE_CHECKS
          || family === CHART_EVIDENCE_CHECKS;
        return ([
          [family[0], { text: family[0], row_class: "objective", gate: "dependency-evidence", obligations: ["provenance"] }],
          [family[1], { text: family[1], row_class: "objective", gate: "dependency-evidence", obligations: ["release_delta"] }],
          [family[2], { text: family[2], row_class: "objective", gate: "dependency-evidence", obligations: ["security_advisory"] }],
        ] as Array<[string, MustCheckEvidenceTag]>).map(([text, tag]) => [
          text,
          takesScope ? { ...tag, takes_dependency_scope: true } : tag,
        ]);
      },
    ),
  ),
  Object.fromEntries([
    // The security-sensitive flag row names two acquisition kinds, and its
    // trusted scope is the same npm-dependency parse.
    ["verify the update provenance and any referenced security advisory",
      { text: "verify the update provenance and any referenced security advisory", row_class: "objective", gate: "dependency-evidence", obligations: ["provenance", "security_advisory"], takes_dependency_scope: true }],
    // The #1595 lockfile-refresh aggregate advisory row: its trusted scope
    // is the producer's parse of the PR's own changed dependency surfaces.
    ["check upstream security advisories for the packages changed in this lockfile-only refresh, or report the advisory check as not performed",
      { text: "check upstream security advisories for the packages changed in this lockfile-only refresh, or report the advisory check as not performed", row_class: "objective", gate: "dependency-evidence", obligations: ["security_advisory"], takes_dependency_scope: true }],
    // Objective CI ask: the test-run requirement settles from exact-head CI.
    ["run full test suite after upgrade", { text: "run full test suite after upgrade", row_class: "objective", gate: "ci-evidence" }],
  ] as Array<[string, MustCheckEvidenceTag]>),
  // Every remaining static sentence is an ordinary semantic review question:
  // tagged review-prompt by the producer (never left to a downstream guess).
  Object.fromEntries(
    [
      "verify no functional changes beyond lockfile hashes",
      "verify only image digests changed; repository and tag unchanged",
      "verify only image tags/digests changed; repository unchanged",
      "verify only chart/version values changed",
      "check for breaking API changes in updated dependencies",
      "validate manifest against target cluster version",
      "check for resource quota / limit changes",
      "review auth flow for regression",
      "verify session token handling is correct",
      "verify route access controls are in place",
      "check for unintended public endpoints",
      "verify file path sanitization",
      "check for directory traversal vulnerabilities",
      "review for path traversal vulnerabilities",
      "test with edge-case paths (null bytes, symlinks)",
      "verify secrets are not logged or exposed in diffs",
      "check secret rotation impact",
      "review migration for data loss risk",
      "test migration on a copy of production schema",
      "explicitly address the linked security issue",
      "verify audit findings are addressed",
    ].map((text) => [text, { text, row_class: REVIEW_PROMPT_TAG }] as [string, MustCheckEvidenceTag]),
  ),
) as Readonly<Record<string, MustCheckEvidenceTag>>;

// #1657 (review round 3): bounded caps for the trusted dependency-scope
// parse. The parse reads the PR's own changed dependency surfaces — never
// checklist or reviewer prose. Every cap FAILS THE SCOPE CLOSED
// (unavailable): a truncated scan or a partial entry set is never trusted
// as complete.
const DEPENDENCY_SCOPE_MAX_LINES = 4000;
const DEPENDENCY_SCOPE_MAX_ENTRIES = 20;
const DEPENDENCY_SCOPE_MAX_ENTRY_VERSIONS = 16;
const DEPENDENCY_SCOPE_MAX_LINE_VERSIONS = 8;
const DEPENDENCY_SCOPE_SLUG_RE = /^[a-z0-9@/._-]{1,214}$/;
/** Exact version tokens only — the same x.y.z(+-suffix) shape the evidence
 * seam's version-boundary matcher treats as a version identity, so a
 * recorded version is checkable against receipts and a partial numeric run
 * never stands in for one. */
const DEPENDENCY_SCOPE_VERSION_TOKEN_RE = /\b\d+(?:\.\d+){2,}(?:[-+][0-9A-Za-z.-]+)?\b/g;
/** The same shape anchored for EXACT whole-value validation — a lockfile
 * `"version"` field value must be exactly one version token, never a range
 * or a value merely containing one. */
const DEPENDENCY_SCOPE_EXACT_VERSION_RE = /^\d+(?:\.\d+){2,}(?:[-+][0-9A-Za-z.-]+)?$/;
/** #1657 (review round 3): trusted scope comes ONLY from producer-
 * recognized dependency surfaces — an npm lockfile, an npm manifest, or a
 * Helm chart manifest. Dependency-shaped text in any other changed file
 * (source, docs, tests) never enters trusted scope, whatever it looks
 * like. */
const NPM_LOCKFILE_SHAPE_RE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json)$/;
const NPM_MANIFEST_SHAPE_RE = /(^|\/)package\.json$/;
const CHART_MANIFEST_SHAPE_RE = /(^|\/)Chart\.yaml$/;
/** Dependency surfaces this parser does NOT read. When one of them changes,
 * the complete changed-dependency identity set is not provable (an
 * ecosystem this runtime cannot scope) — the scope fails closed rather
 * than pretending an npm-only view is the whole update. */
const UNPARSED_DEPENDENCY_SURFACE_RES: readonly RegExp[] = [
  /(^|\/)(yarn\.lock|pnpm-lock\.yaml|composer\.lock|poetry\.lock|Pipfile\.lock|uv\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|mix\.lock)$/,
  /(^|\/)(go\.mod|Cargo\.toml|composer\.json|Pipfile|pyproject\.toml|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/,
  /(^|\/)requirements[^/]*\.txt$/,
];
const NPM_SECTION_OPEN_RE = /^\s*"(dependencies|devDependencies|peerDependencies|optionalDependencies)"\s*:\s*\{/;
const NPM_SECTION_PAIR_RE = /^\s*"([^"]+)"\s*:\s*"([^"]*)"\s*,?\s*$/;
const NPM_SECTION_CLOSE_RE = /^\s*\}\s*,?\s*$/;
const CHART_NAME_LINE_RE = /^name:\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/;
const CHART_IDENTITY_VERSION_LINE_RE = /^(?:version|appVersion):\s*([A-Za-z0-9][A-Za-z0-9._+-]*)\s*$/;
/** #1763: container-image and OCI-Helm-chart surfaces — Kustomize files,
 * Flux HelmReleases, Kubernetes workloads, compose files, Helm values files,
 * and Dockerfiles: the surfaces Renovate's docker and helm-oci managers
 * bump. Dependency-shaped text in any OTHER changed file still never
 * enters trusted scope — the one content-recognized exception is the Flux
 * OCIRepository manifest marker below. */
const IMAGE_SURFACE_SHAPE_RES: readonly RegExp[] = [
  /(^|\/)kustomization(\.ya?ml)?$/i,
  /(^|\/)[^/]*(helmrelease|helm-release|helm_release)[^/]*\.ya?ml$/i,
  /(^|\/)(deployment|statefulset|daemonset|cronjob)[^/]*\.ya?ml$/i,
  /(^|\/)(docker-)?compose[^/]*\.ya?ml$/i,
  /(^|\/)values[^/]*\.ya?ml$/i,
  /(^|\/)Dockerfile(\..+)?$/i,
  /\.dockerfile$/i,
];
/** #1763 (review finding on #1782): Flux OCIRepository manifests are named
 * after the RELEASE (`prometheus-blackbox-exporter.yaml`), not after their
 * kind, so no file-name shape above matches them and the `oci://` url +
 * `ref.tag` bump this grammar already parses never reaches it. Recognition
 * therefore also reads CONTENT: a YAML file whose own diff carries the
 * Kubernetes document-marker PAIR at ROOT column — a `kind: OCIRepository`
 * line and an `apiVersion: source.toolkit.fluxcd.io/…` line (context,
 * added, or removed, in any hunk; the diff prefix char is the only leading
 * byte allowed, so an indented mention in prose or a list item marks
 * nothing) — is an image/chart surface for this diff. Stricter than the
 * row-gate's `CHART_PR_MARKER_RE` because this feeds TRUSTED identity, not
 * a classification lane: both markers belong to a genuine Flux source
 * manifest, and a bare keyword mention must not open the grammar. The
 * marker needs no hunk position: recognition is FILE-level, while
 * attribution stays HUNK-LOCAL, so a bump whose hunk cannot anchor fails
 * the scope CLOSED like every other unattributable identity. A marker in a
 * non-YAML file (docs, test fixture) recognizes nothing; HelmRelease
 * manifests keep their existing file-name arm (their `spec.chart.spec.version`
 * has no anchor in this grammar, so content-recog for them would fail-close
 * mixed diffs without ever parsing — deliberately left out). */
const FLUX_OCI_REPOSITORY_KIND_RE = /^[-+ ]?kind\s*:\s*["']?OCIRepository["']?\s*$/;
const FLUX_SOURCE_API_VERSION_RE = /^[-+ ]?apiVersion\s*:\s*["']?source\.toolkit\.fluxcd\.io\//;
const FLUX_SURFACE_YAML_RE = /\.ya?ml$/i;

/** The changed YAML files of this diff whose own region carries BOTH Flux
 * source-manifest markers (file-scoped: a marker in one file's diff says
 * nothing about another file, same rule as `diffFileRegions`). A
 * `diff --git` header whose path this grammar cannot resolve claims no
 * file, so the following lines attribute to nothing here. */
function fluxOciRepositorySurfaceFiles(diffLines: readonly string[]): Set<string> {
  const files = new Set<string>();
  const kindFiles = new Set<string>();
  const apiVersionFiles = new Set<string>();
  let currentFile = "";
  for (const line of diffLines) {
    if (line.startsWith("diff --git ")) {
      const fileHeader = DIFF_GIT_HEADER.exec(line);
      currentFile = fileHeader === null ? "" : (fileHeader[1] ?? "");
      continue;
    }
    if (currentFile === "" || !FLUX_SURFACE_YAML_RE.test(currentFile)) continue;
    if (FLUX_OCI_REPOSITORY_KIND_RE.test(line)) kindFiles.add(currentFile);
    else if (FLUX_SOURCE_API_VERSION_RE.test(line)) apiVersionFiles.add(currentFile);
    if (kindFiles.has(currentFile) && apiVersionFiles.has(currentFile)) files.add(currentFile);
  }
  return files;
}
/** A `repository:` key line (bitnami-style values images): the repo part
 * alone, tag carried separately on `tag:` lines, registry (when the chart
 * splits it out) on a sibling `registry:` line. */
const IMAGE_REPOSITORY_LINE_RE = /^\s*repository\s*:\s*["']?([A-Za-z0-9][A-Za-z0-9./_-]*)["']?\s*$/;
/** A split-key `registry:` KEY line (bitnami-style values images): the
 * registry host that qualifies a same-indent host-less `repository:`/`image:`
 * value is resolved in a per-hunk PRE-PASS (key order inside the hunk proves
 * nothing), and a value this grammar cannot validate — a path suffix, a
 * template, anything not one clean host — poisons the hunk CLOSED: the
 * rendered pull target is then unknown, and an unknown identity must never
 * default to Docker Hub. A CHANGED registry is a provenance switch, not a
 * version refresh — it fails the scope closed on its own. */
const IMAGE_REGISTRY_LINE_RE = /^\s*["']?registry["']?\s*:\s*["']?([A-Za-z0-9][A-Za-z0-9.:-]*)["']?\s*$/;
/** Any line spelling a `registry:` key, list-item marker or quoted-key
 * spelling included — the pre-pass recognition shape (its value then faces
 * IMAGE_REGISTRY_LINE_RE; a quoted `"registry":` provenance switch must not
 * bypass the rule any more than a bare one). */
const IMAGE_REGISTRY_KEY_RE = /^\s*(?:-\s+)*["']?registry["']?\s*:/i;
/** One clean registry host (optionally `:port`): dotted, label-shaped. */
const IMAGE_REGISTRY_HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?$/;
/** An OCI chart `url:` line (Flux OCIRepositories): the chart slug is the
 * value after `oci://`. */
const OCI_CHART_URL_LINE_RE = /^\s*url\s*:\s*["']?(oci:\/\/[A-Za-z0-9][A-Za-z0-9./_-]*)["']?\s*$/;
/** The HelmRelease/OCI `version:` bump shape (and Chart-style `appVersion:`)
 * inside an image/chart surface. */
const IMAGE_VERSION_LINE_RE = /^\s*(?:version|appVersion)\s*:\s*["']?([A-Za-z0-9][A-Za-z0-9._+-]*)["']?\s*$/;
/** #1763: image-SHAPED changed lines this parser cannot read into a trusted
 * identity — Renovate's post-processing keys, a `@sha256:`/`oci://` token
 * that failed every grammar, and an image KEY line (`image`/`FROM`/
 * `repository`/`registry`) no grammar consumed: at any leading marker depth
 * (one list dash is stripped before the grammars run; a doubled dash, a
 * `? key` explicit key, or a `!!tag` residue hides a reference that failed
 * parsing — an identity this scope cannot represent, never a silent
 * omission). These fail the WHOLE scope closed; every OTHER changed line in
 * the surface (plain config keys, comments, a URL merely CONTAINING the
 * word `image:`) is ignored — a values file legitimately carries non-image
 * content. */
const IMAGE_UNPARSEABLE_LINE_RES: readonly RegExp[] = [
  /\b(?:newName|newTag)\s*:/i,
  /(?:@sha256:|\boci:\/\/)/,
  /^\s*(?:(?:-|\?)\s+|!![A-Za-z]+\s+)*(?:["']?(?:image|repository|registry|tag)["']?\s*:|\bFROM(?=\s|$))/i,
];
/** #1763: the short dotted image tag (`7.2`) alongside the full exact
 * DEPENDENCY_SCOPE_EXACT_VERSION_RE — image tags are commonly two-segment.
 * A value matching NEITHER (`latest`, `bookworm`, bare `7`) is not a
 * checkable version identity and fails the scope closed. */
const IMAGE_SHORT_VERSION_RE = /^\d+(?:\.\d+){1,}(?:[-+][0-9a-z.-]+)?$/;
/** Per-entry cap for recorded manifest digests (#1763): overflow fails the
 * scope closed like every other cap. */
const DEPENDENCY_SCOPE_MAX_ENTRY_DIGESTS = 16;
/** Docker Hub's registry aliases — all canonicalize to `docker.io`. */
const DOCKER_HUB_HOSTS: ReadonlySet<string> = new Set(["index.docker.io", "registry-1.docker.io", "docker.io"]);

/** #1763: canonicalize a container-image repository to its trusted slug:
 * lowercased, `oci://` stripped, Docker Hub (and its aliases) canonicalized
 * to `docker.io/…` with the implicit `library/` namespace stripped, an
 * unprefixed Docker Hub name qualified (`alpine` → `docker.io/alpine`), and
 * any other dotted registry host kept as written. A port, an empty path
 * segment, or a result outside the scope slug grammar is UNUSABLE (null) —
 * the caller fails the scope closed, never trusts an ambiguous identity. */
function canonicalImageSlug(repo: string): string | null {
  const trimmed = repo.trim().toLowerCase();
  if (trimmed === "") return null;
  const path = trimmed.startsWith("oci://") ? trimmed.slice("oci://".length) : trimmed;
  if (path === "" || path.includes(":")) return null;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "")) return null;
  const host = segments[0] ?? "";
  // `localhost` is Docker's local-registry convention, never a Docker Hub
  // namespace — an identity this parser cannot map to any public catalog.
  if (host === "localhost") return null;
  if (host.includes(".")) {
    if (!DOCKER_HUB_HOSTS.has(host)) {
      return DEPENDENCY_SCOPE_SLUG_RE.test(path) ? path : null;
    }
    const rest = segments[1] === "library" ? segments.slice(2) : segments.slice(1);
    if (rest.length === 0) return null;
    const slug = `docker.io/${rest.join("/")}`;
    return DEPENDENCY_SCOPE_SLUG_RE.test(slug) ? slug : null;
  }
  if (segments.length === 1) {
    const slug = `docker.io/${host}`;
    return DEPENDENCY_SCOPE_SLUG_RE.test(slug) ? slug : null;
  }
  const slug = segments.length === 2 && host === "library"
    ? `docker.io/${segments[1]}`
    : `docker.io/${segments.join("/")}`;
  return DEPENDENCY_SCOPE_SLUG_RE.test(slug) ? slug : null;
}

/**
 * #1657 (review rounds 3+8): the TRUSTED dependency update identity scope —
 * the COMPLETE set of dependency updates this diff actually changes,
 * parsed only from producer-recognized dependency surfaces (npm lockfile
 * package blocks, npm manifest dependency sections, Helm chart manifests,
 * and — #1763 — container-image / OCI-chart surfaces: Kustomize files,
 * Flux HelmReleases, Kubernetes workloads, compose files, Helm values
 * files, Dockerfiles, and (Flux names OCIRepository manifests after the
 * release, not the kind) YAML files whose own diff carries the root-column
 * `apiVersion: source.toolkit.fluxcd.io/…` + `kind: OCIRepository`
 * document-marker pair). Each entry names the dependency exactly (lowercased,
/**
 * #1657 (review rounds 3+8): the TRUSTED dependency update identity scope —
 * the COMPLETE set of dependency updates this diff actually changes,
 * parsed only from producer-recognized dependency surfaces (npm manifest
 * dependency sections, Helm chart manifests, and — #1763 — container-image
 * / OCI-chart surfaces: Kustomize files, Flux HelmReleases, Kubernetes
 * workloads, compose files, Helm values files, Dockerfiles, and (Flux
 * names OCIRepository manifests after the release, not the kind) YAML
 * files whose own diff carries the root-column
 * `apiVersion: source.toolkit.fluxcd.io/…` + `kind: OCIRepository`
 * document-marker pair). npm LOCKFILE identity is NOT derived here: the
 * exact merge-base/head snapshot comparison (`npm-review-inventory.ts`,
 * #1636) replaces the retired hunk package-block parser, which could not
 * attribute workspace importers or removal-heavy refreshes and invented
 * old→new pairings the lockfile never states. Each entry names the
 * dependency exactly (lowercased, `scope/pkg` normalized) and carries the
 * exact version tokens from the CHANGED lines that introduced it — the
 * trustworthy old→new identity where the diff shape carries one. A package
 * enters scope only when THIS diff changes a line attributable to that
 * package (its manifest dependency pair, a chart version line, or an image
 * reference); unchanged hunk-context neighbors never enter scope. Identity
 * is NEVER derived from checklist or reviewer prose.
 *
 * #1657 (review round 8): attribution is HUNK-LOCAL. Every `@@` hunk header
 * resets the manifest dependency-section state and the chart/image
 * identity: context lines INSIDE the hunk may re-establish attribution,
 * but a previous hunk's section or chart identity never carries into this
 * one. A changed dependency-shaped line this hunk cannot confidently
 * attribute fails the scope CLOSED — never a silent omission from an
 * otherwise-available scope. Version identity is EXACT: a manifest version
 * comes from the dependency pair's own value; a chart version from the
 * `version`/`appVersion` field value.
 *
 * #1763: image/chart entries carry `kind` and (when pinned) `digests`;
 * npm-era entries keep exactly `{slug, versions}` so every pre-#1763
 * consumer stays byte-compatible. Attribution in the image surface is
 * HUNK-LOCAL like the manifest (image-surface lines are settled and replayed when
 * their hunk ends): a full image reference (`image:`/`FROM`, or a
 * `repository:` key) or an `oci://` chart `url:` — from CONTEXT or changed
 * lines — anchors this hunk, qualified by the hunk's split-key `registry:`
 * host at the SAME key column (order-independent; a `registry:` value that
 * is not one clean host fails the scope CLOSED, a CHANGED one always does),
 * and a changed `tag:`/`version:`/`appVersion:` line records against the
 * anchor (no anchor → fail closed). Image repos canonicalize through
 * `canonicalImageSlug` (Docker Hub → `docker.io/…`, `library/` stripped).
 * Version tokens must be exact checkable identities
 * (full x.y.z or short dotted like `7.2`, one optional leading `v`);
 * `latest`/`bookworm` fails closed. Image-shaped-but-unparseable changed
 * lines (`newName:`/`newTag:`, a failed `@sha256:`/`image:`/`FROM` line,
 * a stray `oci://`) fail the WHOLE scope; other changed lines in a values
 * file are plain config content and stay ignored.
 *
 * `{ available: false }` is the fail-closed outcome: the producer could
 * not establish the COMPLETE trustworthy identity set — a recognized
 * dependency surface carried changed lines this parser cannot attribute
 * exactly (unrecognized shape, hostile identity, malformed version, state
 * unresolvable inside the hunk), an entry/version cap overflowed, or the
 * scan budget ended mid-diff. The objective dependency rows then stay
 * unresolved — never kind-only credit, never a partial-scope certificate.
 * An available-but-empty scope means no dependency change could be
 * attributed at all; the rows fail closed the same way at the receipt seam.
 */
export function parseDependencyScope(
  fullDiffText: string,
): DependencyScopeResult {
  const diffLines = fullDiffText.split("\n");
  const regions = diffFileRegions(fullDiffText, []);
  const unparsedScaffoldPins = new Set([...regions].filter(([path, region]) =>
    hasScaffoldPinDelta(path, region)
    && !NPM_LOCKFILE_SHAPE_RE.test(path) && !NPM_MANIFEST_SHAPE_RE.test(path)
    && !CHART_MANIFEST_SHAPE_RE.test(path)).map(([path]) => path));
  const metadataOnlyToml = new Set<string>();
  for (const [path, region] of regions) {
    if (!PROJECT_METADATA_TOML_RE.test(path)) continue;
    const count = countProjectMetadataLines(region, "toml");
    if (count !== null && count > 0) metadataOnlyToml.add(path);
  }
  let metadataLicenseLines = new Set<number>();
  // #1763 (review finding on #1782): file-level content recognition of Flux
  // OCIRepository manifests happens in a pre-pass over the WHOLE diff —
  // attribution below stays hunk-local, but recognition must not depend on
  // the marker line falling inside the bump hunk's context window.
  const fluxOciSurfaceFiles = fluxOciRepositorySurfaceFiles(diffLines);
  // #1763: entries accumulate kind and digests beside versions; first-seen
  // order is preserved and the first writer's kind wins. npm-era entries
  // leave kind undefined and never gain digests.
  const entries = new Map<string, { versions: Set<string>; rawVersions: Map<string, Set<string>>; digests: Set<string>; kind?: "image" | "chart" }>();
  let scopeComplete = true;
  let lines = 0;
  let currentFile = "";
  // Per-file attribution state (reset at each diff file header AND at every
  // `@@` hunk header): the npm JSON brace depth, the `node_modules/<name>`
  // package block a line belongs to, the npm dependency-section nesting
  // depth, the Chart.yaml identity a changed line belongs to, and (#1763)
  // the image/chart identity an image-surface version line belongs to.
  // Context lines KEEP the attribution state (they anchor changed lines to
  // their package within this hunk) but NEVER create scope entries
  // themselves.
  let npmSectionDepth = 0;
  let chartSlug: string | null = null;
  let imageAnchor: { slug: string; kind: "image" | "chart" } | null = null;
  // #1763: the split-key `registry:` hosts this hunk established, keyed by
  // key column (bitnami-style values images spell `<registry>/<repository>`
  // across two SIBLING keys — an exact-`registry:` line at another column
  // belongs to a different structure and qualifies nothing). Resolved in a
  // per-hunk pre-pass: key ORDER inside the hunk proves nothing. An
  // exact-`registry:` value this grammar cannot validate (template, path
  // suffix, junk) fails the hunk's scope CLOSED — the rendered pull target
  // is then unknown, and an unknown identity must never default to Docker
  // Hub; two DISTINCT valid hosts at one column are equally ambiguous and
  // fail closed too (never a silent "last wins" swap).
  const imageRegistry = new Map<number, string>();
  // #1763: image-surface lines buffer until their hunk ends (the pre-pass
  // needs the whole hunk before any line can be attributed).
  const imageHunkBuffer: Array<{ raw: string; changed: boolean }> = [];
  const resetAttribution = (): void => {
    npmSectionDepth = 0;
    chartSlug = null;
    imageAnchor = null;
    imageRegistry.clear();
  };
  const normalizeSlug = (rawName: string): string =>
    rawName.trim().replace(/^["']|["']$/g, "").replace(/^node_modules\//, "").replace(/^@/, "").toLowerCase();
  const usableSlug = (name: string): boolean =>
    name !== "" && name.length <= 214 && !name.includes("..") && !name.startsWith(".") && !name.startsWith("-")
    && DEPENDENCY_SCOPE_SLUG_RE.test(name);
  const recordVersion = (slug: string, version: string, rawVersion?: string): void => {
    const entry = entries.get(slug);
    if (entry === undefined) return;
    if (!entry.versions.has(version)) {
      if (entry.versions.size >= DEPENDENCY_SCOPE_MAX_ENTRY_VERSIONS) { scopeComplete = false; return; }
      entry.versions.add(version);
    }
    if (rawVersion === undefined) return;
    let spellings = entry.rawVersions.get(version);
    if (spellings === undefined) { spellings = new Set<string>(); entry.rawVersions.set(version, spellings); }
    if (!spellings.has(rawVersion) && [...entry.rawVersions.values()].reduce((count, values) => count + values.size, 0) >= DEPENDENCY_SCOPE_MAX_ENTRY_VERSIONS) {
      scopeComplete = false;
      return;
    }
    spellings.add(rawVersion);
  };
  // Version tokens are extracted ONLY from an exact field VALUE this parser
  // chose deliberately (a manifest dependency pair value, a chart version
  // field value) — never from arbitrary line content. The RAW spelling is
  // preserved beside the case-folded token so receipt matching can demand
  // the exact published case (#1748).
  const recordVersions = (slug: string, value: string): void => {
    if (!entries.has(slug)) return;
    let taken = 0;
    for (const match of [...value.matchAll(DEPENDENCY_SCOPE_VERSION_TOKEN_RE)]) {
      if (++taken > DEPENDENCY_SCOPE_MAX_LINE_VERSIONS
        || entries.get(slug)!.versions.size >= DEPENDENCY_SCOPE_MAX_ENTRY_VERSIONS) {
        scopeComplete = false;
        return;
      }
      recordVersion(slug, match[0].toLowerCase(), match[0]);
    }
  };
  // #1763: a changed image reference's manifest digest (bare lowercase hex,
  // `sha256:` already stripped by the caller). Capped like versions.
  const recordDigest = (slug: string, digest: string): void => {
    const entry = entries.get(slug);
    if (entry === undefined) return;
    if (!entry.digests.has(digest)) {
      if (entry.digests.size >= DEPENDENCY_SCOPE_MAX_ENTRY_DIGESTS) { scopeComplete = false; return; }
      entry.digests.add(digest);
    }
  };
  // #1763: an image/chart version VALUE must be one exact checkable token:
  // lowercased, ONE leading `v` stripped, then the full x.y.z exact grammar
  // or the short dotted form. `latest`/`bookworm`/bare `7` is not a version
  // identity a receipt could ever settle against — fail closed.
  const recordImageVersion = (slug: string, rawValue: string): void => {
    const lowered = rawValue.toLowerCase();
    const token = lowered.startsWith("v") ? lowered.slice(1) : lowered;
    if (!DEPENDENCY_SCOPE_EXACT_VERSION_RE.test(token) && !IMAGE_SHORT_VERSION_RE.test(token)) {
      scopeComplete = false;
      return;
    }
    recordVersion(slug, token, /^[vV]/.test(rawValue) ? rawValue.slice(1) : rawValue);
  };
  const recordChangedEntry = (rawName: string, versionSource: string | null, kind?: "image" | "chart"): void => {
    const name = normalizeSlug(rawName);
    if (!usableSlug(name)) { scopeComplete = false; return; }
    if (!entries.has(name)) {
      if (entries.size >= DEPENDENCY_SCOPE_MAX_ENTRIES) { scopeComplete = false; return; }
      entries.set(name, { versions: new Set<string>(), rawVersions: new Map<string, Set<string>>(), digests: new Set<string>(), ...(kind !== undefined ? { kind } : {}) });
    }
    if (versionSource !== null) recordVersions(name, versionSource);
  };
  // A changed pair-shaped manifest line outside any dependency section THIS
  // hunk established carries dependency identity this parser cannot
  // attribute, and fails the scope closed instead of being omitted.
  const npmDependencyShapedPair = (content: string): boolean => NPM_SECTION_PAIR_RE.test(content);
  // #1763: an image/chart identity in the image surface becomes trusted
  // scope only through its canonical slug; an unusable identity (a port, a
  // hostile path, anything outside the slug grammar) fails the scope closed.
  const imageScopeSlug = (raw: string): string | null => {
    const slug = canonicalImageSlug(raw);
    if (slug === null || !usableSlug(slug)) { scopeComplete = false; return null; }
    return slug;
  };
  // #1763: qualify a host-less repo value with this hunk's split-key
  // `registry:` host at the SAME key column before canonicalization (the
  // `<registry>/<repository>` rendering) — a `registry:` line at another
  // column belongs to a different structure and must not force a join (or
  // a false split). Residual (base-resident only — a CHANGED registry
  // always fails): column equality is not full mapping scope, so two
  // same-column `registry:`/`repository:` pairs under different parents in
  // ONE hunk window can still cross-join; ±3-line context bounds the
  // exposure and the provenance binding stays catalog-exact. A value that
  // carries its own dotted host ignores the qualifier — same precedence as
  // the chart template.
  const joinImageRegistry = (repo: string, keyColumn: number): string => {
    const host = imageRegistry.get(keyColumn);
    if (host === undefined) return repo;
    const first = repo.split("/")[0] ?? "";
    return first.includes(".") || first === "localhost" ? repo : `${host}/${repo}`;
  };
  // #1763: the key column of a raw line — leading indentation plus any
  // list-item markers (a list of maps renders its first key on the dash:
  // `- registry:` and `  repository:` are the same column).
  const imageKeyColumn = (raw: string): number => {
    const marker = /^\s*(?:-\s+)*/.exec(raw);
    return marker === null ? 0 : marker[0].length;
  };
  // #1763: resolve this hunk's split-key registries over the WHOLE hunk
  // before attributing any line (key order proves nothing), then replay.
  // Resolution is PER KEY COLUMN: an exact-`registry:` value that is not
  // one clean host, or two DISTINCT valid hosts at one column, fail the
  // scope CLOSED — a qualifier is never silently overwritten and an
  // unknown pull target never defaults to Docker Hub.
  const flushImageHunk = (): void => {
    if (imageHunkBuffer.length === 0) return;
    const hunk = imageHunkBuffer.splice(0);
    for (const entry of hunk) {
      if (!IMAGE_REGISTRY_KEY_RE.test(entry.raw)) continue;
      const field = IMAGE_REGISTRY_LINE_RE.exec(entry.raw.trim().replace(/^-\s+/, ""));
      const host = field === null ? "" : (field[1] ?? "").toLowerCase();
      const column = imageKeyColumn(entry.raw);
      const previous = imageRegistry.get(column);
      if (host === "" || !IMAGE_REGISTRY_HOST_RE.test(host)
        || (previous !== undefined && previous !== host)) {
        scopeComplete = false;
        continue;
      }
      imageRegistry.set(column, host);
    }
    for (const entry of hunk) applyImageSurfaceLine(entry.raw, entry.changed);
  };
  // #1763: one line of an image/chart surface. ANCHORS come from context
  // and changed lines (a full image ref, a `repository:` key, an `oci://`
  // chart `url:`, qualified by this hunk's pre-passed split-key `registry:`
  // host); scope ENTRIES and version/digest identity come from changed
  // lines only — context never enters scope, same rule as npm block
  // headers. A version line with no anchor in THIS hunk fails closed; a
  // changed `registry:` (a provenance switch, not a version refresh) and
  // every image-shaped-but-unparseable changed line fail the WHOLE scope;
  // every other changed line is plain config content this surface
  // legitimately carries and stays ignored.
  const applyImageSurfaceLine = (rawLine: string, changed: boolean): void => {
    // #1763: a YAML list-item marker ("  - image: …" in a k8s `images:`
    // list) is spelling, not structure — strip ONE leading `- ` so the
    // list-rendered reference reaches the same grammars as a mapping one.
    // Any further marker residue matches no grammar and lands in the
    // image-shaped-unparseable fail-closed arm.
    const keyColumn = imageKeyColumn(rawLine);
    const content = rawLine.trim().replace(/^-\s+/, "");
    // A `registry:` key line is owned by the hunk pre-pass; here only the
    // CHANGED side needs the local rule: a registry switch is a provenance
    // change, not a version refresh — fail closed whatever the value.
    if (IMAGE_REGISTRY_KEY_RE.test(content)) {
      if (changed) scopeComplete = false;
      return;
    }
    const ref = parseImageRefLine(content);
    if (ref !== null && ref.repo !== "") {
      const slug = imageScopeSlug(joinImageRegistry(ref.repo, keyColumn));
      if (slug === null) return;
      imageAnchor = { slug, kind: "image" };
      if (!changed) return;
      recordChangedEntry(slug, null, "image");
      if (ref.tag !== null) recordImageVersion(slug, ref.tag);
      if (ref.digest !== null) recordDigest(slug, ref.digest.replace(/^sha256:/, ""));
      return;
    }
    if (ref === null) {
      const repository = IMAGE_REPOSITORY_LINE_RE.exec(content);
      if (repository !== null) {
        const slug = imageScopeSlug(joinImageRegistry(repository[1] ?? "", keyColumn));
        if (slug === null) return;
        imageAnchor = { slug, kind: "image" };
        if (changed) recordChangedEntry(slug, null, "image");
        return;
      }
      const chartUrl = OCI_CHART_URL_LINE_RE.exec(content);
      if (chartUrl !== null) {
        const slug = imageScopeSlug(chartUrl[1] ?? "");
        if (slug === null) return;
        imageAnchor = { slug, kind: "chart" };
        if (changed) recordChangedEntry(slug, null, "chart");
        return;
      }
    }
    // A version line: a bare `tag:` value (rule-1 tail) or a
    // `version:`/`appVersion:` key bump, attributed to this hunk's anchor.
    const versionValue = ref !== null
      ? ref.tag
      : (IMAGE_VERSION_LINE_RE.exec(content)?.[1] ?? null);
    if (versionValue !== null) {
      if (!changed) return;
      if (imageAnchor === null) {
        // A changed version with no image/chart identity established in
        // THIS hunk: the version identity is unattributable — fail closed
        // (mirrors the Chart.yaml rule).
        scopeComplete = false;
        return;
      }
      recordChangedEntry(imageAnchor.slug, null, imageAnchor.kind);
      recordImageVersion(imageAnchor.slug, versionValue);
      return;
    }
    if (!changed) return;
    if (content.includes("oci://") || IMAGE_UNPARSEABLE_LINE_RES.some((pattern) => pattern.test(content))) {
      scopeComplete = false;
    }
    // Any other changed line here is non-image content (a replicas count,
    // a comment) — neither scope nor failure.
  };
  for (let diffIndex = 0; diffIndex < diffLines.length; diffIndex += 1) {
    const line = diffLines[diffIndex] ?? "";
    if (++lines > DEPENDENCY_SCOPE_MAX_LINES) { scopeComplete = false; break; }
    const fileHeader = DIFF_GIT_HEADER.exec(line);
    if (fileHeader !== null) {
      flushImageHunk();
      currentFile = fileHeader[1] ?? "";
      resetAttribution();
      // A changed dependency surface this parser does not read breaks the
      // completeness of the identity set — fail closed, never an npm-only
      // approximation of a mixed-ecosystem update.
      if (unparsedScaffoldPins.has(currentFile) || (UNPARSED_DEPENDENCY_SURFACE_RES.some((pattern) => pattern.test(currentFile))
          && !metadataOnlyToml.has(currentFile))
        || (isDependencyAdvertisementSurface(currentFile)
          && !metadataOnlyToml.has(currentFile)
          && !NPM_LOCKFILE_SHAPE_RE.test(currentFile) && !NPM_MANIFEST_SHAPE_RE.test(currentFile)
          && !CHART_MANIFEST_SHAPE_RE.test(currentFile))) scopeComplete = false;
      continue;
    }
    if (line.startsWith("diff --git ")) {
      // A file header whose path the shared `DIFF_GIT_HEADER` grammar cannot
      // resolve (git's octal-quoted form for non-ASCII paths; an unquoted
      // path with an embedded space): its region cannot be attributed to a
      // file name at all, so it must never leak into the PREVIOUS file's
      // surface — attribute nothing to it, and fail the WHOLE scope closed:
      // a changed file this parser cannot even name is the most complete
      // kind of incompleteness.
      flushImageHunk();
      currentFile = "";
      resetAttribution();
      scopeComplete = false;
      continue;
    }
    // Trusted scope comes ONLY from recognized dependency surfaces.
    const inManifest = NPM_MANIFEST_SHAPE_RE.test(currentFile);
    const inChartYaml = CHART_MANIFEST_SHAPE_RE.test(currentFile);
    // #1763: container-image / OCI-chart surfaces (file name OR, for Flux
    // OCIRepository manifests, the file's own `kind:` content marker).
    const inImageSurface = IMAGE_SURFACE_SHAPE_RES.some((pattern) => pattern.test(currentFile))
      || fluxOciSurfaceFiles.has(currentFile);
    if (!inManifest && !inChartYaml && !inImageSurface) continue;
    if (line.startsWith("index ")) continue;
    if (line.startsWith("@@")) {
      metadataLicenseLines = new Set<number>();
      const surface = exactMetadataSurface(currentFile);
      if (surface === "manifest" || surface === "lockfile") {
        let end = diffIndex + 1;
        while (end < diffLines.length && end < DEPENDENCY_SCOPE_MAX_LINES
          && !diffLines[end]!.startsWith("@@") && !diffLines[end]!.startsWith("diff --git ")) end++;
        const indexes = new Set<number>();
        if (countProjectMetadataLines(diffLines.slice(diffIndex, end).join("\n"), surface, indexes, true) !== null) {
          metadataLicenseLines = new Set([...indexes].map((index) => diffIndex + index));
        }
      }
      // #1657 (review round 8): hunk-local attribution. A previous hunk's
      // block header, dependency section, chart identity, or split-key
      // registry proves nothing about the lines in THIS hunk — settle and
      // replay the buffer belonging to the previous hunk first, then reset,
      // and let this hunk's own context re-establish what it shows.
      flushImageHunk();
      resetAttribution();
      continue;
    }
    const sign = line.startsWith("-") && !line.startsWith("---") ? "-"
      : line.startsWith("+") && !line.startsWith("+++") ? "+" : "";
    if (metadataLicenseLines.has(diffIndex)) continue;
    const content = line.slice(sign === "" ? 0 : 1).trim();
    if (sign === "") {
      // Context anchors the attribution state; it is never itself a
      // change, so it never creates or extends a scope entry.
      if (inManifest) {
        // The dependency section's structural lines anchor the pair state
        // (context or changed); only the pairs themselves must change.
        if (NPM_SECTION_OPEN_RE.test(content)) npmSectionDepth = 1;
        else if (NPM_SECTION_CLOSE_RE.test(content)) npmSectionDepth = 0;
      } else if (inImageSurface) {
        // #1763: buffered until the hunk ends; an unchanged image ref /
        // `repository:` / `oci://` url line anchors this hunk's version
        // lines — without entering scope itself.
        imageHunkBuffer.push({ raw: line.slice(1), changed: false });
      } else {
        // The chart's own unchanged identity line anchors this hunk's
        // version lines to the chart — without entering the scope itself.
        const contextName = CHART_NAME_LINE_RE.exec(content);
        if (contextName !== null) {
          const name = normalizeSlug(contextName[1] ?? "");
          chartSlug = usableSlug(name) ? name : null;
        }
      }
      continue;
    }
    if (inManifest) {
      if (/^"license"\s*:/.test(content) && !NPM_SECTION_PAIR_RE.test(content)) { scopeComplete = false; continue; }
      if (NPM_SECTION_OPEN_RE.test(content)) { npmSectionDepth = 1; continue; }
      if (npmSectionDepth > 0) {
        if (NPM_SECTION_CLOSE_RE.test(content)) { npmSectionDepth = 0; continue; }
        const pair = NPM_SECTION_PAIR_RE.exec(content);
        if (pair !== null) recordChangedEntry(pair[1] ?? "", pair[2] ?? "");
        else scopeComplete = false;
      } else if (npmDependencyShapedPair(content)) {
        // A changed dependency pair outside any dependency section THIS hunk
        // established (a section opened in an earlier hunk never carries
        // over): unattributable identity — fail closed, never an omission.
        scopeComplete = false;
      }
      continue;
    }
    if (inImageSurface) {
      // #1763: buffered until the hunk ends; the image/chart identity rules
      // then run over the settled hunk (split-key registries included).
      imageHunkBuffer.push({ raw: line.slice(1), changed: true });
      continue;
    }
    // Helm chart manifest: the chart's own identity on a changed line.
    const chartName = CHART_NAME_LINE_RE.exec(content);
    if (chartName !== null) {
      recordChangedEntry(chartName[1] ?? "", null);
      const name = normalizeSlug(chartName[1] ?? "");
      chartSlug = usableSlug(name) ? name : null;
      continue;
    }
    const chartVersion = CHART_IDENTITY_VERSION_LINE_RE.exec(content);
    if (chartVersion !== null) {
      if (chartSlug === null) {
        // A changed chart version with no chart identity established in THIS
        // hunk: the version identity is unattributable — fail closed.
        scopeComplete = false;
        continue;
      }
      recordChangedEntry(chartSlug, chartVersion[1] ?? "");
    }
  }
  flushImageHunk();
  if (!scopeComplete) return { available: false };
  return {
    available: true,
    // #1763: npm-era entries stay exactly {slug, versions}; image/chart
    // entries add kind, and digests only when the refs pinned any.
    entries: [...entries].map(([slug, entry]) => ({
      slug,
      versions: [...entry.versions],
      raw_versions: [...entry.rawVersions.values()].flatMap((spellings) => [...spellings]),
      ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
      ...(entry.digests.size > 0 ? { digests: [...entry.digests] } : {}),
    })),
  };
}

/** #1763: copy one scope entry for a row/artifact, propagating #1763's
 * `kind` and `digests` only when present — npm-era entries keep exactly
 * `{slug, versions}` on the wire too. */
export function projectDependencyScopeEntry(entry: DependencyScopeEntry): DependencyScopeEntry {
  return {
    slug: entry.slug,
    versions: [...entry.versions],
    ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
    ...(entry.digests !== undefined && entry.digests.length > 0 ? { digests: [...entry.digests] } : {}),
    ...(entry.raw_versions !== undefined ? { raw_versions: [...entry.raw_versions] } : {}),
    ...(entry.addition === true ? { addition: true } : {}),
  };
}

/** The trusted evidence tags for the emitted must_check rows, in emission
 * order. Every static sentence above is tabled; an untabled row (a future
 * sentence someone added without a tag) contributes NO tag — it stays
 * `legacy` downstream, which fails safe (gating), never non-gating.
 *
 * #1657 (review round 3): `dependencyScope` is the producer's parse of the
 * PR's own changed dependency surfaces — the COMPLETE trustworthy entry
 * set, or unavailable. It is attached ONLY to the rows that take a scope
 * (`takes_dependency_scope`) and ONLY when the parse is available and
 * non-empty; an unavailable/empty parse leaves the rows scope-less, and
 * they FAIL CLOSED at the receipt seam (never kind-only credit, never a
 * partial-scope certificate). */
export function mustCheckEvidenceTags(
  checks: readonly string[],
  dependencyScope: DependencyScopeResult = { available: true, entries: [] },
): MustCheckEvidenceTag[] {
  const scopeEntries = dependencyScope.available ? dependencyScope.entries : [];
  const tags: MustCheckEvidenceTag[] = [];
  for (const text of checks) {
    const tag = MUST_CHECK_EVIDENCE_TAGS[text];
    if (tag === undefined) continue;
    tags.push(
      tag.takes_dependency_scope === true && scopeEntries.length > 0
        ? { ...tag, dependency_scope: scopeEntries.map(projectDependencyScopeEntry) }
        : tag,
    );
  }
  return tags;
}

/** #1657 (review round 3): the PERSISTED tag rows — strictly the artifact
 * shape (`text`/`row_class`/`gate`/`obligations`/`dependency_scope`). The
 * producer-internal `takes_dependency_scope` marker never rides the
 * artifact: the strict tag parser refuses rows with unknown keys, so
 * emitting it would silently drop the row to `legacy` at every fold. */
export function mustCheckEvidenceTagsToArtifact(tags: readonly MustCheckEvidenceTag[]): Array<Record<string, unknown>> {
  return tags.map((tag) => ({
    text: tag.text,
    row_class: tag.row_class,
    ...(tag.gate !== undefined ? { gate: tag.gate } : {}),
    ...(tag.obligations !== undefined && tag.obligations.length > 0 ? { obligations: [...tag.obligations] } : {}),
    ...(tag.dependency_scope !== undefined && tag.dependency_scope.length > 0
      ? { dependency_scope: tag.dependency_scope.map(projectDependencyScopeEntry) }
      : {}),
  }));
}

const KIND_CHECKS: Readonly<Record<string, readonly string[]>> = {
  renovate_digest_only: ["verify no functional changes beyond lockfile hashes"],
  image_digest_only: ["verify only image digests changed; repository and tag unchanged"],
  // #1379: the upstream-evidence obligations. Shared text across kinds is
  // deduplicated by buildMustCheck; each family names its own artifact
  // ("image" / "chart" / "updated dependency" / "updated platform/runtime
  // component") so a mixed family still carries the right obligations.
  renovate_image_update: ["verify only image tags/digests changed; repository unchanged", ...IMAGE_EVIDENCE_CHECKS],
  image_update: IMAGE_EVIDENCE_CHECKS,
  renovate_chart_update: ["verify only chart/version values changed", ...CHART_EVIDENCE_CHECKS],
  chart_update: CHART_EVIDENCE_CHECKS,
  dependency_upgrade: [
    "check for breaking API changes in updated dependencies",
    "run full test suite after upgrade",
    ...DEPENDENCY_EVIDENCE_CHECKS,
  ],
  platform_version_update: PLATFORM_EVIDENCE_CHECKS,
  action_update: ACTION_EVIDENCE_CHECKS,
  k8s_manifest: [
    "validate manifest against target cluster version",
    "check for resource quota / limit changes",
  ],
  auth_changes: ["review auth flow for regression", "verify session token handling is correct"],
  public_route_changes: [
    "verify route access controls are in place",
    "check for unintended public endpoints",
  ],
  file_serving_changes: [
    "verify file path sanitization",
    "check for directory traversal vulnerabilities",
  ],
  path_handling_changes: [
    "review for path traversal vulnerabilities",
    "test with edge-case paths (null bytes, symlinks)",
  ],
  secret_handling_changes: [
    "verify secrets are not logged or exposed in diffs",
    "check secret rotation impact",
  ],
  db_or_migration_changes: [
    "review migration for data loss risk",
    "test migration on a copy of production schema",
  ],
};

// #1595: the scoped must_check for a lockfile-only dependency refresh whose
// parsed diff shows ONLY ordinary transitive churn (no material bump): the
// two local checks stay exactly as the dependency_upgrade texts and the
// three per-dependency upstream-evidence rows collapse into ONE aggregate
// advisory row, shaped like the DEPENDENCY_EVIDENCE_CHECKS advisory row but
// scoped to this PR. The text still maps onto the security_advisory
// obligation via dependencyObligationForCheckText (it matches /security
// advisories/), and it deliberately does NOT match the provenance or
// release-delta vocabularies — the "no per-package provenance or
// release-delta research" scope sentence lives in the scoped prompt
// fragment, not in the must_check rows. Static trusted text only — no
// parsed package names or versions ever flow into these rows.
const LOCKFILE_REFRESH_LOW_RISK_CHECKS: readonly string[] = [
  "check for breaking API changes in updated dependencies",
  "run full test suite after upgrade",
  "check upstream security advisories for the packages changed in this lockfile-only refresh, " +
    "or report the advisory check as not performed",
];

/** Checklist items per linked-issue risk flag. */
const FLAG_CHECKS: Readonly<Record<string, readonly string[]>> = {
  linked_security_issue: ["explicitly address the linked security issue"],
  linked_audit_issue: ["verify audit findings are addressed"],
  linked_priority_p0: ["treat as critical — verify all changes thoroughly"],
  linked_priority_p1: ["treat as high priority — verify correctness carefully"],
  dependency_security_sensitive: [
    "verify the update provenance and any referenced security advisory",
  ],
};

/** Kinds/flags whose RISK FLAG can still fire from diff CONTENT alone (with an
 * empty `riskFlagsWithFiles` file list). A content-only match of these must
 * not drive smart-model routing — only an actual changed filename should. As
 * of #871, `file_serving_changes` can no longer become `pr_kind` from
 * content alone (see the KIND_RULES comment above), but its risk flag still
 * can — kept only as the routing gate below, and as the must_check
 * suppression key in CONTENT_ONLY_SUPPRESSED_CHECK_FLAGS. The
 * path_handling_changes kind still fires `pr_kind` from the #749 signal
 * model regardless of filename backing (kept — a real behavioral signal, not
 * a bare keyword scan); routing stays filename-gated exactly as before —
 * only a filename vocabulary hit (the same effective subset as the removed
 * mention patterns) may route. */
const CONTENT_CAPABLE_KINDS: Readonly<Record<string, readonly RegExp[]>> = {
  file_serving_changes: FILE_SERVING_PATTERNS,
  path_handling_changes: PATH_HANDLING_FILENAME_PATTERNS,
};

/** #871: risk flags whose must_check items must not fire from a content-only
 * match (empty `riskFlagsWithFiles` attribution) — the same threshold
 * `routeSignals` already applies. Deliberately just `file_serving_changes`:
 * unlike path_handling_changes, it has no material-signal model
 * distinguishing real usage from an incidental keyword mention (see the
 * KIND_RULES comment), so a content-only hit is never strong enough to
 * inject "verify file path sanitization" / "check for directory traversal
 * vulnerabilities" into must_check. path_handling_changes keeps firing its
 * must_check from content per the #749 regression suite (a real untrusted-
 * path signal, not a bare mention, can appear with no filename backing at
 * all — e.g. `os.path.join(base, request.args["p"])` in an arbitrarily named
 * file). */
const CONTENT_ONLY_SUPPRESSED_CHECK_FLAGS: ReadonlySet<string> = new Set(["file_serving_changes"]);

function buildMustCheck(
  prKind: string,
  riskFlags: readonly string[],
  riskFlagsWithFiles: Readonly<Record<string, string[]>>,
  // #1595: the lockfile-only triage, consumed only for the dependency_upgrade
  // kind row (ignored for flag rows — a fired security-sensitive flag still
  // adds its own checklist item on top).
  lockfileOnlyRefresh: LockfileOnlyRefresh | null = null,
): string[] {
  const checks: string[] = [];
  const seen = new Set<string>();
  for (const key of [prKind, ...riskFlags]) {
    if (CONTENT_ONLY_SUPPRESSED_CHECK_FLAGS.has(key) && (riskFlagsWithFiles[key] ?? []).length === 0) {
      continue;
    }
    const kindChecks =
      key === "dependency_upgrade" && isLowRiskLockfileOnlyRefresh(lockfileOnlyRefresh)
        ? LOCKFILE_REFRESH_LOW_RISK_CHECKS
        : KIND_CHECKS[key] ?? [];
    for (const check of [...kindChecks, ...(FLAG_CHECKS[key] ?? [])]) {
      if (!seen.has(check)) {
        seen.add(check);
        checks.push(check);
      }
    }
  }
  return checks;
}

function routeSignals(
  prKind: string,
  filenames: readonly string[],
  riskFlags: readonly string[],
  riskFlagsWithFiles: Record<string, string[]>,
): string[] {
  /** Signals eligible to route a PR straight to the smart model. Excludes
   * content-only matches (which over-route benign PRs). */
  const signals: string[] = [];
  // Linked-issue flags are explicit human signals — always route.
  for (const flag of riskFlags) {
    if (flag.startsWith("linked_") && !signals.includes(flag)) signals.push(flag);
  }
  // File-based risk flags only when an actual changed filename matched;
  // content-only matches carry an empty file list.
  for (const flag of Object.keys(riskFlagsWithFiles)) {
    const files = riskFlagsWithFiles[flag] ?? [];
    if (files.length > 0 && !signals.includes(flag)) signals.push(flag);
  }
  // pr_kind routes unless it is the catch-all default or a content-only
  // file_serving/path_handling kind.
  if (prKind && prKind !== DEFAULT_PR_KIND && !signals.includes(prKind)) {
    const patterns = CONTENT_CAPABLE_KINDS[prKind];
    if (patterns === undefined) {
      signals.push(prKind);
    } else if (filenames.some((name) => matchesAny(name, patterns))) {
      signals.push(prKind);
    }
  }
  return signals;
}

// ---------------------------------------------------------------------------
// Linked-metadata uncertainty (#633)
// ---------------------------------------------------------------------------

/** Bounded, control-character-free string for reason text; empty when
 * unusable. Mirrors the Python `_clean` (strip, reject control chars,
 * cap 200 chars). */
function cleanReason(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text) return "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return "";
  }
  return text.slice(0, 200);
}

/** Parse the context pipeline's linked-metadata completeness artifact into an
 * uncertainty flag + human reasons. A GitHub linked-issue fetch failure or a
 * failed configured Linear lookup means missing signals are not absent
 * signals; known-disabled state and unusable input degrade to
 * not-uncertain. */
function linkedMetadataUncertainty(metadataStatus: unknown): { uncertain: boolean; reasons: string[] } {
  if (metadataStatus === null || typeof metadataStatus !== "object" || Array.isArray(metadataStatus)) {
    return { uncertain: false, reasons: [] };
  }
  const status = metadataStatus as Record<string, unknown>;
  const reasons: string[] = [];
  const githubFailures = status.github_fetch_failures;
  if (Array.isArray(githubFailures)) {
    for (const item of githubFailures) {
      const ref = cleanReason(item);
      if (ref) reasons.push(`github linked issue ${ref} fetch failed`);
    }
  }
  const linearFailures = status.linear_fetch_failures;
  if (Array.isArray(linearFailures)) {
    for (const item of linearFailures) {
      const ref = cleanReason(item);
      if (ref) reasons.push(`linear ${ref} lookup failed`);
    }
  }
  // linear_known_disabled: intentionally no Linear data, not uncertainty.
  return { uncertain: reasons.length > 0, reasons };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export interface ClassifyInput {
  prFiles: readonly ChangedFile[];
  diffText?: string | undefined;
  /** The complete PR diff, when available. The deterministic image-digest check
   * (#909) must see every changed line; the primary `diffText` is the
   * prioritized/truncated context diff and can omit functional changes. Falls
   * back to `diffText`. */
  fullDiffText?: string | undefined;
  /** The platform PR object's authoritative `changed_files` count. The
   * image-digest check reconciles the supplied file list and diff against it
   * and fails closed when either is short (#909). */
  authoritativeChangedFiles?: number | undefined;
  linkedIssues?: readonly LinkedIssue[] | undefined;
  /** #1336: forge-reported PR metadata for the Renovate-update rules — the
   * author login (never PR-body content), the forge-reported title, and the
   * head branch name. All optional; absent/empty means no metadata signal.
   * Untrusted data: the classifier reduces these to booleans at the metadata
   * boundary and retains no untrusted text (see `classifyPrMetadata`). */
  prAuthor?: string | undefined;
  prTitle?: string | undefined;
  headBranch?: string | undefined;
  maxSummaryFiles?: number | undefined;
  metadataStatus?: unknown;
  dependencyScope?: DependencyScopeResult;
  npmPrimaryUpdate?: boolean;
}

/** Run deterministic classification on a PR. Pure and synchronous — no model
 * calls, no network, no command execution. */
export function classifyPr(input: ClassifyInput): PRClassification {
  const {
    prFiles,
    diffText = "",
    fullDiffText,
    authoritativeChangedFiles,
    linkedIssues = [],
    maxSummaryFiles = 50,
    metadataStatus = null,
    prAuthor = "",
    prTitle = "",
    headBranch = "",
  } = input;

  const uncertainty = linkedMetadataUncertainty(metadataStatus);

  // #749: evaluate the path-handling signal model once and share it across
  // the kind rule, the risk-flag rule, and the provenance artifact.
  const pathEvaluation = evaluatePathHandlingSignals(
    prFiles.map((file) => file.filename),
    diffText,
  );
  const pathHandlingProvenance: PathHandlingProvenance = {
    fired: pathEvaluation.fired.length > 0,
    signals: pathEvaluation.fired,
    discounted: pathEvaluation.discounted,
  };

  const metadata = classifyPrMetadata(prAuthor, headBranch, prTitle);
  // #1834: evaluate the first-party license-metadata proof once over the
  // complete diff and share it between the dependency kind rule and the
  // artifact provenance (same compute-once discipline as #749).
  const firstPartyMetadataEdits = evaluateFirstPartyMetadataEdits(
    prFiles,
    fullDiffText ?? diffText,
    authoritativeChangedFiles,
  );
  const prKind = classifyPrKind(
    prFiles,
    diffText,
    fullDiffText ?? diffText,
    authoritativeChangedFiles,
    metadata,
    firstPartyMetadataEdits,
  );
  // #1595: bounded lockfile-only triage — only for a dependency_upgrade PR
  // whose every changed file is a lockfile, over the complete diff (the same
  // completeness surface the digest rules use). "Every changed file is a
  // lockfile" is an only-claim, so the triage also requires the proven-
  // complete file listing (authoritative count == list length): the platform
  // read is a single capped page, and a zero-material verdict computed over a
  // truncated list would open the #1595 scoped review (and the #1629
  // low-risk envelope) over changes the list never showed.
  // #1636: when the snapshot inventory produced the scope, IT owns npm
  // materiality — an all-churn inventory keeps the #1595 scoped path
  // without consulting this hunk pairing (which mis-pairs removal-heavy
  // refreshes), and a primary inventory forces the full rows below. A
  // merged chart/image entry keeps the legacy triage so non-npm surfaces
  // stay on the full kind rows.
  const producerScopeHasSurfaceEntries = input.dependencyScope?.available === true
    && input.dependencyScope.entries.some((entry) => entry.kind !== undefined);
  const producerChurn = input.npmPrimaryUpdate === false && input.dependencyScope?.available === true
    && input.dependencyScope.entries.length > 0 && !producerScopeHasSurfaceEntries;
  const lockfileOnlyRefresh =
    producerChurn ? { material: 0, lowRisk: 0, parseable: true }
    : input.dependencyScope?.available === false ? null
    : prKind === "dependency_upgrade" && !input.npmPrimaryUpdate &&
    fileListComplete(prFiles, authoritativeChangedFiles) &&
    allFilesAreLockfiles(prFiles.map((file) => file.filename))
      ? evaluateLockfileOnlyRefresh(fullDiffText ?? diffText)
      : null;
  const { flags, flagsWithFiles } = detectRiskFlags(prFiles, diffText, fullDiffText ?? diffText, linkedIssues, prKind, metadata);
  // #2036: the single derived lower-cost reviewer eligibility decision, over
  // the same complete-diff surface the kind rules and risk scan use.
  const lowerCostReviewerEligible = deriveLowerCostReviewerEligibility(
    prKind,
    prFiles,
    fullDiffText ?? diffText,
    flags,
    uncertainty.uncertain,
  );
  const mustCheck = buildMustCheck(prKind, flags, flagsWithFiles, input.npmPrimaryUpdate ? null : lockfileOnlyRefresh);
  if (input.npmPrimaryUpdate) {
    for (const check of DEPENDENCY_EVIDENCE_CHECKS) if (!mustCheck.includes(check)) mustCheck.push(check);
  }
  // #1657 (review round 2): the trusted dependency identity scope for the
  // npm-dependency evidence rows — the producer's parse of the PR's own
  // changed dependency surfaces. Empty (or a family without a reliable
  // parse) fails closed at the receipt seam.
  const dependencyScope = input.dependencyScope ?? parseDependencyScope(fullDiffText ?? diffText);
  const mustCheckEvidence = mustCheckEvidenceTags(mustCheck, dependencyScope);

  // Build changed files summary (just filenames, truncated).
  const fileNames = prFiles.map((file) => file.filename);
  const changedFilesSummary = fileNames.slice(0, maxSummaryFiles);
  const routeSignalsList = routeSignals(prKind, fileNames, flags, flagsWithFiles);
  const substantialCodeChange = evaluateSubstantialCodeChange(prFiles);

  // Collect linked issue labels (case-sensitive, encounter order).
  const linkedIssueLabels: string[] = [];
  for (const issue of linkedIssues) {
    for (const label of issue.labels) {
      const name = label.name;
      if (name && !linkedIssueLabels.includes(name)) linkedIssueLabels.push(name);
    }
  }

  return {
    prKind,
    riskFlags: flags,
    riskFlagsWithFiles: flagsWithFiles,
    routeSignals: routeSignalsList,
    changedFilesSummary,
    linkedIssueLabels,
    mustCheck,
    mustCheckEvidence,
    linkedMetadataUncertain: uncertainty.uncertain,
    linkedMetadataUncertainty: uncertainty.reasons,
    pathHandlingProvenance,
    lockfileOnlyRefresh,
    firstPartyMetadataEdits,
    substantialCodeChange,
    lowerCostReviewerEligible,
  };
}
