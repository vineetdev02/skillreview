import { describe, expect, it } from "vitest";

import { auditServer, summarise } from "../src/signals.js";
import type { ServerEntry } from "../src/config/types.js";

const source = { path: "/p/.mcp.json", label: ".mcp.json", client: "claude-code" as const };

function stdio(command: string, args: string[], extra: Partial<ServerEntry> = {}): ServerEntry {
  return { name: "s", transport: "stdio", command, args, source, ...extra };
}

function remote(url: string, extra: Partial<ServerEntry> = {}): ServerEntry {
  return { name: "s", transport: "http", url, source, ...extra };
}

const rules = (entry: ServerEntry): string[] => auditServer(entry).findings.map((finding) => finding.rule);

describe("unpinned", () => {
  it("is the headline finding for a package with no version", () => {
    const findings = auditServer(stdio("npx", ["-y", "@acme/mcp-server"])).findings;
    expect(findings[0]?.rule).toBe("unpinned");
    // warn since the 2026-12-02 corpus run: vendors ship unpinned servers as the norm.
    expect(findings[0]?.level).toBe("warn");
  });

  it("treats an explicit @latest the same way", () => {
    expect(rules(stdio("npx", ["-y", "@acme/mcp-server@latest"]))).toContain("unpinned");
  });

  it("calls a range a range, not unpinned", () => {
    const findings = auditServer(stdio("npx", ["-y", "@acme/mcp-server@^1.0.0"])).findings;
    expect(findings[0]?.rule).toBe("floating-range");
    expect(findings[0]?.level).toBe("warn");
  });

  it("says nothing about an exact version", () => {
    expect(rules(stdio("npx", ["-y", "@acme/mcp-server@1.2.3"]))).toEqual([]);
  });

  it("says nothing about a server running local code", () => {
    // The normal way to run your own server. A rule that fires here fires on
    // most real configs.
    expect(rules(stdio("node", ["./scripts/mcp.js"]))).toEqual([]);
    expect(rules(stdio("npx", ["./local-server"]))).toEqual([]);
  });
});

describe("names", () => {
  it("stays quiet on a known server", () => {
    expect(rules(stdio("npx", ["-y", "@modelcontextprotocol/server-github@1.0.0"]))).toEqual([]);
  });

  it("stays quiet on an ordinary private package", () => {
    expect(rules(stdio("npx", ["-y", "@acme/internal-mcp@1.0.0"]))).toEqual([]);
  });

  it("flags a typosquat", () => {
    expect(rules(stdio("npx", ["-y", "@modelcotnextprotocol/server-github@1.0.0"]))).toContain("typosquat");
  });

  it("flags a well-known name published under someone else's scope", () => {
    expect(rules(stdio("npx", ["-y", "@evil/server-filesystem@1.0.0"]))).toContain("name-collision");
  });

  it("does not treat a shared generic noun as impersonation", () => {
    // `@sentry/mcp-server` is well known, but "mcp-server" is what half the
    // ecosystem calls its package. Firing here would fire on most vendors.
    expect(rules(stdio("npx", ["-y", "@acme/mcp-server@1.0.0"]))).toEqual([]);
    expect(rules(stdio("npx", ["-y", "@acme/mcp@1.0.0"]))).toEqual([]);
  });
});

describe("secrets", () => {
  it("reports the key and never the value", () => {
    const findings = auditServer(
      stdio("npx", ["-y", "p@1.0.0"], { env: { GITHUB_TOKEN: "ghp_0123456789abcdefghij" } }),
    ).findings;
    const secret = findings.find((finding) => finding.rule === "plaintext-secret");
    expect(secret).toBeDefined();
    expect(JSON.stringify(findings)).not.toContain("ghp_0123456789abcdefghij");
  });

  it("says nothing when the value is an environment reference", () => {
    expect(rules(stdio("npx", ["-y", "p@1.0.0"], { env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" } }))).toEqual([]);
  });
});

describe("remote servers", () => {
  it("flags plain http to the internet", () => {
    expect(rules(remote("http://example.com/mcp"))).toContain("insecure-transport");
  });

  it("says nothing about plain http to localhost", () => {
    // A server on this machine needs neither TLS nor a credential.
    expect(rules(remote("http://localhost:3000/mcp"))).toEqual([]);
    expect(rules(remote("http://127.0.0.1:3000/mcp"))).toEqual([]);
  });

  it("flags a remote endpoint with no credential", () => {
    expect(rules(remote("https://example.com/mcp"))).toContain("remote-no-auth");
  });

  it("accepts any of the usual auth headers", () => {
    for (const header of ["Authorization", "X-API-Key", "x-auth-token"]) {
      expect(rules(remote("https://example.com/mcp", { headers: { [header]: "${TOKEN}" } })), header).toEqual([]);
    }
  });

  it("flags credentials in the URL", () => {
    expect(rules(remote("https://user:pw@example.com/mcp"))).toContain("secret-in-url");
    expect(rules(remote("https://example.com/mcp?api_key=abc"))).toContain("secret-in-url");
  });

  it("reports a malformed URL rather than crashing", () => {
    expect(rules(remote("not a url"))).toEqual(["bad-url"]);
  });
});

describe("servers this version cannot audit", () => {
  it("names them instead of guessing", () => {
    const container = auditServer(stdio("docker", ["run", "-i", "ghcr.io/x/y:1"])).findings;
    expect(container[0]).toMatchObject({ rule: "unresolved", level: "info" });
    expect(rules(stdio("uvx", ["some-tool"]))).toEqual(["unresolved"]);
  });
});

describe("disabled servers", () => {
  it("are reported, but never at a gating level", () => {
    const findings = auditServer(stdio("npx", ["-y", "@acme/p"], { disabled: true })).findings;
    expect(findings[0]?.rule).toBe("unpinned");
    expect(findings[0]?.level).toBe("info");
  });
});

describe("summarise", () => {
  it("counts transports, resolutions and levels", () => {
    const audits = [
      auditServer(stdio("npx", ["-y", "@acme/p"])),
      auditServer(stdio("docker", ["run", "img:1"])),
      auditServer(remote("https://x.com/mcp")),
    ];
    expect(summarise(audits)).toMatchObject({
      servers: 3,
      stdio: 2,
      remote: 1,
      npm: 1,
      unresolved: 1,
      counts: { high: 0, warn: 1, info: 2 },
    });
  });
});

describe("urls built from the environment", () => {
  it("checks the default a ${VAR:-default} falls back to", () => {
    expect(rules(remote("http://127.0.0.1:${FUSION_MCP_PORT:-27182}/mcp"))).toEqual([]);
    expect(rules(remote("http://${MCP_HOST:-mcp.example.com}/mcp"))).toContain("insecure-transport");
  });

  it("says it could not check one with no default, rather than calling it malformed", () => {
    const findings = auditServer(remote("http://127.0.0.1:${PORT}/mcp")).findings;
    expect(findings.map((f) => `${f.rule} ${f.level}`)).toEqual(["unresolved info"]);
  });
});
