/** The #1682 identity pin for the forge capability composition: `gitea` is
 * an identity served by the Forgejo-compatible stack — the composition
 * builds the same adapters under the `gitea` identity (the identity only
 * reaches `describe()` and the `identity` field), fails closed without the
 * shared FORGEJO_TOKEN material, and the `forgejo` identity keeps its own
 * diagnostic unchanged.
 *
 * The CANONICAL `platform` field never carries the identity: it stays the
 * `forgejo` family, exactly as before #1682, so a consumer of the exported
 * type cannot write `gitea` into a canonical record. */

import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  composeForgeCapability,
  CONTROLLER_STICKY_MARKER,
  UnreconcilableVerdictPublication,
  type ForgeCompositionInput,
} from "../src/controller/forge-capability.js";
import { buildGitLabCloneCredential } from "../src/ingress/clone-credentials.js";
import { mirrorDirName } from "../src/acquisition/mirror.js";
import { createDurablePublisher } from "../src/controller/publication.js";
import {
  executionRequestPath,
  executionResultPath,
  executionRunDir,
  executionRunId,
} from "../src/controller/execution.js";
import { PUBLICATION_ENVELOPE_SCHEMA } from "../src/controller/publication-envelope.js";
import { renderReviewHandoffBlock, REVIEW_HANDOFF_SCHEMA } from "../src/publish/handoff.js";
import { InMemoryControlPlaneStore } from "../src/state/index.js";
import { newJobRecord, withState } from "../src/queue/index.js";
import type { JobRecord } from "../src/queue/types.js";
import type { ReviewJob } from "../src/jobs/types.js";
import type { FetchLike } from "../src/platform/http.js";

test("a gitea composition serves the forgejo-family adapters under the gitea identity (#1682)", () => {
  const composed = composeForgeCapability({
    platform: "gitea",
    endpoint: "https://gitea.example/api/v1",
    workspaceCacheRoot: "/tmp/unused-cache",
    forgejoToken: "t",
  });
  assert.equal(composed.identity, "gitea", "the configured identity rides in its own field");
  assert.equal(
    composed.platform,
    "forgejo",
    "the canonical platform stays the forgejo family, so the identity never enters a canonical record",
  );
  assert.match(composed.describe(), /^gitea via /);
  for (const name of ["mirrorFor", "currentHeadSha", "publish"] as const) {
    assert.equal(typeof composed.capability[name], "function", `capability.${name}`);
  }
  for (const name of [
    "readPermission",
    "readComment",
    "fetchThreadComments",
    "readPrState",
    "postComment",
    "resolveHeadSha",
  ] as const) {
    assert.equal(typeof composed.followUp[name], "function", `followUp.${name}`);
  }
  assert.equal(composed.pollInstallationId, "", "the forgejo family has no App installation poll");
});

test("a gitea composition without a token fails closed naming FORGEJO_TOKEN (#1682)", () => {
  assert.throws(
    () =>
      composeForgeCapability({
        platform: "gitea",
        endpoint: "https://gitea.example/api/v1",
        workspaceCacheRoot: "/tmp/unused-cache",
      }),
    /serves gitea but no Gitea token is configured \(FORGEJO_TOKEN\)/,
  );
});

test("a forgejo composition keeps the forgejo identity (#1682 regression pin)", () => {
  const composed = composeForgeCapability({
    platform: "forgejo",
    endpoint: "https://gitea.example/api/v1",
    workspaceCacheRoot: "/tmp/unused-cache",
    forgejoToken: "t",
  });
  assert.equal(composed.platform, "forgejo");
  assert.equal(composed.identity, "forgejo");
  assert.match(composed.describe(), /^forgejo via /);
});

// #1682: one controller can host a `forgejo` AND a `gitea` integration (they
// share the wire protocol, so they share this cache root), and both may carry
// the same `owner/repo` name. The mirror directory is keyed by the DECLARED
// identity, so one product never reviews the other product's mirror content.
test("a gitea composition's mirror never shares the forgejo family's mirror directory (#1682)", async () => {
  const gitea = composeForgeCapability({
    platform: "gitea",
    endpoint: "https://gitea.example/api/v1",
    workspaceCacheRoot: "/tmp/unused-cache",
    forgejoToken: "t",
  });
  const forgejo = composeForgeCapability({
    platform: "forgejo",
    endpoint: "https://forgejo.example/api/v1",
    workspaceCacheRoot: "/tmp/unused-cache",
    forgejoToken: "t",
  });
  const job = { repoFullName: "acme/widgets", installationId: "" } as unknown as ReviewJob;
  const giteaMirror = await gitea.capability.mirrorFor(job);
  const forgejoMirror = await forgejo.capability.mirrorFor(job);
  assert.equal(giteaMirror.platform, "gitea", "the mirror carries the declared identity");
  assert.notEqual(
    giteaMirror.path,
    forgejoMirror.path,
    "one product's mirror is never the other product's mirror",
  );
});

// ── GitHub composition: the authenticated current-head read (#1780) ─────────
//
// The publication gate reads the CURRENT PR head over this capability. A
// private repository answers an unauthenticated PR read with 404, so an
// uncredentialed head read failed the gate on every publish attempt. The pin:
// the head read travels the SAME authenticated client as the publish write,
// and with no installation to authenticate as it refuses instead of falling
// back to an unauthenticated read.

const { privateKey: GITHUB_TEST_KEY } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const GITHUB_TEST_KEY_PEM = GITHUB_TEST_KEY.export({ type: "pkcs8", format: "pem" }).toString();

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_APP_ID = "123456";
const GITHUB_INSTALLATION = "42";
const GITHUB_INSTALLATION_TOKEN = "ghs_installation_token_value";
const GITHUB_HEAD_SHA = "abc1234def5678abc1234def5678abc1234def56";

interface GitHubCall {
  readonly url: string;
  readonly auth: string | null;
  readonly method: string;
  readonly body: string | null;
}

