/**
 * The parts of a SKILL.md, a command file or an agent file that change what runs: the
 * `allowed-tools` and `hooks` frontmatter keys, and inline shell in the body.
 *
 * There is no YAML parser here, deliberately. The family's zero-dependency rule rules one
 * out, and the rules do not need one:
 *
 * - `hooks:` is judged as a block of text, from the key to the next top-level key. Whatever
 *   YAML syntax a command hides behind (a flow map, a block scalar, a quoted string with
 *   escapes), it is inside that block. The block is scanned raw and again with YAML
 *   double-quote escapes decoded, so `\x63url` is read as `curl`.
 * - `allowed-tools:` is a short value, a space- or comma-separated string, or a list.
 */

export interface Parts {
  /** Frontmatter text without the `---` fences, or undefined when there is none. */
  frontmatter?: string;
  /** Line number of the first frontmatter line. */
  frontmatterLine: number;
  body: string;
  /** Line number of the first body line. */
  bodyLine: number;
}

export function splitFrontmatter(text: string): Parts {
  // A leading BOM is ordinary; it does not stop the fence from being the first line.
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = source.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { frontmatterLine: 0, body: text, bodyLine: 1 };

  const end = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
  if (end < 0) return { frontmatterLine: 0, body: text, bodyLine: 1 };

  return {
    frontmatter: lines.slice(1, end).join("\n"),
    frontmatterLine: 2,
    body: lines.slice(end + 1).join("\n"),
    bodyLine: end + 2,
  };
}

/** Lines from a top-level key to the next top-level key, with the key's line number. */
export function topLevelBlock(frontmatter: string, key: string): { text: string; line: number } | undefined {
  const lines = frontmatter.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^${key}\\s*:`).test(line));
  if (start < 0) return undefined;

  let end = start + 1;
  while (end < lines.length && (/^\s/.test(lines[end] as string) || (lines[end] as string).trim() === "" || /^-/.test(lines[end] as string))) {
    end++;
  }
  return { text: lines.slice(start, end).join("\n"), line: start + 1 };
}

/** `allowed-tools` as a list of tool patterns, whichever way it was written. */
export function allowedTools(frontmatter: string): string[] {
  const block = topLevelBlock(frontmatter, "allowed-tools");
  if (!block) return [];

  const [first, ...rest] = block.text.split("\n");
  const inline = (first as string).replace(/^allowed-tools\s*:\s*/, "").trim();
  const values: string[] = [];

  if (inline.startsWith("[")) {
    values.push(...inline.replace(/^\[|\]$/g, "").split(","));
  } else if (inline.length > 0) {
    // Split on commas and on spaces that are not inside a pattern's parentheses.
    values.push(...(inline.replace(/^["']|["']$/g, "").match(/[^\s,(]+(?:\([^)]*\))?/g) ?? []));
  }
  for (const line of rest) {
    const item = line.match(/^\s*-\s*(.+)$/);
    if (item) values.push(item[1] as string);
  }
  return values.map((v) => v.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
}

const BACKSLASH = String.fromCharCode(92);
const YAML_ESCAPE = new RegExp(
  `${BACKSLASH}${BACKSLASH}(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|(.))`,
  "g",
);
const SIMPLE_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", '"': '"', "/": "/", " ": " " };
SIMPLE_ESCAPES[BACKSLASH] = BACKSLASH;

/** Decodes the escapes YAML allows in double-quoted strings. */
export function decodeYamlEscapes(text: string): string {
  return text.replace(YAML_ESCAPE, (whole, x: string, u: string, big: string, other: string) => {
    const hex = x ?? u ?? big;
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return SIMPLE_ESCAPES[other] ?? whole;
  });
}

export interface InlineShell {
  command: string;
  line: number;
}

/**
 * Shell the harness runs when the skill is invoked, before the model reads the text:
 * `` !`command` `` anywhere in a line, and fenced blocks opened with ` ```! `.
 */
export function inlineShell(body: string, bodyLine: number): InlineShell[] {
  const found: InlineShell[] = [];
  const lines = body.split(/\r?\n/);
  let fence: { start: number; lines: string[] } | undefined;

  lines.forEach((line, i) => {
    const lineNumber = bodyLine + i;
    if (fence) {
      if (/^\s*```\s*$/.test(line)) {
        found.push({ command: fence.lines.join("\n"), line: fence.start });
        fence = undefined;
      } else {
        fence.lines.push(line);
      }
      return;
    }
    if (/^\s*```!/.test(line)) {
      fence = { start: lineNumber, lines: [] };
      return;
    }
    for (const match of line.matchAll(/!`([^`]+)`/g)) found.push({ command: match[1] as string, line: lineNumber });
  });

  if (fence) found.push({ command: fence.lines.join("\n"), line: fence.start });
  return found;
}
