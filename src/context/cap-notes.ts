/**
 * The deterministic cap-note fence.
 *
 * The `[deterministic cap: …]` note vocabulary was owned by the (deleted)
 * confidence scorer's reason builder; the scorer is gone, but published
 * surfaces still run model-authored text through a length cut, and a cut can
 * drag an interior look-alike onto the trailing edge — complete, or truncated
 * into an unterminated fragment that still reads as the note. These fences
 * stay because the published triage reason and advisory-concern surfaces must
 * never end in a model-authored cap-note look-alike (#1166, #1268, #1269):
 * with no real cap producer left, a surviving note is by construction a
 * forgery of a ceiling that never fired.
 */

const CONFIDENCE_CAP_NOTE_TEMPLATE = "deterministic cap:";

/**
 * #1166: the note vocabulary is ACTION-OWNED — it was emitted only from the
 * structured `caps` field, never by the model. A reason that ends in a
 * look-alike tail must not survive into a published surface: the appended
 * note would sit beside the forgery, and with no cap at all the forgery would
 * stand in for a ceiling that never fired. Only the TRAILING tail is reserved
 * for the note — a look-alike in mid-sentence prose is model text, not an
 * appended note, and is left alone.
 *
 * Each trailing tail matches the note template with any casing and token
 * list: optional whitespace, `[`, `deterministic cap:`, any `]`-free content,
 * `]`. The backward scan keeps a tail-crowded answer from going quadratic —
 * the reason arrives unbounded from a transport response, where every earlier
 * step is a single linear pass — and `]`/`[` handling mirrors the template's
 * own `[^]]`-content rule.
 */
export function stripConfidenceCapNoteTails(reason: string): string {
  let end = reason.length;
  for (;;) {
    let at = end;
    while (at > 0 && /\s/.test(reason[at - 1]!)) at -= 1;
    if (at === 0 || reason[at - 1] !== "]") break;
    at -= 1; // the trailing bracket of a candidate tail
    // Walk backward through the candidate's content for the template
    // start. Content forbids `]` exactly like the note template does; a
    // `[` may appear inside it, so the template literal decides.
    let tailStart = -1;
    let probe = at - 1;
    while (probe >= 0) {
      const char = reason.charCodeAt(probe);
      if (char === 0x5d /* ] */) break;
      if (char === 0x5b /* [ */
        && reason.slice(probe + 1, probe + 1 + CONFIDENCE_CAP_NOTE_TEMPLATE.length).toLowerCase()
          === CONFIDENCE_CAP_NOTE_TEMPLATE) {
        tailStart = probe;
        break;
      }
      probe -= 1;
    }
    if (tailStart < 0) break;
    while (tailStart > 0 && /\s/.test(reason[tailStart - 1]!)) tailStart -= 1;
    end = tailStart;
  }
  return reason.slice(0, end);
}

/**
 * #1166: strip the cap-note look-alikes a LENGTH CUT can reveal at the
 * trailing edge. The mid-answer pass above removes look-alike tails from the
 * model's raw answer, but a bound — a surface's own char ceiling — can pull
 * an INTERIOR look-alike onto the trailing edge, either complete or truncated
 * into an unterminated fragment that still reads as the note
 * (`… [deterministic cap: yyy`). Post-bound text is inside the documented
 * bound, so a plain regex pass stays linear; the loop re-runs the complete
 * strip because removing one fragment can reveal another.
 */
const CONFIDENCE_TRUNCATED_CAP_NOTE_RE = new RegExp(`\\[${CONFIDENCE_CAP_NOTE_TEMPLATE}[^\\]]*$`, "i");

export function stripRevealedCapNoteTails(reason: string): string {
  let text = stripConfidenceCapNoteTails(reason);
  for (;;) {
    const match = CONFIDENCE_TRUNCATED_CAP_NOTE_RE.exec(text);
    if (match === null) return text.trimEnd();
    text = stripConfidenceCapNoteTails(text.slice(0, match.index));
  }
}