function makeGitHubFetch(
  prResponder: (call: { readonly url: string; readonly method: string }) => {
    status: number;
    body: unknown;
  },
): { fetchImpl: FetchLike; calls: GitHubCall[]; prCalls: () => GitHubCall[] } {
  const calls: GitHubCall[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const call: GitHubCall = {
      url: url.toString(),
      auth: headers.get("authorization"),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : null,
    };
    calls.push(call);
    if (url.pathname.includes("/app/installations/")) {
      return new Response(
        JSON.stringify({
          token: GITHUB_INSTALLATION_TOKEN,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
        { status: 201 },
      );
    }
    const served = prResponder({ url: call.url, method: call.method });
    return new Response(JSON.stringify(served.body), { status: served.status });
  };
  return {
    fetchImpl,
    calls,
    prCalls: () => calls.filter((call) => call.url.includes("/pulls/")),
  };
}

function githubCompose(fetchImpl: FetchLike, githubPollInstallationId?: string) {
  return composeForgeCapability({
    platform: "github",
    endpoint: GITHUB_API_BASE,
    workspaceCacheRoot: "/tmp/unused-cache",
    githubAppId: GITHUB_APP_ID,
    githubAppPrivateKeyPem: GITHUB_TEST_KEY_PEM,
    ...(githubPollInstallationId !== undefined ? { githubPollInstallationId } : {}),
    fetchImpl,
  });
}

function githubJob(overrides: Record<string, unknown> = {}): ReviewJob {
  return {
    repoFullName: "acme/private-thing",
    prNumber: 7,
    installationId: GITHUB_INSTALLATION,
    ...overrides,
  } as unknown as ReviewJob;
}

const prBody = {
  id: 991,
  head: { sha: GITHUB_HEAD_SHA, repo: { full_name: "acme/private-thing" } },
  base: { sha: "ffff0000ffff0000ffff0000ffff0000ffff0000", repo: { full_name: "acme/private-thing" } },
};

test("the GitHub currentHeadSha reads with the installation credential, not unauthenticated (#1780)", async () => {
  const { fetchImpl, calls, prCalls } = makeGitHubFetch(() => ({ status: 200, body: prBody }));
  const composed = githubCompose(fetchImpl);

  const head = await composed.capability.currentHeadSha(githubJob());

  assert.equal(head, GITHUB_HEAD_SHA);
  const mint = calls.find((call) => call.url.includes("/app/installations/42/access_tokens"));
  assert.ok(mint !== undefined, "the head read mints an installation token for the job's installation");
  const reads = prCalls();
  assert.equal(reads.length, 1);
  assert.equal(reads[0]!.url, `${GITHUB_API_BASE}/repos/acme/private-thing/pulls/7`);
  assert.equal(reads[0]!.auth, `Bearer ${GITHUB_INSTALLATION_TOKEN}`, "the PR read carries the installation token");
});

test("the GitHub currentHeadSha with no installation refuses instead of reading unauthenticated (#1780)", async () => {
  const { fetchImpl, calls } = makeGitHubFetch(() => ({ status: 200, body: prBody }));
  const composed = githubCompose(fetchImpl);

  for (const installationId of ["", "0", "not-a-number", "12345678901234567890"]) {
    const head = await composed.capability.currentHeadSha(githubJob({ installationId }));
    assert.equal(head, null, `installation ${installationId}: no usable credential means no read`);
  }
  assert.equal(calls.length, 0, "not one request leaves the process");
});

test("the GitHub currentHeadSha maps a failed or malformed read to null (the publisher fails closed) (#1780)", async () => {
  for (const served of [
    { status: 404, body: { message: "Not Found" } },
    { status: 500, body: { message: "boom" } },
    { status: 200, body: { head: {} } },
    { status: 200, body: { head: { sha: "" } } },
    { status: 200, body: null },
  ]) {
    const { fetchImpl } = makeGitHubFetch(() => served);
    const composed = githubCompose(fetchImpl);
    assert.equal(await composed.capability.currentHeadSha(githubJob()), null, JSON.stringify(served));
  }
});

test("the head read and the identity read agree on one authenticated head (#1780, #1772)", async () => {
  const { fetchImpl, prCalls } = makeGitHubFetch(() => ({ status: 200, body: prBody }));
  const composed = githubCompose(fetchImpl);
  const job = githubJob();

  const head = await composed.capability.currentHeadSha(job);
  const identity = await composed.capability.readPrIdentity({
    repoFullName: job.repoFullName,
    prNumber: job.prNumber,
    installationId: job.installationId,
  });

  assert.equal(identity?.headSha, head);
  assert.equal(identity?.prId, 991);
  for (const call of prCalls()) {
    assert.equal(call.auth, `Bearer ${GITHUB_INSTALLATION_TOKEN}`, "both reads authenticate the same way");
  }
});

test("head and identity reads reuse one minted installation token instead of re-minting (#1780 review)", async () => {
  const { fetchImpl, calls } = makeGitHubFetch(() => ({ status: 200, body: prBody }));
  const composed = githubCompose(fetchImpl);
  const job = githubJob();

  await composed.capability.currentHeadSha(job);
  await composed.capability.currentHeadSha(job);
  await composed.capability.readPrIdentity({
    repoFullName: job.repoFullName,
    prNumber: job.prNumber,
    installationId: job.installationId,
  });

  const mints = calls.filter((call) => call.url.includes("/app/installations/"));
  assert.equal(
    mints.length,
    1,
    "the composition's authenticator cache serves every read of the same (installation, scope)",
  );
  // The reused mint must stay REPOSITORY-SCOPED: a shared cache that
  // silently moved to the unscoped key would keep showing "one mint" while
  // broadening the grant.
  assert.deepEqual(
    (JSON.parse(mints[0]!.body!) as { repositories?: unknown }).repositories,
    ["private-thing"],
    "the one cached mint carries the repository scope, never the full installation grant",
  );
});

test("GitHub follow-up reads authenticate private-repository state, head, identity, and permission", async () => {
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    if (call.url.endsWith("/collaborators/alice/permission")) {
      return { status: 200, body: { permission: "write" } };
    }
    if (call.url.includes("/pulls/")) {
      return { status: 200, body: { ...prBody, number: 7, state: "open", draft: false } };
    }
    return { status: 404, body: { message: "Not Found" } };
  });
  const composed = githubCompose(fetchImpl, GITHUB_INSTALLATION);
  const repo = "acme/private-thing";

  assert.deepEqual(await composed.followUp.readPrState(repo, 7), { state: "open", draft: "not-draft" });
  assert.equal(await composed.followUp.resolveHeadSha(repo, 7), GITHUB_HEAD_SHA);
  assert.deepEqual(await composed.followUp.resolvePrIdentity!(repo, 7), {
    prId: 991,
    baseSha: "ffff0000ffff0000ffff0000ffff0000ffff0000",
  });
  assert.deepEqual(await composed.followUp.readPermission(repo, "alice"), {
    permission: "write",
    roleName: "",
    subject: "absent",
  });

  const reads = calls.filter((call) => call.method === "GET");
  assert.equal(reads.length, 4);
  for (const call of reads) {
    assert.equal(call.auth, `Bearer ${GITHUB_INSTALLATION_TOKEN}`, `${call.url} is authenticated`);
    assert.ok(call.url.startsWith(`${GITHUB_API_BASE}/repos/acme/private-thing/`), "read stays repository-scoped");
  }
  const mints = calls.filter((call) => call.url.includes("/app/installations/"));
  assert.equal(mints.length, 1, "the fixed installation token is reused");
  assert.deepEqual((JSON.parse(mints[0]!.body!) as { repositories?: unknown }).repositories, ["private-thing"]);
});

test("GitHub follow-up reads fail closed without a valid fixed installation", async () => {
  for (const installationId of [undefined, "", "0", "not-a-number", "12345678901234567890"]) {
    const { fetchImpl, calls } = makeGitHubFetch(() => ({ status: 200, body: prBody }));
    const composed = githubCompose(fetchImpl, installationId);
    assert.deepEqual(await composed.followUp.readPrState("acme/private-thing", 7), {
      state: "unknown",
      draft: "unknown",
    });
    assert.equal(await composed.followUp.resolveHeadSha("acme/private-thing", 7), null);
    assert.equal(await composed.followUp.resolvePrIdentity!("acme/private-thing", 7), null);
    assert.equal(await composed.followUp.readPermission("acme/private-thing", "alice"), null);
    assert.equal(calls.length, 0, "no auth means no read or token mint");
  }
});

// ── #1780 review: the criterion the capability layer alone cannot prove ─────
//
// "The exact-head publication gate publishes a result for a private
// repository's head" is an END-TO-END claim: the daemon binds
// `createDurablePublisher`'s `currentHeadSha` and `forge` seams to THIS
// composition (src/controller/daemon.ts), so the test wires exactly those
// two seams from the composed GitHub capability and drives one publish.
// It pins that the gate passes on an authenticated head (the pre-fix 404
// read settled every attempt retry-later and never published), that the
// sticky-comment write carries the installation credential, and — the
// performance pin — that the whole flow mints ONE installation token.

test("the durable publisher publishes a private repository's head through the composed capability (#1780 review)", async (t) => {
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    if (call.url === `${GITHUB_API_BASE}/app`) return { status: 200, body: { slug: "acme-reviewer" } };
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    if (call.method === "GET") return { status: 200, body: [] };
    return { status: 201, body: { id: 555 } };
  });
  const composed = githubCompose(fetchImpl);

  // The worker's run directory: the execution envelope naming the review
  // artifact, exactly the layout the publication layer consumes.
  const runsRoot = mkdtempSync(join(tmpdir(), "prv-forge-pub-"));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));
  const jobId = "job-1";
  const runDir = executionRunDir(runsRoot, jobId, 1);
  mkdirSync(runDir, { recursive: true });
  const review = { verdict: "issues", summary: "one finding" };
  const reviewPath = join(runDir, "review.json");
  writeFileSync(reviewPath, JSON.stringify(review), "utf8");
  writeFileSync(
    executionResultPath(runsRoot, jobId, 1),
    JSON.stringify({
      status: "completed",
      runId: executionRunId(jobId, 1),
      jobId,
      resultHeadSha: GITHUB_HEAD_SHA,
      failureCategory: "",
      failureMessage: "",
      resultArtifactPath: reviewPath,
      diagnostics: "",
      artifactPaths: [],
      resourceMs: 12,
      observedAtMs: 4000,
    }),
    "utf8",
  );
  // #1941: the delivery mode rides the durable request envelope, and a run
  // with a readable result but a MISSING request file now fails closed. This
  // sticky-mode run therefore carries its request envelope (sticky mode).
  writeFileSync(
    executionRequestPath(runsRoot, jobId, 1),
    JSON.stringify({
      jobId,
      runId: executionRunId(jobId, 1),
      attempt: 1,
      kind: "review",
      platform: "github",
      forgeApiUrl: GITHUB_API_BASE,
      repoFullName: "acme/private-thing",
      prNumber: 7,
      headSha: GITHUB_HEAD_SHA,
      baseSha: prBody.base.sha,
      deadlineAtMs: 0,
      workspace: {
        rootPath: "/tmp/unused-workspace",
        headSha: GITHUB_HEAD_SHA,
        mergeBaseSha: prBody.base.sha,
        platform: "github",
        repoFullName: "acme/private-thing",
        createdAtMs: 0,
      },
      profiles: { executor: "default", model: "m", evidence: "default" },
      modelSelection: { baseUrl: "https://model.invalid/v1", modelId: "wire-model", apiFormat: "openai" },
      credentials: [],
      runDir,
      requestPath: executionRequestPath(runsRoot, jobId, 1),
      resultPath: executionResultPath(runsRoot, jobId, 1),
      reviewDeliveryMode: "sticky_comment",
    }),
    "utf8",
  );

  // The queue record in the state the scheduler hands the publisher.
  const job: ReviewJob = Object.freeze({
    jobId,
    kind: "review",
    trigger: "webhook",
    reason: "synchronize",
    platform: "github",
    installationId: GITHUB_INSTALLATION,
    repoFullName: "acme/private-thing",
    prNumber: 7,
    prId: 991,
    headSha: GITHUB_HEAD_SHA,
    baseSha: prBody.base.sha,
    configFingerprint: "ecfg-v1-0123456789abcdef",
    nonce: "",
    adoptionEpoch: "",
    eventReference: "",
    forgeIntegration: "",
    fork: false,
    deadlineAtMs: 0,
    runId: "",
  });
  const started = {
    ...withState(
      withState(newJobRecord(job, 1000, 0), "starting", 1000),
      "running",
      1000,
    ),
    attempt: 1,
  };
  const record: JobRecord = { ...withState(started, "publishing", 2000), resultHeadSha: GITHUB_HEAD_SHA };

  // The daemon's own binding of the two seams (src/controller/daemon.ts).
  const store = new InMemoryControlPlaneStore();
  const publisher = createDurablePublisher({
    store,
    forge: composed.capability,
    currentHeadSha: (headJob) => composed.capability.currentHeadSha(headJob),
    runsRoot,
    now: () => 5000,
  });

  assert.equal((await publisher.publish(record)).kind, "published", "the gate published — no retry-later");

  const publication = await store.getPublication(jobId);
  assert.notEqual(publication, null);
  assert.equal(publication!.publicationState, "published");
  assert.equal(publication!.publicationId, "github-comment:555");
  assert.equal(publication!.resultPayload, JSON.stringify(review));

  const writes = calls.filter(
    (call) => call.method === "POST" && call.url.endsWith("/repos/acme/private-thing/issues/7/comments"),
  );
  assert.equal(writes.length, 1, "one sticky-comment write reached the forge");
  assert.equal(writes[0]!.auth, `Bearer ${GITHUB_INSTALLATION_TOKEN}`, "the write authenticates");
  const commentBody = (JSON.parse(writes[0]!.body!) as { body: string }).body;
  assert.ok(commentBody.includes(CONTROLLER_STICKY_MARKER), "the body carries the managed marker");
  assert.ok(commentBody.includes(JSON.stringify(review)), "the body carries the durable payload");
  for (const call of calls.filter((c) => c.url.includes("/repos/"))) {
    assert.equal(call.auth, `Bearer ${GITHUB_INSTALLATION_TOKEN}`, `${call.method} ${call.url} authenticated`);
  }
  const mints = calls.filter((call) => call.url.includes("/app/installations/"));
  assert.equal(
    mints.length,
    1,
    "the gate's head read and the publish write share one live installation token",
  );
  assert.deepEqual(
    (JSON.parse(mints[0]!.body!) as { repositories?: unknown }).repositories,
    ["private-thing"],
    "the shared token is repository-scoped, never the full installation grant",
  );
});

