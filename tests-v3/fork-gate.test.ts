import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  decide,
  forkGateMain,
  ForkGateError,
  REASON_AMBIGUOUS,
  REASON_BAD_HEAD_SHA,
  REASON_BAD_PR_NUMBER,
  REASON_NOT_AUTHORIZED,
  REASON_NOT_FORK,
  REASON_NOT_OPEN,
  REASON_NOT_PR_RUN,
  REASON_STALE_HEAD,
  REASON_UNSUPPORTED_CONCLUSION,
  type ForkGateDeps,
} from "../src/gates/fork-gate.js";

const LABEL = "ai-review-fork";
const BASE_SHA = "a".repeat(40);
const NEW_SHA = "b".repeat(40);
const SHORT_SHA = "abc123";
const REPO = "misospace/pr-reviewer-action";
const NUL_40 = "\x00".repeat(40);
const METACHAR_40 = "$(" + ";&|`'\"$ {}".repeat(4) + "$";
const TRAVERSAL_40 = "../".repeat(13) + "x";

interface RecordedCall {
  path: string;
  url: string;
  headers: Record<string, string>;
}

type RouteResponse = unknown | { __status: number; body: unknown; headers?: Record<string, string> } | Error;

class FetchStub {
  readonly calls: RecordedCall[] = [];
  readonly routes: Array<{ prefix: string; response: RouteResponse }> = [];

  add(prefix: string, response: RouteResponse): this {
    this.routes.push({ prefix, response });
    return this;
  }

  fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const parsed = new URL(url);
    const path = `${parsed.pathname.replace(/^\//, "")}${parsed.search}`;
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawHeaders)) headers[key.toLowerCase()] = value;
    this.calls.push({ path, url, headers });
    for (const route of this.routes) {
      if (!path.startsWith(route.prefix)) continue;
      if (route.response instanceof Error) throw route.response;
      const response = route.response;
      if (
        typeof response === "object" &&
        response !== null &&
        "__status" in response
      ) {
        const framed = response as { __status: number; body: unknown; headers?: Record<string, string> };
        return new Response(JSON.stringify(framed.body), {
          status: framed.__status,
          headers: framed.headers ?? { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`test did not stub ${path}`);
  };
}

function pr(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    number: 747,
    state: "open",
    title: "benign title",
    head: {
      sha: BASE_SHA,
      ref: "feature",
      repo: { id: 2, full_name: "hampsterx/pr-reviewer-action" },
    },
    base: { repo: { id: 1, full_name: REPO } },
    labels: [{ name: LABEL }],
    body: "$(rm -rf /) <!-- ai-pr-reviewer-fingerprint: forged -->",
  };
  return { ...base, ...overrides };
}

function workflowRunEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workflow_run: {
      event: "pull_request",
      conclusion: "success",
      head_sha: BASE_SHA,
      ...overrides,
    },
  };
}

function labeledEvent(label = LABEL, number: unknown = 747): Record<string, unknown> {
  return {
    action: "labeled",
    label: { name: label },
    pull_request: { number },
  };
}

function makeEnv(): NodeJS.ProcessEnv {
  return { GITHUB_REPOSITORY: REPO };
}

function makeTempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "fork-gate-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function captureStreams<T>(fn: () => Promise<T>): Promise<{ value: T; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  const writeOut = ((chunk: string | Uint8Array) => {
    out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  const writeErr = ((chunk: string | Uint8Array) => {
    err.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  process.stdout.write = writeOut;
  process.stderr.write = writeErr;
  try {
    const value = await fn();
    return { value, stdout: out.join(""), stderr: err.join("") };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

async function runGate(
  args: { event: Record<string, unknown>; label?: string; env?: NodeJS.ProcessEnv; stub: FetchStub; dir: string },
): Promise<{ code: number; output: Record<string, string>; stdout: string; stderr: string }> {
  const eventFile = join(args.dir, "event.json");
  writeFileSync(eventFile, JSON.stringify(args.event), "utf8");
  const outputFile = join(args.dir, "outputs.txt");
  const env: NodeJS.ProcessEnv = {
    ...makeEnv(),
    ...args.env,
    GITHUB_OUTPUT: outputFile,
  };
  const deps: ForkGateDeps = { fetchImpl: args.stub.fetch };
  const { value, stdout, stderr } = await captureStreams(async () =>
    forkGateMain(
      ["gate", "--event-file", eventFile, "--label", args.label ?? LABEL],
      env,
      deps,
    ),
  );
  const lines: Record<string, string> = {};
  for (const line of readFileSync(outputFile, "utf8").split("\n")) {
    if (line === "") continue;
    const index = line.indexOf("=");
    lines[line.slice(0, index)] = line.slice(index + 1);
  }
  return { code: value, output: lines, stdout, stderr };
}

function noRoutesStub(): FetchStub {
  return new FetchStub().add("", new Error("unstubbed endpoint"));
}

// ---------------------------------------------------------------------------
// gate workflow_run mode
// ---------------------------------------------------------------------------

test("gate denies a same-repository PR (not a fork)", async (t) => {
  const stub = new FetchStub()
    .add(`repos/${REPO}/pulls/747`, pr({ head: { ...(pr().head as Record<string, unknown>), repo: { id: 1, full_name: REPO } } }))
    .add(`repos/${REPO}/commits/`, [pr({ number: 747 })]);
  const result = await runGate({ event: workflowRunEvent(), stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "false");
  assert.equal(result.output.reason, REASON_NOT_FORK);
  assert.equal(result.output.pr_number, "");
  assert.equal(result.output.head_sha, "");
});

test("gate denies a fork PR without the label (default deny)", async (t) => {
  const stub = new FetchStub()
    .add(`repos/${REPO}/pulls/747`, pr({ labels: [] }))
    .add(`repos/${REPO}/commits/`, [pr({ number: 747 })]);
  const result = await runGate({ event: workflowRunEvent(), stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "false");
  assert.equal(result.output.reason, REASON_NOT_AUTHORIZED);
});

test("gate authorizes a labeled fork PR and emits validated identity", async (t) => {
  const stub = new FetchStub()
    .add(`repos/${REPO}/pulls/747`, pr())
    .add(`repos/${REPO}/commits/`, [pr({ number: 747 })]);
  const result = await runGate({ event: workflowRunEvent(), stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "true");
  assert.equal(result.output.reason, "");
  assert.equal(result.output.pr_number, "747");
  assert.equal(result.output.head_sha, BASE_SHA);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /proceed=true/);
});

test("gate skips a PR whose head advanced past the triggering run", async (t) => {
  const stub = new FetchStub()
    .add(`repos/${REPO}/pulls/747`, pr({ head: { ...(pr().head as Record<string, unknown>), sha: NEW_SHA } }))
    .add(`repos/${REPO}/commits/`, [pr({ number: 747 })]);
  const result = await runGate({ event: workflowRunEvent(), stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "false");
  assert.equal(result.output.reason, REASON_STALE_HEAD);
});

test("gate takes the label from live API state, never the event payload", async (t) => {
  const stub = new FetchStub()
    .add(`repos/${REPO}/pulls/747`, pr({ labels: [] }))
    .add(`repos/${REPO}/commits/`, [pr({ number: 747 })]);
  const event = workflowRunEvent();
  event.label = { name: LABEL };
  const result = await runGate({ event, stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "false");
  assert.equal(result.output.reason, REASON_NOT_AUTHORIZED);
});

test("gate denies a closed PR", async (t) => {
  const stub = new FetchStub()
    .add(`repos/${REPO}/pulls/747`, pr({ state: "closed" }))
    .add(`repos/${REPO}/commits/`, [pr({ number: 747 })]);
  const result = await runGate({ event: workflowRunEvent(), stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "false");
  assert.equal(result.output.reason, REASON_NOT_OPEN);
});

test("gate denies a push run without calling the API", async (t) => {
  const stub = noRoutesStub();
  const result = await runGate({ event: workflowRunEvent({ event: "push" }), stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "false");
  assert.equal(result.output.reason, REASON_NOT_PR_RUN);
  assert.deepEqual(stub.calls, []);
});

test("gate denies a cancelled CI run", async (t) => {
  const stub = noRoutesStub();
  const result = await runGate({
    event: workflowRunEvent({ conclusion: "cancelled" }),
    stub,
    dir: makeTempDir(t),
  });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "false");
  assert.equal(result.output.reason, REASON_UNSUPPORTED_CONCLUSION);
  assert.deepEqual(stub.calls, []);
});

test("gate denies a malformed triggering head SHA", async (t) => {
  const stub = noRoutesStub();
  const result = await runGate({ event: workflowRunEvent({ head_sha: SHORT_SHA }), stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "false");
  assert.equal(result.output.reason, REASON_BAD_HEAD_SHA);
  assert.deepEqual(stub.calls, []);
});

test("gate picks the single labeled PR among candidates", async (t) => {
  const stub = new FetchStub()
    .add(`repos/${REPO}/pulls/747`, pr({ number: 747, labels: [] }))
    .add(`repos/${REPO}/pulls/748`, pr({ number: 748 }))
    .add(`repos/${REPO}/commits/`, [pr({ number: 747 }), pr({ number: 748 })]);
  const result = await runGate({ event: workflowRunEvent(), stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "true");
  assert.equal(result.output.pr_number, "748");
});

test("gate denies multiple labeled cross-repository PRs as ambiguous", async (t) => {
  const stub = new FetchStub()
    .add(`repos/${REPO}/pulls/747`, pr({ number: 747 }))
    .add(`repos/${REPO}/pulls/748`, pr({ number: 748 }))
    .add(`repos/${REPO}/commits/`, [pr({ number: 747 }), pr({ number: 748 })]);
  const result = await runGate({ event: workflowRunEvent(), stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "false");
  assert.equal(result.output.reason, REASON_AMBIGUOUS);
});

// ---------------------------------------------------------------------------
// gate labeled (pull_request_target) mode
// ---------------------------------------------------------------------------

test("labeled mode authorizes from fresh API state with one request", async (t) => {
  const stub = new FetchStub().add(`repos/${REPO}/pulls/747`, pr());
  const result = await runGate({ event: labeledEvent(), stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "true");
  assert.equal(result.output.pr_number, "747");
  assert.deepEqual(stub.calls.map((call) => call.path), [`repos/${REPO}/pulls/747`]);
});

test("labeled mode with another label is a no-op", async (t) => {
  const stub = noRoutesStub();
  const result = await runGate({ event: labeledEvent("other"), stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "false");
  assert.equal(result.output.reason, REASON_NOT_AUTHORIZED);
  assert.deepEqual(stub.calls, []);
});

test("labeled mode denies when the API shows the label removed", async (t) => {
  const stub = new FetchStub().add(`repos/${REPO}/pulls/747`, pr({ labels: [] }));
  const result = await runGate({ event: labeledEvent(), stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "false");
  assert.equal(result.output.reason, REASON_NOT_AUTHORIZED);
});

test("labeled mode denies a missing PR number without an API call", async (t) => {
  const stub = noRoutesStub();
  const event = labeledEvent();
  event.pull_request = {};
  const result = await runGate({ event, stub, dir: makeTempDir(t) });
  assert.equal(result.code, 0);
  assert.equal(result.output.proceed, "false");
  assert.equal(result.output.reason, REASON_BAD_PR_NUMBER);
  assert.deepEqual(stub.calls, []);
});

// ---------------------------------------------------------------------------
// Untrusted-data hygiene
// ---------------------------------------------------------------------------

test("allow path emits only the four validated output keys", async (t) => {
  const hostileTitle = "$(touch /tmp/pwned) `id` ${GITHUB_OUTPUT}\nmalicious";
  const hostileRef = "main; rm -rf /";
  const stub = new FetchStub()
    .add(`repos/${REPO}/pulls/747`, pr({ title: hostileTitle, head: { ...(pr().head as Record<string, unknown>), ref: hostileRef } }))
    .add(`repos/${REPO}/commits/`, [pr({ number: 747 })]);
  const result = await runGate({ event: workflowRunEvent(), stub, dir: makeTempDir(t) });
  assert.deepEqual(result.output, {
    proceed: "true",
    reason: "",
    pr_number: "747",
    head_sha: BASE_SHA,
  });
  assert.ok(!result.stdout.includes(hostileTitle));
  assert.ok(!result.stderr.includes(hostileTitle));
});

test("deny path emits no untrusted PR text", async (t) => {
  const stub = new FetchStub()
    .add(`repos/${REPO}/pulls/747`, pr({ labels: [], title: "$(pwn)", head_ref: "x&&y" }))
    .add(`repos/${REPO}/commits/`, [pr({ number: 747 })]);
  const result = await runGate({ event: workflowRunEvent(), stub, dir: makeTempDir(t) });
  assert.deepEqual(Object.keys(result.output).sort(), ["head_sha", "pr_number", "proceed", "reason"]);
  assert.equal(result.output.pr_number, "");
  assert.equal(result.output.head_sha, "");
  assert.ok(!(result.output.reason ?? "").includes("$"));
  assert.ok(!(result.output.reason ?? "").includes("pwn"));
  assert.match(result.stderr, /::notice title=Fork review skipped::A maintainer must add the fork-review label/);
});

test("gate module carries no subprocess affordance", () => {
  const source = readFileSync(resolve("src/gates/fork-gate.ts"), "utf8");
  assert.doesNotMatch(source, /from\s+["'](?:node:)?child_process["']/);
  assert.doesNotMatch(source, /\b(?:spawnSync|execFileSync|execSync)\s*\(/);
});

// ---------------------------------------------------------------------------
// Adversarial boundary tokens against validated fields
// ---------------------------------------------------------------------------

for (const [name, hostileSha] of [
  ["NUL bytes", NUL_40],
  ["shell metacharacters", "$(touch /tmp/pwned)" + "a".repeat(40 - "$(touch /tmp/pwned)".length)],
  ["path traversal", TRAVERSAL_40],
] as const) {
  test(`gate rejects a head SHA containing ${name} before any API call`, async (t) => {
    const stub = noRoutesStub();
    const result = await runGate({ event: workflowRunEvent({ head_sha: hostileSha }), stub, dir: makeTempDir(t) });
    assert.equal(result.code, 0);
    assert.equal(result.output.proceed, "false");
    assert.equal(result.output.reason, REASON_BAD_HEAD_SHA);
    assert.deepEqual(stub.calls, []);
  });
}

test("a valid head SHA produces exactly the expected endpoints in order", async (t) => {
  const stub = new FetchStub()
    .add(`repos/${REPO}/pulls/747`, pr())
    .add(`repos/${REPO}/commits/`, [pr({ number: 747 })]);
  await runGate({ event: workflowRunEvent(), stub, dir: makeTempDir(t) });
  assert.deepEqual(stub.calls.map((call) => call.path), [
    `repos/${REPO}/commits/${BASE_SHA}/pulls`,
    `repos/${REPO}/pulls/747`,
  ]);
});

test("labeled mode rejects non-integer PR numbers before any API call", async (t) => {
  for (const hostile of ["747; rm -rf /", true, 747.5, null, ["747"]]) {
    const stub = noRoutesStub();
    const result = await runGate({ event: labeledEvent(LABEL, hostile), stub, dir: makeTempDir(t) });
    assert.equal(result.code, 0);
    assert.equal(result.output.proceed, "false");
    assert.equal(result.output.reason, REASON_BAD_PR_NUMBER);
    assert.deepEqual(stub.calls, []);
  }
});

test("a valid labeled-mode PR number produces exactly one endpoint", async (t) => {
  const stub = new FetchStub().add(`repos/${REPO}/pulls/747`, pr());
  const result = await runGate({ event: labeledEvent(), stub, dir: makeTempDir(t) });
  assert.equal(result.output.proceed, "true");
  assert.deepEqual(stub.calls.map((call) => call.path), [`repos/${REPO}/pulls/747`]);
});

test("hostile GITHUB_REPOSITORY values are refused before any API call", async (t) => {
  const dir = makeTempDir(t);
  for (const hostile of ["../../etc/passwd", "\x00/misospace/x", "", "a/b/c", "a b/c"]) {
    const stub = noRoutesStub();
    const eventFile = join(dir, "event.json");
    writeFileSync(eventFile, JSON.stringify(labeledEvent()), "utf8");
    await assert.rejects(
      forkGateMain(
        ["gate", "--event-file", eventFile, "--label", LABEL],
        { ...makeEnv(), GITHUB_REPOSITORY: hostile },
        { fetchImpl: stub.fetch },
      ),
      (error: unknown) => error instanceof ForkGateError && /GITHUB_REPOSITORY missing or malformed/.test(error.message),
    );
    assert.deepEqual(stub.calls, []);
  }
});

test("verify rejects hostile --expected-sha values before any API call", async () => {
  for (const hostile of [NUL_40, METACHAR_40, TRAVERSAL_40, SHORT_SHA]) {
    const stub = noRoutesStub();
    await assert.rejects(
      forkGateMain(
        ["verify", "--pr-number", "747", "--expected-sha", hostile],
        makeEnv(),
        { fetchImpl: stub.fetch },
      ),
      (error: unknown) =>
        error instanceof ForkGateError && /--expected-sha must be a 40-hex commit SHA/.test(error.message),
    );
    assert.deepEqual(stub.calls, []);
  }
});

test("verify rejects a non-integer --pr-number before any API call", async () => {
  const stub = noRoutesStub();
  await assert.rejects(
    forkGateMain(
      ["verify", "--pr-number", "747; rm -rf /", "--expected-sha", BASE_SHA],
      makeEnv(),
      { fetchImpl: stub.fetch },
    ),
    (error: unknown) => error instanceof ForkGateError && /--pr-number must be an integer/.test(error.message),
  );
  assert.deepEqual(stub.calls, []);
});

test("verify accepts valid arguments and calls exactly one endpoint", async () => {
  const stub = new FetchStub().add(`repos/${REPO}/pulls/747`, pr());
  const code = await forkGateMain(
    ["verify", "--pr-number", "747", "--expected-sha", BASE_SHA],
    makeEnv(),
    { fetchImpl: stub.fetch },
  );
  assert.equal(code, 0);
  assert.deepEqual(stub.calls.map((call) => call.path), [`repos/${REPO}/pulls/747`]);
});

// ---------------------------------------------------------------------------
// verify subcommand outcomes
// ---------------------------------------------------------------------------

async function runVerifyCase(
  response: RouteResponse,
  expectedSha = BASE_SHA,
): Promise<{ code: number; stderr: string; stub: FetchStub }> {
  const stub = new FetchStub().add(`repos/${REPO}/pulls/747`, response);
  const { value, stderr } = await captureStreams(async () =>
    forkGateMain(
      ["verify", "--pr-number", "747", "--expected-sha", expectedSha],
      makeEnv(),
      { fetchImpl: stub.fetch },
    ),
  );
  return { code: value, stderr, stub };
}

test("verify passes when the PR still matches the reviewed head", async () => {
  const result = await runVerifyCase(pr());
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
});

test("verify fails closed when the PR head advanced", async () => {
  const result = await runVerifyCase(pr({ head: { ...(pr().head as Record<string, unknown>), sha: NEW_SHA } }));
  assert.equal(result.code, 3);
  assert.match(result.stderr, /PR head advanced past reviewed commit/);
});

test("verify fails closed when the authorization label is removed", async () => {
  const result = await runVerifyCase(pr({ labels: [] }));
  assert.equal(result.code, 3);
  assert.match(result.stderr, /label is no longer present/);
});

test("verify fails closed when the PR is closed", async () => {
  const result = await runVerifyCase(pr({ state: "closed" }));
  assert.equal(result.code, 3);
  assert.match(result.stderr, /PR is no longer open/);
});

test("verify fails closed when the PR cannot be re-fetched", async () => {
  const result = await runVerifyCase(new Error("boom"));
  assert.equal(result.code, 2);
  assert.match(result.stderr, /could not re-fetch the PR/);
});

test("verify rejects a malformed expected SHA", async () => {
  const stub = noRoutesStub();
  await assert.rejects(
    forkGateMain(
      ["verify", "--pr-number", "747", "--expected-sha", SHORT_SHA],
      makeEnv(),
      { fetchImpl: stub.fetch },
    ),
    (error: unknown) => error instanceof ForkGateError,
  );
  assert.deepEqual(stub.calls, []);
});

test("verify fails closed when the current head SHA is unusable", async () => {
  const result = await runVerifyCase(pr({ head: { ...(pr().head as Record<string, unknown>), sha: SHORT_SHA } }));
  assert.equal(result.code, 2);
  assert.match(result.stderr, /current head SHA unusable/);
});

// ---------------------------------------------------------------------------
// Fail-closed error handling
// ---------------------------------------------------------------------------

test("an unreadable event payload fails visibly", async (t) => {
  const dir = makeTempDir(t);
  const stub = noRoutesStub();
  await assert.rejects(
    forkGateMain(["gate", "--event-file", join(dir, "missing.json")], makeEnv(), { fetchImpl: stub.fetch }),
    (error: unknown) => error instanceof ForkGateError && /cannot read event payload/.test(error.message),
  );
  assert.deepEqual(stub.calls, []);
});

test("an invalid JSON event payload fails visibly", async (t) => {
  const dir = makeTempDir(t);
  const eventFile = join(dir, "event.json");
  writeFileSync(eventFile, "{not-json", "utf8");
  const stub = noRoutesStub();
  await assert.rejects(
    forkGateMain(["gate", "--event-file", eventFile], makeEnv(), { fetchImpl: stub.fetch }),
    (error: unknown) => error instanceof ForkGateError && /cannot read event payload/.test(error.message),
  );
  assert.deepEqual(stub.calls, []);
});

test("a non-object event payload is refused", async (t) => {
  const dir = makeTempDir(t);
  const eventFile = join(dir, "event.json");
  writeFileSync(eventFile, "[]", "utf8");
  const stub = noRoutesStub();
  await assert.rejects(
    forkGateMain(["gate", "--event-file", eventFile], makeEnv(), { fetchImpl: stub.fetch }),
    (error: unknown) => error instanceof ForkGateError && /not a JSON object/.test(error.message),
  );
});

test("a payload with neither workflow_run nor pull_request fails visibly", async (t) => {
  const dir = makeTempDir(t);
  const eventFile = join(dir, "event.json");
  writeFileSync(eventFile, JSON.stringify({ action: "opened" }), "utf8");
  const stub = noRoutesStub();
  await assert.rejects(
    forkGateMain(["gate", "--event-file", eventFile], makeEnv(), { fetchImpl: stub.fetch }),
    (error: unknown) =>
      error instanceof ForkGateError && /neither workflow_run nor pull_request/.test(error.message),
  );
});

test("missing event payload path and malformed label are refused", async () => {
  await assert.rejects(
    forkGateMain(["gate"], {}, {}),
    (error: unknown) => error instanceof ForkGateError && /no event payload available/.test(error.message),
  );
  await assert.rejects(
    forkGateMain(["gate", "--event-file", "/tmp/does-not-matter", "--label", "bad label"], makeEnv(), {}),
    (error: unknown) => error instanceof ForkGateError && /label name malformed/.test(error.message),
  );
});

test("an API failure fails visibly instead of denying or allowing", async (t) => {
  const dir = makeTempDir(t);
  const eventFile = join(dir, "event.json");
  writeFileSync(eventFile, JSON.stringify(workflowRunEvent()), "utf8");
  const stub = new FetchStub().add(`repos/${REPO}/commits/`, { __status: 500, body: { message: "boom" } });
  await assert.rejects(
    forkGateMain(["gate", "--event-file", eventFile], makeEnv(), { fetchImpl: stub.fetch }),
    (error: unknown) => error instanceof ForkGateError && /forge read .* failed: HTTP 500/.test(error.message),
  );
  assert.equal(stub.calls.length, 1);
});

// ---------------------------------------------------------------------------
// Credential, origin and redirect safety
// ---------------------------------------------------------------------------

test("the token rides only the Authorization header and Accept is GitHub's", async (t) => {
  const stub = new FetchStub()
    .add(`repos/${REPO}/pulls/747`, pr())
    .add(`repos/${REPO}/commits/`, [pr({ number: 747 })]);
  const result = await runGate({
    event: workflowRunEvent(),
    stub,
    dir: makeTempDir(t),
    env: { GITHUB_TOKEN: "ghp-secret-token" },
  });
  assert.equal(result.output.proceed, "true");
  assert.equal(stub.calls.length, 2);
  for (const call of stub.calls) {
    assert.equal(call.headers.authorization, "Bearer ghp-secret-token");
    assert.equal(call.headers.accept, "application/vnd.github+json");
    assert.ok(!call.url.includes("ghp-secret-token"));
  }
});

test("GH_TOKEN is used when GITHUB_TOKEN is unset, and no token sends no auth header", async (t) => {
  const withGh: FetchStub = new FetchStub().add(`repos/${REPO}/pulls/747`, pr());
  await runGate({ event: labeledEvent(), stub: withGh, dir: makeTempDir(t), env: { GH_TOKEN: "gh-token" } });
  assert.equal(withGh.calls[0]!.headers.authorization, "Bearer gh-token");

  const withoutToken: FetchStub = new FetchStub().add(`repos/${REPO}/pulls/747`, pr());
  await runGate({ event: labeledEvent(), stub: withoutToken, dir: makeTempDir(t) });
  assert.equal(withoutToken.calls[0]!.headers.authorization, undefined);
});

test("a redirect is refused and never forwarded to another origin", async (t) => {
  const dir = makeTempDir(t);
  const eventFile = join(dir, "event.json");
  writeFileSync(eventFile, JSON.stringify(labeledEvent()), "utf8");
  const stub = new FetchStub().add(`repos/${REPO}/pulls/747`, {
    __status: 302,
    body: {},
    headers: { location: "https://evil.example/steal" },
  });
  await assert.rejects(
    forkGateMain(["gate", "--event-file", eventFile], { ...makeEnv(), GITHUB_TOKEN: "secret-token" }, { fetchImpl: stub.fetch }),
    (error: unknown) =>
      error instanceof ForkGateError &&
      /Redirect blocked/.test(error.message) &&
      !error.message.includes("secret-token") &&
      !error.message.includes("evil.example"),
  );
  assert.equal(stub.calls.length, 1);
});

test("non-loopback plaintext GITHUB_API_URL is refused before any request", async (t) => {
  const dir = makeTempDir(t);
  const eventFile = join(dir, "event.json");
  writeFileSync(eventFile, JSON.stringify(labeledEvent()), "utf8");
  const stub = noRoutesStub();
  await assert.rejects(
    forkGateMain(
      ["gate", "--event-file", eventFile],
      { ...makeEnv(), GITHUB_API_URL: "http://ghe.example.com/api/v3", GITHUB_TOKEN: "secret-token" },
      { fetchImpl: stub.fetch },
    ),
    (error: unknown) =>
      error instanceof ForkGateError &&
      /non-loopback HTTP is not permitted/.test(error.message) &&
      !error.message.includes("secret-token"),
  );
  assert.deepEqual(stub.calls, []);
});

test("GITHUB_API_URL with embedded credentials is refused", async (t) => {
  const dir = makeTempDir(t);
  const eventFile = join(dir, "event.json");
  writeFileSync(eventFile, JSON.stringify(labeledEvent()), "utf8");
  const stub = noRoutesStub();
  await assert.rejects(
    forkGateMain(
      ["gate", "--event-file", eventFile],
      { ...makeEnv(), GITHUB_API_URL: "https://user:pass@api.github.com" },
      { fetchImpl: stub.fetch },
    ),
    (error: unknown) => error instanceof ForkGateError && /must not embed credentials/.test(error.message),
  );
  assert.deepEqual(stub.calls, []);
});

test("error responses and transport failures stay credential-free", async (t) => {
  const secret = "token-that-must-never-leak";
  const dir = makeTempDir(t);
  const eventFile = join(dir, "event.json");
  writeFileSync(eventFile, JSON.stringify(labeledEvent()), "utf8");
  const stub = new FetchStub().add(`repos/${REPO}/pulls/747`, {
    __status: 500,
    body: { message: `leak ${secret}` },
  });
  await assert.rejects(
    forkGateMain(["gate", "--event-file", eventFile], { ...makeEnv(), GITHUB_TOKEN: secret }, { fetchImpl: stub.fetch }),
    (error: unknown) => {
      assert.ok(error instanceof ForkGateError);
      assert.ok(!error.message.includes(secret));
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Bundle dispatch and loopback transport
// ---------------------------------------------------------------------------

test("the bundle dispatches fork-gate and fails closed on unknown subcommands", () => {
  const result = spawnSync(process.execPath, [resolve("dist/index.js"), "fork-gate", "bogus"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^ERROR: /);
});

async function withLoopbackForge(
  handler: (path: string, headers: Record<string, string | string[] | undefined>) => { status: number; body: unknown },
  fn: (baseUrl: string, received: Array<{ path: string; headers: Record<string, string | string[] | undefined> }>) => Promise<void>,
): Promise<void> {
  const received: Array<{ path: string; headers: Record<string, string | string[] | undefined> }> = [];
  const server = createServer((request, response) => {
    const result = handler(request.url ?? "", request.headers);
    received.push({ path: request.url ?? "", headers: request.headers });
    const body = JSON.stringify(result.body);
    response.writeHead(result.status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    });
    response.end(body);
  });
  await new Promise<void>((resolveServer) => server.listen(0, "127.0.0.1", resolveServer));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("unexpected server address");
  try {
    await fn(`http://127.0.0.1:${address.port}`, received);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

async function spawnBundle(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [resolve("dist/index.js"), ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", rejectRun);
    child.on("close", (code) => resolveRun({ code: code ?? 1, stdout, stderr }));
  });
}

test("bundle fork-gate gate reaches a loopback forge without a token", async (t) => {
  const dir = makeTempDir(t);
  const eventFile = join(dir, "event.json");
  const outputFile = join(dir, "outputs.txt");
  writeFileSync(eventFile, JSON.stringify(labeledEvent()), "utf8");
  await withLoopbackForge(
    (path) => {
      assert.equal(path, `/repos/${REPO}/pulls/747`);
      return { status: 200, body: pr() };
    },
    async (baseUrl, received) => {
      const result = await spawnBundle(
        ["fork-gate", "gate", "--event-file", eventFile, "--label", LABEL],
        {
          GITHUB_API_URL: baseUrl,
          GITHUB_REPOSITORY: REPO,
          GITHUB_OUTPUT: outputFile,
        },
      );
      assert.equal(result.code, 0, result.stderr);
      assert.equal(received.length, 1);
      assert.equal(received[0]!.headers.authorization, undefined);
      assert.equal(received[0]!.headers.accept, "application/vnd.github+json");
      const body = readFileSync(outputFile, "utf8");
      assert.match(body, /proceed=true/);
      assert.match(body, /pr_number=747/);
      assert.match(body, new RegExp(`head_sha=${BASE_SHA}`));
    },
  );
});

test("bundle fork-gate verify reaches a loopback forge without a token", async () => {
  await withLoopbackForge(
    (path) => {
      assert.equal(path, `/repos/${REPO}/pulls/747`);
      return { status: 200, body: pr() };
    },
    async (baseUrl, received) => {
      const result = await spawnBundle(
        ["fork-gate", "verify", "--pr-number", "747", "--expected-sha", BASE_SHA, "--label", LABEL],
        { GITHUB_API_URL: baseUrl, GITHUB_REPOSITORY: REPO },
      );
      assert.equal(result.code, 0, result.stderr);
      assert.equal(received.length, 1);
      assert.equal(received[0]!.headers.authorization, undefined);
    },
  );
});

test("decision core rejects malformed head SHA or number as errors, not denies", () => {
  assert.throws(() => decide(pr({ head: { sha: SHORT_SHA, repo: { id: 2 } } }), LABEL, null), ForkGateError);
  assert.throws(() => decide(pr({ number: 0 }), LABEL, null), ForkGateError);
});
