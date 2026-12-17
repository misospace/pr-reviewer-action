/** Model-failure notice and analysis-engine annotation (#706 PR 4):
 * byte-exact ports of `handle_model_failure` and `annotate_analysis_engine`
 * (`scripts/sections/review.sh`). */

import { pyDumpsAscii } from "../model/conversation.js";
import { redactEndpointUrlCredential } from "../transport/http.js";
import { bashLowerCapture } from "./bash.js";

export const MODEL_UNAVAILABLE_ENGINE = "(model unavailable)";

export type ModelFailureOutcome =
  /** Default `on-model-failure=fail`: the step fails (v2 `exit 1`). */
  | { readonly action: "fail"; readonly reason: string }
  /** `on-model-failure=notice`: publish the canonical unavailable notice
   * (machine verdict `unavailable`, verdict source `none`) instead. */
  | {
    readonly action: "notice";
    readonly reason: string;
    readonly analysisEngine: string;
    /** Exact `ai-output.json` bytes v2 writes (Python `json.dumps`, ASCII,
     * trailing newline from `print`). */
    readonly aiOutputJson: string;
  };

/** The notice markdown `handle_model_failure` publishes. #1994: cause-neutral
 * on purpose — the same notice settles an acquisition refusal (the source was
 * never reviewable) and a provider outage, and `reason` already names which;
 * the prose must not blame the model endpoint when no model call was made. */
export function modelFailureNoticeMarkdown(reason: string): string {
  return (
    "## AI review could not run\n\n"
    + "The review could not be completed for this run "
    + `(reason: ${reason}).\n\n`
    + "This is an automated notice, not a substantive review: the run produced "
    + "no review and nothing is certified. See the action logs for the "
    + "underlying cause and re-run the workflow once it is resolved.\n"
  );
}

/** Port of `handle_model_failure`. `onModelFailure` is the raw input (v2
 * default `fail`); only a case-insensitive `notice` emits the notice. The
 * caller logs `reason` as the error line either way.
 *
 * #1994: the notice artifact is the canonical UNAVAILABLE outcome — machine
 * verdict `unavailable`, verdict source `none` (never a model verdict), no
 * findings. It is engine-composed, not model output, so consumers read it
 * directly and never re-parse it through the model verdict parser. */
export function handleModelFailure(reason: string, onModelFailure = "", analysisEngine = MODEL_UNAVAILABLE_ENGINE): ModelFailureOutcome {
  if (bashLowerCapture(onModelFailure || "fail") !== "notice") return { action: "fail", reason };
  const aiOutputJson = `${pyDumpsAscii({
    verdict: "unavailable",
    review_markdown: modelFailureNoticeMarkdown(reason),
    findings: [],
    verdict_source: "none",
  })}\n`;
  return { action: "notice", reason, analysisEngine, aiOutputJson };
}

export type AnalysisEngineOrigin = "primary" | "fallback" | "escalated";

/** Routing state `annotate_analysis_engine` reads (`REVIEW_ROUTE`,
 * `ROUTE_REASON`, `ESCALATION_REASONS`); empty means unset. */
export interface EngineRouting {
  readonly reviewRoute?: string;
  readonly routeReason?: string;
  readonly escalationReasons?: string;
}

/** The tier each review route calls first, which is the tier that failed
 * when availability fallback runs. Unset and legacy call primary. A route
 * missing here names itself rather than reading as a primary failure. */
const FIRST_PASS_TIER: ReadonlyMap<string, string> = new Map([["", "primary"], ["legacy", "primary"], ["primary", "primary"]]);

/** The separator between the engine base and the route annotation
 * `annotateAnalysisEngine` appends. The published strip reads the annotation
 * grammar built from it to tell the API-format group (which ends the engine
 * base) from a parenthesis group inside the endpoint token (#1474). */
const ANNOTATION_SEPARATOR = " — ";

