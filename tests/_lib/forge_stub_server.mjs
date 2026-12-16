#!/usr/bin/env node
// Stub of the forge REST API for the shell suites: serves the endpoints the
// node forge CLI calls and records requests as JSON lines.
import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const DEFAULT_STATE = {
  commit_pulls: {},
  labels: {},
  releases: [],
  open_prs: {},
  tag_refs: {},
  commit_parents: {},
  fail_paths: [],
  reflect_token: false,
  malformed_status_paths: [],
  next_pr_number: 900,
};

function loadState(path) {
  const state = { ...DEFAULT_STATE };
  if (!path || !existsSync(path)) return state;
  try {
    const payload = JSON.parse(readFileSync(path, "utf8"));
    if (payload && typeof payload === "object" && !Array.isArray(payload)) Object.assign(state, payload);
  } catch {
    // keep defaults
  }
  return state;
}

function saveState(path, state) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(state, null, 2));
  renameSync(`${path}.tmp`, path);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const name = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out[name] = next;
        i += 1;
      } else {
        out[name] = true;
      }
    } else {
      out._.push(token);
    }
  }
  return out;
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function serve(args) {
  const statePath = args.state || "";
  const logPath = args.log || "";
  const portFile = args["port-file"] || "";
  let state = loadState(statePath);
  const save = () => saveState(statePath, state);
  const record = (entry) => {
    if (logPath) appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
  };

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        headers[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : (value ?? "");
      }
      record({
        method: req.method,
        path: parsed.pathname,
        query: parsed.search.replace(/^\?/, ""),
        headers,
        body,
      });
      state = loadState(statePath);
      for (const fragment of state.fail_paths || []) {
        if (fragment && parsed.pathname.includes(fragment)) {
          const reflected = headers.authorization || "";
          if (state.reflect_token) send(res, 500, { message: `bad token ${reflected}` });
          else send(res, 500, { message: "stub failure" });
          return;
        }
      }
      const match = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(parsed.pathname);
      if (!match) {
        send(res, 404, { message: "Not Found" });
        return;
      }
      const rest = match[3] || "";
      const query = Object.fromEntries(parsed.searchParams.entries());
      let m;
      if ((m = /^\/commits\/([^/]+)\/pulls$/.exec(rest)) && req.method === "GET") {
        const number = (state.commit_pulls || {})[m[1]];
        send(res, 200, number === undefined ? [] : [{ number }]);
        return;
      }
      if ((m = /^\/issues\/([^/]+)\/labels\/(.+)$/.exec(rest)) && req.method === "DELETE") {
        const number = m[1];
        const name = decodeURIComponent(m[2]);
        const labels = [...((state.labels || {})[number] || [])];
        if (!labels.includes(name)) {
          send(res, 404, { message: "Not Found" });
          return;
        }
        labels.splice(labels.indexOf(name), 1);
        state.labels = { ...(state.labels || {}), [number]: labels };
        save();
        send(res, 200, labels);
        return;
      }
      if ((m = /^\/issues\/([^/]+)\/labels$/.exec(rest)) && req.method === "GET") {
        const labels = (state.labels || {})[m[1]] || [];
        send(res, 200, labels.map((name) => ({ name })));
        return;
      }
      if ((m = /^\/issues\/([^/]+)\/labels$/.exec(rest)) && req.method === "POST") {
        let payload;
        try {
          payload = body ? JSON.parse(body) : {};
        } catch {
          send(res, 400, { message: "invalid JSON" });
          return;
        }
        const added = payload && typeof payload === "object" ? payload.labels : null;
        if (!Array.isArray(added)) {
          send(res, 422, { message: "labels must be a list" });
          return;
        }
        const labels = [...((state.labels || {})[m[1]] || [])];
        for (const name of added) {
          if (typeof name === "string" && !labels.includes(name)) labels.push(name);
        }
        state.labels = { ...(state.labels || {}), [m[1]]: labels };
        save();
        send(res, 200, labels.map((name) => ({ name })));
        return;
      }
      if ((m = /^\/releases\/tags\/(.+)$/.exec(rest)) && req.method === "GET") {
        const tag = m[1];
        if ((state.releases || []).includes(tag)) {
          send(res, 200, { tag_name: tag, html_url: `http://127.0.0.1/${match[1]}/${match[2]}/releases/tag/${tag}` });
        } else {
          send(res, 404, { message: "Not Found" });
        }
        return;
      }
      if (rest === "/releases" && req.method === "POST") {
        let payload;
        try {
          payload = body ? JSON.parse(body) : {};
        } catch {
          send(res, 400, { message: "invalid JSON" });
          return;
        }
        const tag = payload && typeof payload === "object" ? payload.tag_name : null;
        if (typeof tag !== "string" || !tag) {
          send(res, 422, { message: "tag_name is required" });
          return;
        }
        const releases = [...(state.releases || [])];
        if (!releases.includes(tag)) releases.push(tag);
        state.releases = releases;
        save();
        send(res, 201, { tag_name: tag, html_url: `http://127.0.0.1/${match[1]}/${match[2]}/releases/tag/${tag}` });
        return;
      }
      if (rest === "/pulls" && req.method === "GET") {
        const head = query.head || "";
        const branch = head.includes(":") ? head.slice(head.indexOf(":") + 1) : head;
        const number = (state.open_prs || {})[branch];
        send(res, 200, number === undefined ? [] : [{ number }]);
        return;
      }
      if (rest === "/pulls" && req.method === "POST") {
        const number = Number(state.next_pr_number || 900);
        state.next_pr_number = number + 1;
        save();
        send(res, 201, { number, html_url: `http://127.0.0.1/${match[1]}/${match[2]}/pull/${number}` });
        return;
      }
      if ((m = /^\/git\/ref\/tags\/(.+)$/.exec(rest)) && req.method === "GET") {
        const sha = (state.tag_refs || {})[m[1]];
        if (sha === undefined) send(res, 404, { message: "Not Found" });
        else send(res, 200, { ref: `refs/tags/${m[1]}`, object: { sha, type: "commit" } });
        return;
      }
      if ((m = /^\/git\/commits\/([^/]+)$/.exec(rest)) && req.method === "GET") {
        const parents = (state.commit_parents || {})[m[1]];
        if (parents === undefined) send(res, 404, { message: "Not Found" });
        else if (parents === "") send(res, 200, { sha: m[1], parents: [] });
        else send(res, 200, { sha: m[1], parents: [{ sha: parents }] });
        return;
      }
      send(res, 404, { message: "Not Found" });
    });
  });

  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    if (portFile) {
      mkdirSync(dirname(portFile), { recursive: true });
      writeFileSync(portFile, String(port), "utf8");
    }
    process.stdout.write(`forge stub listening on http://127.0.0.1:${port}\n`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

function dump(args) {
  const logPath = args.log;
  if (!logPath || !existsSync(logPath)) return;
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    const method = entry.method || "";
    const path = entry.path || "";
    if (args.method && method !== args.method) continue;
    if (args["path-contains"] && !path.includes(args["path-contains"])) continue;
    const body = entry.body || "";
    process.stdout.write(`${method} ${path} ${body}`.trimEnd() + "\n");
  }
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0];
if (command === "serve") serve(args);
else if (command === "dump") dump(args);
else {
  process.stderr.write("usage: forge_stub_server.mjs serve|dump\n");
  process.exit(2);
}
