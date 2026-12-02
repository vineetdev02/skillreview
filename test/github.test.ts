import { describe, expect, it } from "vitest";

import { looksRemote, parseRemote } from "../src/github.js";

describe("parseRemote", () => {
  it("reads github: specs and GitHub URLs", () => {
    expect(parseRemote("github:anthropics/skills")).toEqual({ owner: "anthropics", repo: "skills", label: "github:anthropics/skills" });
    expect(parseRemote("github:a/b@v1.2.0")).toMatchObject({ ref: "v1.2.0", label: "github:a/b@v1.2.0" });
    expect(parseRemote("https://github.com/a/b.git")).toMatchObject({ owner: "a", repo: "b" });
    expect(parseRemote("https://github.com/a/b/tree/main")).toMatchObject({ owner: "a", repo: "b", ref: "main" });
  });

  it("refuses anything git could read as an option or a path", () => {
    for (const spec of [
      "github:-oops/b",
      "github:a/b@--upload-pack=touch",
      "github:a/b@-x",
      "github:a/..",
      "github:a/b@../../etc",
      "github:a/b c",
      "github:a",
      "github:a/b/c",
      "https://github.com/a/b?x=1",
      "https://evil.example.invalid/a/b",
    ]) {
      expect(parseRemote(spec), spec).toBeUndefined();
    }
  });

  it("only github: and github.com URLs count as remote", () => {
    expect(looksRemote("github:a/b")).toBe(true);
    expect(looksRemote("./github:a")).toBe(false);
    expect(looksRemote("http://github.com/a/b")).toBe(false);
  });
});
