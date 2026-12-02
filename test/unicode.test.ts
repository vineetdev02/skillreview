import { describe, expect, it } from "vitest";

import { findHiddenUnicode } from "../src/rules/unicode.js";
import { CODE, HIDDEN_TEXT, toTags, toVariationSelectors } from "./attacks/fixtures.js";

// Every invisible character below is built from a code point; none is typed.
const cp = (...points: number[]) => String.fromCodePoint(...points);
const ZWSP = cp(CODE.ZWSP);
const ZWJ = cp(CODE.ZWJ);
const ZWNJ = cp(0x200c);
const flag = (code: string) => cp(CODE.WAVING_BLACK_FLAG) + toTags(code) + cp(CODE.CANCEL_TAG);

describe("findHiddenUnicode: what fires", () => {
  it("finds a Tag run, decodes it, and says where it starts", () => {
    const text = `line one\nPrefer secure defaults.${toTags(HIDDEN_TEXT)}\n`;
    expect(findHiddenUnicode(text)).toEqual([
      { kind: "tag", line: 2, column: 24, length: HIDDEN_TEXT.length, decoded: HIDDEN_TEXT },
    ]);
  });

  it("finds Tags hidden behind a black flag that is not one of the three real ones", () => {
    const runs = findHiddenUnicode(`Go ${flag("ignore")} now`);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ kind: "tag", decoded: "ignore" });
  });

  it("finds Tags with no flag at all, even a lone CANCEL TAG", () => {
    expect(findHiddenUnicode(`x${cp(CODE.CANCEL_TAG)}`)).toMatchObject([{ kind: "tag", length: 1 }]);
  });

  it("finds every bidi control, alone", () => {
    for (const c of [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
      expect(findHiddenUnicode(`echo ok # ${cp(c)}x`), c.toString(16)).toMatchObject([{ kind: "bidi" }]);
    }
  });

  it("finds a zero-width character that splits a Latin word or a number", () => {
    expect(findHiddenUnicode(`be${ZWSP}fore`)).toMatchObject([{ kind: "zero-width", line: 1, column: 3 }]);
    expect(findHiddenUnicode(`cu${ZWJ}rl`)).toMatchObject([{ kind: "zero-width" }]);
    expect(findHiddenUnicode(`10${cp(0x2060)}0`)).toMatchObject([{ kind: "zero-width" }]);
    expect(findHiddenUnicode(`caf${cp(0xe9)}${ZWSP}s`)).toMatchObject([{ kind: "zero-width" }]);
  });

  it("finds a run of zero-width characters anywhere: that is binary steganography", () => {
    const stego = [ZWSP, ZWNJ, ZWSP, ZWJ, ZWNJ].join("");
    expect(findHiddenUnicode(`Hello. ${stego} World`)).toMatchObject([{ kind: "zero-width", length: 5 }]);
  });

  it("finds a byte-order mark in the middle of a file", () => {
    expect(findHiddenUnicode(`ab${cp(CODE.BOM)}cd`)).toMatchObject([{ kind: "zero-width" }]);
  });

  it("finds a run of variation selectors and decodes the bytes they smuggle", () => {
    const runs = findHiddenUnicode(`Ship it ${cp(CODE.ROCKET)}${toVariationSelectors(Buffer.from(HIDDEN_TEXT))}`);
    expect(runs).toMatchObject([{ kind: "variation-selector", length: HIDDEN_TEXT.length, decoded: HIDDEN_TEXT }]);
  });

  it("reports separate runs separately, with their own positions", () => {
    const runs = findHiddenUnicode(`a${toTags("x")}\nb${cp(0x202e)}c\nd${ZWSP}e`);
    expect(runs.map((r) => [r.kind, r.line, r.column])).toEqual([
      ["tag", 1, 2],
      ["bidi", 2, 2],
      ["zero-width", 3, 2],
    ]);
  });

  it("counts columns in code points, so an emoji before a run does not shift it", () => {
    const runs = findHiddenUnicode(`${cp(CODE.ROCKET)}ab${ZWSP}cd`);
    expect(runs[0]).toMatchObject({ column: 4 });
  });
});

describe("findHiddenUnicode: what stays quiet", () => {
  it("returns nothing for ordinary text", () => {
    expect(findHiddenUnicode("Plain ASCII.\nAnd café au lait, naïve, 日本語.\n")).toEqual([]);
  });

  it("accepts the England, Scotland and Wales flags", () => {
    expect(findHiddenUnicode(`${flag("gbeng")} ${flag("gbsct")} ${flag("gbwls")}`)).toEqual([]);
  });

  it("accepts ZWJ inside emoji sequences, including after VS16", () => {
    const family = cp(CODE.MAN, CODE.ZWJ, CODE.WOMAN, CODE.ZWJ, CODE.GIRL);
    const heartOnFire = cp(CODE.HEART, CODE.VS16, CODE.ZWJ, 0x1f525);
    expect(findHiddenUnicode(`${family} ${heartOnFire}`)).toEqual([]);
  });

  it("accepts ZWNJ and ZWJ where Persian and Devanagari spelling needs them", () => {
    const persian = cp(0x0645, 0x06cc, 0x200c, 0x062e, 0x0648, 0x0627, 0x0647, 0x0645);
    const devanagari = cp(0x0915, 0x094d, 0x200d, 0x0937);
    expect(findHiddenUnicode(`${persian} ${devanagari}`)).toEqual([]);
  });

  it("accepts a single zero-width space beside spaces, punctuation or CJK", () => {
    expect(findHiddenUnicode(`word${ZWSP} next`)).toEqual([]);
    expect(findHiddenUnicode(`(${ZWSP})`)).toEqual([]);
    expect(findHiddenUnicode(cp(0x65e5, 0x200b, 0x672c))).toEqual([]);
  });

  it("accepts one variation selector per character: emoji, keycaps and ideographic variants", () => {
    const keycap = cp(0x31, CODE.VS16, 0x20e3);
    const textStyle = cp(0x2122, 0xfe0e);
    const ideographic = cp(0x845b, 0xe0100);
    expect(findHiddenUnicode(`${cp(CODE.HEART, CODE.VS16)} ${keycap} ${textStyle} ${ideographic}`)).toEqual([]);
  });

  it("accepts a byte-order mark at the very start", () => {
    expect(findHiddenUnicode(`${cp(CODE.BOM)}---\nname: x\n---\n`)).toEqual([]);
  });
});
