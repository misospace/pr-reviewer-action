import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { forgeMain, type ForgeCliDeps } from "../src/platform/forge-cli.js";

const SECRET = "token-that-must-never-leak";
const REPO = "o/r";
const SHA = "a".repeat(40);
const HEX64 = "b".repeat(64);

interface Call {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  body: string;
}

type StubResponse =
  | unknown
  | Error
  | { __status: number; body?: unknown; rawBody?: string; headers?: Record<string, string>; empty?: boolean };

class FetchStub {
  readonly calls: Call[] = [];
  readonly routes: Array<{ method: string; prefix: string; response: StubResponse }> = [];

  add(method: string, prefix: string, response: StubResponse): this {
    this.routes.push({ method, prefix, response });
    return this;
  }

  fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const parsed = new URL(url);
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawHeaders)) headers[key.toLowerCase()] = value;
    const call: Call = {
      method: init?.method ?? "GET",
      path: parsed.pathname,
      query: parsed.search.replace(/^\?/, ""),
      headers,
      body: typeof init?.body === "string" ? init.body : "",
    };
    this.calls.push(call);
    for (const route of this.routes) {
      if (route.method !== call.method) continue;
      if (!call.path.startsWith(route.prefix)) continue;
      if (route.response instanceof Error) throw route.response;
      const response = route.response;
      if (typeof response === "object" && response !== null && "__status" in response) {
        const framed = response as { __status: number; body?: unknown; rawBody?: string; headers?: Record<string, string>; empty?: boolean };
        if (framed.empty) {
          return new Response(null, { status: framed.__status, headers: framed.headers ?? {} });
        }
        const body = framed.rawBody ?? JSON.stringify(framed.body);
        const headers = framed.headers ?? { "content-type": "application/json" };
        return new Response(body, { status: framed.__status, headers });
      }
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`test did not stub ${call.method} ${call.path}`);
  };
}

function prPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 42,
    draft: false,
    head: { sha: SHA, repo: { id: 1234 } },
    ...overrides,
  };
}

async function runForge(
  argv: string[],
  stub: FetchStub | null,
  envOverrides: NodeJS.ProcessEnv = {},
): Promise<{ code: number; out: string; err: string; stub: FetchStub }> {
  const stubValue = stub ?? new FetchStub();
  const env: NodeJS.ProcessEnv = {
    GITHUB_TOKEN: SECRET,
    ...envOverrides,
  };
  if (env.GITHUB_TOKEN === undefined) delete env.GITHUB_TOKEN;
  if (env.GH_TOKEN === undefined) delete env.GH_TOKEN;
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    err.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  const deps: ForgeCliDeps = { fetchImpl: stubValue.fetch };
  let code: number;
  try {
    code = await forgeMain(argv, env, deps);
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  return { code, out: out.join(""), err: err.join(""), stub: stubValue };
}

// ---------------------------------------------------------------------------
// pr-details
// ---------------------------------------------------------------------------

test("pr-details prints exactly the three documented lines", async () => {
  const stub = new FetchStub().add("GET", `/repos/${REPO}/pulls/42`, prPayload());
  const result = await runForge(["pr-details", "--repo", REPO, "--number", "42"], stub);
  assert.equal(result.code, 0);
  assert.equal(result.out, `head_sha=${SHA}\nhead_repo_id=1234\nis_draft=false\n`);
  assert.equal(result.err, "");
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0]!.method, "GET");
  assert.equal(stub.calls[0]!.path, `/repos/${REPO}/pulls/42`);
  assert.equal(stub.calls[0]!.query, "");
});

test("pr-details reports draft and fork head repository id", async () => {
  const stub = new FetchStub().add(
    "GET",
    `/repos/${REPO}/pulls/42`,
    prPayload({ draft: true, head: { sha: SHA, repo: { id: 999 } } }),
  );
  const result = await runForge(["pr-details", "--repo", REPO, "--number", "42"], stub);
  assert.equal(result.code, 0);
  assert.equal(result.out, `head_sha=${SHA}\nhead_repo_id=999\nis_draft=true\n`);
});

