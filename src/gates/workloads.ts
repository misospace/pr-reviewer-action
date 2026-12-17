import { rmSync } from "node:fs";
import { runCiWait } from "./ci-wait.js";
import { CI_GATE_ENV_KEYS } from "./env.js";
import type { GateBranch } from "./gates.js";

export const CI_GATE_SUBMODE = "gate-ci";

export interface WorkloadBranchOptions {
  /** Path to the bundle (`dist/index.js`). */
  entry: string;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Node binary; defaults to the running one. */
  node?: string;
}

export function ciGateBranch(options: WorkloadBranchOptions): GateBranch {
  return {
    file: options.node ?? process.execPath,
    args: [options.entry, CI_GATE_SUBMODE],
    envAllowlist: CI_GATE_ENV_KEYS,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
  };
}

/** `gate-ci`: exit code per wait_for_ci.sh. TERM/INT remove an in-flight
 * evidence temp file and exit 143/130, like the v2 traps; an already
 * published evidence file is never touched. */
export async function ciGateMain(): Promise<number> {
  let tmp: string | null = null;
  const onSignal = (code: number) => (): void => {
    if (tmp !== null) rmSync(tmp, { force: true });
    process.exit(code);
  };
  process.once("SIGTERM", onSignal(143));
  process.once("SIGINT", onSignal(130));
  return runCiWait({
    env: process.env,
    onTmpChange: (path) => {
      tmp = path;
    },
  });
}

/** Flush stdout/stderr, then exit — a sub-mode must not linger on an
 * in-flight request timer after its result is decided. */
export function exitAfterFlush(code: number): void {
  process.stdout.write("", () => {
    process.stderr.write("", () => process.exit(code));
  });
}
