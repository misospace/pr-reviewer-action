/** Durable control-plane state library (#736) — public surface.
 *
 * The typed record contracts and fail-closed validators
 * (`./types.js`), the transactional `ControlPlaneStore` seam with the
 * in-memory tests/dev backend (`./store.js`), and the cost-provenance
 * policy (`./usage.js`). This is a library for the future self-hosted
 * controller daemon: nothing wires it into the running action
 * pipeline. The PostgreSQL backend and migrations land with the daemon
 * work; the #731 queue seam remains the scheduling truth.
 */

export type {
  AdoptedRepositoryRecord,
  AggregatedCostProvenance,
  CheckpointBudgets,
  CheckpointEvidenceRepresentation,
  CheckpointIdentity,
  CheckpointLead,
  CheckpointReadEvidence,
  CheckpointRoute,
  CheckpointScope,
  ControlPlanePlatform,
  IdempotencyKeyRecord,
  InstallationRecord,
  InvestigationEvidencePurgeFilter,
  InvestigationEvidenceRecord,
  InvestigationEvidenceSource,
  PublicationHistoryEntry,
  PublicationRecord,
  ReviewCheckpointRecord,
  RunKind,
  RunRecord,
  UsageCostProvenance,
  UsageRecord,
  UsageRole,
} from "./types.js";
export {
  CHECKPOINT_DETAIL_MAX_CHARS,
  CHECKPOINT_LEADS_CAP,
  CHECKPOINT_MAX_ENCODED_BYTES,
  CHECKPOINT_MAX_TTL_MS,
  CHECKPOINT_PATH_MAX_CHARS,
  CHECKPOINT_READS_CAP,
  CHECKPOINT_SCHEMA_VERSION,
  INVESTIGATION_EVIDENCE_DETAIL_MAX_CHARS,
  INVESTIGATION_EVIDENCE_PATH_MAX_CHARS,
  PUBLICATION_ENVELOPE_MAX_CHARS,
  PUBLICATION_ENVELOPE_SCHEMA,
  PUBLICATION_HISTORY_CAP,
  PUBLICATION_PAYLOAD_MAX_CHARS,
  newRunRecord,
  validateAdoptedRepository,
  validateCheckpointScope,
  validateIdempotencyKey,
  validateInstallation,
  validateInvestigationEvidence,
  validateInvestigationEvidencePurgeFilter,
  validatePublication,
  validateReviewCheckpoint,
  validateRun,
  validateUsage,
} from "./types.js";

export {
  assertFreshCheckpoint,
  checkpointIdentityMatches,
  checkpointScopeKey,
  checkpointScopeOf,
  decodeReviewCheckpoint,
  encodeReviewCheckpoint,
  sanitizeCheckpointLine,
} from "./checkpoint.js";

export type {
  ControlPlaneStore,
  RunTransitionPatch,
  StateExport,
  StateMutation,
  UsageAggregate,
  UsageAggregateRow,
} from "./store.js";
export {
  checkpointContentEqual,
  checkpointWriteFence,
  InMemoryControlPlaneStore,
  investigationEvidenceRecordsEqual,
  parseStateExport,
  recordedOrderAsc,
  seedControlPlaneStore,
  StateConflictError,
  StateRecordValidationError,
} from "./store.js";

export { hasCostBasis, usageWithoutCost } from "./usage.js";

export type { ControlPlaneMigration } from "./migrations.js";
export { CONTROL_PLANE_MIGRATIONS, pendingMigrations } from "./migrations.js";

export type { QueueSnapshotStore } from "./queue-snapshot.js";

export {
  CONTROL_PLANE_MIGRATION_LOCK_KEY,
  PostgresControlPlaneStore,
  PostgresQueueSnapshotStore,
  runControlPlaneMigrations,
} from "./postgres.js";
