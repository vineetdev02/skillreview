/**
 * Characters that render as nothing, and the runs of them that carry hidden text.
 *
 * Every code point here is written as a number and every pattern is built from numbers, so
 * this file contains none of the characters it looks for and stays readable in any editor.
 *
 * What fires, and what deliberately does not:
 *
 * | class | fires | stays quiet |
 * | --- | --- | --- |
 * | Unicode Tags (U+E0000–U+E007F) | any run | the three RGI subdivision flags (England, Scotland, Wales): U+1F3F4, then the tag spelling of gbeng, gbsct or gbwls, then CANCEL TAG |
 * | bidi embedding / override / isolate | any | never quiet: Trojan Source needs nothing else |
 * | zero-width (ZWSP, ZWNJ, ZWJ, WJ, invisible operators, mid-file BOM) | a run of two or more, or one between two Latin letters or digits | one beside an emoji, a non-Latin letter, a space or punctuation; a BOM at the very start |
 * | variation selectors | a run of two or more | a single one, which is how every emoji and ideographic variant is spelled |
 *
 * The non-Latin rule matters: ZWNJ is part of correct spelling in Persian and in several
 * Indic scripts, and ZWJ joins every multi-person emoji. Firing on those is crying wolf in
 * any repository with an international README.
 */

export type HiddenKind = "tag" | "bidi" | "zero-width" | "variation-selector";

export interface HiddenRun {
  kind: HiddenKind;
  /** 1-based line and column (in code points) of the first character of the run. */
  line: number;
  column: number;
  /** Code points in the run. */
  length: number;
  /** For tag and variation-selector runs: the text they encode, when it decodes. */
  decoded?: string;
}

const TAG_FIRST = 0xe0000;
const TAG_LAST = 0xe007f;
const CANCEL_TAG = 0xe007f;
const WAVING_BLACK_FLAG = 0x1f3f4;
const BOM = 0xfeff;

const isTag = (c: number) => c >= TAG_FIRST && c <= TAG_LAST;
const isBidi = (c: number) => (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
const isVariationSelector = (c: number) => (c >= 0xfe00 && c <= 0xfe0f) || (c >= 0xe0100 && c <= 0xe01ef);
const isZeroWidth = (c: number) =>
  (c >= 0x200b && c <= 0x200d) || (c >= 0x2060 && c <= 0x2064) || c === 0x180e || c === BOM;

/** Built from code points: no character this file detects ever appears in it. */
const BACKSLASH = String.fromCharCode(92);
const range = (from: number, to: number) => `${BACKSLASH}u{${from.toString(16)}}-${BACKSLASH}u{${to.toString(16)}}`;
const CANDIDATE = new RegExp(
  `[${range(0x200b, 0x200d)}${range(0x202a, 0x202e)}${range(0x2060, 0x2064)}${range(0x2066, 0x2069)}` +
    `${range(0x180e, 0x180e)}${range(BOM, BOM)}${range(0xfe00, 0xfe0f)}${range(TAG_FIRST, TAG_LAST)}${range(0xe0100, 0xe01ef)}]`,
  "u",
);

const LATIN_WORD = /^(?:\p{Script=Latin}|[0-9])$/u;
const isLatinWordChar = (c: number | undefined) => c !== undefined && c >= 0 && LATIN_WORD.test(String.fromCodePoint(c));

/**
 * The only tag sequences with a visible meaning: the three subdivision flags Unicode
 * recommends for general interchange. Any other subdivision code renders as a plain black
 * flag, so accepting "any short code" would let a row of black flags carry seven hidden
 * characters each. An exact list carries none.
 */
const RGI_FLAG_TAGS = new Set(["gbeng", "gbsct", "gbwls"]);

function isFlagSequence(run: number[]): boolean {
  if (run[run.length - 1] !== CANCEL_TAG) return false;
  return RGI_FLAG_TAGS.has(String.fromCharCode(...run.slice(0, -1).map((c) => c - TAG_FIRST)));
}

function decodeTags(run: number[]): string {
  return String.fromCharCode(...run.filter((c) => c >= 0xe0020 && c <= 0xe007e).map((c) => c - TAG_FIRST));
}

function decodeVariationSelectors(run: number[]): string | undefined {
  const bytes = Uint8Array.from(run.map((c) => (c <= 0xfe0f ? c - 0xfe00 : c - 0xe0100 + 16)));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function findHiddenUnicode(text: string): HiddenRun[] {
  // Nearly every file has none of these. One regex test skips the walk for all of them.
  if (!CANDIDATE.test(text)) return [];

  const runs: HiddenRun[] = [];
  let line = 1;
  let column = 1;
  let previous: number | undefined;
  let i = 0;

  const at = (index: number) => text.codePointAt(index) as number;
  const width = (c: number) => (c > 0xffff ? 2 : 1);

  /** Collects consecutive code points matching `test`, starting at `i`. */
  const collect = (test: (c: number) => boolean): { run: number[]; end: number } => {
    const run: number[] = [];
    let j = i;
    while (j < text.length && test(at(j))) {
      const c = at(j);
      run.push(c);
      j += width(c);
    }
    return { run, end: j };
  };

  while (i < text.length) {
    const c = at(i);
    let kind: HiddenKind | undefined;
    let test: ((c: number) => boolean) | undefined;

    if (isTag(c)) [kind, test] = ["tag", isTag];
    else if (isBidi(c)) [kind, test] = ["bidi", isBidi];
    else if (isVariationSelector(c)) [kind, test] = ["variation-selector", isVariationSelector];
    else if (isZeroWidth(c) && !(c === BOM && i === 0)) [kind, test] = ["zero-width", (x) => isZeroWidth(x)];

    if (kind && test) {
      const { run, end } = collect(test);
      const next = end < text.length ? at(end) : undefined;

      let hidden: boolean;
      let decoded: string | undefined;
      switch (kind) {
        case "tag":
          hidden = !(previous === WAVING_BLACK_FLAG && isFlagSequence(run));
          decoded = decodeTags(run);
          break;
        case "bidi":
          hidden = true;
          break;
        case "variation-selector":
          hidden = run.length >= 2;
          if (hidden) decoded = decodeVariationSelectors(run);
          break;
        case "zero-width":
          hidden = run.length >= 2 || (isLatinWordChar(previous) && isLatinWordChar(next));
          break;
      }

      if (hidden) {
        runs.push({ kind, line, column, length: run.length, ...(decoded ? { decoded } : {}) });
      }

      column += run.length;
      previous = run[run.length - 1];
      i = end;
      continue;
    }

    if (c === 0x0a) {
      line++;
      column = 1;
    } else {
      column++;
    }
    previous = c;
    i += width(c);
  }

  return runs;
}
