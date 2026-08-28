import { describe, expect, it } from "vitest";

import { editDistance, isNearMiss } from "../src/distance.js";
import { findTyposquat } from "../src/known.js";

describe("editDistance", () => {
  it("counts a transposition as one edit", () => {
    // Plain Levenshtein says 2, which rates the likeliest typo as less similar.
    expect(editDistance("modelcontext", "modelcotnext")).toBe(1);
  });

  it("handles the basics", () => {
    expect(editDistance("abc", "abc")).toBe(0);
    expect(editDistance("abc", "abd")).toBe(1);
    expect(editDistance("abc", "")).toBe(3);
    expect(editDistance("", "abc")).toBe(3);
  });

  it("gives up early once past the ceiling", () => {
    expect(editDistance("aaaaaaaa", "bbbbbbbb", 2)).toBeGreaterThan(2);
  });
});

describe("isNearMiss", () => {
  it("flags one edit in a long name", () => {
    expect(isNearMiss("server-githu", "server-github")?.distance).toBe(1);
  });

  it("never flags a name against itself", () => {
    expect(isNearMiss("firecrawl-mcp", "firecrawl-mcp")).toBeUndefined();
  });

  it("stays quiet on short names, where one edit is coincidence", () => {
    expect(isNearMiss("time", "tide")).toBeUndefined();
    expect(isNearMiss("mcp", "map")).toBeUndefined();
  });
});

describe("findTyposquat", () => {
  it("flags a transposed scope", () => {
    const squat = findTyposquat("@modelcotnextprotocol/server-github");
    expect(squat?.where).toBe("scope");
    expect(squat?.known).toBe("@modelcontextprotocol/server-github");
  });

  it("flags a misspelt package name inside the right scope", () => {
    const squat = findTyposquat("@modelcontextprotocol/server-githu");
    expect(squat?.where).toBe("name");
    expect(squat?.distance).toBe(1);
  });

  it("does not flag two genuinely different official servers", () => {
    // Both are real, both are published, and measured as whole strings they
    // are 35 characters long and two edits apart — which is why the comparison
    // is split at the scope.
    expect(findTyposquat("@modelcontextprotocol/server-gitlab")).toBeUndefined();
    expect(findTyposquat("@modelcontextprotocol/server-git")).toBeUndefined();
  });

  it("does not flag an unrelated package", () => {
    expect(findTyposquat("firecrawl-mcp")).toBeUndefined();
    expect(findTyposquat("my-internal-server")).toBeUndefined();
    expect(findTyposquat("@acme/private-mcp")).toBeUndefined();
  });

  it("leaves the exact-name-wrong-scope case to the collision rule", () => {
    // Same name, and the scopes are nothing alike: that is not a typo.
    expect(findTyposquat("@evil/server-github")).toBeUndefined();
  });
});