test("pr-details maps absent to exit 1 and failure to exit 2 without leaking", async () => {
  const absent = await runForge(
    ["pr-details", "--repo", REPO, "--number", "42"],
    new FetchStub().add("GET", `/repos/${REPO}/pulls/42`, { __status: 404, body: { message: "Not Found" } }),
  );
  assert.equal(absent.code, 1);
  assert.equal(absent.out, "");
  assert.equal(absent.err, "");

  const failed = await runForge(
    ["pr-details", "--repo", REPO, "--number", "42"],
    new FetchStub().add("GET", `/repos/${REPO}/pulls/42`, { __status: 500, body: { message: `boom ${SECRET}` } }),
  );
  assert.equal(failed.code, 2);
  assert.equal(failed.out, "");
  assert.ok(!failed.err.includes(SECRET));
});

test("pr-details fails closed on unusable or forged payloads", async () => {
  for (const payload of [
    { number: 42, draft: false },
    { ...prPayload(), head: { sha: "not-a-sha", repo: { id: 1 } } },
    { ...prPayload(), head: { sha: SHA, repo: { id: 0 } } },
    { ...prPayload(), draft: "false" },
  ]) {
    const result = await runForge(
      ["pr-details", "--repo", REPO, "--number", "42"],
      new FetchStub().add("GET", `/repos/${REPO}/pulls/42`, payload),
    );
    assert.equal(result.code, 2);
    assert.equal(result.out, "");
  }
});

test("a hostile forge cannot reflect the token into pr-details output", async () => {
  const hexToken = "d".repeat(40);
  const result = await runForge(
    ["pr-details", "--repo", REPO, "--number", "42"],
    new FetchStub().add("GET", `/repos/${REPO}/pulls/42`, prPayload({ head: { sha: hexToken, repo: { id: 1 } } })),
    { GITHUB_TOKEN: hexToken },
  );
  assert.equal(result.code, 2);
  assert.equal(result.out, "");
  assert.ok(!result.err.includes(hexToken));

  const numeric = await runForge(
    ["pr-details", "--repo", REPO, "--number", "42"],
    new FetchStub().add("GET", `/repos/${REPO}/pulls/42`, prPayload({ head: { sha: SHA, repo: { id: 1234 } } })),
    { GITHUB_TOKEN: "1234" },
  );
  assert.equal(numeric.code, 2);
  assert.equal(numeric.out, "");
  assert.ok(!numeric.err.includes("1234"));
});

// ---------------------------------------------------------------------------
// pr-number-for-commit / issue labels
// ---------------------------------------------------------------------------

test("pr-number-for-commit reads the first pull request number", async () => {
  const stub = new FetchStub().add("GET", `/repos/${REPO}/commits/${SHA}/pulls`, [{ number: 42 }]);
  const result = await runForge(["pr-number-for-commit", "--repo", REPO, "--sha", SHA], stub);
  assert.equal(result.code, 0);
  assert.equal(result.out, "42\n");
  assert.equal(stub.calls[0]!.path, `/repos/${REPO}/commits/${SHA}/pulls`);
});

test("pr-number-for-commit exits 1 when absent and 2 on forge failure", async () => {
  const absent = await runForge(
    ["pr-number-for-commit", "--repo", REPO, "--sha", SHA],
    new FetchStub().add("GET", `/repos/${REPO}/commits/${SHA}/pulls`, []),
  );
  assert.equal(absent.code, 1);
  assert.equal(absent.out, "");

  const failed = await runForge(
    ["pr-number-for-commit", "--repo", REPO, "--sha", SHA],
    new FetchStub().add("GET", `/repos/${REPO}/commits/${SHA}/pulls`, { __status: 500, body: {} }),
  );
  assert.equal(failed.code, 2);
});

test("issue-labels prints one label per line and fails closed on hostile names", async () => {
  const ok = await runForge(
    ["issue-labels", "--repo", REPO, "--number", "42"],
    new FetchStub().add("GET", `/repos/${REPO}/issues/42/labels`, [{ name: "autorelease: pending" }, { name: "bug" }]),
  );
  assert.equal(ok.code, 0);
  assert.equal(ok.out, "autorelease: pending\nbug\n");

  const split = await runForge(
    ["issue-labels", "--repo", REPO, "--number", "42"],
    new FetchStub().add("GET", `/repos/${REPO}/issues/42/labels`, [{ name: "autorelease: pending\nautorelease: tagged" }]),
  );
  assert.equal(split.code, 2);
  assert.equal(split.out, "");
  assert.ok(!split.err.includes("autorelease"));

  const reflected = await runForge(
    ["issue-labels", "--repo", REPO, "--number", "42"],
    new FetchStub().add("GET", `/repos/${REPO}/issues/42/labels`, [{ name: SECRET }]),
  );
  assert.equal(reflected.code, 2);
  assert.ok(!reflected.out.includes(SECRET));
  assert.ok(!reflected.err.includes(SECRET));

  const partial = await runForge(
    ["issue-labels", "--repo", REPO, "--number", "42"],
    new FetchStub().add("GET", `/repos/${REPO}/issues/42/labels`, [{ name: "bug" }, { name: SECRET }]),
  );
  assert.equal(partial.code, 2);
  assert.equal(partial.out, "bug\n");
  assert.ok(!partial.err.includes(SECRET));
});

