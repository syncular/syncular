/**
 * The JSON validity rule (SPEC.md Conventions): the one definition of a valid
 * JSON document for envelope `json` fields, push-payload `json` columns and
 * `blob_ref` values. The Rust core (`ssp2::primitives::parse_json_document`)
 * accepts exactly the same documents.
 */
import { invalidInput } from './errors';

const MAX_DEPTH = 64;

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/**
 * Parse `raw` as a JSON document under the validity rule, which is defined on
 * the raw text: RFC 8259, at most 64 nested containers anywhere in the text,
 * every number token a finite binary64, no U+0000 and no unpaired surrogate in
 * any string token (key or value), written literally or as a `\u` escape.
 * `JSON.parse` drops values shadowed by a duplicate key, so one lexical pass
 * over the text checks what the parser cannot see. A violation throws
 * `DecodeError` (`sync.invalid_request`); `what` names the field in the
 * message.
 */
export function parseJsonDocument(raw: string, what: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw invalidInput(`${what} does not parse as a JSON document`);
  }
  let depth = 0;
  // JSON.parse has checked the grammar. Scan the original tokens, including
  // those shadowed by duplicate keys.
  for (let at = 0; at < raw.length;) {
    const head = raw[at++];
    if (head === '[' || head === '{') {
      if (++depth > MAX_DEPTH) {
        throw invalidInput(`${what} nests deeper than ${MAX_DEPTH} containers`);
      }
    } else if (head === ']' || head === '}') {
      depth--;
    } else if (head === '"') {
      let needsLowSurrogate = false;
      while (true) {
        let code = raw.charCodeAt(at++);
        const end = code === 34;
        // Consume an escape as one UTF-16 code unit. Only \u escapes
        // can produce a NUL or a surrogate.
        if (code === 92 && raw[at++] === 'u') {
          code = 0;
          for (let stop = at + 4; at < stop;) {
            const hex = raw.charCodeAt(at++);
            code = (code << 4) | (hex <= 57 ? hex - 48 : (hex | 32) - 87);
          }
        }
        if (
          code === 0 ||
          needsLowSurrogate !== (code >= 0xdc00 && code <= 0xdfff)
        ) {
          throw invalidInput(
            `${what} holds a string with U+0000 or an unpaired surrogate`,
          );
        }
        if (end) break;
        needsLowSurrogate = code >= 0xd800 && code <= 0xdbff;
      }
    } else if (head === '-' || isDigit(raw.charCodeAt(at - 1))) {
      const start = at - 1;
      while (isDigit(raw.charCodeAt(at)) || raw[at] === '.') at++;
      const significandLength = at - start;
      let exponent = 0;
      if (raw[at] === 'e' || raw[at] === 'E') {
        at++;
        const negative = raw[at] === '-';
        if (negative || raw[at] === '+') at++;
        for (; isDigit(raw.charCodeAt(at)); at++) {
          if (!negative) exponent = exponent * 10 + raw.charCodeAt(at) - 48;
        }
      }
      // A token with at most 308 integer digits after shifting the decimal
      // point is finite. Convert only candidates, using binary64 rounding.
      if (
        significandLength + exponent > 308 &&
        !Number.isFinite(Number(raw.slice(start, at)))
      ) {
        throw invalidInput(`${what} holds a number outside finite binary64`);
      }
    }
  }
  return value;
}
