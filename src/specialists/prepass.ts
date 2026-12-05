/** Shared bounded pre-pass message assembly for the two optional
 * specialist-format pre-passes: claim falsification (#785, `src/claims/`)
 * and derived architectural obligations (#1448, `src/derived/`). Both build
 * the same user message — a fixed untrusted-data prefix, a title line, a
 * fenced bounded PR body, a fenced changed-file list, and a fenced diff
 * clipped to a byte budget — and both normalize model-returned fields the
 * same way, so the construction lives here ONCE: under identical inputs the
 * two lanes emit byte-identical messages, and the diff-clipping contract
 * (`fitUtf8`) is a single definition. Pure string/byte work: no transport,
 * no I/O.
 */

import { escapeControlChars, fenced, MAX_FENCE_BYTES } from "../context/fence.js";

const MAX_BODY_CHARS = 4000;
const MAX_FILE_NAMES = 200;

function fitUtf8(text: string, maxBytes: number): [string, boolean] {
  const raw = Buffer.from(text, "utf8");
  if (raw.length <= maxBytes) return [text, false];
  const clipped = raw.subarray(0, Math.max(maxBytes, 0));
  const newline = clipped.lastIndexOf(0x0a);
  const cut = newline > 0 ? clipped.subarray(0, newline) : clipped;
  return [cut.toString("utf8"), true];
}

export function changedFileNames(filesPayload: unknown): string[] {
  const names: string[] = [];
  const entries = Array.isArray(filesPayload) ? filesPayload : [];
  for (const entry of entries) {
    const name =
      entry && typeof entry === "object" && !Array.isArray(entry)
        ? ((entry as Record<string, unknown>).filename ?? (entry as Record<string, unknown>).path)
        : entry;
    if (typeof name === "string" && name && !names.includes(name)) names.push(name);
    if (names.length >= MAX_FILE_NAMES) break;
  }
  return names;
}

/** Strip control characters, trim, and bound one model-returned field. */
export function field(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, limit);
}

/** The pre-pass user message and whether the diff was clipped to fit. The
 * prefix is the lane's own untrusted-data framing — static text only. */
export function buildPrepassUserMessage(
  untrustedPrefix: string,
  input: {
    title: string;
    body: string;
    files: string[];
    diff: string;
    maxBytes?: number;
  },
): [string, boolean] {
  const maxBytes = input.maxBytes ?? 48000;
  const head = [
    untrustedPrefix,
    "",
    "PR title: " + escapeControlChars(input.title || ""),
    "",
    fenced("PR body:", (input.body || "").slice(0, MAX_BODY_CHARS)),
    "",
    fenced("Changed files:", input.files.map((n) => escapeControlChars(n)).join("\n") || "(none)"),
    "",
  ];
  const prefix = head.join("\n");
  const marker = "\n[diff truncated]";
  const overhead =
    Buffer.byteLength(prefix, "utf8") + Buffer.byteLength("PR diff:\n", "utf8") + 2 * (MAX_FENCE_BYTES + 1) + Buffer.byteLength(marker, "utf8") + 1;
  const [diffText, clipped] = fitUtf8(input.diff || "", Math.max(maxBytes - overhead, 0));
  const finalDiff = clipped ? diffText + marker : diffText;
  return [prefix + fenced("PR diff:", finalDiff || "(empty)") + "\n", clipped];
}