test("set-issue-labels removes first then adds and encodes label names", async () => {
  const stub = new FetchStub()
    .add("DELETE", `/repos/${REPO}/issues/42/labels/`, { __status: 200, body: {} })
    .add("POST", `/repos/${REPO}/issues/42/labels`, { __status: 200, body: [] });
  const result = await runForge(
    [
      "set-issue-labels",
      "--repo", REPO,
      "--number", "42",
      "--remove", "autorelease: pending",
      "--add", "autorelease: tagged",
    ],
    stub,
  );
  assert.equal(result.code, 0);
  assert.deepEqual(
    stub.calls.map((call) => [call.method, call.path]),
    [
      ["DELETE", `/repos/${REPO}/issues/42/labels/autorelease%3A%20pending`],
      ["POST", `/repos/${REPO}/issues/42/labels`],
    ],
  );
  assert.deepEqual(JSON.parse(stub.calls[1]!.body), { labels: ["autorelease: tagged"] });
});

test("set-issue-labels ignores a missing label on delete and skips empty relabels", async () => {
  const missing = await runForge(
    ["set-issue-labels", "--repo", REPO, "--number", "42", "--remove", "autorelease: pending"],
    new FetchStub().add("DELETE", `/repos/${REPO}/issues/42/labels/`, { __status: 404, body: {} }),
  );
  assert.equal(missing.code, 0);
  assert.equal(missing.stub.calls.length, 1);

  const empty = await runForge(["set-issue-labels", "--repo", REPO, "--number", "42"], new FetchStub());
  assert.equal(empty.code, 0);
  assert.equal(empty.stub.calls.length, 0);

  const failure = await runForge(
    ["set-issue-labels", "--repo", REPO, "--number", "42", "--remove", "bug"],
    new FetchStub().add("DELETE", `/repos/${REPO}/issues/42/labels/`, { __status: 500, body: {} }),
  );
  assert.equal(failure.code, 2);
});

// ---------------------------------------------------------------------------
// releases, branch PRs, PR create, snapshots
// ---------------------------------------------------------------------------

