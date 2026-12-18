import { isMap, isScalar, LineCounter, parseDocument, type YAMLMap } from "yaml";
import { redactSourceText, redactText, SECRET_KEY_ALTERNATION } from "../context/redact.js";

export const COMPARISON_BYTES = 200_000;
const MAX_MAP_KEYS = 2_048;
const MAX_TOTAL_KEYS = 4_096;
const SECRET_KEY_NAME_RE = new RegExp(SECRET_KEY_ALTERNATION, "i");

function keys(map: YAMLMap, lines: LineCounter, budget: { remaining: number }) {
  if (map.anchor || map.tag || map.items.length > MAX_MAP_KEYS || map.items.length > budget.remaining) return null;
  budget.remaining -= map.items.length;
  const result = new Map<string, number>();
  for (const { key } of map.items) {
    if (!isScalar(key) || key.anchor || key.tag || typeof key.value !== "string" || !key.range || key.value === "<<" || result.has(key.value)) return null;
    result.set(key.value, lines.linePos(key.range[0]).line);
  }
  return result;
}

function groups(text: string, json: boolean) {
  if (Buffer.byteLength(text) > COMPARISON_BYTES || /[\u0000\ufffd]|\r(?!\n)/.test(text)) return null;
  if (json) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    } catch {
      return null;
    }
  }
  const lines = new LineCounter();
  // Check uniqueness only at the two levels we inspect. Never expand aliases.
  const doc = parseDocument(text, { lineCounter: lines, uniqueKeys: false, prettyErrors: false, logLevel: "error" });
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)) return null;
  const budget = { remaining: MAX_TOTAL_KEYS };
  if (!keys(doc.contents, lines, budget)) return null;
  const result = new Map<string, Map<string, number> | null>();
  for (const { key, value } of doc.contents.items) {
    if (isScalar(key)) result.set(String(key.value), isMap(value) ? keys(value, lines, budget) : null);
  }
  return result;
}

function visible(name: string) {
  return /^[a-zA-Z0-9@_.:/-]{1,96}$/.test(name) && !SECRET_KEY_NAME_RE.test(name) && redactText(name) === name && redactSourceText(name) === name;
}

function difference(source: Map<string, number>, other: Map<string, number>) {
  const examples: { key: string; line: number }[] = [];
  let count = 0;
  for (const [key, line] of source) {
    if (other.has(key)) continue;
    count++;
    if (examples.length < 8 && visible(key)) examples.push({ key, line });
  }
  return { count, examples };
}

export function compareMappingKeys(ref: string, head: string, json: boolean) {
  const before = groups(ref, json);
  const after = groups(head, json);
  if (!before || !after) return undefined;
  const changes = [];
  const empty = new Map<string, number>();
  for (const group of new Set([...before.keys(), ...after.keys()])) {
    // An absent mapping is empty. An unreadable or non-mapping value is unknown.
    const oldKeys = before.has(group) ? before.get(group) : empty;
    const newKeys = after.has(group) ? after.get(group) : empty;
    if (!oldKeys || !newKeys || !visible(group)) continue;
    const removed = difference(oldKeys, newKeys);
    const added = difference(newKeys, oldKeys);
    if (removed.count || added.count) {
      changes.push({ group, refCount: oldKeys.size, headCount: newKeys.size, removed, added });
      if (changes.length > 8) return undefined;
    }
  }
  return changes.length ? changes : undefined;
}
