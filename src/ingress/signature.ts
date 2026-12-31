// X-Gitea-Signature is the lowercase-hex HMAC-SHA256 of the raw webhook body.
// Fail closed: an empty configured secret accepts nothing, and duplicate-header
// arrays and the GitHub "sha256=" form are rejected before any comparison.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const SIGNATURE_HEX = /^[0-9a-f]{64}$/;

/** The per-delivery identity of an authenticated webhook body: sha256 hex
 * over the RAW body the signature (or, in GitLab SECRET mode, the token
 * compare) authenticated (#2028). A redelivery of the same delivery carries
 * the identical body and the same digest, while a distinct action carries a
 * different one. Delivery-HEADER identities are deliberately not used here:
 * the body authentication does not cover the headers, so a header can be
 * re-keyed by a replay. */
export function webhookBodyDigest(rawBody: Buffer | string): string {
  return createHash("sha256").update(rawBody).digest("hex");
}

export function computeForgejoWebhookSignature(secret: string, rawBody: Buffer | string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

export function verifyForgejoWebhookSignature(secret: string, signatureHeader: string | string[] | undefined, rawBody: Buffer | string): boolean {
  if (secret === "") return false;
  if (typeof signatureHeader !== "string" || !SIGNATURE_HEX.test(signatureHeader)) return false;
  const expected = Buffer.from(computeForgejoWebhookSignature(secret, rawBody), "hex");
  const provided = Buffer.from(signatureHeader, "hex");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}
