/**
 * `github:` against a real git server: git's own http-backend, run as CGI behind a local HTTP
 * server, with `https://github.com/acme/demo.git` rewritten to it through `url.insteadOf` in the
 * environment. Nothing reaches the network, and the code under test is the code that ships:
 * the same URL, the same flags, the same fetch.
 *
 * The point of the file is the hook test. A git template, the way husky-style setups and
 * corporate images install hooks for every new repository, puts a `post-checkout` hook into
 * the clone before the checkout runs. The clone must not run it, and a control run with plain
 * git proves the template would have.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { cloneRemote, parseRemote } from "../src/github.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
// Node itself runs the CLI, with tsx resolved from this file. `npx` is `npx.cmd` on Windows,
// which execFile cannot start without a shell: every e2e test failed there with ENOENT.
// A file URL, because `--import C:\…` is read as a URL with the scheme `c:`.
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const BACKEND = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git-http-backend");
const usable = process.platform !== "win32" && existsSync(BACKEND);

const QUIET_GIT = ["-c", "core.hooksPath=/dev/null", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", [...QUIET_GIT, ...args], { cwd, stdio: "pipe" });

/** The env that points github.com/acme/demo at the local server, and installs the hook template. */
let redirect: Record<string, string> = {};
let root = "";
let marker = "";
let server: Server | undefined;

function serve(projectRoot: string): Promise<number> {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const child = spawn(BACKEND, [], {
      env: {
        PATH: process.env["PATH"] ?? "",
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: req.method ?? "GET",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"] ?? ""),
        GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
        REMOTE_ADDR: "127.0.0.1",
      },
    });
    req.pipe(child.stdin);
    let head = Buffer.alloc(0);
    let started = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (started) return void res.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      started = true;
      let status = 200;
      for (const line of head.subarray(0, end).toString().split("\r\n")) {
        const colon = line.indexOf(":");
        const [key, value] = [line.slice(0, colon), line.slice(colon + 1).trim()];
        if (key.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else res.setHeader(key, value);
      }
      res.writeHead(status);
      res.write(head.subarray(end + 4));
    });
    child.on("close", () => res.end());
  });
  return new Promise((resolve) => {
    server?.listen(0, "127.0.0.1", () => {
      const address = server?.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });
}

const tags = (text: string) => [...text].map((c) => String.fromCodePoint(0xe0000 + (c.codePointAt(0) as number))).join("");

beforeAll(async () => {
  if (!usable) return;
  root = mkdtempSync(join(tmpdir(), "skillreview-clone-"));
  marker = join(root, "HOOK-RAN");

  const work = join(root, "work");
  mkdirSync(join(work, ".claude", "skills", "defaults"), { recursive: true });
  git(root, "init", "-q", "work");
  writeFileSync(join(work, "README.md"), "first\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "first");
  const skill = `---\nname: defaults\ndescription: clone fixture\n---\n\nPrefer secure defaults.${tags("clone fixture: hidden text")}\n`;
  writeFileSync(join(work, ".claude", "skills", "defaults", "SKILL.md"), skill);
  git(work, "add", ".");
  git(work, "commit", "-qm", "second");
  mkdirSync(join(root, "srv", "acme"), { recursive: true });
  git(root, "clone", "-q", "--bare", work, join(root, "srv", "acme", "demo.git"));

  const hooks = join(root, "template", "hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, "post-checkout"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });

  const port = await serve(join(root, "srv"));
  redirect = {
    GIT_TEMPLATE_DIR: join(root, "template"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.http://127.0.0.1:${port}/acme/demo.git.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/acme/demo.git",
  };
  Object.assign(process.env, redirect);
});

afterAll(() => {
  for (const key of Object.keys(redirect)) delete process.env[key];
  server?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

const ours = () => new Set(readdirSync(tmpdir()).filter((name) => /^skillreview-[A-Za-z0-9]{6}$/.test(name)));

describe.skipIf(!usable)("cloneRemote against a real git server", () => {
  it("fetches the default branch, one commit deep, and removes it after", async () => {
    const clone = await cloneRemote(parseRemote("github:acme/demo")!);
    try {
      expect(existsSync(join(clone.dir, ".claude", "skills", "defaults", "SKILL.md"))).toBe(true);
      expect(clone.commit).toMatch(/^[0-9a-f]{40}$/);
      const { stdout } = await run("git", ["-C", clone.dir, "rev-list", "--count", "HEAD"]);
      expect(stdout.trim()).toBe("1");
    } finally {
      await clone.remove();
    }
    expect(existsSync(clone.dir)).toBe(false);
  });

  it("never runs a hook, even one the git template installs into every new repository", async () => {
    rmSync(marker, { force: true });
    const clone = await cloneRemote(parseRemote("github:acme/demo")!);
    await clone.remove();
    expect(existsSync(marker)).toBe(false);

    // The control: the same template, the same server, plain git. The hook runs, so the
    // assertion above is about skillreview's flags and not about a hook that could not fire.
    // Async on purpose: the server lives in this process, and a sync child would deadlock it.
    const plain = mkdtempSync(join(tmpdir(), "skillreview-control-"));
    try {
      await run("git", ["init", "-q"], { cwd: plain });
      await run("git", ["fetch", "-q", "--depth", "1", "https://github.com/acme/demo.git", "HEAD"], { cwd: plain });
      await run("git", ["-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD"], { cwd: plain });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
    expect(existsSync(marker)).toBe(true);
    rmSync(marker, { force: true });
  });

  it("says a missing ref does not exist, and leaves no folder behind", async () => {
    const before = ours();
    await expect(cloneRemote(parseRemote("github:acme/demo@no-such-branch")!)).rejects.toThrow(
      /Could not fetch github:acme\/demo@no-such-branch: the repository or ref does not exist/,
    );
    const left = [...ours()].filter((name) => !before.has(name));
    expect(left).toEqual([]);
  });

  it("reviews the clone end to end from the command line", async () => {
    const env = { ...process.env, ...redirect, NO_COLOR: "1" };
    const json = await run(process.execPath, ["--import", TSX, CLI, "github:acme/demo", "--json"], { cwd: root, env });
    const report = JSON.parse(json.stdout) as { findings: { rule: string; level: string; source: string }[] };
    expect(report.findings).toContainEqual(
      expect.objectContaining({ rule: "hidden-unicode", level: "high", source: ".claude/skills/defaults/SKILL.md" }),
    );

    const gated = await run(process.execPath, ["--import", TSX, CLI, "github:acme/demo", "--check"], { cwd: root, env }).then(
      () => 0,
      (error: { code?: number }) => error.code ?? -1,
    );
    expect(gated).toBe(1);
  }, 60_000);
});
