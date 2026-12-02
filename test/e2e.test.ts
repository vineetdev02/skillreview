import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
// Node itself runs the CLI, with tsx resolved from this file. `npx` is `npx.cmd` on Windows,
// which execFile cannot start without a shell: every e2e test failed there with ENOENT.
// A file URL, because `--import C:\…` is read as a URL with the scheme `c:`.
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

/** Runs the real CLI the way a user would, and never throws on a non-zero exit. */
async function skillreview(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, ["--import", TSX, CLI, ...args], {
      cwd,
      env: { ...process.env, NO_COLOR: "1" },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

describe("a clean config", () => {
  it("says so, and exits 0 under --check", async () => {
    const result = await skillreview(["--project", "--check"], fixture("clean"));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Nothing worth a second look");
  });

  it("does not mention the local server or the pinned one", async () => {
    const { stdout } = await skillreview(["--project"], fixture("clean"));
    expect(stdout).not.toContain("internal");
    expect(stdout).not.toContain("filesystem");
  });
});

describe("a config with problems", () => {
  it("finds each one and fails --check", async () => {
    const result = await skillreview(["--project", "--check"], fixture("messy"));
    expect(result.code).toBe(1);
    for (const rule of ["unpinned", "typosquat", "plaintext-secret", "insecure-transport"]) {
      expect(result.stdout, rule).toContain(rule);
    }
  });

  it("never prints the credential it found", async () => {
    const { stdout } = await skillreview(["--project"], fixture("messy"));
    expect(stdout).toContain("GITHUB_TOKEN");
    expect(stdout).not.toContain("ghp_abcdefghijklmnopqrst");
  });

  it("keeps the value out of the json output too", async () => {
    const { stdout } = await skillreview(["--project", "--json"], fixture("messy"));
    expect(stdout).not.toContain("ghp_");
    const report = JSON.parse(stdout) as { schema: number; summary: { servers: number } };
    expect(report.schema).toBe(1);
    expect(report.summary.servers).toBe(4);
  });

  it("emits a markdown comment with the edit marker", async () => {
    const { stdout } = await skillreview(["--project", "--markdown"], fixture("messy"));
    expect(stdout.startsWith("<!-- skillreview -->")).toBe(true);
    expect(stdout).toContain("Worth fixing");
  });

  it("can be told to ignore a rule", async () => {
    const result = await skillreview(
      ["--project", "--check", "--ignore", "unpinned,typosquat,plaintext-secret,insecure-transport,remote-no-auth"],
      fixture("messy"),
    );
    expect(result.code).toBe(0);
  });
});

describe("edge cases", () => {
  it("reports an empty server map as no servers, and says which file it read", async () => {
    // "No config anywhere" and "a config with nothing in it" are different
    // answers, and a reader has to be able to tell which one they got.
    const { stdout, code } = await skillreview(["--project", "--check"], fixture("empty"));
    expect(code).toBe(0);
    expect(stdout).toContain("No MCP servers configured");
    expect(stdout).toContain("Read .mcp.json");
  });

  it("exits 2 on an unknown flag", async () => {
    const result = await skillreview(["--nope"], fixture("clean"));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Unknown option");
  });

  it("exits 2 on a bad --fail-on level", async () => {
    const result = await skillreview(["--project", "--fail-on", "critical"], fixture("clean"));
    expect(result.code).toBe(2);
  });

  it("exits 3 when an explicit config is missing", async () => {
    const result = await skillreview(["--config", "nope.json"], fixture("clean"));
    expect(result.code).toBe(3);
  });

  it("prints help and version", async () => {
    expect((await skillreview(["--help"], fixture("clean"))).stdout).toContain("Usage");
    expect((await skillreview(["--version"], fixture("clean"))).stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