// ── GitLab composition (#1677) ────────────────────────────────────────────
//
// GitLab is a wire family of its own: the REST base is `/api/v4`, the
// credential rides the `PRIVATE-TOKEN` header, a repository identity is a
// NESTED project path, and a durable result is a merge-request note. The
// pins below drive the composition over a FAKE fetch (no network call) and
// assert the wire shape, the credential's channel, and the nested identity.

const GITLAB_WEB_BASE = "https://gitlab.example.com";
const GITLAB_TOKEN = "glpat-test-token-value";
const GITLAB_PROJECT = "group/subgroup/project";
const GITLAB_ENCODED_PROJECT = "group%2Fsubgroup%2Fproject";
const GITLAB_HEAD_SHA = "1234567890abcdef1234567890abcdef12345678";
const GITLAB_BASE_SHA = "abcdef1234567890abcdef1234567890abcdef12";

/** A GitLab merge request, in the REST v4 shape the seam reads. */
const gitLabMergeRequest = {
  id: 991,
  iid: 7,
  project_id: 42,
  source_project_id: 42,
  target_project_id: 42,
  title: "a merge request",
  description: "the description",
  state: "opened",
  draft: false,
  source_branch: "feature",
  target_branch: "main",
  diff_refs: {
    head_sha: GITLAB_HEAD_SHA,
    base_sha: GITLAB_BASE_SHA,
    start_sha: GITLAB_BASE_SHA,
  },
  author: { id: 5, username: "contributor" },
  web_url: "https://gitlab.example.com/group/subgroup/project/-/merge_requests/7",
};

interface GitLabCall {
  readonly url: string;
  readonly method: string;
  readonly privateToken: string | null;
  readonly authorization: string | null;
  readonly body: string | null;
}

function makeGitLabFetch(
  routes: (url: string, method: string) => { status: number; body: unknown },
): { fetchImpl: FetchLike; calls: GitLabCall[] } {
  const calls: GitLabCall[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    calls.push({
      url: url.toString(),
      method,
      privateToken: headers.get("private-token"),
      authorization: headers.get("authorization"),
      body: typeof init?.body === "string" ? init.body : null,
    });
    const served = routes(url.toString(), method);
    return new Response(JSON.stringify(served.body), { status: served.status });
  };
  return { fetchImpl, calls };
}

function gitlabCompose(
  fetchImpl: FetchLike,
  overrides: Partial<ForgeCompositionInput> = {},
) {
  return composeForgeCapability({
    platform: "gitlab",
    endpoint: GITLAB_WEB_BASE,
    workspaceCacheRoot: "/tmp/unused-cache",
    gitlabToken: GITLAB_TOKEN,
    fetchImpl,
    ...overrides,
  });
}

function gitlabJob(overrides: Record<string, unknown> = {}): ReviewJob {
  return {
    repoFullName: GITLAB_PROJECT,
    prNumber: 7,
    installationId: "",
    ...overrides,
  } as unknown as ReviewJob;
}

test("a gitlab composition serves the GitLab adapters under the gitlab identity (#1677)", () => {
  const composed = gitlabCompose(makeGitLabFetch(() => ({ status: 200, body: {} })).fetchImpl);
  assert.equal(composed.platform, "gitlab", "GitLab is a wire family of its own");
  assert.equal(composed.identity, "gitlab");
  assert.match(composed.describe(), /^gitlab via /);
  for (const name of ["mirrorFor", "currentHeadSha", "readPrIdentity", "publish"] as const) {
    assert.equal(typeof composed.capability[name], "function", `capability.${name}`);
  }
  for (const name of [
    "readPermission",
    "readComment",
    "fetchThreadComments",
    "readPrState",
    "postComment",
    "resolveHeadSha",
    "resolvePrIdentity",
  ] as const) {
    assert.equal(typeof composed.followUp[name], "function", `followUp.${name}`);
  }
  assert.equal(composed.pollInstallationId, "", "GitLab has no App installation poll");
});

test("a gitlab composition without a token fails closed naming GITLAB_TOKEN (#1677)", () => {
  assert.throws(
    () =>
      composeForgeCapability({
        platform: "gitlab",
        endpoint: GITLAB_WEB_BASE,
        workspaceCacheRoot: "/tmp/unused-cache",
      }),
    /serves gitlab but no GitLab token is configured \(GITLAB_TOKEN\)/,
  );
});

test("a GitLab endpoint that already carries the API path is refused at startup (#1677)", () => {
  assert.throws(
    () =>
      composeForgeCapability({
        platform: "gitlab",
        endpoint: `${GITLAB_WEB_BASE}/api/v4`,
        workspaceCacheRoot: "/tmp/unused-cache",
        gitlabToken: GITLAB_TOKEN,
      }),
    /already carries the GitLab API path/,
  );
});

test("the GitLab capability reads the merge-request head over the PRIVATE-TOKEN channel (#1677)", async () => {
  const { fetchImpl, calls } = makeGitLabFetch(() => ({ status: 200, body: gitLabMergeRequest }));
  const composed = gitlabCompose(fetchImpl);

  const head = await composed.capability.currentHeadSha(gitlabJob());

  assert.equal(head, GITLAB_HEAD_SHA);
  const read = calls[0]!;
  assert.equal(
    read.url,
    `${GITLAB_WEB_BASE}/api/v4/projects/${GITLAB_ENCODED_PROJECT}/merge_requests/7`,
    "the nested project path is percent-encoded into the /projects/:id slot",
  );
  assert.equal(read.privateToken, GITLAB_TOKEN, "the credential rides the PRIVATE-TOKEN header");
  assert.equal(read.authorization, null, "the token is never an Authorization header");
  for (const call of calls) {
    assert.ok(!call.url.includes(GITLAB_TOKEN), "the token never travels in a URL");
  }
});

test("the GitLab capability reads the merge-request identity from the MR payload (#1677)", async () => {
  const { fetchImpl } = makeGitLabFetch(() => ({ status: 200, body: gitLabMergeRequest }));
  const composed = gitlabCompose(fetchImpl);

  const identity = await composed.capability.readPrIdentity({
    repoFullName: GITLAB_PROJECT,
    prNumber: 7,
    installationId: "",
  });

  assert.equal(identity?.headSha, GITLAB_HEAD_SHA);
  assert.equal(identity?.prId, 991);
  assert.equal(identity?.baseSha, GITLAB_BASE_SHA);
  assert.equal(identity?.fork, false, "a same-project merge request is not a fork");
});

test("the GitLab durable result is published as one sticky merge-request note (#1677)", async () => {
  const { fetchImpl, calls } = makeGitLabFetch((url, method) => {
    if (url.includes("/notes?")) return { status: 200, body: [] };
    if (method === "POST") return { status: 201, body: { id: 4242 } };
    return { status: 200, body: {} };
  });
  const composed = gitlabCompose(fetchImpl);

  const published = await composed.capability.publish({
    job: gitlabJob(),
    resultPayload: JSON.stringify({ verdict: "issues" }),
    resultHeadSha: GITLAB_HEAD_SHA,
    retry: false,
  });

  assert.equal(published.publicationId, "gitlab-comment:4242");
  const write = calls.find((call) => call.method === "POST")!;
  assert.equal(
    write.url,
    `${GITLAB_WEB_BASE}/api/v4/projects/${GITLAB_ENCODED_PROJECT}/merge_requests/7/notes`,
  );
  assert.equal(write.privateToken, GITLAB_TOKEN);
  const body = JSON.parse(write.body!) as { body: string };
  assert.ok(body.body.includes(CONTROLLER_STICKY_MARKER), "the note carries the managed marker");
  assert.ok(body.body.includes("issues"), "the note carries the durable payload");
});

