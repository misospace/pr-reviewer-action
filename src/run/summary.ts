import { appendFileSync } from "node:fs";
import type { FinalDisposition } from "../disposition/final.js";
import { renderFindingsSummary } from "../publish/outputs.js";
import { reviewHeading, unavailableReviewNotice } from "../publish/publish.js";
import type { UpstreamLinkMode } from "../publish/sanitize.js";

export interface SummaryInput {
  disposition: FinalDisposition;
  findings: unknown;
  stopReason?: string;
  linkMode: UpstreamLinkMode;
}

export function writeStepSummary(path: string, input: SummaryInput): void {
  if (path === "") return;
  const detail = input.disposition.kind === "unavailable"
    ? `\n${unavailableReviewNotice(input.disposition, input.stopReason)}\n`
    : renderFindingsSummary(input.findings, input.linkMode, { messageAsInlineCode: true });
  try {
    appendFileSync(path, `### AI review: ${reviewHeading(input.disposition)}\n${detail}`);
  } catch {
    // A summary write must not fail the review.
  }
}
