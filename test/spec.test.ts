import { describe, expect, it } from "vitest";

import { floats, parseSpec } from "../src/spec.js";

describe("parseSpec", () => {
  it("keeps a scope together with its package name", () => {
    // Splitting at the first "@" would make the scope the name.
    expect(parseSpec("@modelcontextprotocol/server-filesystem")).toEqual({
      name: "@modelcontextprotocol/server-filesystem",
      pinning: "absent",
    });
  });

  it("splits the version off a scoped name", () => {
    expect(parseSpec("@scope/pkg@1.2.3")).toEqual({
      name: "@scope/pkg",
      version: "1.2.3",
      pinning: "exact",
    });
  });

  it("classifies a dist tag", () => {
    expect(parseSpec("thing@latest")?.pinning).toBe("tag");
    expect(parseSpec("thing@next")?.pinning).toBe("tag");
  });

  it("classifies ranges", () => {
    for (const version of ["^1.0.0", "~1.2", ">=2", "1.x", "*", "1.2.x"]) {
      expect(parseSpec(`p@${version}`)?.pinning, version).toBe("range");
    }
  });

  it("accepts a prerelease as exact", () => {
    expect(parseSpec("p@1.0.0-rc.1")?.pinning).toBe("exact");
  });

  it("treats a URL, a path and a github shorthand as a source", () => {
    for (const raw of ["https://x/y.tgz", "./local", "/abs/path", "github:org/repo", "file:../p"]) {
      expect(parseSpec(raw)?.pinning, raw).toBe("other");
    }
  });

  it("rejects nonsense", () => {
    expect(parseSpec("")).toBeUndefined();
    expect(parseSpec("@")).toBeUndefined();
    expect(parseSpec("@scope")).toBeUndefined();
  });

  it("knows which pinnings float", () => {
    expect(floats("exact")).toBe(false);
    expect(floats("tag")).toBe(true);
    expect(floats("absent")).toBe(true);
    expect(floats("range")).toBe(true);
  });
});