test("#1941: an ambiguous GitLab native write settles terminally — the seam cannot reconcile it (#1677)", async () => {
  // GitLab's review listing does not project review bodies, so the
  // ambiguous-write probe can NEVER adopt or disprove an already-sent native
  // write there. A retry pass over a pending verdict record therefore throws
  // the typed terminal error (the durable publisher settles it instead of
  // retrying forever) and — critically — submits NOTHING again: a blind
  // resubmit on an unreconcilable seam is how one ambiguous write becomes two
  // native reviews.
  const { fetchImpl, calls } = makeGitLabFetch(() => ({ status: 200, body: gitLabMergeRequest }));
  const composed = gitlabCompose(fetchImpl);
  await assert.rejects(
    composed.capability.publish({
      job: gitlabJob(),
      resultPayload: verdictEnvelopeWire(),
      resultHeadSha: GITLAB_HEAD_SHA,
      retry: true,
    }),
    (err: unknown) => err instanceof UnreconcilableVerdictPublication,
  );
  assert.equal(
    calls.filter((call) => call.method === "POST").length,
    0,
    "the ambiguous write was never resubmitted on an unreconcilable platform",
  );
});

test("the GitLab follow-up reads the note thread and the merge-request state (#1677)", async () => {
  const { fetchImpl } = makeGitLabFetch((url) => {
    if (url.includes("/notes?")) {
      return { status: 200, body: [{ id: 5, body: "a question", author: { username: "contributor" } }] };
    }
    return { status: 200, body: gitLabMergeRequest };
  });
  const composed = gitlabCompose(fetchImpl);

  const thread = await composed.followUp.fetchThreadComments(GITLAB_PROJECT, 7);
  assert.equal(thread.length, 1);

  const state = await composed.followUp.readPrState(GITLAB_PROJECT, 7);
  assert.equal(state.state, "open", "GitLab's 'opened' state reads as the shared 'open'");
  assert.equal(state.draft, "not-draft");
});

test("the GitLab follow-up reads a collaborator's project permission honestly (#1677)", async () => {
  const { fetchImpl, calls } = makeGitLabFetch((url) => {
    if (url.includes("/users?")) return { status: 200, body: [{ id: 77, username: "maintainer" }] };
    if (url.includes("/members/all/")) {
      return { status: 200, body: { id: 77, username: "maintainer", access_level: 40 } };
    }
    return { status: 404, body: {} };
  });
  const composed = gitlabCompose(fetchImpl);

  const reading = await composed.followUp.readPermission(GITLAB_PROJECT, "maintainer");

  assert.equal(reading?.permission, "write", "a GitLab maintainer (40) maps to the shared 'write'");
  assert.equal(reading?.subject, "named");
  assert.equal(reading?.subjectLogin, "maintainer");
  const membership = calls.find((call) => call.url.includes("/members/all/"))!;
  assert.equal(
    membership.url,
    `${GITLAB_WEB_BASE}/api/v4/projects/${GITLAB_ENCODED_PROJECT}/members/all/77`,
    "the membership read is keyed by the resolved user id",
  );
});

test("the GitLab follow-up proves a non-member instead of guessing (#1677)", async () => {
  const { fetchImpl } = makeGitLabFetch((url) => {
    if (url.includes("/users?")) return { status: 200, body: [{ id: 77, username: "stranger" }] };
    return { status: 404, body: {} };
  });
  const composed = gitlabCompose(fetchImpl);

  // A 404 is NOT the forge's "not a member" answer — GitLab hides a member
  // the caller may not see behind the same status — so the membership stays
  // unproven and the lane fails closed instead of reading "no permission".
  await assert.rejects(
    () => composed.followUp.readPermission(GITLAB_PROJECT, "stranger"),
    /the GitLab permission read failed with status 404/,
  );

  const unknown = await composed.followUp.readPermission(GITLAB_PROJECT, "nobody");
  assert.equal(unknown, null, "an account that does not exist proves nothing");
});

test("the GitLab clone credential carries the token in an HTTP Basic header only (#1677)", () => {
  const credential = buildGitLabCloneCredential(GITLAB_WEB_BASE, GITLAB_PROJECT, GITLAB_TOKEN);
  assert.equal(credential?.cloneUrl, `${GITLAB_WEB_BASE}/${GITLAB_PROJECT}.git`);
  assert.equal(credential?.headerName, "Authorization");
  assert.equal(
    credential?.headerValue,
    `Basic ${Buffer.from(`oauth2:${GITLAB_TOKEN}`).toString("base64")}`,
    "the git credential is the token as the password of the fixed oauth2 user",
  );
  assert.ok(
    !(credential?.cloneUrl ?? "").includes(GITLAB_TOKEN),
    "the token never travels in the clone URL",
  );
  assert.equal(
    buildGitLabCloneCredential(GITLAB_WEB_BASE, "single-segment", GITLAB_TOKEN),
    null,
    "a one-segment project path is not a GitLab identity",
  );
});

test("the GitLab mirror is keyed by the declared platform and the nested project path (#1677)", async () => {
  const { fetchImpl } = makeGitLabFetch(() => ({ status: 200, body: {} }));
  const composed = gitlabCompose(fetchImpl);

  const mirror = await composed.capability.mirrorFor(gitlabJob());

  assert.equal(mirror.platform, "gitlab");
  assert.equal(mirror.repoFullName, GITLAB_PROJECT);
  assert.match(mirror.path, /[0-9a-f]{64}\.git$/);
  assert.notEqual(
    mirror.path,
    mirrorDirName("github", "group/project"),
    "the GitLab mirror never shares a two-segment project's directory",
  );
});

test("the GitLab reconcile lister reads the project's open merge requests (#1677)", async () => {
  const { fetchImpl, calls } = makeGitLabFetch(() => ({ status: 200, body: [gitLabMergeRequest] }));
  const composed = gitlabCompose(fetchImpl);

  const listed = await composed.listOpenPullRequests(GITLAB_PROJECT);

  assert.equal(listed.ok, true);
  assert.equal(listed.ok ? listed.data.length : 0, 1);
  const entry = listed.ok ? (listed.data[0] as Record<string, unknown>) : {};
  assert.equal(entry.number, 7, "the merge-request iid is the pull-request number");
  const read = calls[0]!;
  assert.ok(
    read.url.startsWith(`${GITLAB_WEB_BASE}/api/v4/projects/${GITLAB_ENCODED_PROJECT}/merge_requests?`),
    `the listing is project-scoped and open-only (${read.url})`,
  );
  assert.ok(read.url.includes("state=opened"), "only OPEN merge requests are listed");
});

test("the GitLab reconcile lister refuses an unusable project path instead of listing nothing (#1677)", async () => {
  const { fetchImpl, calls } = makeGitLabFetch(() => ({ status: 200, body: [] }));
  const composed = gitlabCompose(fetchImpl);

  const listed = await composed.listOpenPullRequests("not-a-path");

  assert.equal(listed.ok, false, "an empty listing would read as 'no open merge requests'");
  assert.equal(calls.length, 0, "no request leaves the process");
});

test("the GitLab follow-up reads one note's body (#1677)", async () => {
  const { fetchImpl, calls } = makeGitLabFetch((url) => {
    if (url.includes("/merge_requests?")) return { status: 200, body: [{ iid: 7, id: 991 }] };
    if (url.includes("/notes?")) return { status: 200, body: [{ id: 55, body: "the question" }] };
    return { status: 200, body: {} };
  });
  const composed = gitlabCompose(fetchImpl);

  const body = await composed.followUp.readComment(GITLAB_PROJECT, "55");

  assert.equal(body, "the question");
  assert.ok(
    calls.some((call) => call.url.includes("/merge_requests/7/notes")),
    "the note is read through its merge request",
  );
});

// ── #1926: verdict delivery through the shared publisher ─────────────────

const APPROVE_DISPOSITION_BODY = {
  kind: "approve",
  reason: "approval_certified",
  nativeEvent: "APPROVE",
  blockerProven: false,
  approvalCertified: true,
  materialUnknowns: [],
  advisoryDiagnostics: [],
  recommendation: "rec",
  statement: "stmt",
};

function verdictEnvelopeWire(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: PUBLICATION_ENVELOPE_SCHEMA,
    review_id: "abcd1234",
    review: { verdict: "approve", review_markdown: "Ship it.\n", findings: [] },
    final_disposition: APPROVE_DISPOSITION_BODY,
    analysis_engine: "test-model",
    fields: { required_checks: "none", incomplete_reason: "none" },
    ...overrides,
  });
}

function verdictRunDir(runsRoot: string, jobId: string, attempt: number, request: Record<string, unknown>): void {
  const runDir = executionRunDir(runsRoot, jobId, attempt);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "review.json"), JSON.stringify({
    verdict: "approve",
    review_markdown: "Ship it.\n",
    findings: [],
  }), "utf8");
  writeFileSync(join(runDir, "analysis_engine.txt"), "test-model\n", "utf8");
  writeFileSync(join(runDir, "final-disposition.json"), JSON.stringify(APPROVE_DISPOSITION_BODY), "utf8");
  writeFileSync(join(runDir, "review-coverage.json"), JSON.stringify({
    version: 1,
    tool_loop_ran: false,
    required_checks: "none",
    incomplete_reason: "none",
  }), "utf8");
  writeFileSync(executionResultPath(runsRoot, jobId, attempt), JSON.stringify({
    status: "completed",
    runId: executionRunId(jobId, attempt),
    jobId,
    resultHeadSha: GITHUB_HEAD_SHA,
    failureCategory: "",
    failureMessage: "",
    resultArtifactPath: join(runDir, "review.json"),
    diagnostics: "",
    artifactPaths: [],
    resourceMs: 12,
    observedAtMs: 4000,
  }), "utf8");
  writeFileSync(executionRequestPath(runsRoot, jobId, attempt), JSON.stringify(request), "utf8");
}

