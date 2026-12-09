/** #1911: the AGPL §13 corresponding-source offer URL.
 *
 * A modified deployment offering remote network interaction must publish the
 * corresponding source of the EXACT version it deploys. The offer URL is a
 * published, clickable address (dashboard link, OCI label), so it is
 * validated fail closed at the config boundary: http(s) only, no credentials
 * (a published URL must never embed a secret), no query or fragment (the
 * secret-carrying vectors), bounded length, no whitespace or control
 * characters. Diagnostics built from a refusal name the field and the rule —
 * they never echo the value. */

/** The bound every offer URL keeps; beyond it a value is refused, not clamped. */
export const SOURCE_OFFER_URL_MAX_BYTES = 2048;

export type SourceOfferUrlCheck =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: string };

const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f]/;

/** Validate one offer-URL value. An empty (or whitespace-only) value is the
 * legal UNSET state — a deployment that configures no offer simply has none,
 * and nothing ever substitutes the upstream source for it. */
export function validateSourceOfferUrl(value: string): SourceOfferUrlCheck {
  const trimmed = value.trim();
  if (trimmed === "") return { ok: true, url: "" };
  if (trimmed.length > SOURCE_OFFER_URL_MAX_BYTES) {
    return { ok: false, reason: `the URL exceeds the ${SOURCE_OFFER_URL_MAX_BYTES}-character bound` };
  }
  if (CONTROL_OR_SPACE.test(trimmed)) {
    return { ok: false, reason: "the URL must not contain whitespace or control characters" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "the URL could not be parsed as an absolute URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "the URL must use the http or https scheme" };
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