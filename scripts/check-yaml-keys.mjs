#!/usr/bin/env node
// Reject duplicate mapping keys in repository YAML manifests and workflows.
// GitHub Actions rejects duplicate keys at workflow load time, while some YAML
// loaders silently keep the last value. yaml@2.9.1 uniqueKeys errors at any
// nesting depth.
import { readFileSync, readdirSync } from "node:fs";
import { parseAllDocuments } from "yaml";

const DEFAULT_FILES = [
  "action.yml",
  "contracts/action-v3.yml",
  ".github/workflows/*.yaml",
  ".github/workflows/*.yml",
  "examples/*.yml",
];

function expand(pattern) {
  if (!pattern.includes("*")) return [pattern];
  const [dir, filePattern] = pattern.split(/\/(?=[^/]*$)/);
  const regex = new RegExp(
    `^${filePattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")}$`,
  );
  return readdirSync(dir)
    .filter((name) => regex.test(name))
    .sort()
    .map((name) => `${dir}/${name}`);
}


const patterns = process.argv.slice(2);
const files = [];
for (const pattern of patterns.length > 0 ? patterns : DEFAULT_FILES) {
  files.push(...expand(pattern));
}

let failed = false;
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    process.stderr.write(`check-yaml-keys: ${file}: ${error instanceof Error ? error.message : String(error)}\n`);
    failed = true;
    continue;
  }
  for (const doc of parseAllDocuments(text, { uniqueKeys: true, prettyErrors: false })) {
    for (const error of doc.errors) {
      process.stderr.write(`check-yaml-keys: ${file}: ${error.message}\n`);
      failed = true;
    }
  }
}

if (failed) process.exit(1);
