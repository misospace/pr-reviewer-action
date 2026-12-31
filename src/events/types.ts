/** Canonical forge event contract (#728).
 *
 * Provider-neutral event types shared by the GitHub, Forgejo and GitLab
 * payload normalizers (`./normalize.js`) and the downstream review-job
 * layer. No runtime logic lives in this module.
 */

/** Where the event observation came from. */
export type ForgeEventSource = "webhook" | "poll" | "manual";

/** The normalized event taxonomy. `unknown` is a real, routable kind: a
 * payload that could not be mapped to a known event still carries its
 * identity fields (so dedupe and scoping work), it just triggers no
 * PR-specific pipeline. */
export type ForgeEventKind =
  | "pr_opened"
  | "pr_reopened"
  | "synchronize"
  | "ready_for_review"
  | "rereview_label"
  | "pr_closed"
  | "pr_merged"
  | "check_update"
  | "installation_change"
  | "visibility_change"
  | "reconciliation_poll"
  | "follow_up"
  | "unknown";

/** One normalized forge observation. Every field is required and uses an
 * explicit sentinel (""/0/false) instead of an optional, so downstream
 * consumers never branch on `undefined`. */
export interface CanonicalForgeEvent {
  readonly platform: "github" | "forgejo" | "gitlab";
  readonly source: ForgeEventSource;
  readonly kind: ForgeEventKind;
  /** Stable forge installation/profile identity; "" when the payload has none. */
  readonly installationId: string;
  /** Normalized lowercase "owner/name"; "" when unparseable. */
  readonly repoFullName: string;
  /** PR number; 0 when absent/invalid. */
  readonly prNumber: number;
  /** Numeric PR id (GitHub `pull_request.id`, Forgejo `pull_requests[0].id`
   * and equivalents); 0 when absent. */
  readonly prId: number;
  /** Head commit SHA; "" when absent. */
  readonly headSha: string;
  /** Base commit SHA; "" when absent. */
  readonly baseSha: string;
  readonly draft: boolean;
  /** Head repo full name !== base repo full name, or missing head repo. */
  readonly fork: boolean;
  /** The added label's name on a `labeled` event; "" otherwise. */
  readonly labelName: string;
  /** Triggering user login; "" when absent. */
  readonly actor: string;
  /** Canonical identifier of the specific forge object that produced the
   * event when identity-relevant — currently only the follow-up comment id
   * (GitHub `issue_comment` and Forgejo `comment` webhook envelopes both
   * carry `comment.id`); "" when absent or not canonical. */
  readonly eventReference: string;
  /** Digest of the RAW webhook body (sha256 hex) for deliveries the ingress
   * authenticated; "" for events with no signed body behind them (polls,
   * manual projections, hand-built fixtures). Request identity: a redelivery
   * of the same delivery carries the identical body and the same digest,
   * while a distinct action (the same label removed and re-added) carries a
   * different body and a different digest. Delivery-HEADER identities
   * (GitHub's `X-GitHub-Delivery`, Forgejo's delivery headers) are
   * deliberately NOT used: the body authentication (the HMAC, or GitLab's
   * SECRET-mode token compare) does not cover the headers, so a header can
   * be re-keyed by a replay and must never drive generation identity. */
  readonly deliveryDigest: string;
  /** True only when an ingress projection synthesized the trigger label
   * from the PR's label list (no top-level changed label in the payload).
   * Such a delivery proves the label is present, not that it was added,
   * so it cannot be correlated with a specific addition: the daemon
   * fails closed on it instead of minting a generation (#2028). Absent
   * or false for every other event. */
  readonly labelSynthesized?: boolean;
}

/** Options for the event normalizers. */
export interface NormalizeEventOptions {
  /** Re-review trigger label: a `labeled` event maps to `rereview_label`
   * only when its label matches this EXACTLY (case-sensitive, matching
   * the shipped precheck pipeline in `src/precheck/decide.ts`). Default
   * "ai-review". */
  rereviewLabel?: string;
}