/** The closed grammar of the route annotations `annotateAnalysisEngine`
 * appends after the API-format group: the primary-route tag; the fallback
 * tag, which always ends in ` failed` before its closing paren; and the
 * escalated tag, whose reasons are exactly the values the engine composes
 * today (`primary_requested`, or `unknown` when unset). The published strip
 * requires the text after a candidate format group to match this whole (or
 * be empty), so a ` (` the endpoint carries of its own cannot be mistaken
 * for the format boundary (#1474): the bare separator prefix was ambiguous
 * when the endpoint path carried an em-dash, and a loose `\([^()]*\)$` arm
 * was ambiguous too, because an endpoint ending in ` (a) — fallback` borrows
 * the real format group's own parentheses to complete the arm. Every arm
 * therefore ends in a literal no API-format group can supply:
 * `analysisEngineBase` renders the group as the wire family the transport
 * dials — `openai` or `anthropic` — which is disjoint from ` failed)`, from
 * the closed reason set, and from `primary route` (the ` — primary route`
 * and empty-suffix arms can never be completed at all, because the real
 * format group still follows the endpoint-internal group). A new escalation
 * reason in `src/engine/review.ts` must be added here; if the grammar
 * drifts, the strip fails safe by removing everything after the model,
 * never leaving endpoint text behind. */
const ROUTE_ANNOTATION = /^ — (?:primary route|fallback \([^()]* failed\)|escalated \((?:primary_requested|unknown)\))$/;

/** Port of `annotate_analysis_engine`: appends why this model produced the
 * review. A legacy (routing off) primary success stays unannotated. */
export function annotateAnalysisEngine(engine: string, origin: string, routing: EngineRouting = {}): string {
  switch (origin) {
    case "fallback": {
      const route = routing.reviewRoute ?? "";
      return `${engine}${ANNOTATION_SEPARATOR}fallback (${FIRST_PASS_TIER.get(route) ?? route} failed)`;
    }
    case "escalated":
      return `${engine}${ANNOTATION_SEPARATOR}escalated (${routing.escalationReasons || "unknown"})`;
    case "primary": {
      const route = routing.reviewRoute || "legacy";
      // #965: there is no direct smart route anymore — the first pass is
      // primary or legacy; a smart second pass reports as "escalated".
      if (route === "primary") return `${engine}${ANNOTATION_SEPARATOR}primary route`;
      return engine;
    }
    default:
      return engine;
  }
}

/** `"$AI_MODEL@$AI_BASE_URL ($AI_API_FORMAT)"` — the base engine string.
 * #1428: a credential the endpoint URL carries in its userinfo is
 * structurally redacted, so the engine string (logs, run artifacts) never
 * echoes it; the published body strips the URL token entirely either way.
 * #1474: the base URL is trimmed here, exactly as the transport trims it
 * before the request — a lane base URL carrying edge whitespace would
 * otherwise compose an engine whose separator no longer opens the endpoint
 * token, and the whole URL would reach a published surface.
 * #1474 review round 2: the format group renders the wire family the
 * transport actually dials (`apiFormat === "anthropic"` → anthropic,
 * anything else → openai, exactly the transport's own decision). The raw
 * lane value is not enum-validated on every path (only the base
 * `ai-api-format` input fails closed, and `resolveTierProfiles` passes the
 * lanes' through), so an unvalidated ` (x)` format group could otherwise be
 * completed as an annotation arm by an endpoint ending in ` — escalated` or
 * ` — fallback`, and the published engine would name a family no request
 * ever used. */
export function analysisEngineBase(model: string, baseUrl: string, apiFormat: string): string {
  const wireFamily = apiFormat === "anthropic" ? "anthropic" : "openai";
  return `${model}@${redactEndpointUrlCredential(baseUrl.trim())} (${wireFamily})`;
}

/** Strips the `<baseUrl>` token `analysisEngineBase` adds after the model
 * separator `@`, keeping the model, API format, and any
 * `annotateAnalysisEngine` route suffix (#832): the endpoint URL is operator
 * configuration, not review content, so it must not leak into a published
 * review body. The separator is the `@` whose token opens `scheme://` (or
 * the #1428 fail-closed placeholder) — a model identifier may carry an `@`
 * of its own (#1469), so the strip cannot simply take the first or last
 * `@`. A composed endpoint token always: opens `scheme://` (or is the
 * placeholder), carries no userinfo (redaction removes it, and
 * `splitEndpointUserinfo` refuses any URL whose `@` falls outside the
 * authority, placeholdering the whole token instead), and ends right before
 * the API-format group. A candidate is accepted only when it meets all of
 * those; a model identifier's own URL-shaped token followed by the real
 * endpoint parses with userinfo (#1469 review), so it is skipped and the
 * scan resumes inside the rejected token, which consumed the candidates
 * nested in it. A model token that carries `/` or `#` before its own `@`
 * can still parse userinfo-free and be accepted, over-stripping the model —
 * the fail-safe direction: truncation, never endpoint text left behind.
 * When no candidate is acceptable the strip falls back to the first
 * candidate for the same reason. Callers that need the full string for
 * logs or run artifacts keep using the raw engine value.
 *
 * #1474: a base URL (or model identifier) that carries internal whitespace
 * splits the whitespace-free token run, so whitespace alone no longer
 * delimits the endpoint token — the token reaches the API-format group
 * instead, and the whole endpoint leaves with it. The group is the first
 * parenthesis group that ends the engine base, so a ` (` the endpoint (or
 * the model) carries of its own cannot be mistaken for it. The fail-closed
 * placeholder is a fixed sentinel token with no internal whitespace, so its
 * extent stays the whitespace-free run. */
