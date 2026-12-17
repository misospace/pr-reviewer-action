import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { forkGate } from "../src/gates/gates.js";
import { ciGateBranch } from "../src/gates/workloads.js";
import { createCancellationScope } from "../src/runtime/index.js";

const ENTRY = resolve("dist/index.js");
const SHA = "0123456789abcdef0123456789abcdef01234567";

interface Mock {
  url: string;
  hits: string[];
  openSockets: () => number;
  close: () => Promise<void>;
}

async function mockServer(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void): Promise<Mock> {
  const hits: string[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      hits.push(`${req.method} ${req.url} auth=${req.headers.authorization ? 1 : 0}`);
      handler(req, Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits,
    openSockets: () => sockets.size,
    close: () => new Promise<void>((done) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => done());
    }),
  };
}

function json(res: http.ServerResponse, body: unknown): void {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function githubApi(checkState: "completed" | "in_progress"): (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void {
  return (req, _body, res) => {
    if (req.url === `/repos/o/r/commits/${SHA}/check-runs?per_page=100`) {
      json(res, { total_count: 1, check_runs: [{ name: "build", status: checkState, conclusion: checkState === "completed" ? "success" : null }] });
    } else if (req.url === `/repos/o/r/commits/${SHA}/status`) {
      json(res, { state: "pending", total_count: 0, statuses: [] });
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  };
}

function workspace(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "gate-workloads-"));
  writeFileSync(join(dir, "github-output"), "");
  return {
    dir,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      GITHUB_WORKSPACE: dir,
      GITHUB_OUTPUT: join(dir, "github-output"),
      CI_CHECKS_FILE: join(dir, "ci-checks-context.md"),
      CI_STATUS_CHECK: "true",
      CI_INTERVAL_SEC: "1",
      CI_TIMEOUT_SEC: "60",
      GH_TOKEN: "gh-test-token",
      REPO: "o/r",
      PR_NUMBER: "7",
      PR_HEAD_SHA: SHA,
      AI_API_KEY: "sk-model-key",
      TOOL_MCP_TOKEN: "mcp-secret",
      LINEAR_API_KEY: "linear-secret",
    },
  };
}

test("the independent CI gate writes exact-head evidence through the bundled workload", async () => {
  const github = await mockServer(githubApi("completed"));
  const { dir, env } = workspace();
  try {
    const gate = await forkGate("ci", ciGateBranch({ entry: ENTRY, timeoutMs: 60_000 }), {
      ambientEnv: { ...env, GITHUB_API_URL: github.url },
    });
    const result = await gate.join();
    assert.equal(result.ok, true, result.error ?? "");
    assert.equal(
      readFileSync(join(dir, "github-output"), "utf8"),
      `ci_checks_evidence=${JSON.stringify({ version: 1, head_sha: SHA, final_state: "success", checks: [{ name: "build", state: "success", conclusion: "success", origin: "check" }] })}\nci_status_final=success\nci_status_skipped=false\n`,
      "#1594: the finalized gate also records the head-bound check evidence",
    );
    assert.match(readFileSync(join(dir, "ci-checks-context.md"), "utf8"), /\| build \| success \|\n$/);
    assert.ok(github.hits.every((hit) => hit.endsWith("auth=1")), "the CI child authenticated with its platform token");
    for (const name of readdirSync(dir)) {
      const text = readFileSync(join(dir, name), "utf8");
      assert.equal(text.includes("mcp-secret") || text.includes("linear-secret") || text.includes("sk-model-key"), false, `${name} leaked a secret`);
    }
  } finally {
    await github.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parent cancellation terminates the CI gate before it publishes a partial result", async () => {
  const github = await mockServer(githubApi("in_progress"));
  const { dir, env } = workspace();
  const scope = createCancellationScope();
  try {
    const gate = await forkGate("ci", ciGateBranch({ entry: ENTRY }), {
      scope,
      ambientEnv: { ...env, GITHUB_API_URL: github.url },
    });
    const deadline = Date.now() + 15_000;
    while (github.hits.length < 2 && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 50));
    }
    assert.ok(github.hits.length >= 2, "the CI child was polling");
    scope.abort("SIGTERM");
    const result = await gate.join();
    assert.equal(result.status, "cancelled");
    assert.deepEqual(result.survivedPids, []);
    const hitsAfter = github.hits.length;
    await new Promise((done) => setTimeout(done, 1_500));
    assert.equal(github.hits.length, hitsAfter, "the CI child stopped polling");
    assert.equal(readFileSync(join(dir, "github-output"), "utf8"), "", "a cancelled CI gate published no outcome");
    assert.equal(readdirSync(dir).some((name) => name.includes(".tmp.")), false);
  } finally {
    await github.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
