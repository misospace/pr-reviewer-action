/** Durable review-queue scheduling library (#731) — public surface.
 *
 * The job-lifecycle state machine (`./types.js`), the durable snapshot
 * store with crash-recovery reconciliation (`./store.js`), and the
 * scheduling controller (`./scheduler.js`).
 * This is a library: nothing wires it into the action pipeline yet —
 * the future controller daemon (#736) imports it.
 */

export type { JobLifecycleState, JobRecord } from "./types.js";
export {
  isActiveState,
  isOperatorCancellation,
  isTerminalState,
  OPERATOR_CANCELLATION_REASON,
  prIdentityKey,
  canTransition,
  transitionPath,
  newJobRecord,
  runFailureReason,
  FAILURE_REASON_MAX_CHARS,
  withState,
} from "./types.js";

export type { QueueSnapshot, QueueStore } from "./store.js";
export {
  emptyQueueSnapshot,
  InMemoryQueueStore,
  JsonFileQueueStore,
  reconcileRecoveredSnapshot,
  validateReviewJob,
  leaseIsValid,
  withRenewedLease,
} from "./store.js";

export type {
  ExecutionOutcome,
  JobExecutor,
  JobPublisher,
  PublishDisposition,
  SchedulerOptions,
  EnqueueDisposition,
  EnqueueResult,
} from "./scheduler.js";
export { ReviewQueueController } from "./scheduler.js";

export type { CompactionOptions } from "./compaction.js";
export { compactQueueSnapshot } from "./compaction.js";
