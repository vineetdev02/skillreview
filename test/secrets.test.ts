import { describe, expect, it } from "vitest";

import { inspectMap, inspectValue, isReference } from "../src/secrets.js";

describe("isReference", () => {
  it("recognises every indirection people actually write", () => {
    for (const value of ["${GITHUB_TOKEN}", "$GITHUB_TOKEN", "${env:TOKEN}", "${input:api-key}", "{{TOKEN}}", "<your-token>", "", "  "]) {
      expect(isReference(value), value).toBe(true);
    }
  });

  it("recognises a reference wrapped in a scheme word", () => {
    // The correct way to write an auth header. An anchored test reads this as
    // a plaintext credential and flags the people who did it right.
    for (const value of ["Bearer ${API_TOKEN}", "token $GH_TOKEN", "Basic {{CREDS}}"]) {
      expect(isReference(value), value).toBe(true);
    }
  });

  it("does not call a literal a reference", () => {
    expect(isReference("ghp_0123456789abcdefghij")).toBe(false);
  });
});

describe("inspectValue", () => {
  it("recognises vendor token shapes whatever the key is called", () => {
    expect(inspectValue("SOMETHING", "ghp_0123456789abcdefghij")?.shape).toBe("github-token");
    expect(inspectValue("X", "sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaa")?.shape).toBe("anthropic-key");
    expect(inspectValue("X", "xoxb-1234567890-abcdefghij")?.shape).toBe("slack-token");
    expect(inspectValue("X", "AKIAIOSFODNN7EXAMPLE")?.shape).toBe("aws-access-key");
  });

  it("stays quiet on the correct setup", () => {
    // Punishing somebody for using an environment reference is exactly how a
    // security tool gets switched off.
    expect(inspectValue("GITHUB_TOKEN", "${GITHUB_TOKEN}")).toBeUndefined();
  });

  it("ignores README placeholders", () => {
    for (const value of ["your-token-here", "changeme", "xxxxxxxxxxxx", "PLACEHOLDER"]) {
      expect(inspectValue("API_KEY", value), value).toBeUndefined();
    }
  });

  it("ignores keys that only look like secrets", () => {
    expect(inspectValue("SSH_KEY_PATH", "/home/me/.ssh/id_rsa")).toBeUndefined();
    expect(inspectValue("PUBLIC_KEY", "abcdefghijklmnop")).toBeUndefined();
    expect(inspectValue("CLIENT_ID", "abcdefghijklmnop")).toBeUndefined();
  });

  it("ignores a short or boolean value under a secret-shaped key", () => {
    expect(inspectValue("AUTH", "true")).toBeUndefined();
    expect(inspectValue("API_KEY", "abc")).toBeUndefined();
  });

  it("reports an opaque credential under a secret-shaped key", () => {
    const finding = inspectValue("MY_API_KEY", "a-real-looking-credential-value");
    expect(finding?.shape).toBe("opaque");
    expect(finding?.key).toBe("MY_API_KEY");
  });

  it("never carries the value out of the module", () => {
    const finding = inspectValue("TOKEN", "ghp_0123456789abcdefghij");
    expect(JSON.stringify(finding)).not.toContain("ghp_");
    expect(finding?.length).toBe(24);
  });
});

describe("inspectMap", () => {
  it("returns one finding per offending key", () => {
    const findings = inspectMap({
      GOOD: "${TOKEN}",
      BAD: "ghp_0123456789abcdefghij",
      ALSO_BAD: "sk-proj-aaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(findings.map((finding) => finding.key)).toEqual(["BAD", "ALSO_BAD"]);
  });

  it("handles a missing map", () => {
    expect(inspectMap(undefined)).toEqual([]);
  });
});
