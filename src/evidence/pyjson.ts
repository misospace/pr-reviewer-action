/** Python value semantics for the evidence-provider and SARIF ports (#706
 * PR 5a). `scripts/run_evidence_providers.py` and `pr_reviewer/sarif.py`
 * decode untrusted JSON with `json.loads`, branch on `isinstance(x, int)`,
 * stringify with `str()`, and persist with `json.dumps(indent=2,
 * ensure_ascii=False)`. `JSON.parse` cannot reproduce that: it folds `12.0`
 * into `12`, rejects `NaN`/`Infinity`, loses big-integer digits, and throws
 * differently worded errors that v2 renders verbatim into the artifacts.
 *
 * So this module carries a `PyFloat` box that keeps float-ness through the
 * pipeline (every plain JS `number` a decoded value holds is an int; unsafe
 * ints are `bigint`), and the `str()`, truthiness, and `json.dumps` helpers
 * the ports need (strip lives in `platform/py`). Pure data transforms: no
 * I/O, no process, no network. */

// ── Values ────────────────────────────────────────────────────────────────

/** A Python `float` decoded from JSON (or produced by the port). */
export class PyFloat {
  constructor(readonly value: number) {}

  toString(): string {
    return pyFloatRepr(this.value);
  }
}

export function isPyDict(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof PyFloat);
}

function floatValueOf(value: unknown): number | null {
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "number" && !Number.isInteger(value)) return value;
  return null;
}

// ── repr / str ────────────────────────────────────────────────────────────

/** `float.__repr__`: shortest round-trip digits, scientific outside
 * [1e-4, 1e16), always a `.0` on integral values. */
export function pyFloatRepr(value: number): string {
  if (Number.isNaN(value)) return "nan";
  if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf";
  if (value === 0) return Object.is(value, -0) ? "-0.0" : "0.0";
  const [mantissa, expText] = value.toExponential().split("e") as [string, string];
  const exponent = Number(expText);
  const negative = mantissa.startsWith("-");
  const digits = mantissa.replace("-", "").replace(".", "");
  const sign = negative ? "-" : "";
  if (exponent < -4 || exponent >= 16) {
    const frac = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    const expSign = exponent < 0 ? "-" : "+";
    return `${sign}${frac}e${expSign}${String(Math.abs(exponent)).padStart(2, "0")}`;
  }
  if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;
  const intPart = digits.slice(0, exponent + 1).padEnd(exponent + 1, "0");
  const fracPart = digits.slice(exponent + 1);
  return `${sign}${intPart}.${fracPart || "0"}`;
}

// `str.isprintable()` is false for these categories (space excepted).
const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

/** `repr(str)`. */
export function pyReprStr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) as number;
    if (ch === "\\") out += "\\\\";
    else if (ch === quote) out += `\\${quote}`;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch !== " " && NON_PRINTABLE.test(ch)) {
      if (code <= 0xff) out += `\\x${code.toString(16).padStart(2, "0")}`;
      else if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, "0")}`;
      else out += `\\U${code.toString(16).padStart(8, "0")}`;
    } else out += ch;
  }
  return `${quote}${out}${quote}`;
}

function pyRepr(value: unknown): string {
  if (typeof value === "string") return pyReprStr(value);
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (isPyDict(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pyReprStr(key)}: ${pyRepr(item)}`).join(", ")}}`;
  }
  return pyStr(value);
}

/** `str(value)` for a decoded JSON value. */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "string") return value;
  if (typeof value === "bigint") return value.toString();
  const float = floatValueOf(value);
  if (float !== null) return pyFloatRepr(float);
  if (typeof value === "number") return String(value);
  return pyRepr(value);
}

/** Python truthiness of a decoded JSON value. */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === "") return false;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "bigint") return value !== 0n;
  if (value instanceof PyFloat) return value.value !== 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isPyDict(value)) return Object.keys(value).length > 0;
  return true;
}

// ── json.dumps(indent=2, ensure_ascii=False) ──────────────────────────────

function escapeJsonString(text: string): string {
  let out = "";
  for (let idx = 0; idx < text.length; idx += 1) {
    const ch = text[idx] as string;
    const code = text.charCodeAt(idx);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return out;
}

function dumpFloat(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
  return pyFloatRepr(value);
}

function encodeValue(value: unknown, level: number): string {
  const pad = "  ".repeat(level + 1);
  const closePad = "  ".repeat(level);
  if (value === null || value === undefined) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "string") return `"${escapeJsonString(value)}"`;
  if (typeof value === "bigint") return value.toString();
  const float = floatValueOf(value);
  if (float !== null) return dumpFloat(float);
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[\n${value.map((item) => `${pad}${encodeValue(item, level + 1)}`).join(",\n")}\n${closePad}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    return `{\n${entries.map(([key, item]) => `${pad}"${escapeJsonString(key)}": ${encodeValue(item, level + 1)}`).join(",\n")}\n${closePad}}`;
  }
  throw new TypeError(`pyJsonDumps: unsupported value ${typeof value}`);
}

/** `json.dumps(value, indent=2, ensure_ascii=False)`, insertion order. */
export function pyJsonDumps(value: unknown): string {
  return encodeValue(value, 0);
}
