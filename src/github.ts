import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

/**
 * `github:owner/repo[@ref]`: review a repository before installing anything from it.
 *
 * This is the one network call the tool makes, and only when asked for by name. The clone
 * is shallow and inert: no hooks, no submodules, no LFS smudge, no `file://` transport, no
 * credential prompt. Nothing in it is ever run; it is read and then deleted.
 */

export interface RemoteTarget {
  owner: string;
  repo: string;
  ref?: string;
  /** How the report names it: `github:owner/repo` or `github:owner/repo@ref`. */
  label: string;
}

/** Names GitHub allows. Anything else, including a leading `-`, is refused before git sees it. */
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const REF = /^(?!-)[A-Za-z0-9._/-]{1,200}$/;

export function parseRemote(spec: string): RemoteTarget | undefined {
  const match =
    /^github:([^/@\s]+)\/([^/@\s]+?)(?:@(\S+))?$/.exec(spec) ??
    /^https:\/\/github\.com\/([^/@\s]+)\/([^/@\s#?]+?)(?:\.git)?\/?(?:tree\/(\S+))?$/.exec(spec);
  if (!match) return undefined;
  const [, owner, repo, ref] = match as unknown as [string, string, string, string | undefined];
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === "." || repo === "..") return undefined;
  if (ref !== undefined && (!REF.test(ref) || ref.includes(".."))) return undefined;
  return { owner, repo, ...(ref ? { ref } : {}), label: `github:${owner}/${repo}${ref ? `@${ref}` : ""}` };
}

export function looksRemote(spec: string): boolean {
  return spec.startsWith("github:") || spec.startsWith("https://github.com/");
}

const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=never", "-c", "submodule.recurse=false", "-c", "core.fsmonitor=false"];
const run = promisify(execFile);

export interface Clone {
  dir: string;
  commit: string;
  remove: () => Promise<void>;
}

export async function cloneRemote(target: RemoteTarget): Promise<Clone> {
  const dir = await mkdtemp(join(tmpdir(), "skillreview-"));
  const remove = () => rm(dir, { recursive: true, force: true });
  const env = { ...process.env, GIT_LFS_SKIP_SMUDGE: "1", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" };
  const git = (args: string[]) => run("git", [...SAFE, "-C", dir, ...args], { env, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const url = `https://github.com/${target.owner}/${target.repo}.git`;

  try {
    await git(["init", "-q"]);
    // fetch by ref works for a branch, a tag and a full commit id alike; HEAD is the default branch.
    await git(["fetch", "-q", "--depth", "1", "--no-tags", "--", url, target.ref ?? "HEAD"]);
    await git(["-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD"]);
    const { stdout } = await git(["rev-parse", "HEAD"]);
    return { dir, commit: stdout.trim(), remove };
  } catch (error) {
    await remove();
    const stderr = String((error as { stderr?: string }).stderr ?? (error as Error).message).trim();
    const reason = /not found|could not read|repository .* not found|couldn't find remote ref/i.test(stderr)
      ? "the repository or ref does not exist, or is private"
      : stderr.split("\n").pop() ?? "git failed";
    throw new Error(`Could not fetch ${target.label}: ${reason}.`);
  }
}
