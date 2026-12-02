import { lstat, open, readdir, readFile, readlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { classify, MAX_TEXT_BYTES, type Classification } from "./classify.js";

/**
 * Walks a skill or plugin tree and accounts for every entry in it.
 *
 * Three scanners were bypassed in 2026 by files they never opened. They skipped hidden files,
 * read only what SKILL.md referenced, and stopped at a size limit. So this walker:
 *
 * - visits every entry, hidden ones included, whether or not anything references it;
 * - reads with `lstat` and never follows a link, so a link out of the tree is reported,
 *   not read;
 * - never truncates a file it reads. A file over the size cap is reported as not inspected,
 *   rather than read halfway.
 *
 * The invariant the tests hold it to: every walked entry lands in exactly one of `read`,
 * `assets`, `links` or `uninspected`, and nothing walked is unaccounted for.
 */

export interface TreeEntry {
  /** Path relative to the walk root, with forward slashes on every platform. */
  path: string;
  kind: "file" | "symlink" | "other";
  size: number;
  /** Any executable bit is set. Always false on Windows, which has none. */
  executableBit: boolean;
  /** For a symlink: the target exactly as written. */
  linkTarget?: string;
  /** For a symlink: whether the target resolves outside the walk root. */
  linkEscapes?: boolean;
}

export interface Walk {
  root: string;
  entries: TreeEntry[];
  /** Directories that could not be listed. What is inside them is unknown, and reported as such. */
  unlistable: { path: string; reason: string }[];
  /** Set when the walk stopped at the entry limit: everything past it was not seen. */
  stoppedAt?: number;
}

/** A skill with more entries than this is reported as only partly walked. */
export const MAX_ENTRIES = 50_000;

export interface WalkOptions {
  limit?: number;
  /**
   * Directories not to descend into, by path relative to the root. Used for `.git`,
   * `node_modules` and what git ignores when a whole repository is walked; never inside a
   * skill, where skipping is exactly the bypass this walker exists to close.
   */
  skipDir?: (path: string) => boolean;
}

export async function walkTree(root: string, options: number | WalkOptions = MAX_ENTRIES): Promise<Walk> {
  const { limit = MAX_ENTRIES, skipDir } = typeof options === "number" ? { limit: options } : options;
  const absoluteRoot = resolve(root);
  const result: Walk = { root: absoluteRoot, entries: [], unlistable: [] };
  const pending: string[] = [absoluteRoot];

  while (pending.length > 0) {
    const dir = pending.pop() as string;

    let names: string[];
    try {
      names = (await readdir(dir)).sort();
    } catch (error) {
      result.unlistable.push({ path: toRelative(absoluteRoot, dir) || ".", reason: errorCode(error) });
      continue;
    }

    // Pushed in reverse so the walk visits names in sorted order, which keeps reports stable.
    const subdirs: string[] = [];
    for (const name of names) {
      if (result.entries.length >= limit) {
        result.stoppedAt = limit;
        return result;
      }

      const path = join(dir, name);
      let stats;
      try {
        stats = await lstat(path);
      } catch (error) {
        result.entries.push({ path: toRelative(absoluteRoot, path), kind: "other", size: 0, executableBit: false });
        result.unlistable.push({ path: toRelative(absoluteRoot, path), reason: errorCode(error) });
        continue;
      }

      if (stats.isDirectory()) {
        if (!skipDir?.(toRelative(absoluteRoot, path))) subdirs.push(path);
        continue;
      }

      const entry: TreeEntry = {
        path: toRelative(absoluteRoot, path),
        kind: stats.isSymbolicLink() ? "symlink" : stats.isFile() ? "file" : "other",
        size: stats.size,
        executableBit: process.platform !== "win32" && (stats.mode & 0o111) !== 0,
      };

      if (entry.kind === "symlink") {
        try {
          entry.linkTarget = await readlink(path);
          entry.linkEscapes = escapes(absoluteRoot, path, entry.linkTarget);
        } catch {
          // A link that cannot be read is still a link; treat its target as unknown, which
          // is to say outside.
          entry.linkEscapes = true;
        }
      }

      result.entries.push(entry);
    }

    for (const subdir of subdirs.reverse()) pending.push(subdir);
  }

  return result;
}

/**
 * Whether a link's target lands outside the root. Resolved lexically against the link's own
 * directory, never by asking the filesystem, because asking means following the link.
 */
export function escapes(root: string, linkPath: string, target: string): boolean {
  const resolved = isAbsolute(target) ? resolve(target) : resolve(dirname(linkPath), target);
  const inside = relative(root, resolved);
  // "" is the root itself: a loop, but not an escape, and never followed either way.
  return inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside);
}

