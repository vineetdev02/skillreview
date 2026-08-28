import { describe, expect, it } from "vitest";

import { resolveServer, type Resolution } from "../src/resolve.js";
import type { ServerEntry } from "../src/config/types.js";

const source = { path: "/p/.mcp.json", label: ".mcp.json", client: "claude-code" as const };

function stdio(command: string, args: string[] = []): ServerEntry {
  return { name: "s", transport: "stdio", command, args, source };
}

function npmOf(resolution: Resolution): string {
  if (resolution.kind !== "npm") throw new Error(`expected npm, got ${resolution.kind}`);
  return resolution.spec.version
    ? `${resolution.spec.name}@${resolution.spec.version}`
    : resolution.spec.name;
}

describe("resolveServer", () => {
  it("reads the package past npx's own flags", () => {
    expect(npmOf(resolveServer(stdio("npx", ["-y", "@scope/pkg@1.0.0", "/data"])))).toBe("@scope/pkg@1.0.0");
  });

  it("uses --package rather than the binary that follows it", () => {
    // `npx -p @scope/pkg some-bin` installs @scope/pkg and runs some-bin from
    // it. Reading the first operand audits a package that does not exist.
    expect(npmOf(resolveServer(stdio("npx", ["-p", "@scope/pkg@2.0.0", "some-bin"])))).toBe("@scope/pkg@2.0.0");
    expect(npmOf(resolveServer(stdio("npx", ["--package=@scope/pkg", "some-bin"])))).toBe("@scope/pkg");
  });

  it("handles every runner spelling", () => {
    expect(npmOf(resolveServer(stdio("pnpm", ["dlx", "pkg@1.0.0"])))).toBe("pkg@1.0.0");
    expect(npmOf(resolveServer(stdio("bunx", ["pkg"])))).toBe("pkg");
    expect(npmOf(resolveServer(stdio("bun", ["x", "pkg"])))).toBe("pkg");
    expect(npmOf(resolveServer(stdio("yarn", ["dlx", "pkg"])))).toBe("pkg");
    expect(npmOf(resolveServer(stdio("npm", ["exec", "pkg"])))).toBe("pkg");
  });

  it("resolves a runner given by absolute path", () => {
    expect(npmOf(resolveServer(stdio("/usr/local/bin/npx", ["-y", "pkg"])))).toBe("pkg");
    expect(npmOf(resolveServer(stdio("C:\\Program Files\\nodejs\\npx.cmd", ["pkg"])))).toBe("pkg");
  });

  it("does not mistake a subcommand-shaped first argument for a package", () => {
    // `pnpm install` is not `pnpm dlx`; only the listed subcommands count.
    const resolution = resolveServer(stdio("pnpm", ["install"]));
    expect(resolution.kind).toBe("binary");
  });

  it("calls a local entry point local, not a package", () => {
    for (const command of ["node", "python3", "deno"]) {
      const resolution = resolveServer(stdio(command, ["./server.js"]));
      expect(resolution.kind, command).toBe("local");
    }
  });

  it("treats npx pointed at a directory as local", () => {
    expect(resolveServer(stdio("npx", ["./local-server"])).kind).toBe("local");
  });

  it("finds a docker image past its flags", () => {
    const resolution = resolveServer(stdio("docker", ["run", "-i", "--rm", "-e", "TOKEN", "ghcr.io/x/y:1"]));
    expect(resolution).toEqual({ kind: "container", image: "ghcr.io/x/y:1" });
  });

  it("does not read a flag's value as the image", () => {
    const resolution = resolveServer(stdio("docker", ["run", "--name", "mcp", "img:2"]));
    expect(resolution).toEqual({ kind: "container", image: "img:2" });
  });

  it("names a python runner without pretending to audit it", () => {
    expect(resolveServer(stdio("uvx", ["some-tool"]))).toEqual({
      kind: "python",
      name: "some-tool",
      runner: "uvx",
    });
  });

  it("calls a bare executable a binary", () => {
    expect(resolveServer(stdio("my-server"))).toEqual({ kind: "binary", command: "my-server" });
  });

  it("refuses to resolve a remote entry", () => {
    const entry: ServerEntry = { name: "s", transport: "http", url: "https://x/mcp", source };
    expect(resolveServer(entry).kind).toBe("none");
  });
});
