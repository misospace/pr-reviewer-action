/**
 * #1941: the ambiguous-write probe for native review submissions.
 *
 * A failed `createReview` is what the CLIENT knows, not what the forge did:
 * every platform seam turns a transport error into an `ok:false` record, so
 * a lost response can hide an ALREADY-ACCEPTED review. Before any second
 * write, the publisher reconciles against the forge through this probe.
 *
 * It lives in the publish layer because BOTH sides consume it: the shared
 * publisher (`submitNativeReview`) reconciles a failed first submission,
 * and the controller's durable publisher probes at the start of a retry
 * pass. One definition, one anti-abuse rule.
 */
import { handoffMatchesHead, parseReviewHandoffBlock } from "./handoff.js";
import { resolvePublishTrustedOwner } from "./cleanup.js";
import { ownerMatchesIdentity, type TrustedOwnerIdentity } from "../platform/owner-identity.js";
import type { PublishPlatformApi, PublishReviewRef } from "../platform/publish-api.js";

/** Outcome of the ambiguous-write probe: `landed` names the review this
 * publication already wrote; `absent` is a PROVEN absence (a complete body-
 * projecting listing, read under an authenticated publisher identity,
 * carrying no review of ours for this head); `unknown` is everything else —
 * an unreadable/incomplete listing, a listing that does not project bodies,
 * or an unresolvable publisher identity — which is NOT proof of anything and
 * must never be read as absence.
 *
 * `headBound` on a landed review is the forge-reported commit binding:
 * true only when the listing projects `commit_id` and it equals the reviewed
 * head. A body-only fallback (#1249) lands without that binding, so its
 * adoption is disclosed as unbound rather than recorded as a head-bound
 * verdict.
 *
 * `permanent` on an unknown marks an outcome that can NEVER reconcile: the
 * seam structurally cannot project the bodies this publication's handoff is
 * matched on (GitLab), so no later attempt can ever adopt or disprove the
 * write. That is distinct from a TRANSIENT unknown (an unreadable listing,
 * an unprovable identity), which a later attempt may resolve. The durable
 * publisher settles a permanently unreconcilable verdict terminally instead
 * of retrying forever — and never resubmits the ambiguous write. */
export type NativeWriteProbe =
  | { readonly kind: "landed"; readonly review: PublishReviewRef; readonly headBound: boolean }
  | { readonly kind: "absent" }
  | { readonly kind: "unknown"; readonly reason: string; readonly permanent?: true };

/** Select the review this publication already landed: a review is adopted
 * ONLY when (a) its body's FIRST anchored handoff block strictly parses and
 * names exactly this review id at exactly this head (the parsed document,
 * never body substrings — a look-alike substring is not this publication),
 * AND (b) the forge attributes it to the authenticated publisher identity
 * (the same owner-provenance rule the sticky-comment upsert and the
 * #1116 carry-marker authority apply — content the publisher cannot prove
 * its own is never adopted as its own). */
export function findPublishedNativeReview(
  reviews: readonly PublishReviewRef[],
  reviewId: string,
  headSha: string,
  owner: TrustedOwnerIdentity,
): PublishReviewRef | null {
  for (const review of reviews) {
    if (typeof review.body !== "string") continue;
    const handoff = parseReviewHandoffBlock(review.body);
    if (handoff === null) continue;
    if (handoff.review_id !== reviewId) continue;
    if (!handoffMatchesHead(handoff, headSha)) continue;
    if (!ownerMatchesIdentity(review.user, owner)) continue;
    return review;
  }
  return null;
}

/** #1941 review: whether the landed review's forge event is bound to the
 * reviewed head. Absence of the forge-reported commit (or a different one)
 * is UNBOUND — the body-only fallback, or a seam that cannot project the
 * binding — and must be disclosed, never inferred as head-bound. */
function reviewIsHeadBound(review: PublishReviewRef, headSha: string): boolean {
  return headSha !== "" && review.commit_id === headSha;
}

/** Run the ambiguous-write probe against the forge. Every read is
 * fail-closed: `listReviews` throws unless the listing is COMPLETE (its own
 * contract), the listing must PROJECT review bodies (a seam that omits them
 * can never match this publication's handoff, so its empty match is not
 * absence), and the publisher identity is proven through the platform
 * seam's authenticated read — a failed or missing identity read yields
 * `unknown`, never a login-kind guess. Only a completed body-projecting
 * listing AND a proven identity together produce `absent`. */
export async function probePublishedNativeReview(
  api: PublishPlatformApi,
  reviewId: string,
  headSha: string,
): Promise<NativeWriteProbe> {
  // Checked BEFORE the listing: a seam whose rows carry no body can never
  // prove that a review is absent, and a match is impossible by
  // construction. This is a STRUCTURAL capability gap, not a transient read
  // failure — no later attempt reconciles it — so it is marked permanent and
  // the caller settles terminally instead of deferring forever.
  if (api.reviewListingProjectsBodies !== true) {
    return {
      kind: "unknown",
      reason: "the review listing does not project review bodies",
      permanent: true,
    };
  }
  let reviews: PublishReviewRef[];
  try {
    reviews = await api.listReviews();
  } catch {
    return { kind: "unknown", reason: "the review listing is unreadable or incomplete" };
  }
  // #1941 review: the identity is resolved through the seam's OWN
  // trusted-owner resolver (login proof, or the Forgejo Authorized
  // Integration user-id proof when no login resolves) — a hand-built
  // login-kind identity never adopts a review the forge reports under a
  // non-login owner, turning a real landed write into a permanent defer.
  const { owner } = await resolvePublishTrustedOwner(api);
  if (owner === null) {
    return { kind: "unknown", reason: "the publisher identity could not be authenticated" };
  }
  const landed = findPublishedNativeReview(reviews, reviewId, headSha, owner);
  return landed !== null
    ? { kind: "landed", review: landed, headBound: reviewIsHeadBound(landed, headSha) }
    : { kind: "absent" };
}
