import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { assertPosixProcessTree } from "./platform.js";
import { pgrepAvailable, terminateProcessTree, type TerminationReport } from "./process-tree.js";

/**
 * Bounded, typed subprocess ownership (#679). Replaces the Bash background
 * PID + trap bookkeeping with an explicit lifecycle:
 *
 * - the caller always passes a purpose-built environment (allowlist via
 *   `buildChildEnv`) — there is no implicit `process.env` passthrough;
 * - the child is spawned detached (POSIX process-group leader), so timeout,
 *   cancellation, and abnormal-exit cleanup can terminate the whole tree,
 *   not just the leader;
 * - `timeoutMs` and an external `AbortSignal` both funnel into the same
 *   tree-termination path (TERM group → bounded grace → KILL group → pgrep
 *   sweep for PGID escapees), so transport calls and grandchildren cannot
 *   outlive the deadline that killed their parent;
 * - stdout/stderr are captured as bytes with per-stream caps; output stays
 *   data and is never interpreted;
 * - the result is a structured `{status, exitCode, signal, stdout, stderr,
 *   durationMs, termination}` — never a thrown error for workload failures.
 *
 * Fail-closed refusals (non-POSIX platform, missing pgrep, pre-aborted
 * signal) resolve to a `spawn_error` result without launching anything;
 * there is no degraded leader-only mode. The pgrep preflight lives here —
 * the shared boundary every tree-owning child goes through — so callers
 * without their own gate preflight (evidence providers) still cannot launch
 * a workload whose timeout cleanup could silently degrade to group-only
 * termination.
 */

export type ProcessStatus = "exited" | "signalled" | "timeout" | "cancelled" | "spawn_error";

export interface ProcessResult {
  status: ProcessStatus;
  /** Null unless the workload exited on its own. */
  exitCode: number | null;
  /** Termination signal name when the leader died to a signal. */
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  /** Tree-termination details; null when the workload ran to completion. */
  termination: TerminationReport | null;
  /** Set only for `spawn_error` (policy refusal, ENOENT, pre-abort). */
  launchError?: string;
}

export interface ProcessHandle {
  /** Leader PID, or null when nothing was launched (yet, or refused). */
  pid: number | null;
  result: Promise<ProcessResult>;
  /**
   * Resolves once the launch attempt itself completed — spawned, or refused
   * (async refusals such as the pgrep preflight settle here, not just the
   * synchronous ones). Await this before reading `launchRefusal`.
   */
  launched: Promise<void>;
  /** Set when the launch was refused before spawn (sync or async preflight). */
  launchRefusal: string | null;
  /** Resolves when the leader can no longer execute: the child emitted
   * `exit`, or the launch was refused/failed before a live child existed.
   * This is stronger than the raw signal probe: a dead child may remain as a
   * zombie until reaped and still answer `kill(pid, 0)`. */
  exited: Promise<void>;
  /** Terminate the whole tree now. Idempotent. */
  abort(): Promise<void>;
}

export interface RunProcessOptions {
  file: string;
  args?: readonly string[];
  cwd?: string;
  /** Explicit child environment — build it with `buildChildEnv`. Required. */
  env: NodeJS.ProcessEnv;
  /** Whole-process deadline; expiry terminates the tree. */
  timeoutMs?: number;
  /** External cancellation (parent scope / gate join). */
  signal?: AbortSignal;
  /** Per-stream capture cap in bytes (capture stops, drain continues). */
  maxOutputBytes?: number;
  /** TERM→KILL grace for tree termination. Default 2000ms. */
  terminateGraceMs?: number;
}

export const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576;
export const DEFAULT_TERMINATE_GRACE_MS = 2_000;
/** After the leader exits, stray pipe holders get this long before streams are cut. */
const EXIT_STREAM_DRAIN_MS = 1_000;

