import { ciGatingChecks, forgejoSelfRunOrigin, type ExternalCheck } from "../platform/normalize.js";
import type { CancellationScope } from "../runtime/signals.js";
import type { ExternalChecksOptions, ForgejoSelfStatusDiscovery, PlatformAdapter, PlatformReadAdapter } from "../platform/types.js";

/**
 * In-process CI observation for the engine cutover: the review pipeline's
 * non-blocking view of the exact reviewed head's external checks.
 *
 * Starts immediately — the first read is in flight before
 * `createCiObservation` returns — so the primary review request never waits
 * for CI. Consumers read the latest state on demand (`current()`) or take a
 * bounded wait (`settled()`); neither path polls, and one handle owns exactly
 * one poll loop for one pinned head. The run's `CancellationScope` is reused
 * as-is: an abort ends the loop and releases every waiter, and `stop()` lets
 * a review that ends before optional CI clean up without a dangling timer.
 *
 * The observation re-presents forge data through the existing seams only:
 * the self-exclusion options and `ciGatingChecks` filter are the CI gate's,
 * the terminal vocabulary is the gate's (`success`/`failure`/`none`), and
 * every read carries `transientAsUnknown`, so a failed read stays "unknown,
 * retry" — never "no CI". It never folds a conclusion, never abstains, and
 * never turns a pending check into a verdict: an unresolved observation
 * (`final === null`) means the boundary has no CI answer, which is not the
 * same as the check not applying.
 *
 * No new configuration: bounds and self-exclusion identity come from the same
 * existing env keys the CI gate child receives (CI_TIMEOUT_SEC,
 * CI_INTERVAL_SEC, CI_API_TIMEOUT_SEC, CI_STATUS_CONTEXT, run/workflow/job
 * identity). The head is pinned at creation and never re-targeted — a head
 * that moves mid-observation belongs to the publish-boundary exact-head
 * guard, exactly like the gate's.
 */

/** The CI gate's terminal `ci_status_final` vocabulary: the observation never
 * invents an answer the gate could not emit. */
export type CiObservationFinal = "success" | "failure" | "none";

/** How an observation ended. Only `settled` carries a CI answer; the rest
 * leave `final` null — unresolved, never an abstention. */
export type CiObservationOutcome = "settled" | "timeout" | "aborted" | "stopped";

export type CiObservationPlatform = PlatformAdapter["platform"];

/** An immutable view of the observation at the instant `current()` was
 * called. `outcome` is null while the loop is still running. */
export interface CiObservationSnapshot {
  /** The exact head the observation is pinned to; never re-targeted. */
  readonly headSha: string;
  /** Adapter provenance: the platform family that produced the reads. */
  readonly platform: CiObservationPlatform;
  /** Terminal CI answer once known; null while pending/unknown/unresolved. */
  readonly final: CiObservationFinal | null;
  /** Gating checks (self-excluded, independent-reviewer rows removed) from
   * the latest completed read; null until a read lands. A required check
   * missing from this list is "no observation", never "not applicable". */
  readonly checks: readonly ExternalCheck[] | null;
  /** Completed reads, transient failures included. */
  readonly reads: number;
  /** Latest read outcome; null before the first read completes. */
  readonly lastRead: "checks" | "transient" | null;
  /** How the observation ended; null while it is still running. */
  readonly outcome: CiObservationOutcome | null;
}

/** Result of a bounded wait: the CI answer when the observation settled,
 * plus the provenance a consumer needs to prove the answer binds to the head
 * it is reconciling (a previous head's settlement must never settle a
 * requirement). */
export interface CiObservationSettlement {
  readonly final: CiObservationFinal | null;
  readonly checks: readonly ExternalCheck[] | null;
  readonly outcome: CiObservationOutcome;
  readonly headSha: string;
  readonly platform: CiObservationPlatform;
}

/** Existing CI env keys only — the same map the CI gate child is built from.
 * No new knobs: every key below already gates the CI wait. */
export type CiObservationEnv = Readonly<Record<string, string | undefined>>;

export interface CiObservationOptions {
  /** The engine's already-built read adapter; provenance comes from it. */
  adapter: PlatformReadAdapter;
  /** The exact head to pin. Empty refuses to start — no silent fallback. */
  headSha: string;
  /** The run's existing cancellation scope; reused, never re-implemented. */
  scope?: CancellationScope;
  /** Env map carrying the CI bounds/self-exclusion keys; defaults empty. */
  env?: CiObservationEnv;
  /** Epoch milliseconds; tests inject a manual clock. */
  now?: () => number;
  /** Test seam; the production default is an unref'd timer. */
  sleep?: (ms: number) => Promise<void>;
}