function verdictExecutionRequest(runsRoot: string, jobId: string, attempt: number): Record<string, unknown> {
  const runDir = executionRunDir(runsRoot, jobId, attempt);
  return {
    jobId,
    runId: executionRunId(jobId, attempt),
    attempt,
    kind: "review",
    platform: "github",
    forgeApiUrl: GITHUB_API_BASE,
    repoFullName: "acme/private-thing",
    prNumber: 7,
    headSha: GITHUB_HEAD_SHA,
    baseSha: prBody.base.sha,
    deadlineAtMs: 0,
    workspace: {
      rootPath: "/tmp/unused-workspace",
      headSha: GITHUB_HEAD_SHA,
      mergeBaseSha: prBody.base.sha,
      platform: "github",
      repoFullName: "acme/private-thing",
      createdAtMs: 0,
    },
    profiles: { executor: "default", model: "m", evidence: "default" },
    modelSelection: { baseUrl: "https://model.invalid/v1", modelId: "wire-model", apiFormat: "openai" },
    credentials: [],
    runDir,
    requestPath: executionRequestPath(runsRoot, jobId, attempt),
    resultPath: executionResultPath(runsRoot, jobId, attempt),
    reviewDeliveryMode: "review_verdict",
  };
}

function publishingJobRecord(jobId: string): JobRecord {
  const job: ReviewJob = Object.freeze({
    jobId,
    kind: "review",
    trigger: "webhook",
    reason: "synchronize",
    platform: "github",
    installationId: GITHUB_INSTALLATION,
    repoFullName: "acme/private-thing",
    prNumber: 7,
    prId: 991,
    headSha: GITHUB_HEAD_SHA,
    baseSha: prBody.base.sha,
    configFingerprint: "ecfg-v1-0123456789abcdef",
    nonce: "",
    adoptionEpoch: "",
    eventReference: "",
    forgeIntegration: "",
    fork: false,
    deadlineAtMs: 0,
    runId: "",
  });
  const started = {
    ...withState(
      withState(newJobRecord(job, 1000, 0), "starting", 1000),
      "running",
      1000,
    ),
    attempt: 1,
  };
  return { ...withState(started, "publishing", 2000), resultHeadSha: GITHUB_HEAD_SHA };
}

test("#1926: a review_verdict request publishes a native review end to end", async (t) => {
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    if (call.url === `${GITHUB_API_BASE}/app`) return { status: 200, body: { slug: "acme-reviewer" } };
    if (call.url.includes("/reviews") && call.method === "GET") return { status: 200, body: [] };
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    if (call.method === "GET") return { status: 200, body: [] };
    return { status: 201, body: { id: 555 } };
  });
  const composed = githubCompose(fetchImpl);

  const runsRoot = mkdtempSync(join(tmpdir(), "prv-verdict-"));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));
  const jobId = "job-1";
  verdictRunDir(runsRoot, jobId, 1, verdictExecutionRequest(runsRoot, jobId, 1));

  const store = new InMemoryControlPlaneStore();
  const publisher = createDurablePublisher({
    store,
    forge: composed.capability,
    currentHeadSha: (headJob) => composed.capability.currentHeadSha(headJob),
    runsRoot,
    now: () => 5000,
  });

  assert.equal((await publisher.publish(publishingJobRecord(jobId))).kind, "published");

  const publication = await store.getPublication(jobId);
  assert.notEqual(publication, null);
  assert.equal(publication!.publicationState, "published");
  assert.ok(
    publication!.resultPayload.startsWith(`{"schema":"${PUBLICATION_ENVELOPE_SCHEMA}"`),
    "the durable payload is the self-describing envelope, not the bare artifact",
  );
  assert.equal(publication!.publicationId, "github-review:555");

  const nativeWrites = calls.filter(
    (call) => call.method === "POST" && call.url.endsWith("/repos/acme/private-thing/pulls/7/reviews"),
  );
  assert.equal(nativeWrites.length, 1, "one native review write reached the forge");
  const body = JSON.parse(nativeWrites[0]!.body!) as Record<string, unknown>;
  assert.equal(body.event, "APPROVE", "the certified disposition becomes the native event");
  assert.equal(body.commit_id, GITHUB_HEAD_SHA, "the review binds the exact reviewed head");
  assert.equal(
    calls.filter((call) => call.method === "POST" && call.url.includes("/issues/7/comments")).length,
    0,
    "no sticky comment was written in verdict mode",
  );
});

test("#1926: the verdict route delivers inline anchors from the persisted projection", async (t) => {
  // #1926 acceptance: inline anchors are preserved on the verdict route. The
  // envelope persists the findings-relevant anchor projection of the reviewed
  // diff; the shared publisher rebuilds the inline comments from it, so the
  // native review carries the line-anchored comment exactly as the Action
  // path would.
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    if (call.url === `${GITHUB_API_BASE}/app`) return { status: 200, body: { slug: "acme-reviewer" } };
    if (call.url.includes("/reviews") && call.method === "GET") return { status: 200, body: [] };
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    if (call.method === "GET") return { status: 200, body: [] };
    return { status: 201, body: { id: 560 } };
  });
  const composed = githubCompose(fetchImpl);

  const runsRoot = mkdtempSync(join(tmpdir(), "prv-inline-"));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));
  const jobId = "job-1";
  const runDir = executionRunDir(runsRoot, jobId, 1);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "review.json"), JSON.stringify({
    verdict: "approve",
    review_markdown: "One anchored finding.\n",
    findings: [{ severity: "minor", category: "bug", message: "Anchor me", file: "a.ts", line: 3 }],
  }), "utf8");
  writeFileSync(join(runDir, "pr.diff"), [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,3 +1,4 @@",
    " context line 1",
    "+added line 2",
    "+added line 3",
    "+added line 4",
    " context line 5",
    "",
  ].join("\n"), "utf8");
  writeFileSync(join(runDir, "analysis_engine.txt"), "test-model\n", "utf8");
  writeFileSync(join(runDir, "final-disposition.json"), JSON.stringify(APPROVE_DISPOSITION_BODY), "utf8");
  writeFileSync(join(runDir, "review-coverage.json"), JSON.stringify({
    version: 1,
    tool_loop_ran: false,
    required_checks: "none",
    incomplete_reason: "none",
  }), "utf8");
  writeFileSync(executionResultPath(runsRoot, jobId, 1), JSON.stringify({
    status: "completed",
    runId: executionRunId(jobId, 1),
    jobId,
    resultHeadSha: GITHUB_HEAD_SHA,
    failureCategory: "",
    failureMessage: "",
    resultArtifactPath: join(runDir, "review.json"),
    diagnostics: "",
    artifactPaths: [],
    resourceMs: 12,
    observedAtMs: 4000,
  }), "utf8");
  writeFileSync(executionRequestPath(runsRoot, jobId, 1), JSON.stringify(verdictExecutionRequest(runsRoot, jobId, 1)), "utf8");

  const store = new InMemoryControlPlaneStore();
  const publisher = createDurablePublisher({
    store,
    forge: composed.capability,
    currentHeadSha: (headJob) => composed.capability.currentHeadSha(headJob),
    runsRoot,
    now: () => 5000,
  });
  assert.equal((await publisher.publish(publishingJobRecord(jobId))).kind, "published");

  const nativeWrites = calls.filter(
    (call) => call.method === "POST" && call.url.endsWith("/repos/acme/private-thing/pulls/7/reviews"),
  );
  assert.equal(nativeWrites.length, 1, "one native review write reached the forge");
  const body = JSON.parse(nativeWrites[0]!.body!) as { comments?: Array<Record<string, unknown>> };
  assert.ok(Array.isArray(body.comments) && body.comments.length > 0, "the native review carries inline comments");
  const anchored = body.comments!.find((comment) => comment.path === "a.ts");
  assert.ok(anchored !== undefined, "the finding anchored on its reviewed file");
  assert.equal(anchored!.line, 3, "the inline comment is anchored at the finding's line");
});

test("#1941: the durable record publishes the commit-bound retry without an unbound disclosure", async (t) => {
  let reviewPosts = 0;
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    const identity = publisherIdentity(call);
    if (identity !== null) return identity;
    if (call.url.includes("/reviews") && call.method === "GET") return { status: 200, body: [] };
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    if (call.url.includes("/reviews") && call.method === "POST") {
      reviewPosts += 1;
      return reviewPosts === 1
        ? { status: 422, body: { message: "Unprocessable Entity" } }
        : { status: 201, body: { id: 778 } };
    }
    return { status: 201, body: { id: 901 } };
  });
  const composed = githubCompose(fetchImpl);
  const runsRoot = mkdtempSync(join(tmpdir(), "prv-unbound-"));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));
  const jobId = "job-1";
  verdictRunDir(runsRoot, jobId, 1, verdictExecutionRequest(runsRoot, jobId, 1));
  const store = new InMemoryControlPlaneStore();
  const publisher = createDurablePublisher({
    store,
    forge: composed.capability,
    currentHeadSha: (headJob) => composed.capability.currentHeadSha(headJob),
    runsRoot,
    now: () => 5000,
  });

  assert.equal((await publisher.publish(publishingJobRecord(jobId))).kind, "published");
  const publication = await store.getPublication(jobId);
  assert.equal(publication!.publicationId, "github-review:778");
  assert.equal(publication!.lastError, "", "a bound retry leaves no publication error");
  const writes = REVIEW_WRITES(calls);
  assert.equal(writes.length, 2, "one rejected bound attempt, one landed bound retry");
  const retry = JSON.parse(writes[1]!.body!) as Record<string, unknown>;
  assert.equal(retry.commit_id, GITHUB_HEAD_SHA, "the retry dropped the inline comments, never the head binding");
});

