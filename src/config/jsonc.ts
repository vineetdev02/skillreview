/**
 * JSON with the two things editors actually write: comments and trailing
 * commas. VS Code documents `mcp.json` as commented JSON and ships its own
 * default file with comments in it, so a strict `JSON.parse` fails on a
 * perfectly valid config. Cursor and Claude Desktop write plain JSON, which
 * this also reads.
 *
 * The stripper is a scanner rather than a regex because a regex cannot tell a
 * comment from the same characters inside a string — `{"url": "https://x"}`
 * has a `//` in it, and naive stripping turns a valid config into a parse
 * error pointing at the wrong line.
 */

export class ConfigParseError extends Error {
  constructor(
    message: string,
    readonly file: string,
  ) {
    super(message);
  }
}

/** Removes comments and trailing commas, preserving byte offsets where possible. */
export function stripJsonc(text: string): string {
  let out = "";
  let index = 0;

  while (index < text.length) {
    const char = text[index] as string;

    if (char === '"') {
      const start = index;
      index += 1;
      while (index < text.length) {
        const inner = text[index] as string;
        // A backslash escapes the next character, including another backslash,
        // so `"a\\"` ends at the quote and `"a\""` does not.
        if (inner === "\\") {
          index += 2;
          continue;
        }
        if (inner === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      out += text.slice(start, index);
      continue;
    }

    if (char === "/" && text[index + 1] === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      continue;
    }

    if (char === "/" && text[index + 1] === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index += 1;
      index += 2;
      continue;
    }

    out += char;
    index += 1;
  }

  // Trailing commas, now that no comma inside a string can be confused for one:
  // the pass above copied strings through verbatim, so this only sees structure.
  return removeTrailingCommas(out);
}

function removeTrailingCommas(text: string): string {
  let out = "";
  let index = 0;

  while (index < text.length) {
    const char = text[index] as string;

    if (char === '"') {
      const start = index;
      index += 1;
      while (index < text.length) {
        const inner = text[index] as string;
        if (inner === "\\") {
          index += 2;
          continue;
        }
        if (inner === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      out += text.slice(start, index);
      continue;
    }

    if (char === ",") {
      let lookahead = index + 1;
      while (lookahead < text.length && /\s/.test(text[lookahead] as string)) lookahead += 1;
      const next = text[lookahead];
      if (next === "}" || next === "]") {
        // Drop the comma, keep the whitespace so line numbers survive.
        out += text.slice(index + 1, lookahead);
        index = lookahead;
        continue;
      }
    }

    out += char;
    index += 1;
  }

  return out;
}

/** Parses commented JSON, reporting the file in the error rather than a bare position. */
export function parseJsonc(text: string, file: string): unknown {
  // A byte-order mark is invisible in an editor and fatal to JSON.parse.
  const cleaned = stripJsonc(text.replace(/^\uFEFF/, ""));
  try {
    return JSON.parse(cleaned) as unknown;
  } catch (error) {
    throw new ConfigParseError(`${file}: ${(error as Error).message}`, file);
  }
}
