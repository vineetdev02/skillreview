import { describe, expect, it } from "vitest";

import { parseJsonc, stripJsonc } from "../src/config/jsonc.js";

describe("stripJsonc", () => {
  it("removes line and block comments", () => {
    const text = `{
      // a line comment
      "a": 1, /* inline */
      /* a
         block */
      "b": 2
    }`;
    expect(JSON.parse(stripJsonc(text))).toEqual({ a: 1, b: 2 });
  });

  it("leaves a // inside a string alone", () => {
    // The reason this is a scanner and not a regex: every remote server entry
    // has a URL in it, and a URL contains the comment marker.
    const text = `{"url": "https://example.com/mcp", "note": "a // b"}`;
    expect(JSON.parse(stripJsonc(text))).toEqual({
      url: "https://example.com/mcp",
      note: "a // b",
    });
  });

  it("handles an escaped quote before a comment marker", () => {
    const text = `{"a": "say \\"hi\\"", "b": 1}`;
    expect(JSON.parse(stripJsonc(text))).toEqual({ a: 'say "hi"', b: 1 });
  });

  it("does not treat an escaped backslash as escaping the quote", () => {
    const text = String.raw`{"a": "back\\", "b": 2}`;
    expect(JSON.parse(stripJsonc(text))).toEqual({ a: "back\\", b: 2 });
  });

  it("removes trailing commas in objects and arrays", () => {
    expect(JSON.parse(stripJsonc(`{"a": [1, 2, ], }`))).toEqual({ a: [1, 2] });
  });

  it("keeps a comma that is inside a string", () => {
    expect(JSON.parse(stripJsonc(`{"a": "x, ]"}`))).toEqual({ a: "x, ]" });
  });
});

describe("parseJsonc", () => {
  it("strips a byte-order mark", () => {
    expect(parseJsonc('\uFEFF{"a": 1}', "f.json")).toEqual({ a: 1 });
  });

  it("names the file in the error", () => {
    expect(() => parseJsonc("{not json", "weird.json")).toThrow(/weird\.json/);
  });
});