const URL_TOKEN = /@(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|<redacted-endpoint-URL>)/;

/** The ` (` that opens a parenthesis group. */
const FORMAT_BOUNDARY = " (";

/** Whitespace ends a whitespace-free token run. */
const WHITESPACE = /\s/;

/** The end of the whitespace-free token run that starts at `start`: the
 * extent a composed endpoint token has when it carries no internal
 * whitespace. */
function tokenRunEnd(engine: string, start: number): number {
  let end = start;
  while (end < engine.length && !WHITESPACE.test(engine[end]!)) end += 1;
  return end;
}

/** The index of the `)` that closes the parenthesis group opened before
 * `from`, or -1 when the group never closes. */
function closingParen(engine: string, from: number): number {
  let depth = 1;
  for (let index = from; index < engine.length; index += 1) {
    const character = engine[index];
    if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** The index of the ` (` that opens the API-format group the endpoint token
 * ends at: the first parenthesis group whose closing paren ends the engine
 * base — the string ends there, or a whole route annotation follows. A base
 * URL or model identifier that carries a ` (` of its own therefore cannot be
 * mistaken for the format group (#1474), not even when the endpoint path
 * carries an ` — ` after a parenthesis group: the suffix must match the
 * closed annotation grammar, not merely open with the separator. `-1` when
 * the engine carries no format group. */
function formatGroupStart(engine: string, from: number): number {
  for (let open = engine.indexOf(FORMAT_BOUNDARY, from); open >= 0; open = engine.indexOf(FORMAT_BOUNDARY, open + 1)) {
    const close = closingParen(engine, open + FORMAT_BOUNDARY.length);
    if (close < 0) continue;
    const after = engine.slice(close + 1);
    if (after === "" || ROUTE_ANNOTATION.test(after)) return open;
  }
  return -1;
}

/** The end of the endpoint token: the API-format group opens it, so the
 * token ends right before that group — or at the end of the engine when it
 * carries none. */
function endpointTokenEnd(engine: string, start: number): number {
  const group = formatGroupStart(engine, start);
  return group < 0 ? engine.length : group;
}

function isEndpointToken(token: string, after: string): boolean {
  if (!after.startsWith(FORMAT_BOUNDARY) && after !== "") return false;
  const body = token.slice(1);
  if (body.startsWith("<redacted-endpoint-URL>")) return true;
  try {
    const url = new URL(body);
    return url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

export function publicAnalysisEngine(engine: string): string {
  const scanner = new RegExp(URL_TOKEN.source, "g");
  let first: { index: number; end: number } | null = null;
  for (let match = scanner.exec(engine); match !== null; match = scanner.exec(engine)) {
    const index = match.index;
    const runEnd = tokenRunEnd(engine, index);
    const groupEnd = endpointTokenEnd(engine, index);
    // The fail-closed placeholder is a fixed sentinel token: it carries no
    // internal whitespace, so its extent is the whitespace-free run. A
    // scheme-shaped URL can carry internal whitespace (#1474), so its extent
    // reaches the API-format group.
    const end = match[0].startsWith("@<redacted-endpoint-URL>") ? runEnd : groupEnd;
    // The fallback strips the widest extent: over-stripping the model is the
    // accepted fail-safe direction, endpoint text left behind is not.
    if (first === null) first = { index, end: groupEnd };
    if (isEndpointToken(engine.slice(index, end), engine.slice(end))) {
      return `${engine.slice(0, index)}${engine.slice(end)}`;
    }
    scanner.lastIndex = index + 1;
  }
  if (first === null) return engine;
  return `${engine.slice(0, first.index)}${engine.slice(first.end)}`;
}
