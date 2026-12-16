import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export class SemanticFixtureError extends Error {}

export function isSafeRelativePath(value: unknown): boolean {
  if (typeof value !== "string" || value === "") return false;
  if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value)) return false;
  return !value.split(/[\\/]/).includes("..");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function listFiles(root: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const relative = prefix ? join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(join(root, entry.name), relative));
    else out.push(relative);
  }
  return out.sort();
}

function gitFixture(root: string, args: string[], input?: string): void {
  execFileSync("git", ["-C", root, "-c", "gc.auto=0", ...args], {
    input,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
}

const VERIFIED_FIXTURES = new Set<string>();

export function validateSemanticFixtureIntegrity(fixture: unknown, cacheKey?: string): void {
  if (cacheKey !== undefined && VERIFIED_FIXTURES.has(cacheKey)) return;
  if (!isRecord(fixture)) throw new SemanticFixtureError("semantic fixture must be an object");
  const files = fixture.files;
  const diff = fixture.diff;
  if (!Array.isArray(files)) throw new SemanticFixtureError("semantic fixture files must be a list");
  if (typeof diff !== "string") throw new SemanticFixtureError("semantic fixture diff must be a string");
  const expected = new Map<string, Buffer>();
  for (const entry of files) {
    if (!isRecord(entry)) throw new SemanticFixtureError("semantic fixture files must contain objects");
    const path = entry.path;
    const content = entry.content;
    if (typeof path !== "string" || path === "" || !isSafeRelativePath(path)) {
      throw new SemanticFixtureError(`semantic fixture file path is unsafe: ${String(path)}`);
    }
    if (expected.has(path)) throw new SemanticFixtureError(`semantic fixture contains duplicate file: ${path}`);
    if (typeof content !== "string") throw new SemanticFixtureError(`semantic fixture content must be text: ${path}`);
    expected.set(path, Buffer.from(content, "utf8"));
  }
  const root = mkdtempSync(join(tmpdir(), "semantic-fixture-"));
  try {
    gitFixture(root, ["init", "-q"]);
    for (const [path, content] of expected) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    gitFixture(root, ["apply", "--check", "--reverse"], diff);
    gitFixture(root, ["apply", "--reverse"], diff);
    gitFixture(root, ["apply", "--check"], diff);
    gitFixture(root, ["apply"], diff);
    const actual = listFiles(root);
    const wanted = [...expected.keys()].sort();
    if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
      throw new SemanticFixtureError(`semantic fixture patch changed the tracked file set: expected ${wanted.join(",")}, got ${actual.join(",")}`);
    }
    for (const [path, content] of expected) {
      if (!readFileSync(join(root, path)).equals(content)) {
        throw new SemanticFixtureError(`semantic fixture patch new side does not match files: ${path}`);
      }
    }
    if (cacheKey !== undefined) VERIFIED_FIXTURES.add(cacheKey);
  } catch (error) {
    if (error instanceof SemanticFixtureError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new SemanticFixtureError(`semantic fixture reverse patch does not apply: ${message}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