test("#1926: a request without the mode field keeps the sticky path", async (t) => {
  const { fetchImpl } = makeGitHubFetch((call) => {
    if (call.url === `${GITHUB_API_BASE}/app`) return { status: 200, body: { slug: "acme-reviewer" } };
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    if (call.method === "GET") return { status: 200, body: [] };
    return { status: 201, body: { id: 556 } };
  });
  const composed = githubCompose(fetchImpl);
  const runsRoot = mkdtempSync(join(tmpdir(), "prv-sticky-mode-"));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));
  const jobId = "job-1";
  const request = verdictExecutionRequest(runsRoot, jobId, 1);
  delete request.reviewDeliveryMode;
  verdictRunDir(runsRoot, jobId, 1, request);

  const store = new InMemoryControlPlaneStore();
  const publisher = createDurablePublisher({
    store,
    forge: composed.capability,
    currentHeadSha: (headJob) => composed.capability.currentHeadSha(headJob),
    runsRoot,
    now: () => 5000,
  });
  assert.equal((await publisher.publish(publishingJobRecord(jobId))).kind, "published");

  const publication = await store.getPublication(jobId);
  assert.equal(publication!.publicationId, "github-comment:556");
  assert.ok(!publication!.resultPayload.startsWith(`{"schema":"${PUBLICATION_ENVELOPE_SCHEMA}"`));
});

/** The publisher's authenticated login, as the App identity reads report it. */
const GITHUB_PUBLISHER_LOGIN = "acme-reviewer[bot]";

/** Rule serving the probe's authenticated-identity read (GraphQL viewer). */
function publisherIdentity(call: { readonly url: string }): { status: number; body: unknown } | null {
  return call.url === `${GITHUB_API_BASE}/graphql`
    ? { status: 200, body: { data: { viewer: { login: GITHUB_PUBLISHER_LOGIN } } } }
    : null;
}

/** What a landed verdict publication's body actually looks like: the managed
 * marker preamble and the fenced `review-handoff/v1` container. */
function landedHandoffBody(reviewId = "abcd1234", headSha = GITHUB_HEAD_SHA): string {
  return `${CONTROLLER_STICKY_MARKER}\n\n${renderReviewHandoffBlock(JSON.stringify({
    schema: REVIEW_HANDOFF_SCHEMA,
    review_id: reviewId,
    head_sha: headSha,
    verdict: "approve",
    review_result: "clean",
    required_checks: "none",
    items: [],
    items_total: 0,
    items_truncated: false,
    unresolved_requirement_ids: [],
    unresolved_required_checks: [],
  }))}`;
}

const REVIEW_WRITES = (calls: readonly GitHubCall[]) =>
  calls.filter((call) => call.method === "POST" && call.url.includes("/reviews"));

test("a stored scalar approval requires a fresh review before native publication", async () => {
  const { fetchImpl, calls } = makeGitHubFetch(() => ({ status: 200, body: prBody }));
  const composed = githubCompose(fetchImpl);
  for (const retry of [false, true]) {
    await assert.rejects(composed.capability.publish({
      job: githubJob(),
      resultPayload: verdictEnvelopeWire({ final_disposition: undefined }),
      resultHeadSha: GITHUB_HEAD_SHA,
      retry,
    }), /a fresh review must record an authoritative disposition/);
  }
  assert.equal(REVIEW_WRITES(calls).length, 0);
  assert.equal(calls.filter((call) => call.url.includes("/reviews")).length, 0);
});

test("#1926: an ambiguous retry adopts the already-landed review instead of duplicating", async () => {
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    const identity = publisherIdentity(call);
    if (identity !== null) return identity;
    if (call.url.includes("/reviews") && call.method === "GET") {
      return {
        status: 200,
        // #1941: the landed review carries the forge-reported commit binding,
        // so the retry adopts it as a HEAD-BOUND verdict (no disclosure).
        body: [{ id: 321, body: landedHandoffBody(), commit_id: GITHUB_HEAD_SHA, state: "APPROVED", user: { login: GITHUB_PUBLISHER_LOGIN } }],
      };
    }
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    return { status: 201, body: { id: 555 } };
  });
  const composed = githubCompose(fetchImpl);
  const published = await composed.capability.publish({
    job: githubJob(),
    resultPayload: verdictEnvelopeWire(),
    resultHeadSha: GITHUB_HEAD_SHA,
    retry: true,
  });
  assert.equal(published.publicationId, "github-review:321");
  assert.equal(published.nativeUnbound, undefined, "a commit-bound landing is not disclosed as unbound");
  assert.equal(
    REVIEW_WRITES(calls).length,
    0,
    "the probe found the landed write; nothing was submitted again",
  );
  assert.ok(
    calls.some((call) => call.url === `${GITHUB_API_BASE}/graphql`),
    "the adoption was earned through the authenticated publisher-identity read",
  );
});

test("#1941: a retry that finds an UNBOUND verdict landing settles terminally — never a receipt", async () => {
  // A verdict row landed WITHOUT a commit binding. The write exists and
  // cannot be re-attempted or re-bound after the fact, so the pass throws the
  // typed terminal error (the durable publisher settles the record refused
  // with disclosure) — it never records an unbound verdict as published and
  // never resubmits over a write that is already there.
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    const identity = publisherIdentity(call);
    if (identity !== null) return identity;
    if (call.url.includes("/reviews") && call.method === "GET") {
      return {
        status: 200,
        body: [{ id: 324, body: landedHandoffBody(), user: { login: GITHUB_PUBLISHER_LOGIN } }],
      };
    }
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    return { status: 201, body: { id: 559 } };
  });
  const composed = githubCompose(fetchImpl);
  await assert.rejects(
    composed.capability.publish({
      job: githubJob(),
      resultPayload: verdictEnvelopeWire(),
      resultHeadSha: GITHUB_HEAD_SHA,
      retry: true,
    }),
    UnreconcilableVerdictPublication,
  );
  assert.equal(REVIEW_WRITES(calls).length, 0, "the landed write was never duplicated");
});

test("#1941: an UNBOUND advisory COMMENT landing is adopted with the disclosure", async () => {
  // The advisory COMMENT event carries no merge authority, so a landing the
  // listing cannot attest as commit-bound is still adopted — disclosed on the
  // receipt, never silently head-bound, and never resubmitted.
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    const identity = publisherIdentity(call);
    if (identity !== null) return identity;
    if (call.url.includes("/reviews") && call.method === "GET") {
      return {
        status: 200,
        body: [{ id: 326, body: landedHandoffBody(), user: { login: GITHUB_PUBLISHER_LOGIN } }],
      };
    }
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    return { status: 201, body: { id: 561 } };
  });
  const composed = githubCompose(fetchImpl);
  const published = await composed.capability.publish({
    job: githubJob(),
    resultPayload: verdictEnvelopeWire({
      review: { verdict: "approve", review_markdown: "Looks fine.\n", findings: [] },
      final_disposition: {
        kind: "incomplete",
        reason: "material_unknown",
        nativeEvent: "COMMENT",
        blockerProven: false,
        approvalCertified: false,
        materialUnknowns: [{
          code: "unverified_blocking_claim",
          ruledBy: "deterministic",
          materiality: "material",
          subject: "model-verdict",
        }],
        advisoryDiagnostics: [],
        recommendation: "rec",
        statement: "stmt",
      },
    }),
    resultHeadSha: GITHUB_HEAD_SHA,
    retry: true,
  });
  assert.equal(published.publicationId, "github-review:326");
  assert.equal(published.nativeUnbound, true, "the advisory unbound landing rides the receipt disclosure");
  assert.equal(REVIEW_WRITES(calls).length, 0, "the adopted landing was not duplicated");
});

test("#1941: a loose handoff substring is not a landed write — a wrong owner is not adopted either", async () => {
  // One look-alike body WITHOUT the fenced container, one fenced container
  // authored by someone else: neither is this publication, and neither may
  // the retry adopt. With the listing COMPLETE and the identity PROVEN, the
  // absence of our own review is proven, so the fresh submit is correct.
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    const identity = publisherIdentity(call);
    if (identity !== null) return identity;
    if (call.url.includes("/reviews") && call.method === "GET") {
      return {
        status: 200,
        body: [
          {
            id: 322,
            body: [
              CONTROLLER_STICKY_MARKER,
              JSON.stringify({ review_id: "abcd1234", head_sha: GITHUB_HEAD_SHA }),
            ].join("\n"),
            user: { login: GITHUB_PUBLISHER_LOGIN },
          },
          {
            id: 323,
            body: landedHandoffBody(),
            user: { login: "copycat" },
          },
        ],
      };
    }
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    return { status: 201, body: { id: 557 } };
  });
  const composed = githubCompose(fetchImpl);
  const published = await composed.capability.publish({
    job: githubJob(),
    resultPayload: verdictEnvelopeWire(),
    resultHeadSha: GITHUB_HEAD_SHA,
    retry: true,
  });
  assert.equal(published.publicationId, "github-review:557");
  assert.equal(REVIEW_WRITES(calls).length, 1, "the review was written once, as its own publication");
});

