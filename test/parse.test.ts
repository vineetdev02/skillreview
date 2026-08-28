import { describe, expect, it } from "vitest";

import { clientFor, parseConfig } from "../src/config/parse.js";
import type { ConfigSource } from "../src/config/types.js";

const source: ConfigSource = { path: "/p/.mcp.json", label: ".mcp.json", client: "claude-code" };

describe("parseConfig", () => {
  it("reads the mcpServers shape", () => {
    const config = parseConfig(
      JSON.stringify({ mcpServers: { fs: { command: "npx", args: ["-y", "pkg"] } } }),
      source,
    );
    expect(config.servers).toHaveLength(1);
    expect(config.servers[0]).toMatchObject({ name: "fs", transport: "stdio", command: "npx" });
  });

  it("reads the VS Code servers shape and its declared type", () => {
    const config = parseConfig(
      JSON.stringify({ servers: { remote: { type: "http", url: "https://x/mcp" } } }),
      source,
    );
    expect(config.servers[0]).toMatchObject({ transport: "http", url: "https://x/mcp" });
  });

  it("finds servers nested under projects", () => {
    // ~/.claude.json keeps per-project servers here. Reading only the top
    // level finds nothing on most real machines.
    const config = parseConfig(
      JSON.stringify({
        mcpServers: { global: { command: "npx", args: ["a"] } },
        projects: { "/home/me/app": { mcpServers: { local: { command: "npx", args: ["b"] } } } },
      }),
      source,
    );
    expect(config.servers.map((server) => server.name).sort()).toEqual(["global", "local"]);
    expect(config.servers.find((server) => server.name === "local")?.project).toBe("/home/me/app");
  });

  it("infers the transport from the shape when none is declared", () => {
    const config = parseConfig(
      JSON.stringify({ mcpServers: { a: { url: "https://x" }, b: { command: "node" } } }),
      source,
    );
    expect(config.servers.find((server) => server.name === "a")?.transport).toBe("http");
    expect(config.servers.find((server) => server.name === "b")?.transport).toBe("stdio");
  });

  it("skips a malformed entry with a note instead of throwing", () => {
    // One bad entry must not cost the audit of the other two.
    const config = parseConfig(
      JSON.stringify({ mcpServers: { good: { command: "npx", args: ["p"] }, bad: "nonsense", empty: {} } }),
      source,
    );
    expect(config.servers.map((server) => server.name)).toEqual(["good"]);
    expect(config.notes).toHaveLength(2);
  });

  it("coerces non-string env values rather than dropping the key", () => {
    const config = parseConfig(
      JSON.stringify({ mcpServers: { a: { command: "node", args: ["s.js"], env: { PORT: 8080, DEBUG: true } } } }),
      source,
    );
    expect(config.servers[0]?.env).toEqual({ PORT: "8080", DEBUG: "true" });
  });

  it("survives a top level that is not an object", () => {
    expect(parseConfig("[]", source).servers).toEqual([]);
    expect(parseConfig("[]", source).notes).toHaveLength(1);
  });

  it("reads a config written with comments", () => {
    const config = parseConfig(`{ /* vs code */ "servers": { "a": { "url": "https://x/mcp" } } }`, source);
    expect(config.servers).toHaveLength(1);
  });
});

describe("clientFor", () => {
  it("names each client from its path", () => {
    expect(clientFor("/p/.cursor/mcp.json")).toBe("cursor");
    expect(clientFor("/p/.vscode/mcp.json")).toBe("vscode");
    expect(clientFor("/home/me/.codeium/windsurf/mcp_config.json")).toBe("windsurf");
    expect(clientFor("/home/me/Library/Application Support/Claude/claude_desktop_config.json")).toBe("claude-desktop");
    expect(clientFor("/home/me/.claude.json")).toBe("claude-code");
    expect(clientFor("/p/.mcp.json")).toBe("claude-code");
  });

  it("reads a Windows path", () => {
    expect(clientFor("C:\\Users\\me\\.cursor\\mcp.json")).toBe("cursor");
  });
});