/* ------------------------------------------------------------------ */
/* Inspection: walk, then read every regular file.                    */
/* ------------------------------------------------------------------ */

export type InspectedResult = Classification | { kind: "link"; target: string | undefined; escapes: boolean };

export interface InspectedEntry {
  entry: TreeEntry;
  result: InspectedResult;
}

export interface TreeCounts {
  walked: number;
  read: number;
  assets: number;
  links: number;
  uninspected: number;
}

export interface Inspection {
  walk: Walk;
  entries: InspectedEntry[];
  counts: TreeCounts;
}

const CONCURRENCY = 16;

export async function inspectTree(root: string, limit = MAX_ENTRIES): Promise<Inspection> {
  const walk = await walkTree(root, limit);
  const entries = await inspectEntries(walk.root, walk.entries);
  return { walk, entries, counts: countInspected(entries) };
}

/** Reads and classifies entries a walk already found, sixteen at a time. */
export async function inspectEntries(root: string, list: TreeEntry[]): Promise<InspectedEntry[]> {
  const entries: InspectedEntry[] = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const index = next++;
      const entry = list[index] as TreeEntry;
      entries[index] = { entry, result: await inspectEntry(root, entry) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, worker));
  return entries;
}

async function inspectEntry(root: string, entry: TreeEntry): Promise<InspectedResult> {
  if (entry.kind === "symlink") {
    return { kind: "link", target: entry.linkTarget, escapes: entry.linkEscapes ?? true };
  }
  if (entry.kind === "other") {
    return { kind: "uninspected", reason: "unreadable", label: "not a regular file" };
  }
  if (entry.size > MAX_TEXT_BYTES) {
    // Too big to read, but not too big to identify. The first 4 KB name an image, a font or an
    // executable as surely as the whole file would: a 27 MB demo GIF in a vendor extension is
    // an asset, not something "not inspected". Text is never claimed from a prefix.
    const head = await readHead(join(root, ...entry.path.split("/")), HEAD_BYTES);
    const known = head ? classify(entry.path, head, { executableBit: entry.executableBit }) : undefined;
    if (known?.kind === "asset" || (known?.kind === "uninspected" && known.reason !== "binary")) return known;
    return { kind: "uninspected", reason: "too-large", label: `${Math.round(entry.size / 1024 / 1024)} MB, over the ${MAX_TEXT_BYTES / 1024 / 1024} MB read limit` };
  }

  let data: Buffer;
  try {
    data = await readFile(join(root, ...entry.path.split("/")));
  } catch (error) {
    return { kind: "uninspected", reason: "unreadable", label: `could not be read (${errorCode(error)})` };
  }
  return classify(entry.path, data, { executableBit: entry.executableBit });
}

const HEAD_BYTES = 4096;

async function readHead(path: string, bytes: number): Promise<Uint8Array | undefined> {
  let handle;
  try {
    handle = await open(path, "r");
    const buffer = new Uint8Array(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

export function countInspected(entries: InspectedEntry[]): TreeCounts {
  const counts: TreeCounts = { walked: entries.length, read: 0, assets: 0, links: 0, uninspected: 0 };
  for (const { result } of entries) {
    if (result.kind === "text") counts.read++;
    else if (result.kind === "asset") counts.assets++;
    else if (result.kind === "link") counts.links++;
    else counts.uninspected++;
  }
  return counts;
}

/* ------------------------------------------------------------------ */

function toRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? (error as Error).message;
}
