/** #1911: the AGPL §13 corresponding-source offer URL.
 *
 * A modified deployment offering remote network interaction must publish the
 * corresponding source of the EXACT version it deploys. The offer URL is a
 * published, clickable address (dashboard link, webhook `Link` header, OCI
 * label), so it is validated fail closed at the config boundary: the explicit
 * `http://`/`https://` form only (the WHATWG parser also accepts forms like
 * `https:example.com` that are NOT directly usable as links), plain-URL
 * characters only (quotes, angle brackets, backslashes, and link
 * metacharacters would break the `Link` header or the dashboard's link
 * check; characters beyond Latin-1 are refused by Node's header writer), no
 * credentials (a published URL must never embed a secret), no
 * query or fragment (the secret-carrying vectors), bounded length.
 * Diagnostics built from a refusal name the field and the rule — they never
 * echo the value. */

/** The bound every offer URL keeps; beyond it a value is refused, not clamped.
 * Counted in characters — aligned with the chart schema's `maxLength` (a
 * JSON-Schema length), not UTF-8 bytes; the name says length for that reason. */
export const SOURCE_OFFER_URL_MAX_LENGTH = 2048;

export type SourceOfferUrlCheck =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: string };

const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f]/;
/** Node HTTP header values carry Latin-1 (U+0000–U+00FF) and nothing above;
 * a character beyond that makes `res.setHeader` throw ERR_INVALID_CHAR inside
 * the intake settle path. Refuse it at the config boundary instead of hanging
 * deliveries at runtime. */
const BEYOND_LATIN1 = /[^\u0000-\u00ff]/;
/** Characters that would break the RFC 8288 `Link` header grammar or the
 * dashboard's link-shape check; the offer URL carries none of them. */
const LINK_METACHARACTERS = /[<>"'\\`{}|^]/;

/** Validate one offer-URL value. An empty (or whitespace-only) value is the
 * legal UNSET state — a deployment that configures no offer simply has none,
 * and nothing ever substitutes the upstream source for it. */
export function validateSourceOfferUrl(value: string): SourceOfferUrlCheck {
  const trimmed = value.trim();
  if (trimmed === "") return { ok: true, url: "" };
  if (trimmed.length > SOURCE_OFFER_URL_MAX_LENGTH) {
    return { ok: false, reason: `the URL exceeds the ${SOURCE_OFFER_URL_MAX_LENGTH}-character bound` };
  }
  if (CONTROL_OR_SPACE.test(trimmed)) {
    return { ok: false, reason: "the URL must not contain whitespace or control characters" };
  }
  if (BEYOND_LATIN1.test(trimmed)) {
    return {
      ok: false,
      reason: "the URL must not contain characters beyond Latin-1 (U+00FF) — the HTTP Link header cannot carry them",
    };
  }
  // The explicit scheme form every consumer treats as a URL. The WHATWG
  // parser accepts `https:example.com` (it resolves to https://example.com),
  // but the dashboard's link check and the Link-header shape do not —
  // refusing the implicit forms keeps accepted URLs directly usable.
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
    return {
      ok: false,
      reason: "the URL must use the explicit http:// or https:// form — the scheme followed by //",
    };
  }
  if (LINK_METACHARACTERS.test(trimmed)) {
    return {
      ok: false,
      reason: "the URL must be plain — quotes, angle brackets, backslashes, backticks, braces, pipes, and carets are not accepted",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "the URL could not be parsed as an absolute URL" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return {
      ok: false,
      reason: "the URL must not carry credentials (user:pass@) — a published offer URL must never embed a secret",
    };
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return {
      ok: false,
      reason: "the URL must not carry a query string or fragment — a source offer is a plain source address",
    };
  }
  return { ok: true, url: trimmed };
}