test("release-exists and release-create keep documented requests and payloads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-cli-"));
  try {
    const notes = join(dir, "notes.md");
    writeFileSync(notes, "the notes\n", "utf8");
    const exists = await runForge(
      ["release-exists", "--repo", REPO, "--tag", "v1.2.3"],
      new FetchStub().add("GET", `/repos/${REPO}/releases/tags/v1.2.3`, { id: 1 }),
    );
    assert.equal(exists.code, 0);
    const absent = await runForge(
      ["release-exists", "--repo", REPO, "--tag", "v1.2.3"],
      new FetchStub().add("GET", `/repos/${REPO}/releases/tags/v1.2.3`, { __status: 404, body: {} }),
    );
    assert.equal(absent.code, 1);

    const stub = new FetchStub().add("POST", `/repos/${REPO}/releases`, { __status: 201, body: { html_url: `https://x/${SECRET}` } });
    const created = await runForge(
      [
        "release-create",
        "--repo", REPO,
        "--tag", "v1.2.3",
        "--title", "v1.2.3",
        "--notes-file", notes,
        "--generate-notes",
        "--prerelease",
      ],
      stub,
    );
    assert.equal(created.code, 0);
    assert.equal(created.out, "");
    assert.ok(!created.err.includes(SECRET));
    assert.deepEqual(JSON.parse(stub.calls[0]!.body), {
      tag_name: "v1.2.3",
      name: "v1.2.3",
      body: "the notes\n",
      prerelease: true,
      generate_release_notes: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release-create verify-tag reads the ref first and fails when absent", async () => {
  const ok = await runForge(
    ["release-create", "--repo", REPO, "--tag", "v1.2.3", "--verify-tag"],
    new FetchStub()
      .add("GET", `/repos/${REPO}/git/ref/tags/v1.2.3`, { object: { sha: SHA } })
      .add("POST", `/repos/${REPO}/releases`, { __status: 201, body: { tag_name: "v1.2.3" } }),
  );
  assert.equal(ok.code, 0);
  assert.deepEqual(ok.stub.calls.map((call) => call.method), ["GET", "POST"]);

  const missing = await runForge(
    ["release-create", "--repo", REPO, "--tag", "v1.2.3", "--verify-tag"],
    new FetchStub().add("GET", `/repos/${REPO}/git/ref/tags/v1.2.3`, { __status: 404, body: {} }),
  );
  assert.equal(missing.code, 2);
  assert.deepEqual(missing.stub.calls.map((call) => call.method), ["GET"]);
});

test("release-create missing notes file fails without a request", async () => {
  const result = await runForge(
    ["release-create", "--repo", REPO, "--tag", "v1.2.3", "--notes-file", "/definitely/missing"],
    new FetchStub(),
  );
  assert.equal(result.code, 2);
  assert.equal(result.stub.calls.length, 0);
  assert.ok(!result.err.includes(SECRET));
});

test("pr-number-for-branch encodes the open-PR lookup query", async () => {
  const stub = new FetchStub().add("GET", `/repos/${REPO}/pulls`, [{ number: 7 }]);
  const result = await runForge(
    ["pr-number-for-branch", "--repo", REPO, "--branch", "bot/harvest-human-findings"],
    stub,
  );
  assert.equal(result.code, 0);
  assert.equal(result.out, "7\n");
  assert.equal(stub.calls[0]!.query, "state=open&head=o%3Abot%2Fharvest-human-findings");
  const absent = await runForge(
    ["pr-number-for-branch", "--repo", REPO, "--branch", "bot/x"],
    new FetchStub().add("GET", `/repos/${REPO}/pulls`, []),
  );
  assert.equal(absent.code, 1);
});

test("pr-create posts the payload and prints only the validated number", async () => {
  const stub = new FetchStub().add("POST", `/repos/${REPO}/pulls`, { number: 123 });
  const result = await runForge(
    ["pr-create", "--repo", REPO, "--head", "bot/x", "--base", "main", "--title", "the title", "--body", "the body"],
    stub,
  );
  assert.equal(result.code, 0);
  assert.equal(result.out, "123\n");
  assert.deepEqual(JSON.parse(stub.calls[0]!.body), {
    title: "the title",
    head: "bot/x",
    base: "main",
    body: "the body",
  });
  const reflected = await runForge(
    ["pr-create", "--repo", REPO, "--head", "bot/x", "--base", "main", "--title", "t", "--body", "b"],
    new FetchStub().add("POST", `/repos/${REPO}/pulls`, { number: 123 }),
    { GITHUB_TOKEN: "123" },
  );
  assert.equal(reflected.code, 2);
  assert.equal(reflected.out, "");
});

test("tag-ref-sha and commit-parent-sha validate responses and absent shapes", async () => {
  const tag = await runForge(
    ["tag-ref-sha", "--repo", REPO, "--tag", "v1.2.3"],
    new FetchStub().add("GET", `/repos/${REPO}/git/ref/tags/v1.2.3`, { object: { sha: HEX64 } }),
  );
  assert.equal(tag.code, 0);
  assert.equal(tag.out, `${HEX64}\n`);

  const absent = await runForge(
    ["tag-ref-sha", "--repo", REPO, "--tag", "v1.2.3"],
    new FetchStub().add("GET", `/repos/${REPO}/git/ref/tags/v1.2.3`, { __status: 404, body: {} }),
  );
  assert.equal(absent.code, 1);
  const forged = await runForge(
    ["tag-ref-sha", "--repo", REPO, "--tag", "v1.2.3"],
    new FetchStub().add("GET", `/repos/${REPO}/git/ref/tags/v1.2.3`, { object: { sha: "not-a-sha" } }),
  );
  assert.equal(forged.code, 2);

  const parent = await runForge(
    ["commit-parent-sha", "--repo", REPO, "--sha", SHA],
    new FetchStub().add("GET", `/repos/${REPO}/git/commits/${SHA}`, { parents: [{ sha: HEX64 }] }),
  );
  assert.equal(parent.code, 0);
  assert.equal(parent.out, `${HEX64}\n`);
  const root = await runForge(
    ["commit-parent-sha", "--repo", REPO, "--sha", SHA],
    new FetchStub().add("GET", `/repos/${REPO}/git/commits/${SHA}`, { parents: [] }),
  );
  assert.equal(root.code, 0);
  assert.equal(root.out, "");
  const unknown = await runForge(
    ["commit-parent-sha", "--repo", REPO, "--sha", SHA],
    new FetchStub().add("GET", `/repos/${REPO}/git/commits/${SHA}`, { __status: 404, body: {} }),
  );
  assert.equal(unknown.code, 2);
});

// ---------------------------------------------------------------------------
// Credential protection and transport boundaries
// ---------------------------------------------------------------------------

test("the token rides only the Authorization header and never URL, query or body", async () => {
  const stub = new FetchStub()
    .add("GET", `/repos/${REPO}/commits/${SHA}/pulls`, [{ number: 42 }])
    .add("GET", `/repos/${REPO}/issues/42/labels`, [{ name: "bug" }])
    .add("POST", `/repos/${REPO}/pulls`, { number: 9 });
  await runForge(["pr-number-for-commit", "--repo", REPO, "--sha", SHA], stub);
  await runForge(["issue-labels", "--repo", REPO, "--number", "42"], stub);
  await runForge(
    ["pr-create", "--repo", REPO, "--head", "bot/x", "--base", "main", "--title", "t", "--body", "b"],
    stub,
  );
  for (const call of stub.calls) {
    assert.equal(call.headers.authorization, `Bearer ${SECRET}`);
    assert.equal(call.headers.accept, "application/vnd.github+json");
    assert.ok(!call.path.includes(SECRET));
    assert.ok(!call.query.includes(SECRET));
    assert.ok(!call.body.includes(SECRET));
  }
});

test("GH_TOKEN is used when GITHUB_TOKEN is absent and no token omits Authorization", async () => {
  const gh = await runForge(
    ["issue-labels", "--repo", REPO, "--number", "1"],
    new FetchStub().add("GET", `/repos/${REPO}/issues/1/labels`, []),
    { GITHUB_TOKEN: undefined, GH_TOKEN: "gh-only" },
  );
  assert.equal(gh.stub.calls[0]!.headers.authorization, "Bearer gh-only");

  const none = await runForge(
    ["issue-labels", "--repo", REPO, "--number", "1"],
    new FetchStub().add("GET", `/repos/${REPO}/issues/1/labels`, []),
    { GITHUB_TOKEN: undefined, GH_TOKEN: undefined },
  );
  assert.equal(none.stub.calls[0]!.headers.authorization, undefined);
  assert.equal(none.code, 0);
});

test("redirects are refused and never forward the credential", async () => {
  const result = await runForge(
    ["issue-labels", "--repo", REPO, "--number", "42"],
    new FetchStub().add("GET", `/repos/${REPO}/issues/42/labels`, {
      __status: 302,
      body: {},
      headers: { location: "https://evil.example/steal" },
    }),
  );
  assert.equal(result.code, 2);
  assert.ok(!result.err.includes(SECRET));
  assert.ok(!result.err.includes("evil.example"));
  assert.equal(result.stub.calls.length, 1);
});

test("non-loopback plaintext GITHUB_API_URL is refused before any request", async () => {
  const result = await runForge(
    ["issue-labels", "--repo", REPO, "--number", "42"],
    new FetchStub(),
    { GITHUB_API_URL: "http://ghe.example.com/api/v3" },
  );
  assert.equal(result.code, 2);
  assert.equal(result.stub.calls.length, 0);
  assert.ok(!result.err.includes(SECRET));
  assert.match(result.err, /non-loopback HTTP/);
});

test("GITHUB_API_URL with embedded credentials is refused before any request", async () => {
  const result = await runForge(
    ["issue-labels", "--repo", REPO, "--number", "42"],
    new FetchStub(),
    { GITHUB_API_URL: "https://user:pass@api.github.com" },
  );
  assert.equal(result.code, 2);
  assert.equal(result.stub.calls.length, 0);
  assert.match(result.err, /must not embed credentials/);
});

test("loopback HTTP base URLs are accepted and base path prefixes preserved", async () => {
  const stub = new FetchStub().add("GET", "/api/v3/repos/o/r/issues/42/labels", [{ name: "bug" }]);
  const result = await runForge(
    ["issue-labels", "--repo", REPO, "--number", "42"],
    stub,
    { GITHUB_API_URL: "http://127.0.0.1:9999/api/v3" },
  );
  assert.equal(result.code, 0);
  assert.equal(result.out, "bug\n");
  assert.equal(stub.calls[0]!.path, "/api/v3/repos/o/r/issues/42/labels");
});

test("fixed errors never echo response bodies, invalid JSON, or the token", async () => {
  const invalidJson = await runForge(
    ["issue-labels", "--repo", REPO, "--number", "42"],
    new FetchStub().add("GET", `/repos/${REPO}/issues/42/labels`, { __status: 200, rawBody: `{bad ${SECRET}` }),
  );
  assert.equal(invalidJson.code, 2);
  assert.match(invalidJson.err, /forge returned invalid JSON/);
  assert.ok(!invalidJson.err.includes(SECRET));

  const transport = await runForge(
    ["issue-labels", "--repo", REPO, "--number", "42"],
    new FetchStub().add("GET", `/repos/${REPO}/issues/42/labels`, new Error(`boom ${SECRET}`)),
  );
  assert.equal(transport.code, 2);
  assert.ok(!transport.err.includes(SECRET));
  assert.match(transport.err, /unreachable/);
});

test("the CLI accepts no token argument and never echoes rejected values", async () => {
  const result = await runForge(
    ["issue-labels", "--repo", REPO, "--number", "42", "--token", SECRET],
    new FetchStub(),
  );
  assert.equal(result.code, 2);
  assert.equal(result.stub.calls.length, 0);
  assert.ok(!result.out.includes(SECRET));
  assert.ok(!result.err.includes(SECRET));
});

test("malformed inputs are rejected before any request", async () => {
  const cases: string[][] = [
    ["issue-labels", "--repo", "o/r/extra", "--number", "42"],
    ["issue-labels", "--repo", "no-slash", "--number", "42"],
    ["issue-labels", "--repo", "./r", "--number", "42"],
    ["issue-labels", "--repo", "../r", "--number", "42"],
    ["issue-labels", "--repo", "o/.", "--number", "42"],
    ["issue-labels", "--repo", "o/..", "--number", "42"],
    ["issue-labels", "--repo", "o/r\n", "--number", "42"],
    ["issue-labels", "--repo", REPO, "--number", "42\n"],
    ["issue-labels", "--repo", REPO, "--number", "42 "],
    ["issue-labels", "--repo", REPO, "--number", "0"],
    ["issue-labels", "--repo", REPO, "--number", "-1"],
    ["issue-labels", "--repo", REPO, "--number", "abc"],
    ["issue-labels", "--repo", REPO, "--number", "9".repeat(21)],
    ["issue-labels", "--repo", REPO, "--number", "٤٢"],
    ["release-exists", "--repo", REPO, "--tag", "v1 2"],
    ["release-exists", "--repo", REPO, "--tag", "v1?x=1"],
    ["release-exists", "--repo", REPO, "--tag", ".."],
    ["release-exists", "--repo", REPO, "--tag", "v1/../v2"],
    ["release-exists", "--repo", REPO, "--tag", "./v1"],
    ["pr-number-for-branch", "--repo", REPO, "--branch", "bot x"],
    ["pr-number-for-commit", "--repo", REPO, "--sha", "nothex"],
    ["pr-number-for-commit", "--repo", REPO, "--sha", "A".repeat(40)],
    ["pr-number-for-commit", "--repo", REPO, "--sha", "a".repeat(41)],
    ["commit-parent-sha", "--repo", REPO, "--sha", "a".repeat(39)],
    ["set-issue-labels", "--repo", REPO, "--number", "42", "--add", "bad\nlabel"],
  ];
  for (const argv of cases) {
    const result = await runForge(argv, new FetchStub());
    assert.equal(result.code, 2, argv.join(" "));
    assert.equal(result.stub.calls.length, 0, argv.join(" "));
    assert.ok(!result.err.includes(SECRET));
    assert.ok(!result.out.includes(SECRET));
  }
});

test("a 64-hex commit sha is accepted", async () => {
  const stub = new FetchStub().add("GET", `/repos/${REPO}/commits/${HEX64}/pulls`, [{ number: 5 }]);
  const result = await runForge(["pr-number-for-commit", "--repo", REPO, "--sha", HEX64], stub);
  assert.equal(result.code, 0);
  assert.equal(result.out, "5\n");
});

test("bundle dispatch routes forge subcommands and fails closed on errors", () => {
  const result = spawnSync(process.execPath, [resolve("dist/index.js"), "forge", "issue-labels", "--repo", REPO], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^forge_cli: /);
});