export interface CiObservation {
  readonly headSha: string;
  readonly platform: CiObservationPlatform;
  /** Non-blocking read of the latest observation; null until a read lands or
   * the observation ends. Never polls and never awaits. */
  current(): CiObservationSnapshot | null;
  /** Bounded wait for callers that need the CI answer. Resolves on the first
   * of: the observation settling, `budgetMs` expiring (`"timeout"`), the
   * observation's own CI deadline, run cancellation (`"aborted"`), or
   * `stop()` (`"stopped"`). A budget that is not a positive finite number
   * resolves immediately as an expired bound. Never unbounded. */
  settled(options?: { budgetMs?: number }): Promise<CiObservationSettlement>;
  /** Idempotent cleanup for a review that ends before CI finishes: stops the
   * loop, releases waiters as `"stopped"`, and discards an in-flight read.
   * Snapshots stay readable afterwards. */
  stop(): void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export function createCiObservation(options: CiObservationOptions): CiObservation {
  const headSha = options.headSha;
  if (headSha === "") {
    throw new RangeError("ci observation: a pinned head SHA is required; refusing to observe no head");
  }
  const adapter = options.adapter;
  const platform = adapter.platform;
  const env = options.env ?? {};
  const now = options.now ?? ((): number => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const scope = options.scope;

  const value = (key: string): string => env[key] ?? "";
  const valueOr = (key: string, fallback: string): string => {
    const raw = value(key);
    return raw === "" ? fallback : raw;
  };
  const intOr = (raw: string, fallback: number): number => {
    const trimmed = raw.trim();
    return /^-?[0-9]+$/.test(trimmed) ? Number(trimmed) : fallback;
  };

  // The gate's bound derivation (#663/#706), key for key: one absolute
  // deadline shared by the head-pinned loop and every bounded attempt.
  const timeoutRaw = valueOr("CI_TIMEOUT_SEC", "300");
  const timeoutSec = intOr(timeoutRaw, 300);
  const intervalSec = intOr(valueOr("CI_INTERVAL_SEC", "15"), 15);
  const explicitStatusContext = value("CI_STATUS_CONTEXT");
  const statusContext = explicitStatusContext !== ""
    ? explicitStatusContext
    : platform === "github" ? "pr-reviewer-action" : "";
  // Forgejo auto mode (#1678 family): contexts are unstable, so the gate
  // excludes its own status by run identity instead — the observation passes
  // the same identity so the two can never disagree about self-exclusion.
  const autoSelfStatus = platform === "forgejo" && explicitStatusContext === "";
  const selfRunNumbers = autoSelfStatus
    ? [...new Set(["FORGEJO_RUN_NUMBER", "GITHUB_RUN_NUMBER"]
      .map((key) => value(key).trim())
      .filter((entry) => /^\d+$/.test(entry)))]
    : undefined;
  const selfRunId = autoSelfStatus
    ? [value("FORGEJO_RUN_ID"), value("GITHUB_RUN_ID")]
      .map((entry) => entry.trim())
      .find((entry) => /^\d+$/.test(entry)) ?? ""
    : undefined;
  const selfRunRepo = autoSelfStatus ? value("FORGEJO_REPOSITORY") || value("GITHUB_REPOSITORY") : undefined;
  const selfRunOrigin = autoSelfStatus
    ? forgejoSelfRunOrigin(value("FORGEJO_API_URL"), value("GITHUB_SERVER_URL"))
    : undefined;
  const selfStatusDiscovery: ForgejoSelfStatusDiscovery | undefined = autoSelfStatus
    ? {
        found: false, ambiguous: false, matchCount: 0, context: null,
        runJobs: "unknown", runJobCount: null, runJobCountExact: false,
        runJobHtmlUrl: null, runJobsUnavailableReason: null,
      }
    : undefined;

  const startedAtSec = Math.floor(now() / 1000);
  const deadlineSec = startedAtSec + timeoutSec;
  const bounds: ExternalChecksOptions = {
    runId: value("GITHUB_RUN_ID"),
    statusContext,
    githubWorkflow: value("GITHUB_WORKFLOW"),
    githubJob: value("GITHUB_JOB"),
    ...(autoSelfStatus ? { selfRunNumbers, selfRunId, selfRunRepo, selfRunOrigin, selfStatusDiscovery } : {}),
    apiTimeoutSec: value("CI_API_TIMEOUT_SEC"),
    ciTimeoutSec: timeoutRaw,
    deadlineEpoch: String(deadlineSec),
    now,
    transientAsUnknown: true,
  };

  let final: CiObservationFinal | null = null;
  let checks: readonly ExternalCheck[] | null = null;
  let lastRead: "checks" | "transient" | null = null;
  let reads = 0;
  let outcome: CiObservationOutcome | null = null;
  let elapsedSec = 0;

  interface Waiter {
    resolve: (value: CiObservationSettlement) => void;
    timer?: NodeJS.Timeout;
  }
  const waiters: Waiter[] = [];

  const settlement = (endedBy: CiObservationOutcome): CiObservationSettlement => ({
    final,
    checks,
    outcome: endedBy,
    headSha,
    platform,
  });
  // One terminal transition owns `outcome`; every path through it is a no-op
  // after the first, so stop(), abort, and the loop can race without
  // double-resolving or overwriting a settled answer.
  const finish = (endedBy: CiObservationOutcome, nextFinal: CiObservationFinal | null): void => {
    if (outcome !== null) return;
    final = nextFinal;
    outcome = endedBy;
    const pending = waiters.splice(0, waiters.length);
    for (const waiter of pending) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.resolve(settlement(endedBy));
    }
  };

  const onAbort = (): void => finish("aborted", null);
  if (scope !== undefined) {
    if (scope.signal.aborted) onAbort();
    else scope.signal.addEventListener("abort", onAbort, { once: true });
  }

  // Deadline-aware poll sleep, clamped like the gate's: never past the outer
  // deadline, and the slept span counts against the shared elapsed budget.
  const deadlineSleep = async (): Promise<void> => {
    const remaining = deadlineSec - Math.floor(now() / 1000);
    if (remaining < 1) return;
    const stepSec = remaining < intervalSec ? remaining : intervalSec;
    await sleep(stepSec * 1000);
    elapsedSec += stepSec;
  };

  const loop = async (): Promise<void> => {
    try {
      for (;;) {
        if (outcome !== null) return;
        if (elapsedSec >= timeoutSec || Math.floor(now() / 1000) >= deadlineSec) {
          finish("timeout", null);
          return;
        }
        const attemptStartSec = Math.floor(now() / 1000);
        let read: ExternalCheck[] | null;
        try {
          read = await adapter.externalChecks(headSha, bounds);
        } catch {
          // The adapter contract is never-throw; a violation is unknown and
          // retried, never fatal and never "no CI".
          read = null;
        }
        reads += 1;
        elapsedSec += Math.floor(now() / 1000) - attemptStartSec;
        // A cancellation or stop landing mid-read discards its result: the
        // run is over and nothing consumes the observation anymore.
        if (outcome !== null) return;
        if (elapsedSec >= timeoutSec || Math.floor(now() / 1000) >= deadlineSec) {
          finish("timeout", null);
          return;
        }
        if (read === null) {
          lastRead = "transient";
          await deadlineSleep();
          continue;
        }
        lastRead = "checks";
        // The gate's fold, verbatim: any failure settles immediately, an
        // empty gating list settles "none" only after two intervals, and a
        // list with nothing pending settles "success".
        checks = ciGatingChecks(read);
        if (checks.some((check) => check.state === "failure")) {
          finish("settled", "failure");
          return;
        }
        if (checks.length === 0) {
          if (elapsedSec >= intervalSec * 2) {
            finish("settled", "none");
            return;
          }
          await deadlineSleep();
          continue;
        }
        if (!checks.some((check) => check.state === "pending")) {
          finish("settled", "success");
          return;
        }
        await deadlineSleep();
      }
    } catch {
      // An internal fault ends the observation unresolved — the safe
      // direction — never as a CI answer.
      finish("timeout", null);
    }
  };

  if (outcome === null) void loop();

  return {
    headSha,
    platform,
    current(): CiObservationSnapshot | null {
      if (lastRead === null && outcome === null) return null;
      return { headSha, platform, final, checks, reads, lastRead, outcome };
    },
    settled(waitOptions?: { budgetMs?: number }): Promise<CiObservationSettlement> {
      if (outcome !== null) return Promise.resolve(settlement(outcome));
      const remaining = deadlineSec * 1000 - now();
      const requested = waitOptions?.budgetMs ?? remaining;
      const budget = Number.isFinite(requested) ? Math.min(requested, remaining) : 0;
      if (!Number.isFinite(budget) || budget <= 0) return Promise.resolve(settlement("timeout"));
      return new Promise<CiObservationSettlement>((resolve) => {
        const waiter: Waiter = { resolve };
        waiter.timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) waiters.splice(index, 1);
          resolve(settlement("timeout"));
        }, budget);
        // An explicit wait must keep Node alive between background polls.
        waiters.push(waiter);
      });
    },
    stop(): void {
      finish("stopped", null);
    },
  };
}