test("#1941: an ambiguous FIRST attempt whose write landed is reconciled before any second write", async () => {
  // The double-submit window lives in the shared publisher's first pass:
  // a createReview that reports failure (here a 502 the seam turns into
  // `ok:false`) may hide an ACCEPTED review. The submitted body names the
  // publication, so the publisher probes BEFORE falling back: the landed
  // write is adopted, and the forge never sees a second review POST.
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    const identity = publisherIdentity(call);
    if (identity !== null) return identity;
    if (call.url.includes("/reviews") && call.method === "GET") {
      return {
        status: 200,
        body: [{ id: 330, body: landedHandoffBody(), commit_id: GITHUB_HEAD_SHA, state: "APPROVED", user: { login: GITHUB_PUBLISHER_LOGIN } }],
      };
    }
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    if (call.url.includes("/reviews") && call.method === "POST") {
      return { status: 502, body: { message: "bad gateway" } };
    }
    return { status: 201, body: { id: 558 } };
  });
  const composed = githubCompose(fetchImpl);
  const published = await composed.capability.publish({
    job: githubJob(),
    resultPayload: verdictEnvelopeWire(),
    resultHeadSha: GITHUB_HEAD_SHA,
    retry: false,
  });
  assert.equal(published.publicationId, "github-review:330");
  assert.equal(REVIEW_WRITES(calls).length, 1, "the accepted write was reconciled, never duplicated");
});

test("#1941: a retry whose listing is unreadable or incomplete defers — it never resubmits blind", async () => {
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    if (call.url.includes("/reviews") && call.method === "GET") {
      return { status: 500, body: { message: "server error" } };
    }
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    return { status: 201, body: { id: 561 } };
  });
  const composed = githubCompose(fetchImpl);
  await assert.rejects(
    composed.capability.publish({
      job: githubJob(),
      resultPayload: verdictEnvelopeWire(),
      resultHeadSha: GITHUB_HEAD_SHA,
      retry: true,
    }),
    /retry deferred: the review listing is unreadable or incomplete/,
  );
  assert.equal(
    REVIEW_WRITES(calls).length,
    0,
    "an unknown probe is not absence: the durable publisher retries the whole pass later",
  );
});

test("#1941: a retry whose publisher identity is unreadable defers — an unproven owner proves nothing", async () => {
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    if (call.url.includes("/reviews") && call.method === "GET") return { status: 200, body: [] };
    if (call.url === `${GITHUB_API_BASE}/graphql`) return { status: 200, body: { data: {} } };
    if (call.url === `${GITHUB_API_BASE}/user`) return { status: 401, body: { message: "Bad credentials" } };
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    return { status: 201, body: { id: 562 } };
  });
  const composed = githubCompose(fetchImpl);
  await assert.rejects(
    composed.capability.publish({
      job: githubJob(),
      resultPayload: verdictEnvelopeWire(),
      resultHeadSha: GITHUB_HEAD_SHA,
      retry: true,
    }),
    /retry deferred: the publisher identity could not be authenticated/,
  );
  assert.equal(REVIEW_WRITES(calls).length, 0);
});

test("#1926: a fork run publishes its withheld approval as COMMENT (engine disposition)", async () => {
  // The engine cannot certify an approval on a fork, so the envelope it
  // produces carries the approval_withheld abstention — the native event
  // follows the disposition, and the fork never receives an APPROVE.
  const forkPrBody = {
    ...prBody,
    head: { sha: GITHUB_HEAD_SHA, repo: { full_name: "contributor/private-thing" } },
    base: { sha: prBody.base.sha, repo: { full_name: "acme/private-thing" } },
  };
  const withheld = {
    kind: "incomplete",
    reason: "approval_withheld",
    nativeEvent: "COMMENT",
    blockerProven: false,
    approvalCertified: false,
    materialUnknowns: [],
    advisoryDiagnostics: [],
    recommendation: "rec",
    statement: "stmt",
  };
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    if (call.url.includes("/reviews") && call.method === "GET") return { status: 200, body: [] };
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: forkPrBody };
    return { status: 201, body: { id: 558 } };
  });
  const composed = githubCompose(fetchImpl);
  const published = await composed.capability.publish({
    job: githubJob(),
    resultPayload: verdictEnvelopeWire({ final_disposition: withheld }),
    resultHeadSha: GITHUB_HEAD_SHA,
    retry: false,
  });
  assert.equal(published.publicationId, "github-review:558");
  const post = calls.find((call) => call.method === "POST" && call.url.includes("/reviews"))!;
  const body = JSON.parse(post.body!) as Record<string, unknown>;
  assert.equal(body.event, "COMMENT");
});

test("#1926: a certified approval contradicted by the publish-time fork read is refused", async () => {
  const forkPrBody = {
    ...prBody,
    head: { sha: GITHUB_HEAD_SHA, repo: { full_name: "contributor/private-thing" } },
    base: { sha: prBody.base.sha, repo: { full_name: "acme/private-thing" } },
  };
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: forkPrBody };
    return { status: 201, body: { id: 560 } };
  });
  const composed = githubCompose(fetchImpl);
  await assert.rejects(
    composed.capability.publish({
      job: githubJob(),
      resultPayload: verdictEnvelopeWire(),
      resultHeadSha: GITHUB_HEAD_SHA,
      retry: false,
    }),
    /certified approval contradicts the current fork identity/,
  );
  assert.equal(calls.filter((call) => call.method === "POST" && call.url.includes("/reviews")).length, 0);
});

test("#1926: a corrupt tagged payload is refused, never rendered", async () => {
  const { fetchImpl } = makeGitHubFetch(() => ({ status: 200, body: prBody }));
  const composed = githubCompose(fetchImpl);
  await assert.rejects(
    composed.capability.publish({
      job: githubJob(),
      resultPayload: `{"schema":"${PUBLICATION_ENVELOPE_SCHEMA}","junk":1}`,
      resultHeadSha: GITHUB_HEAD_SHA,
      retry: false,
    }),
    /corrupt verdict-publication envelope/,
  );
});

test("#1926: a moved head supersedes the verdict write and stays retryable", async () => {
  const movedBody = { ...prBody, head: { sha: "9".repeat(40), repo: { full_name: "acme/private-thing" } } };
  const { fetchImpl } = makeGitHubFetch((call) => {
    if (call.url.includes("/reviews") && call.method === "GET") return { status: 200, body: [] };
    if (call.url.includes("/pulls/")) return { status: 200, body: movedBody };
    return { status: 201, body: { id: 559 } };
  });
  const composed = githubCompose(fetchImpl);
  await assert.rejects(
    composed.capability.publish({
      job: githubJob(),
      resultPayload: verdictEnvelopeWire(),
      resultHeadSha: GITHUB_HEAD_SHA,
      retry: false,
    }),
    /superseded/,
  );
});

test("#1941: a request_changes verdict publishes its structured findings in the review body", async () => {
  // The controller route publishes no inline comments (no diff rides the
  // envelope), so the body's strict findings table is the ONLY channel the
  // structured findings have on a native surface — the engine's recorded
  // verdict policy must keep it rendered.
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    if (call.url.includes("/reviews") && call.method === "GET") return { status: 200, body: [] };
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    return { status: 201, body: { id: 564 } };
  });
  const composed = githubCompose(fetchImpl);
  const published = await composed.capability.publish({
    job: githubJob(),
    resultPayload: verdictEnvelopeWire({
      review: {
        verdict: "request_changes",
        review_markdown: "Do not ship this.\n",
        findings: [{ severity: "blocker", message: "Trusts the unauthenticated header", path: "src/handler.ts", line: 42 }],
      },
      final_disposition: {
        kind: "request_changes",
        reason: "blocker_proven",
        nativeEvent: "REQUEST_CHANGES",
        blockerProven: true,
        approvalCertified: false,
        materialUnknowns: [],
        advisoryDiagnostics: [],
        recommendation: "rec",
        statement: "stmt",
      },
    }),
    resultHeadSha: GITHUB_HEAD_SHA,
    retry: false,
  });
  assert.equal(published.publicationId, "github-review:564");
  const post = REVIEW_WRITES(calls)[0]!;
  const body = JSON.parse(post.body!) as Record<string, unknown>;
  assert.equal(body.event, "REQUEST_CHANGES");
  const reviewBody = String(body.body);
  assert.ok(reviewBody.includes("### Findings"), "the strict state block renders the findings table");
  assert.ok(reviewBody.includes("Trusts the unauthenticated header"));
  assert.deepEqual(body.comments ?? [], [], "the verdict route still publishes no inline comments");
});

test("#1941: incomplete and unavailable dispositions never produce an APPROVE event", async () => {
  const withheldDispositions = [
    {
      kind: "incomplete",
      reason: "material_unknown",
      nativeEvent: "COMMENT",
      blockerProven: false,
      approvalCertified: false,
      materialUnknowns: [{
        code: "unverified_blocking_claim",
        ruledBy: "deterministic",
        materiality: "material",
        subject: "model-verdict",
      }],
      advisoryDiagnostics: [],
      recommendation: "rec",
      statement: "stmt",
    },
    {
      kind: "unavailable",
      reason: "review_failed",
      nativeEvent: "COMMENT",
      blockerProven: false,
      approvalCertified: false,
      materialUnknowns: [],
      advisoryDiagnostics: [],
      recommendation: "rec",
      statement: "stmt",
    },
  ] as const;
  for (const disposition of withheldDispositions) {
    const { fetchImpl, calls } = makeGitHubFetch((call) => {
      if (call.url.includes("/reviews") && call.method === "GET") return { status: 200, body: [] };
      if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
      return { status: 201, body: { id: 565 } };
    });
    const composed = githubCompose(fetchImpl);
    await composed.capability.publish({
      job: githubJob(),
      resultPayload: verdictEnvelopeWire({
        review: { verdict: "approve", review_markdown: "Looks fine.\n", findings: [] },
        final_disposition: disposition,
      }),
      resultHeadSha: GITHUB_HEAD_SHA,
      retry: false,
    });
    const post = REVIEW_WRITES(calls)[0]!;
    const body = JSON.parse(post.body!) as Record<string, unknown>;
    assert.equal(
      body.event,
      "COMMENT",
      `a ${disposition.kind}/${disposition.reason} disposition withholds the native approval`,
    );
  }
});