interface CaptureTarget {
  chunks: Buffer[];
  bytes: number;
  truncated: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function runProcess(options: RunProcessOptions): ProcessHandle {
  const graceMs = options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const startedAt = Date.now();

  // Per-call capture state — deliberately NOT module-scoped: concurrent
  // runProcess calls must never share capture buffers.
  const stdoutCapture: CaptureTarget = { chunks: [], bytes: 0, truncated: false };
  const stderrCapture: CaptureTarget = { chunks: [], bytes: 0, truncated: false };

  let child: ChildProcess | null = null;
  let settled = false;
  let terminateReason: "timeout" | "cancelled" | null = null;
  let terminationReport: TerminationReport | null = null;
  let timeoutTimer: NodeJS.Timeout | null = null;
  let aborting: Promise<void> | null = null;
  // Set once the external-abort listener is attached; `settle` detaches it so
  // a completed process never retains a listener on the caller's signal.
  let detachExternalAbort: (() => void) | null = null;

  let resolveResult!: (result: ProcessResult) => void;
  const resultPromise = new Promise<ProcessResult>((resolve) => {
    resolveResult = resolve;
  });

  const spawnErrorResult = (message: string): ProcessResult => ({
    status: "spawn_error",
    exitCode: null,
    signal: null,
    stdout: Buffer.concat(stdoutCapture.chunks),
    stderr: Buffer.concat(stderrCapture.chunks),
    stdoutTruncated: stdoutCapture.truncated,
    stderrTruncated: stderrCapture.truncated,
    durationMs: Date.now() - startedAt,
    termination: null,
    launchError: message,
  });

  const settle = (build: () => ProcessResult): void => {
    if (settled) return;
    settled = true;
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    detachExternalAbort?.();
    detachExternalAbort = null;
    resolveResult(build());
  };

  const settleTerminate = (): void => {
    const signal = child?.signalCode ?? null;
    const code = child?.exitCode ?? null;
    const status: ProcessStatus =
      terminateReason === "timeout"
        ? "timeout"
        : terminateReason === "cancelled"
          ? "cancelled"
          : signal !== null
            ? "signalled"
            : "exited";
    settle(() => ({
      status,
      exitCode: status === "exited" ? code : null,
      signal: signal ?? (status === "timeout" || status === "cancelled" ? ("SIGTERM" as NodeJS.Signals) : null),
      stdout: Buffer.concat(stdoutCapture.chunks),
      stderr: Buffer.concat(stderrCapture.chunks),
      stdoutTruncated: stdoutCapture.truncated,
      stderrTruncated: stderrCapture.truncated,
      durationMs: Date.now() - startedAt,
      termination: terminationReport,
    }));
  };

  const collectChunk = (target: CaptureTarget, chunk: Buffer): void => {
    if (target.truncated) return;
    if (target.bytes + chunk.length > maxBytes) {
      const room = maxBytes - target.bytes;
      if (room > 0) target.chunks.push(chunk.subarray(0, room));
      target.truncated = true;
      return;
    }
    target.chunks.push(chunk);
    target.bytes += chunk.length;
  };

  const terminateTree = async (reason: "timeout" | "cancelled"): Promise<void> => {
    if (terminateReason !== null) {
      await (aborting ?? Promise.resolve());
      return;
    }
    terminateReason = reason;
    aborting = (async () => {
      if (child !== null && state.pid !== null) {
        terminationReport = await terminateProcessTree(child, { graceMs });
        // A PGID escapee holding an inherited stdio pipe can keep `close`
        // from firing; never let the result hang on a stray descriptor.
        await sleep(Math.min(graceMs, EXIT_STREAM_DRAIN_MS));
        child.stdout?.destroy();
        child.stderr?.destroy();
        settleTerminate();
      } else if (child !== null) {
        // The spawn succeeded but the leader pid was never assigned (Node
        // documents this as possible). Nothing can be tree-terminated, and
        // a silent no-op report would hide the hole in the cleanup
        // guarantee — surface it explicitly.
        terminationReport = {
          swept: false,
          snapshot: [],
          killedAfterGrace: [],
          survived: [],
          unreaped: [],
          issues: ["leader pid was never assigned; tree termination could not run"],
        };
        await sleep(Math.min(graceMs, EXIT_STREAM_DRAIN_MS));
        child.stdout?.destroy();
        child.stderr?.destroy();
        settleTerminate();
      }
      // child === null: the cancel landed inside the preflight window; the
      // launch's post-probe check settles the structured spawn_error.
    })();
    await aborting;
  };

  // ── Fail-closed pre-launch checks ────────────────────────────────────────
  const externalSignal = options.signal;
  try {
    assertPosixProcessTree(options.file);
  } catch (error) {
    const refusal = error instanceof Error ? error.message : String(error);
    return refusedHandle(refusal, spawnErrorResult(refusal));
  }
  if (externalSignal?.aborted) {
    const refusal = `${options.file}: cancelled before launch (${externalSignal.reason instanceof Error ? externalSignal.reason.message : String(externalSignal.reason)})`;
    return refusedHandle(refusal, spawnErrorResult(refusal));
  }

  const state: { pid: number | null; launchRefusal: string | null } = {
    pid: null,
    launchRefusal: null,
  };

  let resolveLaunched!: () => void;
  const launchedPromise = new Promise<void>((resolve) => {
    resolveLaunched = resolve;
  });
  let resolveExited!: () => void;
  let exitedResolved = false;
  const exitedPromise = new Promise<void>((resolve) => {
    resolveExited = () => {
      if (exitedResolved) return;
      exitedResolved = true;
      resolve();
    };
  });

  // The launch is async because the pgrep preflight is: every tree-owning
  // child refuses to start when descendant cleanup cannot be guaranteed.
  // This is the shared boundary — the evidence-provider path reaches
  // runProcess directly (no gate preflight ahead of it), so the invariant
  // must live here, not at each call site.
  const launch = async (): Promise<void> => {
    try {
      if (!(await pgrepAvailable())) {
        const refusal =
          "pgrep is required to guarantee descendant cleanup for tree-owning children; install procps (pgrep) on the runner";
        state.launchRefusal = refusal;
        settle(() => spawnErrorResult(`${options.file}: ${refusal}`));
        return;
      }
      // A cancel that arrived while the probe ran must never spawn the
      // workload: check-then-spawn is one synchronous block.
      if (terminateReason !== null) {
        const refusal = `${options.file}: cancelled before launch (${terminateReason})`;
        state.launchRefusal = refusal;
        settle(() => spawnErrorResult(refusal));
        return;
      }

      // CodeQL js/indirect-command-line-injection: argv-only spawn, no
      // `shell` option, so args/env can never be reinterpreted as shell
      // syntax. `options.env` is always an explicit allowlisted child
      // environment, never an ambient `process.env` passthrough. Per call
      // site:
      // - acquisition and tool-path git children (`src/acquisition/*`,
      //   `src/tools/executors.ts`, `src/tools/harness.ts`) use
      //   `gitEnv`/`gitInvocationEnv` (src/acquisition/git-env.ts — a
      //   `buildChildEnv` allowlist plus the forced neutral git config).
      //   The tool-harness stage environment carries model/forge
      //   credentials, so it is only ever the allowlist SOURCE, never the
      //   child env (#1260);
      // - `src/run/stages.ts` launches its git invocations with an explicit
      //   PATH/HOME allowlist;
      // - gate, evidence-provider, and executor workloads use `buildChildEnv`
      //   per-child allowlists (src/runtime/env.ts).
      // `options.file` is either a
      // fixed binary (`git`, `process.execPath`) or, for
      // `src/evidence/providers.ts`'s "bash -lc <command>" shape, an
      // operator-configured evidence-provider command from trusted workflow
      // config — never PR-controlled (that trust boundary is documented at
      // its call site). Every call site that folds PR/diff-derived text into
      // `options.args` (see `src/tools/executors.ts`, `src/run/stages.ts`)
      // places it after a `--` separator so it cannot be read as a flag.
      child = spawn(options.file, options.args ?? [], {
        detached: true,
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      state.pid = child.pid ?? null;
    } finally {
      resolveLaunched();
      if (child === null) resolveExited();
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      collectChunk(stdoutCapture, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      collectChunk(stderrCapture, chunk);
    });

    child.on("error", (error: Error) => {
      resolveExited();
      settle(() => spawnErrorResult(`${options.file}: ${error.message}`));
    });

    child.on("close", (code, signalTerm) => {
      if (terminateReason !== null) {
        // A termination is in flight; the structured result must carry its
        // report, so settle only once the tree cleanup has completed.
        void (async () => {
          await (aborting ?? Promise.resolve());
          settleTerminate();
        })();
        return;
      }
      settle(() => ({
        status: signalTerm !== null ? "signalled" : "exited",
        exitCode: signalTerm !== null ? null : code ?? null,
        signal: signalTerm,
        stdout: Buffer.concat(stdoutCapture.chunks),
        stderr: Buffer.concat(stderrCapture.chunks),
        stdoutTruncated: stdoutCapture.truncated,
        stderrTruncated: stderrCapture.truncated,
        durationMs: Date.now() - startedAt,
        termination: null,
      }));
    });

    // A normal leader exit can still leave an inherited stdio pipe open in a
    // detached descendant; cut the streams after a short drain instead of
    // hanging on `close`.
    child.on("exit", () => {
      resolveExited();
      if (settled || terminateReason !== null) return;
      const drainTimer = setTimeout(() => {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      }, EXIT_STREAM_DRAIN_MS);
      drainTimer.unref?.();
    });

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        void terminateTree("timeout");
      }, options.timeoutMs);
    }
  };

  void launch().catch((error: unknown) => {
    if (child === null) resolveExited();
    settle(() => spawnErrorResult(`${options.file}: ${error instanceof Error ? error.message : String(error)}`));
  });

  const handle: ProcessHandle = {
    get pid(): number | null {
      return state.pid;
    },
    launched: launchedPromise,
    exited: exitedPromise,
    get launchRefusal(): string | null {
      return state.launchRefusal;
    },
    result: resultPromise,
    abort: () => terminateTree("cancelled"),
  };

  const onExternalAbort = (): void => {
    void terminateTree("cancelled");
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  detachExternalAbort = () => {
    externalSignal?.removeEventListener("abort", onExternalAbort);
  };

  return handle;
}

function refusedHandle(refusal: string, result: ProcessResult): ProcessHandle {
  return {
    pid: null,
    launched: Promise.resolve(),
    exited: Promise.resolve(),
    launchRefusal: refusal,
    result: Promise.resolve(result),
    abort: () => Promise.resolve(),
  };
}
