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
  type ForgeCompositionInput,
} from "../src/controller/forge-capability.js";
import { buildGitLabCloneCredential } from "../src/ingress/clone-credentials.js";
import { mirrorDirName } from "../src/acquisition/mirror.js";
import { createDurablePublisher } from "../src/controller/publication.js";
import {
  executionResultPath,
  executionRunDir,
  executionRunId,
} from "../src/controller/execution.js";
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

const prBody = { id: 991, head: { sha: GITHUB_HEAD_SHA }, base: { sha: "ffff0000ffff0000ffff0000ffff0000ffff0000" } };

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
    if (call.url.includes("/pulls/")) return { status: 200, body: prBody };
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