test("#1941: a body-only retry keeps the commit binding and lands clean, not disclosed unbound", async () => {
  // The commit-bound POST is rejected outright (422), the probe proves
  // absence (complete listing, authenticated identity), and the retry lands.
  // The retry drops the INLINE COMMENTS, never `commit_id` — so the receipt
  // is a clean head-bound verdict: the unbound disclosure is reserved for
  // landings the forge genuinely cannot attest.
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    const identity = publisherIdentity(call);
    if (identity !== null) return identity;
    if (call.url.includes("/reviews") && call.method === "GET") return { status: 200, body: [] };
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    if (call.url.includes("/reviews") && call.method === "POST") {
      return REVIEW_WRITES(calls).length === 1
        ? { status: 422, body: { message: "Unprocessable Entity" } }
        : { status: 201, body: { id: 777 } };
    }
    return { status: 201, body: { id: 900 } };
  });
  const composed = githubCompose(fetchImpl);
  const published = await composed.capability.publish({
    job: githubJob(),
    resultPayload: verdictEnvelopeWire(),
    resultHeadSha: GITHUB_HEAD_SHA,
    retry: false,
  });
  assert.equal(published.publicationId, "github-review:777");
  assert.equal(published.nativeUnbound, undefined, "the retry kept the binding, so nothing is disclosed");
  const writes = REVIEW_WRITES(calls);
  assert.equal(writes.length, 2, "one rejected bound attempt, one landed bound retry");
  const fallback = JSON.parse(writes[1]!.body!) as Record<string, unknown>;
  assert.equal(fallback.event, "APPROVE");
  assert.equal(fallback.commit_id, GITHUB_HEAD_SHA, "the retry retains the reviewed commit binding");
});

test("#1941: a success whose response carried no id names the landed review through the probe", async () => {
  // A createReview the forge ACCEPTED but answered without an id: the
  // durable record must still name the write — or defer — never persist a
  // `<platform>-review:unknown` reference it cannot locate.
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    const identity = publisherIdentity(call);
    if (identity !== null) return identity;
    if (call.url.includes("/reviews") && call.method === "GET") {
      return {
        status: 200,
        body: [{ id: 450, body: landedHandoffBody(), commit_id: GITHUB_HEAD_SHA, state: "APPROVED", user: { login: GITHUB_PUBLISHER_LOGIN } }],
      };
    }
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    return { status: 201, body: {} };
  });
  const composed = githubCompose(fetchImpl);
  const published = await composed.capability.publish({
    job: githubJob(),
    resultPayload: verdictEnvelopeWire(),
    resultHeadSha: GITHUB_HEAD_SHA,
    retry: false,
  });
  assert.equal(published.publicationId, "github-review:450");
  assert.equal(published.nativeUnbound, undefined, "the confirmed row is commit-bound");
  assert.equal(REVIEW_WRITES(calls).length, 1, "the write was never re-submitted to fish for an id");
});

test("#1941: a no-id confirmation that finds the verdict UNBOUND settles terminally — never a receipt", async () => {
  // Same lost-id response, but the listing projects no commit binding: an
  // authoritative verdict this record cannot attest to the reviewed head is
  // terminal with disclosure, not a published receipt and not a resubmit.
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    const identity = publisherIdentity(call);
    if (identity !== null) return identity;
    if (call.url.includes("/reviews") && call.method === "GET") {
      return {
        status: 200,
        body: [{ id: 452, body: landedHandoffBody(), user: { login: GITHUB_PUBLISHER_LOGIN } }],
      };
    }
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    return { status: 201, body: {} };
  });
  const composed = githubCompose(fetchImpl);
  await assert.rejects(
    composed.capability.publish({
      job: githubJob(),
      resultPayload: verdictEnvelopeWire(),
      resultHeadSha: GITHUB_HEAD_SHA,
      retry: false,
    }),
    UnreconcilableVerdictPublication,
  );
  assert.equal(REVIEW_WRITES(calls).length, 1, "the accepted write was never duplicated");
});

test("#1941: an id the confirmation probe cannot name defers — no unlocatable id is ever recorded", async () => {
  const { fetchImpl, calls } = makeGitHubFetch((call) => {
    const identity = publisherIdentity(call);
    if (identity !== null) return identity;
    if (call.url.includes("/reviews") && call.method === "GET") return { status: 200, body: [] };
    if (call.url.includes("/pulls/") && call.method === "GET") return { status: 200, body: prBody };
    return { status: 201, body: {} };
  });
  const composed = githubCompose(fetchImpl);
  await assert.rejects(
    composed.capability.publish({
      job: githubJob(),
      resultPayload: verdictEnvelopeWire(),
      resultHeadSha: GITHUB_HEAD_SHA,
      retry: false,
    }),
    /reported no review id and the landed-write probe could not confirm it \(proven absent\)/,
  );
  assert.equal(REVIEW_WRITES(calls).length, 1, "one write, then a deferral for the reconciling retry pass");
});

// ── #1941: the same verdict route on the Forgejo family (shared publisher) ─

const FORGEJO_BASE = "https://forgejo.example";
const FORGEJO_HEAD_SHA = GITHUB_HEAD_SHA;
const forgejoPrBody = {
  id: 55,
  number: 7,
  head: { sha: FORGEJO_HEAD_SHA, repo: { full_name: "acme/widgets" } },
  base: { sha: "ffff0000ffff0000ffff0000ffff0000ffff0000", repo: { full_name: "acme/widgets" } },
};

function makeForgejoCompose(fetchImpl: FetchLike) {
  return composeForgeCapability({
    platform: "forgejo",
    endpoint: FORGEJO_BASE,
    workspaceCacheRoot: "/tmp/unused-cache",
    forgejoToken: "forgejo-token-value",
    fetchImpl,
  });
}

function forgejoJob(): ReviewJob {
  return {
    repoFullName: "acme/widgets",
    prNumber: 7,
    installationId: "",
  } as unknown as ReviewJob;
}

test("#1941: the Forgejo verdict route renders the same strict body as the shared publisher", async () => {
  const reviewWrites: { body: string; event: string }[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/v1/user") {
      return Response.json({ login: "review-bot" });
    }
    if (url.pathname === "/api/v1/repos/acme/widgets/pulls/7") return Response.json(forgejoPrBody);
    if (url.pathname.endsWith("/reviews") && (init?.method ?? "GET") === "GET") return Response.json([]);
    if ((init?.method ?? "GET") === "GET") return Response.json([]);
    const payload = JSON.parse(String(init?.body)) as { body?: string; event?: string };
    reviewWrites.push({ body: payload.body ?? "", event: payload.event ?? "" });
    return Response.json({ id: 801 }, { status: 201 });
  };
  const composed = makeForgejoCompose(fetchImpl);
  const published = await composed.capability.publish({
    job: forgejoJob(),
    resultPayload: verdictEnvelopeWire({
      review: {
        verdict: "request_changes",
        review_markdown: "Do not ship this.\n",
        findings: [{ severity: "major", message: "Unbounded retry on the forge write", path: "src/a.ts", line: 3 }],
      },
      final_disposition: {
        kind: "request_changes",
        reason: "blocker_proven",
        nativeEvent: "REQUEST_CHANGES",
        blockerProven: true,
        approvalCertified: false,
        materialUnknowns: [],
        advisoryDiagnostics: [],
        recommendation: "rec",
        statement: "stmt",
      },
    }),
    resultHeadSha: FORGEJO_HEAD_SHA,
    retry: false,
  });
  assert.equal(published.publicationId, "forgejo-review:801");
  const written = reviewWrites[0]!;
  assert.equal(written.event, "REQUEST_CHANGES");
  assert.ok(
    written.body.includes("### Findings"),
    "the same shared publisher renders the structured findings table on the Gitea family too",
  );
  assert.ok(written.body.includes("Unbounded retry on the forge write"));
});

test("#1941: the Forgejo retry probe adopts its own landed review via the /user identity", async () => {
  const writes: string[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.pathname === "/api/v1/user") return Response.json({ login: "review-bot" });
    if (url.pathname === "/api/v1/repos/acme/widgets/pulls/7") return Response.json(forgejoPrBody);
    if (url.pathname.endsWith("/reviews") && method === "GET") {
      return Response.json([
        { id: 810, body: landedHandoffBody(), commit_id: FORGEJO_HEAD_SHA, user: { login: "review-bot" }, state: "APPROVED" },
      ]);
    }
    if (method !== "GET") writes.push(`${method} ${url.pathname}`);
    return Response.json({ id: 811 }, { status: 201 });
  };
  const composed = makeForgejoCompose(fetchImpl);
  const published = await composed.capability.publish({
    job: forgejoJob(),
    resultPayload: verdictEnvelopeWire(),
    resultHeadSha: FORGEJO_HEAD_SHA,
    retry: true,
  });
  assert.equal(published.publicationId, "forgejo-review:810");
  assert.deepEqual(writes, [], "the landed write was adopted; nothing was submitted again");
});
